import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createApp } from '../src/api.js';
import { createCredentialRepository } from '../src/auth/credentials.js';
import { bearerDigest, generateToken } from '../src/auth/tokens.js';
import { readConfig } from '../src/config.js';
import type { SqlExecutor } from '../src/db/database.js';
import { createPostgresDatabase } from '../src/db/database.js';
import {
  cleanExpiredTokens,
  reportAbandonedPending,
} from '../src/db/retention.js';
import { runMigrations } from '../src/db/migrations.js';
import { createSubscriberRepository } from '../src/db/subscribers.js';

import { createMemoryEmailProvider } from '../src/subscriptions/email.js';
import { readSuppressionKeys } from '../src/subscriptions/suppression.js';
import { eraseAbandonedPending, eraseSubscriber } from '../src/db/erasure.js';
import { createLifecycle } from '../src/subscriptions/lifecycle.js';

import type { EmailProvider } from '../src/subscriptions/email.js';

const syntheticKeyring = JSON.stringify({ 'test-key': 'ab'.repeat(32) });
const syntheticKeys = readSuppressionKeys(syntheticKeyring, 'test-key');

function databaseTarget(url: string | undefined) {
  const parsed = url ? URL.parse(url) : null;
  if (!parsed) return undefined;
  const hostname = parsed.hostname.toLowerCase().replace(/-pooler(?=[.])/, '');
  return `${hostname}:${parsed.port || '5432'}${decodeURIComponent(parsed.pathname)}`;
}

if (!process.env.TEST_DATABASE_URL) {
  throw new Error(
    'TEST_DATABASE_URL must be explicitly configured for integration tests.',
  );
}
const { DATABASE_URL: testUrl } = readConfig({
  DATABASE_URL: process.env.TEST_DATABASE_URL,
});
if (
  !testUrl ||
  new URL(testUrl).pathname !== '/headless_newsletter_test' ||
  [
    process.env.DATABASE_URL,
    process.env.DATABASE_URL_DIRECT,
    process.env.DATABASE_URL_MAINTENANCE,
    process.env.DATABASE_URL_ERASURE,
  ].some((url) => databaseTarget(url) === databaseTarget(testUrl)) ||
  process.env.NODE_ENV === 'production'
) {
  throw new Error(
    'Integration tests require a dedicated headless_newsletter_test database via TEST_DATABASE_URL.',
  );
}

const schema = `test_${randomUUID().replaceAll('-', '')}`;
const admin = createPostgresDatabase({ connectionString: testUrl, max: 1 });
const db = createPostgresDatabase({
  connectionString: testUrl,
  options: `-c search_path=${schema}`,
});
const subscribers = createSubscriberRepository(db);
const directory = new URL('../migrations/', import.meta.url);
const migrationNames = (await readdir(directory))
  .filter((name) => name.endsWith('.sql'))
  .sort();
const pending = migrationNames.map((name) => ({ name, status: 'pending' }));
const applied = migrationNames.map((name) => ({ name, status: 'applied' }));
let created = false;

beforeAll(async () => {
  const [target] = await admin.query<{ name: string }>(
    'SELECT current_database() AS name',
  );
  if (target?.name !== 'headless_newsletter_test')
    throw new Error('Unexpected test database name.');
  await admin.query(`CREATE SCHEMA "${schema}"`);
  created = true;
  const [scope] = await db.query<{ search_path: string }>('SHOW search_path');
  if (scope?.search_path !== schema)
    throw new Error('Unexpected test schema search path.');
});

afterAll(async () => {
  try {
    await db.close();
    if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  } finally {
    await admin.close();
  }
});

describe('PostgreSQL foundation', () => {
  it('reports pending on an empty schema and records one concurrent migration', async () => {
    expect(await runMigrations(db, directory, 'status')).toEqual(pending);
    expect(
      await db.query("SELECT to_regclass('schema_migrations') AS relation"),
    ).toEqual([{ relation: null }]);
    const results = await Promise.all([
      runMigrations(db, directory, 'apply'),
      runMigrations(db, directory, 'apply'),
    ]);
    expect(
      results.flat().filter(({ status }) => status === 'applied now'),
    ).toHaveLength(migrationNames.length);
    expect(await runMigrations(db, directory, 'apply')).toEqual(applied);
    expect(
      await db.query(
        'SELECT name, checksum FROM schema_migrations ORDER BY name',
      ),
    ).toEqual(
      migrationNames.map((name) => ({
        name,
        checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
      })),
    );
  });

  it('requires the new signup conflict target after the 0008 index cutover', async () => {
    const legacySchema = `test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${legacySchema}"`);
    const legacy = createPostgresDatabase({
      connectionString: testUrl,
      options: `-c search_path=${legacySchema}`,
    });
    try {
      for (const name of migrationNames.filter(
        (name) => name.slice(0, 4) < '0008',
      )) {
        await legacy.query(await readFile(new URL(name, directory), 'utf8'));
      }
      // The previous application inferred a unique index with no predicate.
      const legacySignup = (email: string) =>
        legacy.query(
          `INSERT INTO subscribers (data)
         VALUES (jsonb_build_object('email', $1::text, 'status', 'pending'))
         ON CONFLICT (lower((data->>'email') COLLATE "C")) DO UPDATE SET data = EXCLUDED.data
         RETURNING id`,
          [email],
        );
      const existingEmail = 'compat-existing@example.test';
      const existing = await legacySignup(existingEmail);
      expect(existing).toHaveLength(1);
      expect(await legacySignup(existingEmail)).toEqual(existing);

      await legacy.query(
        await readFile(
          new URL('0008_subscriber_erasure.sql', directory),
          'utf8',
        ),
      );
      await expect(legacySignup(existingEmail)).rejects.toMatchObject({
        code: '42P10',
      });
      await expect(
        legacySignup('compat-new@example.test'),
      ).rejects.toMatchObject({ code: '42P10' });

      const provider = createMemoryEmailProvider();
      await createLifecycle(legacy, syntheticKeys).requestSubscription(
        { email: existingEmail, consent: true },
        {
          organisation: 'Synthetic News',
          sender: 'news@example.test',
          baseUrl: 'https://api.example.test',
          confirmationHours: 24,
          cooldownSeconds: 900,
          consentVersion: 'v1',
        },
        provider,
      );
      expect(provider.messages).toHaveLength(1);
      expect(
        await legacy.query(
          "SELECT id FROM subscribers WHERE data->>'email' = $1",
          [existingEmail],
        ),
      ).toEqual(existing);
    } finally {
      await legacy.close();
      await admin.query(`DROP SCHEMA "${legacySchema}" CASCADE`);
    }
  });

  it('migrates full existing documents and allows withdrawal without losing data', async () => {
    const legacySchema = `test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${legacySchema}"`);
    const legacy = createPostgresDatabase({
      connectionString: testUrl,
      options: `-c search_path=${legacySchema}`,
    });
    try {
      for (const name of migrationNames.filter((name) => name < '0004')) {
        await legacy.query(await readFile(new URL(name, directory), 'utf8'));
      }
      for (const status of ['pending', 'subscribed', 'complained']) {
        await legacy.query(
          `WITH original AS (
             SELECT jsonb_build_object('email', $1::text, 'status', $2::text,
               'metadata', jsonb_build_object('padding', '')) AS data
           )
           INSERT INTO subscribers (data)
           SELECT jsonb_set(data, '{metadata,padding}',
             to_jsonb(repeat('x', 65536 - octet_length(data::text)))) FROM original`,
          [`legacy-${status}@example.test`, status],
        );
      }
      expect(
        await legacy.query(
          'SELECT octet_length(data::text) AS size FROM subscribers',
        ),
      ).toEqual([{ size: 65536 }, { size: 65536 }, { size: 65536 }]);
      await legacy.query(
        await readFile(
          new URL('0004_withdrawal_document_reserve.sql', directory),
          'utf8',
        ),
      );
      for (const name of migrationNames.filter(
        (name) => name.slice(0, 4) > '0004',
      )) {
        await legacy.query(await readFile(new URL(name, directory), 'utf8'));
      }
      const repository = createSubscriberRepository(legacy);
      const lifecycle = createLifecycle(legacy, syntheticKeys);
      for (const status of ['pending', 'subscribed', 'complained']) {
        const row = await repository.getByEmail(
          `legacy-${status}@example.test`,
        );
        expect(row).not.toBeNull();
        expect(
          await lifecycle.unsubscribe(row!.id, {
            credentialId: randomUUID(),
            requestId: randomUUID(),
          }),
        ).toBe(true);
        const updated = await repository.getById(row!.id);
        expect(updated?.data.status).toBe(
          status === 'complained' ? 'complained' : 'unsubscribed',
        );
        expect(updated?.data.metadata).toEqual(row?.data.metadata);
        expect(updated?.data.consent?.withdrawnAt).toEqual(expect.any(String));
        expect((await repository.history(row!.id)).items[0]?.action).toBe(
          'unsubscribed',
        );
      }
    } finally {
      await legacy.close();
      await admin.query(`DROP SCHEMA "${legacySchema}" CASCADE`);
    }
  });

  it('migrates full pending documents and retries with a maximum-length consent version', async () => {
    const legacySchema = `test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${legacySchema}"`);
    const legacy = createPostgresDatabase({
      connectionString: testUrl,
      options: `-c search_path=${legacySchema}`,
    });
    try {
      for (const name of migrationNames.filter((name) => name < '0006')) {
        await legacy.query(await readFile(new URL(name, directory), 'utf8'));
      }
      for (const consent of [
        null,
        { requestedAt: '2026-01-01', version: 'v1' },
      ]) {
        const email = `legacy-retry-${consent ? 'versioned' : 'missing'}@example.test`;
        await legacy.query(
          `WITH original AS (
             SELECT jsonb_strip_nulls(jsonb_build_object('email', $1::text,
               'status', 'pending', 'consent', $2::jsonb,
               'metadata', jsonb_build_object('padding', ''))) AS data
           ), normalized AS (
             SELECT data, octet_length(jsonb_set(data, '{consent}',
               COALESCE(data->'consent', '{}'::jsonb))::text) AS size FROM original
           )
           INSERT INTO subscribers (data)
           SELECT jsonb_set(data, '{metadata,padding}', to_jsonb(repeat('x', 65551 - size)))
           FROM normalized`,
          [email, JSON.stringify(consent)],
        );
      }
      await legacy.query(
        await readFile(
          new URL('0006_confirmation_document_reserve.sql', directory),
          'utf8',
        ),
      );
      for (const name of migrationNames.filter(
        (name) => name.slice(0, 4) > '0006',
      )) {
        await legacy.query(await readFile(new URL(name, directory), 'utf8'));
      }
      const repository = createSubscriberRepository(legacy);
      const lifecycle = createLifecycle(legacy, syntheticKeys);
      const provider = createMemoryEmailProvider();
      for (const kind of ['missing', 'versioned']) {
        const email = `legacy-retry-${kind}@example.test`;
        const before = await repository.getByEmail(email);
        await lifecycle.requestSubscription(
          { email, consent: true, source: 's'.repeat(80) },
          {
            organisation: 'Synthetic News',
            sender: 'news@example.test',
            baseUrl: 'https://api.example.test',
            confirmationHours: 24,
            cooldownSeconds: 900,
            consentVersion: 'v'.repeat(48),
          },
          provider,
        );
        const after = await repository.getByEmail(email);
        expect(after?.data.metadata).toEqual(before?.data.metadata);
        expect(after?.data.consent?.version).toBe('v'.repeat(48));
        expect((await repository.history(after!.id)).items[0]).toMatchObject({
          action: 'requested',
          consent_version: 'v'.repeat(48),
        });
      }
      expect(provider.messages).toHaveLength(2);
    } finally {
      await legacy.close();
      await admin.query(`DROP SCHEMA "${legacySchema}" CASCADE`);
    }
  });

  it('detects modified files and rolls back pending migrations together', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'newsletter-migrations-'));
    try {
      const original = await readFile(
        new URL('0001_initial.sql', directory),
        'utf8',
      );
      await writeFile(join(scratch, '0001_initial.sql'), original + '\n');
      await expect(runMigrations(db, scratch, 'status')).rejects.toThrow(
        'checksum differs',
      );
      for (const name of migrationNames) {
        await writeFile(
          join(scratch, name),
          await readFile(new URL(name, directory)),
        );
      }
      await writeFile(
        join(scratch, '9000_table.sql'),
        'CREATE TABLE should_rollback (id int);',
      );
      await writeFile(
        join(scratch, '9001_invalid.sql'),
        'SELECT missing_column FROM should_rollback;',
      );
      await expect(runMigrations(db, scratch, 'apply')).rejects.toThrow(
        '9001_invalid.sql (SQLSTATE 42703)',
      );
      expect(
        await db.query("SELECT to_regclass('should_rollback') AS relation"),
      ).toEqual([{ relation: null }]);
      expect(
        await db.query('SELECT name FROM schema_migrations ORDER BY name'),
      ).toEqual(migrationNames.map((name) => ({ name })));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('round-trips flexible documents and normalises and uniquely indexes email', async () => {
    const row = await subscribers.create({
      email: '  Alice@Example.TEST  ',
      status: 'pending',
      consent: { source: 'synthetic' },
      preferences: { topics: ['release'] },
      metadata: { nested: { tags: [1, true, null] } },
      extra: { origin: 'fixture' },
    });
    expect(row.data).toMatchObject({
      email: 'alice@example.test',
      metadata: { nested: { tags: [1, true, null] } },
      extra: { origin: 'fixture' },
    });
    expect(await subscribers.getById(row.id)).toEqual(row);
    expect(await subscribers.getByEmail(' ALICE@example.test ')).toEqual(row);
    await expect(
      subscribers.create({ email: 'ALICE@example.test', status: 'pending' }),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      db.query('INSERT INTO subscribers (data) VALUES ($1::jsonb)', [
        JSON.stringify({ email: 'ALICE@example.test', status: 'pending' }),
      ]),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects invalid application and direct SQL documents', async () => {
    for (const data of [
      null,
      [],
      {},
      { email: null, status: 'pending' },
      { email: 'invalid', status: 'pending' },
      { email: 'a@example.test' },
      { email: 'a@example.test', status: null },
      { email: 'a@example.test', status: 'unknown' },
      { email: 'a@example.test', status: 'pending', metadata: null },
    ]) {
      await expect(subscribers.create(data)).rejects.toThrow(
        'Invalid subscriber input',
      );
      await expect(
        db.query('INSERT INTO subscribers (data) VALUES ($1::jsonb)', [
          JSON.stringify(data),
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('paginates, filters status, aggregates counts and limits recipient fields', async () => {
    const consent = { confirmedAt: '2026-01-01T00:00:00.000Z' };
    const first = await subscribers.create({
      email: 'news-a@example.test',
      status: 'subscribed',
      consent,
    });
    const second = await subscribers.create({
      email: 'news-b@example.test',
      status: 'subscribed',
      consent,
    });
    const unconfirmed = await subscribers.create({
      email: 'news-c@example.test',
      status: 'subscribed',
    });
    await subscribers.create({
      email: 'news-d@example.test',
      status: 'complained',
      consent,
    });
    const result = await subscribers.search({
      status: 'subscribed',
      emailPrefix: 'NEWS-',
      limit: 2,
    });
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).toBe(result.items.at(-1)?.id);
    const next = await subscribers.search({
      status: 'subscribed',
      emailPrefix: 'news-',
      limit: 2,
      after: result.nextCursor ?? undefined,
    });
    expect(next.nextCursor).toBeNull();
    expect([...result.items, ...next.items].map(({ id }) => id).sort()).toEqual(
      [first.id, second.id, unconfirmed.id].sort(),
    );
    expect(await subscribers.statistics()).toEqual({
      pending: 1,
      subscribed: 3,
      unsubscribed: 0,
      bounced: 0,
      complained: 1,
    });
    const candidates = await subscribers.eligibleRecipients({ limit: 1 });
    expect(candidates.items).toHaveLength(1);
    const remaining = await subscribers.eligibleRecipients({
      limit: 1,
      after: candidates.nextCursor ?? undefined,
    });
    expect(remaining.nextCursor).toBeNull();
    expect([...candidates.items, ...remaining.items]).toEqual(
      [first, second]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id, data }) => ({ id, email: data.email })),
    );
  });

  it('excludes direct-SQL subscribers with malformed consent timestamps', async () => {
    const [row] = await db.query<{ id: string }>(
      'INSERT INTO subscribers (data) VALUES ($1::jsonb) RETURNING id',
      [
        JSON.stringify({
          email: 'malformed-consent@example.test',
          status: 'subscribed',
          consent: { confirmedAt: 'not-a-date' },
        }),
      ],
    );
    if (!row)
      throw new Error('Malformed-consent fixture insert returned no row.');

    const recipients = await subscribers.eligibleRecipients({ limit: 100 });

    expect(recipients.items).not.toContainEqual({
      id: row.id,
      email: 'malformed-consent@example.test',
    });
  });

  it('merges simultaneous metadata writes and treats SQL-looking values as data', async () => {
    const row = await subscribers.getByEmail('alice@example.test');
    if (!row) throw new Error('Missing synthetic subscriber.');
    const payload = "'); DROP TABLE subscribers; --";
    await Promise.all([
      subscribers.updateMetadata(row.id, {
        first: payload,
        status: 'complained',
        email: 'other@example.test',
      }),
      subscribers.updateMetadata(row.id, {
        second: [1, 2],
        consent: { source: 'other' },
      }),
    ]);
    const updated = await subscribers.getById(row.id);
    expect(updated?.data).toMatchObject({
      email: row.data.email,
      status: row.data.status,
      consent: row.data.consent,
      metadata: {
        nested: { tags: [1, true, null] },
        first: payload,
        second: [1, 2],
      },
    });
    expect(await subscribers.search({ emailPrefix: payload })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(await subscribers.search({ emailPrefix: '%' })).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('commits successful transactions and rolls back failures', async () => {
    await db.transaction(async (tx) => {
      await createSubscriberRepository(tx).create({
        email: 'commit@example.test',
        status: 'pending',
      });
    });
    expect(await subscribers.getByEmail('commit@example.test')).not.toBeNull();
    await expect(
      db.transaction(async (tx) => {
        await createSubscriberRepository(tx).create({
          email: 'rollback@example.test',
          status: 'pending',
        });
        throw new Error('abort transaction');
      }),
    ).rejects.toThrow('abort transaction');
    expect(await subscribers.getByEmail('rollback@example.test')).toBeNull();
    await expect(
      db.transaction(async (tx) => {
        await createSubscriberRepository(tx).create({
          email: 'aborted@example.test',
          status: 'pending',
        });
        // Catching a statement error does not recover an aborted PostgreSQL transaction.
        await expect(tx.query('SELECT 1 / 0')).rejects.toMatchObject({
          code: '22012',
        });
      }),
    ).rejects.toThrow('Database transaction did not commit.');
    expect(await subscribers.getByEmail('aborted@example.test')).toBeNull();
  });

  it('rejects duplicate deliveries and event mutations', async () => {
    const [campaign] = await db.query<{ id: string }>(
      'INSERT INTO campaigns (idempotency_key, data) VALUES ($1, $2) RETURNING id',
      ['synthetic-campaign', '{}'],
    );
    const subscriber = await subscribers.getByEmail('alice@example.test');
    if (!campaign || !subscriber) throw new Error('Missing synthetic records.');
    const insert =
      'INSERT INTO deliveries (campaign_id, subscriber_id) VALUES ($1, $2)';
    await db.query(insert, [campaign.id, subscriber.id]);
    await expect(
      db.query(insert, [campaign.id, subscriber.id]),
    ).rejects.toMatchObject({ code: '23505' });
    await db.query(
      'INSERT INTO subscription_events (subscriber_id, data) VALUES ($1, $2)',
      [subscriber.id, '{}'],
    );
    await db.query('INSERT INTO audit_events (data) VALUES ($1)', ['{}']);
    await expect(
      db.query("UPDATE subscription_events SET data = '{}'"),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(db.query('DELETE FROM audit_events')).rejects.toMatchObject({
      code: '55000',
    });
    await expect(db.query('TRUNCATE audit_events')).rejects.toMatchObject({
      code: '55000',
    });
  });

  it('supports atomic, expiring, single-use token consumption', async () => {
    const subscriber = await subscribers.getByEmail('alice@example.test');
    if (!subscriber) throw new Error('Missing synthetic subscriber.');
    const hash = 'ab'.repeat(32);
    await db.query(
      `INSERT INTO tokens (subscriber_id, token_hash, purpose, expires_at)
       VALUES ($1, decode($2, 'hex'), 'subscription_confirmation', now() + interval '1 minute')`,
      [subscriber.id, hash],
    );
    const consume = `UPDATE tokens SET consumed_at = statement_timestamp()
      WHERE token_hash = decode($1, 'hex') AND purpose = 'subscription_confirmation'
        AND consumed_at IS NULL AND expires_at > statement_timestamp() RETURNING id`;
    const attempts = await Promise.all([
      db.query(consume, [hash]),
      db.query(consume, [hash]),
    ]);
    expect(attempts.flat()).toHaveLength(1);
    const expired = 'cd'.repeat(32);
    await db.query(
      `INSERT INTO tokens (subscriber_id, token_hash, purpose, created_at, expires_at)
       VALUES ($1, decode($2, 'hex'), 'subscription_confirmation', now() - interval '2 minutes', now() - interval '1 minute')`,
      [subscriber.id, expired],
    );
    expect(await db.query(consume, [expired])).toEqual([]);
  });
});

describe('credential administration', () => {
  const credentials = createCredentialRepository(db);
  const future = (hours: number) =>
    new Date(Date.now() + hours * 3600000).toISOString();
  const context = () => ({ actorId: null, requestId: randomUUID() });
  const route = '/api/v1/credentials';
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  it('authenticates by hash, tracks use, and rejects expired and revoked credentials', async () => {
    const issued = await credentials.create(
      {
        name: 'Synthetic admin',
        scopes: ['credentials:manage'],
        expiresAt: future(2),
      },
      context(),
    );
    if (!issued) throw new Error('Expected synthetic credential.');
    const digest = createHash('sha256').update(issued.token).digest('hex');
    expect(
      await db.query(
        "SELECT encode(token_hash, 'hex') AS digest, data FROM credentials WHERE id = $1",
        [issued.credential.id],
      ),
    ).toEqual([{ digest, data: { name: 'Synthetic admin' } }]);
    expect(issued.credential.lastUsedAt).toBeNull();
    expect(await credentials.authenticate(digest)).toEqual({
      credentialId: issued.credential.id,
      scopes: ['credentials:manage'],
    });
    expect(
      (await credentials.list(context()))?.items.find(
        ({ id }) => id === issued.credential.id,
      )?.lastUsedAt,
    ).toBeInstanceOf(Date);
    const expired = generateToken();
    await db.query(
      `INSERT INTO credentials (token_hash, scopes, expires_at, created_at)
       VALUES (decode($1, 'hex'), ARRAY['credentials:manage'], now() - interval '1 hour', now() - interval '2 hours')`,
      [expired.digest],
    );
    const app = createApp({ NODE_ENV: 'test' }, undefined, credentials);
    expect(
      (await app.request(route, { headers: auth(issued.token) })).status,
    ).toBe(200);
    expect(await credentials.revoke(issued.credential.id, context())).toBe(
      true,
    );
    for (const token of [expired.token, issued.token, generateToken().token]) {
      const response = await app.request(route, { headers: auth(token) });
      expect(response.status).toBe(401);
      expect((await response.json()).error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('audits authenticated operations and denies scope and lifetime escalation', async () => {
    const issuer = await credentials.create(
      {
        name: 'Synthetic issuer',
        scopes: ['credentials:manage', 'campaigns:create'],
        expiresAt: future(2),
      },
      context(),
    );
    if (!issuer) throw new Error('Expected synthetic issuer.');
    const app = createApp({ NODE_ENV: 'test' }, undefined, credentials);
    const create = (scopes: string[], expiresAt: string) =>
      app.request(route, {
        method: 'POST',
        headers: { ...auth(issuer.token), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Synthetic editorial agent',
          scopes,
          expiresAt,
        }),
      });
    expect((await create(['campaigns:approve'], future(1))).status).toBe(403);
    expect((await create(['campaigns:create'], future(3))).status).toBe(403);
    const response = await create(['campaigns:create'], future(1));
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const child = await response.json();
    const revoked = await app.request(`${route}/${child.credential.id}`, {
      method: 'DELETE',
      headers: auth(issuer.token),
    });
    expect(revoked.status).toBe(204);
    const list = await app.request(route, { headers: auth(issuer.token) });
    expect(list.status).toBe(200);
    const digest = bearerDigest(`Bearer ${child.token}`);
    const listBody = await list.text();
    expect(listBody).not.toContain(child.token);
    expect(listBody).not.toContain(digest);
    const events = await db.query(
      `SELECT data, created_at FROM audit_events WHERE data->>'credentialId' = $1`,
      [issuer.credential.id],
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'credentials.create',
            outcome: 'allowed',
            resourceId: child.credential.id,
            requestId: response.headers.get('X-Request-Id'),
          }),
          created_at: expect.any(Date),
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'credentials.create',
            outcome: 'denied',
          }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'credentials.revoke',
            outcome: 'allowed',
          }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'credentials.list',
            outcome: 'allowed',
          }),
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain(child.token);
    expect(JSON.stringify(events)).not.toContain(digest);
  });

  it('denies revocation of a credential with scopes outside the caller permissions', async () => {
    const caller = await credentials.create(
      {
        name: 'Synthetic limited manager',
        scopes: ['credentials:manage'],
        expiresAt: future(2),
      },
      context(),
    );
    const target = await credentials.create(
      {
        name: 'Synthetic privileged target',
        scopes: ['credentials:manage', 'campaigns:approve'],
        expiresAt: future(1),
      },
      context(),
    );
    if (!caller || !target) throw new Error('Expected synthetic credentials.');
    const app = createApp({ NODE_ENV: 'test' }, undefined, credentials);
    const response = await app.request(`${route}/${target.credential.id}`, {
      method: 'DELETE',
      headers: auth(caller.token),
    });
    expect(response.status).toBe(404);
    expect(
      (await app.request(route, { headers: auth(target.token) })).status,
    ).toBe(200);
    expect(
      await db.query(
        `SELECT data FROM audit_events WHERE data->>'requestId' = $1`,
        [response.headers.get('X-Request-Id')],
      ),
    ).toEqual([
      {
        data: {
          action: 'credentials.revoke',
          outcome: 'denied',
          credentialId: caller.credential.id,
          requestId: response.headers.get('X-Request-Id'),
          resourceId: target.credential.id,
        },
      },
    ]);
  });

  it('rolls back rotation when an audit insert fails', async () => {
    const issued = await credentials.create(
      {
        name: 'Synthetic failed rotation',
        scopes: ['subscribers:stats'],
        expiresAt: future(1),
      },
      context(),
    );
    if (!issued) throw new Error('Expected synthetic credential.');
    const requestId = randomUUID();
    await db.query(
      `ALTER TABLE audit_events ADD CONSTRAINT reject_rotation_audit
       CHECK (data->>'requestId' <> '${requestId}' OR data->>'action' <> 'credentials.revoke')`,
    );
    try {
      await expect(
        credentials.rotate(issued.credential.id, future(2), requestId),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query(
        'ALTER TABLE audit_events DROP CONSTRAINT reject_rotation_audit',
      );
    }
    expect(
      await credentials.authenticate(
        createHash('sha256').update(issued.token).digest('hex'),
      ),
    ).toMatchObject({ credentialId: issued.credential.id });
    expect(
      await db.query(
        `SELECT id, revoked_at FROM credentials WHERE data->>'name' = $1`,
        ['Synthetic failed rotation'],
      ),
    ).toEqual([{ id: issued.credential.id, revoked_at: null }]);
    expect(
      await db.query(
        `SELECT data FROM audit_events WHERE data->>'requestId' = $1`,
        [requestId],
      ),
    ).toEqual([]);
  });

  it('permits only one concurrent rotation and revocation of a credential', async () => {
    const issued = await credentials.create(
      {
        name: 'Synthetic rotation',
        scopes: ['subscribers:stats'],
        expiresAt: future(1),
      },
      context(),
    );
    if (!issued) throw new Error('Expected synthetic credential.');
    const rotations = await Promise.all(
      Array.from({ length: 5 }, () =>
        credentials.rotate(issued.credential.id, future(2), randomUUID()),
      ),
    );
    const replacements = rotations.filter((item) => item !== null);
    expect(replacements).toHaveLength(1);
    const replacement = replacements[0];
    if (!replacement) throw new Error('Expected replacement.');
    expect(replacement.credential).toMatchObject({
      name: 'Synthetic rotation',
      scopes: ['subscribers:stats'],
    });
    expect(
      await credentials.authenticate(
        createHash('sha256').update(issued.token).digest('hex'),
      ),
    ).toBeNull();
    expect(
      await credentials.authenticate(
        createHash('sha256').update(replacement.token).digest('hex'),
      ),
    ).toMatchObject({ credentialId: replacement.credential.id });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        credentials.revoke(replacement.credential.id, context()),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('shares a durable fixed-window budget for authentication failure audit events', async () => {
    await db.query('DELETE FROM auth_failure_audit_window');
    const requestIds: string[] = Array.from({ length: 25 }, () => randomUUID());
    await Promise.all(
      requestIds.map((id) => credentials.auditAuthenticationFailure(id)),
    );
    const rows = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_events
       WHERE data->>'action' = 'authentication' AND data->>'requestId' IN
         (SELECT jsonb_array_elements_text($1::jsonb))
       GROUP BY date_trunc('minute', created_at)`,
      [JSON.stringify(requestIds)],
    );
    expect(
      rows.reduce((total, row) => total + row.count, 0),
    ).toBeGreaterThanOrEqual(20);
    expect(rows.every(({ count }) => count <= 20)).toBe(true);
  });
});

describe('subscriber lifecycle', () => {
  const base = '/api/v1';
  const admin = createCredentialRepository(db);
  const future = () => new Date(Date.now() + 3600000).toISOString();
  const context = () => ({ actorId: null, requestId: randomUUID() });
  const issue = async (
    scopes: ('subscribers:read' | 'subscribers:manage' | 'subscribers:stats')[],
  ) => {
    const issued = await admin.create(
      { name: 'Synthetic subscriber operator', scopes, expiresAt: future() },
      context(),
    );
    if (!issued) throw new Error('Unable to create synthetic credential.');
    return { Authorization: `Bearer ${issued.token}` };
  };

  function fixture(
    limit = '100',
    options: {
      delivery?: EmailProvider;
      version?: string;
      actionLimit?: string;
      database?: SqlExecutor;
      keyring?: string;
      activeKey?: string;
    } = {},
  ) {
    const provider = createMemoryEmailProvider();
    const background: Promise<void>[] = [];
    const drain = () => Promise.all(background.splice(0));
    const app = createApp(
      readConfig({
        NODE_ENV: 'test',
        SUBSCRIPTION_PUBLIC_BASE_URL: 'https://api.example.test',
        SUPPRESSION_HMAC_KEYS: options.keyring ?? syntheticKeyring,
        SUPPRESSION_HMAC_ACTIVE_KEY: options.activeKey ?? 'test-key',
        SUBSCRIPTION_SENDER: 'news@example.test',
        SUBSCRIPTION_ORGANISATION: 'Synthetic News',
        SUBSCRIPTION_REQUESTS_PER_HOUR: limit,
        SUBSCRIPTION_CONSENT_VERSION: options.version,
        SUBSCRIPTION_ACTIONS_PER_MINUTE: options.actionLimit,
      }),
      undefined,
      admin,
      {
        db: options.database ?? db,
        provider: options.delivery ?? provider,
        waitUntil: (work) => background.push(work),
      },
    );
    const json = (
      method: string,
      path: string,
      value: unknown,
      headers: Record<string, string> = {},
    ) =>
      app.request(`${base}${path}`, {
        method,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      });
    const form = (path: string, body: Record<string, string>) =>
      app.request(`${base}${path}`, {
        method: 'POST',
        body: new URLSearchParams(body),
      });
    const submit = (email: string) =>
      json('POST', '/subscribe', { email, consent: true, source: 'synthetic' });
    const requested = async (email: string) => {
      const response = await submit(email);
      await drain();
      return response;
    };
    const links = () => {
      const sent = provider.messages.at(-1);
      if (!sent) throw new Error('Missing synthetic confirmation message.');
      const urls = sent.text
        .match(/https:\/\/[^\s]+/g)
        ?.map((url) => new URL(url));
      const confirm = urls?.[0]?.searchParams.get('token');
      const unsubscribe = urls?.[1]?.searchParams.get('token');
      if (!confirm || !unsubscribe)
        throw new Error('Missing synthetic subscription links.');
      return { confirm, unsubscribe };
    };
    return { app, provider, form, json, links, requested, submit, drain };
  }

  it('accepts HTML signup and responds identically for new and duplicate email requests', async () => {
    const x = fixture();
    const email = 'life-new@example.test';
    const first = await x.requested(email);
    const duplicate = await x.requested(email.toUpperCase());
    expect(first.status).toBe(202);
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toEqual(await first.json());
    expect(x.provider.messages).toHaveLength(1);
    expect((await subscribers.getByEmail(email))?.data.status).toBe('pending');
    const form = await x.form('/subscribe', {
      email: 'life-form@example.test',
      consent: 'on',
      source: '',
    });
    await x.drain();
    expect(form.status).toBe(202);
    expect(form.headers.get('Content-Type')).toContain('text/html');
    expect(x.provider.messages).toHaveLength(2);
    expect(
      (await x.json('POST', '/subscribe', { email, consent: false })).status,
    ).toBe(400);
    expect(
      (await x.json('POST', '/subscribe', { email: 'invalid', consent: true }))
        .status,
    ).toBe(400);
  });

  it('uses hashes, ignores GET scanners, and confirms exactly once under concurrency', async () => {
    const x = fixture();
    const email = 'life-confirm@example.test';
    await x.requested(email);
    const links = x.links();
    const scan = await x.app.request(`${base}/confirm?token=${links.confirm}`);
    expect(scan.status).toBe(200);
    const row = await subscribers.getByEmail(email);
    expect(row?.data.status).toBe('pending');
    const tokens = await db.query(
      `SELECT encode(token_hash, 'hex') AS hash FROM tokens WHERE subscriber_id = $1`,
      [row?.id ?? null],
    );
    expect(tokens).toContainEqual({
      hash: createHash('sha256').update(links.confirm).digest('hex'),
    });
    expect(JSON.stringify(tokens)).not.toContain(links.confirm);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        x.form('/confirm', { token: links.confirm }),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([
      200, 400, 400, 400, 400, 400,
    ]);
    expect((await subscribers.getByEmail(email))?.data).toMatchObject({
      status: 'subscribed',
      consent: {
        confirmedAt: expect.any(String),
        requestedAt: expect.any(String),
      },
    });
    const events = await subscribers.history(row?.id ?? '');
    expect(events.items.map(({ action }) => action)).toEqual([
      'confirmed',
      'requested',
    ]);
    expect((await x.requested(email)).status).toBe(202);
    expect(x.provider.messages).toHaveLength(1);
  });

  it('rejects expired and stale confirmation tokens, and requires a fresh opt-in after unsubscribe', async () => {
    const x = fixture();
    const email = 'life-resubscribe@example.test';
    await x.requested(email);
    const old = x.links();
    const subscriber = await subscribers.getByEmail(email);
    expect(subscriber).not.toBeNull();
    await db.query(
      `UPDATE tokens SET expires_at = now() - interval '1 hour',
      created_at = now() - interval '2 hours' WHERE subscriber_id = $1 AND purpose = 'subscription_confirmation'`,
      [subscriber?.id ?? null],
    );
    expect((await x.form('/confirm', { token: old.confirm })).status).toBe(400);
    expect(
      (await x.app.request(`${base}/unsubscribe?token=${old.unsubscribe}`))
        .status,
    ).toBe(200);
    expect((await subscribers.getByEmail(email))?.data.status).toBe('pending');

    const path = `/unsubscribe/one-click?token=${old.unsubscribe}`;
    expect((await x.form(path, { 'List-Unsubscribe': 'wrong' })).status).toBe(
      400,
    );
    const multipart = new FormData();
    multipart.set('List-Unsubscribe', 'One-Click');
    expect(
      (
        await x.app.request(`${base}${path}`, {
          method: 'POST',
          body: multipart,
        })
      ).status,
    ).toBe(200);
    expect(
      (await x.form(path, { 'List-Unsubscribe': 'One-Click' })).status,
    ).toBe(200);
    expect((await subscribers.getByEmail(email))?.data.status).toBe(
      'unsubscribed',
    );
    expect(
      (await subscribers.history(subscriber?.id ?? '')).items.filter(
        ({ action }) => action === 'unsubscribed',
      ),
    ).toHaveLength(1);
    expect((await x.requested(email)).status).toBe(202);
    expect(x.provider.messages).toHaveLength(1);

    await db.query(
      `UPDATE subscribers SET confirmation_requested_at = now() - interval '1 hour' WHERE id = $1`,
      [subscriber?.id ?? null],
    );
    await x.requested(email);
    const fresh = x.links();
    expect(fresh.confirm).not.toBe(old.confirm);
    expect(
      (await x.json('POST', '/confirm', { token: old.confirm })).status,
    ).toBe(400);
    expect(
      (await x.json('POST', '/confirm', { token: fresh.confirm })).status,
    ).toBe(200);
    expect(
      (await x.form('/unsubscribe', { token: fresh.unsubscribe })).status,
    ).toBe(200);
    expect((await subscribers.getByEmail(email))?.data.status).toBe(
      'unsubscribed',
    );
  });

  it('invalidates a still-live confirmation on withdrawal and preserves suppression', async () => {
    const x = fixture();
    const email = 'life-suppressed@example.test';
    await x.requested(email);
    const links = x.links();
    const row = await subscribers.getByEmail(email);
    await db.query(
      `UPDATE subscribers SET data = jsonb_set(data, '{status}', '"complained"') WHERE id = $1`,
      [row?.id ?? null],
    );
    const confirm = await x.form('/confirm', { token: links.confirm });
    expect(confirm.status).toBe(400);
    expect(
      (await x.form('/unsubscribe', { token: links.unsubscribe })).status,
    ).toBe(200);
    expect((await x.requested(email)).status).toBe(202);
    expect(x.provider.messages).toHaveLength(1);
    expect((await subscribers.getByEmail(email))?.data.status).toBe(
      'complained',
    );

    const pending = 'life-stale@example.test';
    await x.requested(pending);
    const live = x.links();
    expect(
      (await x.form('/unsubscribe', { token: live.unsubscribe })).status,
    ).toBe(200);
    expect((await x.form('/confirm', { token: live.confirm })).status).toBe(
      400,
    );
    expect((await subscribers.getByEmail(pending))?.data.status).toBe(
      'unsubscribed',
    );
    await subscribers.create({
      email: 'life-bounced@example.test',
      status: 'bounced',
    });
    expect((await x.requested('life-bounced@example.test')).status).toBe(202);
    expect(x.provider.messages).toHaveLength(2);
  });

  it('leaves a concurrent confirmation and withdrawal unsubscribed', async () => {
    const x = fixture();
    const email = 'life-withdrawal-race@example.test';
    await x.requested(email);
    const links = x.links();
    const [confirmation, withdrawal] = await Promise.all([
      x.form('/confirm', { token: links.confirm }),
      x.form('/unsubscribe', { token: links.unsubscribe }),
    ]);
    expect([200, 400]).toContain(confirmation.status);
    expect(withdrawal.status).toBe(200);
    expect((await subscribers.getByEmail(email))?.data.status).toBe(
      'unsubscribed',
    );
    expect((await x.form('/confirm', { token: links.confirm })).status).toBe(
      400,
    );
  });

  it('reserves withdrawal space after repeated metadata patches', async () => {
    const x = fixture();
    const manage = await issue(['subscribers:manage']);
    for (const channel of ['public', 'admin'] as const) {
      const email = `life-full-${channel}@example.test`;
      await x.requested(email);
      const links = x.links();
      expect((await x.form('/confirm', { token: links.confirm })).status).toBe(
        200,
      );
      const row = await subscribers.getByEmail(email);
      expect(row).not.toBeNull();
      const path = `/subscribers/${row!.id}/metadata`;
      for (let i = 0; i < 8; i++) {
        expect(
          (
            await x.json(
              'PATCH',
              path,
              { metadata: { [`part${i}`]: 'x'.repeat(8000) } },
              manage,
            )
          ).status,
        ).toBe(204);
      }
      const [size] = await db.query<{ size: number }>(
        `WITH candidate AS (
           SELECT jsonb_set(data, '{metadata}', data->'metadata' || '{"last": ""}'::jsonb) AS data
           FROM subscribers WHERE id = $1
         )
         SELECT GREATEST(
           octet_length(jsonb_set(jsonb_set(data, '{status}', '"pending"'),
             '{consent}', (data->'consent') - 'withdrawnAt')::text),
           octet_length((data || jsonb_build_object('status', 'pending',
             'confirmationTokenId', '00000000-0000-0000-0000-000000000000',
             'consent', jsonb_build_object('requestedAt', repeat('x', 40),
               'source', repeat('x', 80), 'version', repeat('x', 48))))::text)
         ) AS size FROM candidate`,
        [row!.id],
      );
      expect(size).toBeDefined();
      const last = 'x'.repeat(65851 - size!.size);
      expect(
        (await x.json('PATCH', path, { metadata: { last } }, manage)).status,
      ).toBe(204);
      expect(
        (await x.json('PATCH', path, { metadata: { extra: 'x' } }, manage))
          .status,
      ).toBe(400);
      const before = await subscribers.getById(row!.id);
      const response =
        channel === 'public'
          ? await x.form('/unsubscribe/one-click?token=' + links.unsubscribe, {
              'List-Unsubscribe': 'One-Click',
            })
          : await x.app.request(`${base}/subscribers/${row!.id}/unsubscribe`, {
              method: 'POST',
              headers: manage,
            });
      expect(response.status).toBe(channel === 'public' ? 200 : 204);
      const after = await subscribers.getById(row!.id);
      expect(after?.data.status).toBe('unsubscribed');
      expect(after?.data.metadata).toEqual(before?.data.metadata);
      expect(after?.data.consent?.withdrawnAt).toEqual(expect.any(String));
      expect((await subscribers.history(row!.id)).items[0]).toMatchObject({
        action: 'unsubscribed',
        channel,
      });
    }
  });

  it('preserves manual and one-click withdrawal after unrelated misses exhaust the budget', async () => {
    await db.query(
      "DELETE FROM subscription_request_budgets WHERE action = 'unsubscribe'",
    );
    const x = fixture('100', { actionLimit: '1' });
    const manual = 'hardening-manual@example.test';
    const oneClick = 'hardening-one-click@example.test';
    await x.requested(manual);
    const first = x.links();
    await x.requested(oneClick);
    const second = x.links();

    // A synthetic, well-formed capability unrelated to either subscriber.
    const miss = `hns_${'A'.repeat(43)}`;
    expect((await x.form('/unsubscribe', { token: miss })).status).toBe(200);
    expect(
      (
        await x.form('/unsubscribe/one-click?token=' + miss, {
          'List-Unsubscribe': 'One-Click',
        })
      ).status,
    ).toBe(429);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        (await x.form('/unsubscribe', { token: first.unsubscribe })).status,
      ).toBe(200);
      expect(
        (
          await x.form('/unsubscribe/one-click?token=' + second.unsubscribe, {
            'List-Unsubscribe': 'One-Click',
          })
        ).status,
      ).toBe(200);
    }
    const confirm = fixture();
    for (const [email, token] of [
      [manual, first.confirm],
      [oneClick, second.confirm],
    ] as const) {
      expect((await confirm.form('/confirm', { token })).status).toBe(400);
      const row = await subscribers.getByEmail(email);
      expect(row?.data.status).toBe('unsubscribed');
      expect(
        (await subscribers.history(row?.id ?? '')).items.map(
          ({ action }) => action,
        ),
      ).toEqual(['unsubscribed', 'requested']);
    }
  });

  async function ageCooldown(email: string) {
    await db.query(
      `UPDATE subscribers SET confirmation_requested_at = now() - interval '1 hour'
      WHERE data->>'email' = $1`,
      [email],
    );
  }

  it('retries a full metadata-patched pending document after a consent version change', async () => {
    let calls = 0;
    const first = fixture('100', {
      version: 'v1',
      delivery: {
        async send() {
          calls++;
          return { status: 'definitive_failure' };
        },
      },
    });
    const retry = fixture('100', { version: 'v'.repeat(48) });
    const email = 'hardening-full-retry@example.test';
    expect((await first.requested(email)).status).toBe(202);
    const row = await subscribers.getByEmail(email);
    const manage = await issue(['subscribers:manage']);
    const path = `/subscribers/${row!.id}/metadata`;
    for (let i = 0; i < 8; i++) {
      expect(
        (
          await first.json(
            'PATCH',
            path,
            { metadata: { [`part${i}`]: 'x'.repeat(8000) } },
            manage,
          )
        ).status,
      ).toBe(204);
    }
    const [size] = await db.query<{ size: number }>(
      `WITH candidate AS (
         SELECT jsonb_set(data, '{metadata}', data->'metadata' || '{"last": ""}'::jsonb) AS data
         FROM subscribers WHERE id = $1
       )
       SELECT GREATEST(
         octet_length(jsonb_set(jsonb_set(data, '{status}', '"pending"'),
           '{consent}', (data->'consent') - 'withdrawnAt')::text),
         octet_length((data || jsonb_build_object('status', 'pending',
           'confirmationTokenId', '00000000-0000-0000-0000-000000000000',
           'consent', jsonb_build_object('requestedAt', repeat('x', 40),
             'source', repeat('x', 80), 'version', repeat('x', 48))))::text)
       ) AS size FROM candidate`,
      [row!.id],
    );
    expect(
      (
        await first.json(
          'PATCH',
          path,
          { metadata: { last: 'x'.repeat(65851 - size!.size) } },
          manage,
        )
      ).status,
    ).toBe(204);
    expect(
      (await first.json('PATCH', path, { metadata: { extra: 'x' } }, manage))
        .status,
    ).toBe(400);
    const before = await subscribers.getById(row!.id);
    await ageCooldown(email);
    expect((await retry.requested(email)).status).toBe(202);
    expect(calls).toBe(1);
    expect(retry.provider.messages).toHaveLength(1);
    const after = await subscribers.getById(row!.id);
    expect(after?.data.metadata).toEqual(before?.data.metadata);
    expect(after?.data.consent?.version).toBe('v'.repeat(48));
    expect((await subscribers.history(row!.id)).items[0]).toMatchObject({
      action: 'requested',
      consent_version: 'v'.repeat(48),
    });
    expect(
      (await retry.form('/confirm', { token: retry.links().confirm })).status,
    ).toBe(200);
  });

  it('recovers definitive failures on demand after cooldown with single-winner, bounded retries', async () => {
    let calls = 0;
    const x = fixture('100', {
      delivery: {
        async send() {
          calls++;
          return { status: 'definitive_failure' };
        },
      },
    });
    const email = 'hardening-definitive@example.test';
    const initial = await x.requested(email);
    expect(initial.status).toBe(202);
    const duplicate = await x.requested(email);
    expect(await duplicate.json()).toEqual(await initial.json());
    expect(calls).toBe(1);

    for (let attempts = 2; attempts <= 3; attempts++) {
      await ageCooldown(email);
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => x.requested(email)),
      );
      expect(responses.every(({ status }) => status === 202)).toBe(true);
      expect(calls).toBe(attempts);
    }
    await ageCooldown(email);
    expect((await x.requested(email)).status).toBe(202);
    expect(calls).toBe(3);
    const row = await subscribers.getByEmail(email);
    const attempts = await db.query(
      `SELECT data FROM tokens WHERE subscriber_id = $1
      AND purpose = 'subscription_confirmation'`,
      [row?.id ?? null],
    );
    expect(attempts).toEqual(
      Array.from({ length: 3 }, () => ({
        data: { delivery: 'definitive_failure' },
      })),
    );
  });

  it('holds ambiguous, accepted and in-flight attempts until their links expire', async () => {
    let calls = 0;
    let finish: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const x = fixture('100', {
      delivery: {
        async send() {
          calls++;
          if (calls === 1) {
            entered?.();
            await hold;
            throw new Error('Synthetic uncertain provider error');
          }
          return { status: 'accepted', messageId: 'synthetic-accepted' };
        },
      },
    });
    const email = 'hardening-ambiguous@example.test';
    const response = await x.submit(email);
    const completion = x.drain();
    // The HTTP response arrived even while the provider has not resolved.
    expect(response.status).toBe(202);
    await started;
    try {
      await ageCooldown(email);
      const whileHeld = await x.requested(email);
      expect(whileHeld.status).toBe(202);
      expect(await whileHeld.json()).toEqual(await response.clone().json());
      expect(calls).toBe(1);
    } finally {
      finish?.();
      await completion;
    }
    const duplicate = await x.requested(email);
    expect(response.status).toBe(202);
    expect(await duplicate.json()).toEqual(await response.json());
    expect(calls).toBe(1);
    const row = await subscribers.getByEmail(email);
    const select = `SELECT data FROM tokens WHERE subscriber_id = $1 AND purpose = 'subscription_confirmation'`;
    expect(await db.query(select, [row?.id ?? null])).toEqual([
      { data: { delivery: 'ambiguous' } },
    ]);
    await db.query(
      `UPDATE subscribers SET confirmation_delivery_expires_at = now() - interval '1 second'
      WHERE id = $1`,
      [row?.id ?? null],
    );
    expect((await x.requested(email)).status).toBe(202);
    expect(calls).toBe(2);
    expect(await db.query(select, [row?.id ?? null])).toContainEqual({
      data: { delivery: 'accepted' },
    });
    await ageCooldown(email);
    expect((await x.requested(email)).status).toBe(202);
    expect(calls).toBe(2);
  });

  it('holds a reserved attempt when finalising after the response fails', async () => {
    let sends = 0;
    const x = fixture('100', {
      database: {
        query(text, parameters) {
          if (text.includes('SET confirmation_delivery_state = $3')) {
            throw new Error(
              'Synthetic loss of the database connection after provider acceptance',
            );
          }
          return db.query(text, parameters);
        },
      },
      delivery: {
        async send() {
          sends++;
          return {
            status: 'accepted',
            messageId: 'synthetic-accepted-before-interruption',
          };
        },
      },
    });
    const email = 'async-interrupted@example.test';
    expect((await x.submit(email)).status).toBe(202);
    await x.drain();
    const row = await subscribers.getByEmail(email);
    expect(
      await db.query(
        `SELECT confirmation_delivery_state FROM subscribers WHERE id = $1`,
        [row?.id ?? null],
      ),
    ).toEqual([{ confirmation_delivery_state: 'sending' }]);
    expect(
      await db.query(
        `SELECT data FROM tokens WHERE subscriber_id = $1 AND purpose = 'subscription_confirmation'`,
        [row?.id ?? null],
      ),
    ).toEqual([{ data: { delivery: 'sending' } }]);
    await ageCooldown(email);
    expect((await x.requested(email)).status).toBe(202);
    expect(sends).toBe(1);
  });

  it('keeps server-selected consent versions through redeploy, withdrawal and resubscription', async () => {
    const v1 = fixture('100', { version: 'notice-1' });
    const v2 = fixture('100', { version: 'notice-2' });
    const email = 'hardening-consent@example.test';
    expect(
      (
        await v1.json('POST', '/subscribe', {
          email,
          consent: true,
          consentVersion: 'client-override',
        })
      ).status,
    ).toBe(400);
    expect((await v1.requested(email)).status).toBe(202);
    const original = v1.links();
    expect((await subscribers.getByEmail(email))?.data.consent?.version).toBe(
      'notice-1',
    );
    expect(
      (await v2.form('/confirm', { token: original.confirm })).status,
    ).toBe(200);
    expect((await subscribers.getByEmail(email))?.data.consent?.version).toBe(
      'notice-1',
    );
    expect(
      (await v2.form('/unsubscribe', { token: original.unsubscribe })).status,
    ).toBe(200);
    await ageCooldown(email);
    expect((await v2.requested(email)).status).toBe(202);
    expect(
      (await v2.form('/confirm', { token: v2.links().confirm })).status,
    ).toBe(200);
    const row = await subscribers.getByEmail(email);
    expect(row?.data.consent?.version).toBe('notice-2');
    const history = await subscribers.history(row?.id ?? '');
    expect(
      history.items.map(({ action, consent_version }) => [
        action,
        consent_version,
      ]),
    ).toEqual([
      ['confirmed', 'notice-2'],
      ['requested', 'notice-2'],
      ['unsubscribed', 'notice-1'],
      ['confirmed', 'notice-1'],
      ['requested', 'notice-1'],
    ]);
  });

  it('shares the request budget across instances and serialises the per-email cooldown', async () => {
    await db.query('DELETE FROM subscription_request_budgets');
    const a = fixture('3');
    const b = fixture('3');
    const email = 'life-budget@example.test';
    const responses = await Promise.all([
      a.requested(email),
      b.requested(email),
      a.requested(email),
      b.requested(email),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([
      202, 202, 202, 429,
    ]);
    expect(
      responses
        .find(({ status }) => status === 429)
        ?.headers.get('Retry-After'),
    ).toBe('3600');
    expect(a.provider.messages.length + b.provider.messages.length).toBe(1);
    expect((await subscribers.getByEmail(email))?.data.status).toBe('pending');
  });

  it('enforces admin scopes, isolates metadata updates, and creates audit and consent history', async () => {
    const x = fixture();
    const row = await subscribers.create({
      email: 'life-admin@example.test',
      status: 'subscribed',
      consent: { confirmedAt: '2026-01-01T00:00:00Z' },
      metadata: { existing: true },
    });
    const read = await issue(['subscribers:read']);
    const manage = await issue(['subscribers:manage']);
    const stats = await issue(['subscribers:stats']);
    const detail = `${base}/subscribers/${row.id}`;
    expect((await x.app.request(`${base}/subscribers`)).status).toBe(401);
    expect((await x.app.request(detail, { headers: stats })).status).toBe(403);
    expect(
      (await x.app.request(`${base}/subscribers/stats`, { headers: read }))
        .status,
    ).toBe(403);
    expect(
      (await x.app.request(`${base}/subscribers/stats`, { headers: stats }))
        .status,
    ).toBe(200);
    const listing = await x.app.request(
      `${base}/subscribers?emailPrefix=life-admin&status=subscribed&limit=1`,
      { headers: read },
    );
    expect(listing.status).toBe(200);
    expect((await listing.json()).items).toEqual([
      expect.objectContaining({ id: row.id, email: row.data.email }),
    ]);
    const patch = `/subscribers/${row.id}/metadata`;
    expect(
      (await x.json('PATCH', patch, { metadata: { safe: true } }, read)).status,
    ).toBe(403);
    expect(
      (
        await x.json(
          'PATCH',
          patch,
          { metadata: {}, status: 'pending' },
          manage,
        )
      ).status,
    ).toBe(400);
    const changes = await Promise.all([
      x.json(
        'PATCH',
        patch,
        { metadata: { first: { arbitrary: [1, null] } } },
        manage,
      ),
      x.json(
        'PATCH',
        patch,
        { metadata: { email: 'nested@example.test', status: 'pending' } },
        manage,
      ),
    ]);
    expect(changes.map(({ status }) => status)).toEqual([204, 204]);
    const updated = await subscribers.getById(row.id);
    expect(updated?.data).toMatchObject({
      email: row.data.email,
      status: 'subscribed',
      consent: row.data.consent,
      metadata: {
        existing: true,
        first: { arbitrary: [1, null] },
        status: 'pending',
      },
    });
    expect(
      (
        await x.app.request(`${detail}/unsubscribe`, {
          method: 'POST',
          headers: manage,
        })
      ).status,
    ).toBe(204);
    const history = await x.app.request(`${detail}/history`, { headers: read });
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({
      consent: {
        withdrawnAt: expect.any(String),
        confirmedAt: '2026-01-01T00:00:00Z',
      },
      items: [
        expect.objectContaining({ action: 'unsubscribed', channel: 'admin' }),
      ],
    });
    const events = await db.query(
      `SELECT data FROM audit_events WHERE data->>'resourceId' = $1`,
      [row.id],
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({ action: 'subscribers.unsubscribe' }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'subscribers.updateMetadata',
          }),
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain(row.data.email);
  });
  it('pseudonymises only eligible pending records in bounded batches while a live confirmation completes', async () => {
    const x = fixture();
    const old = await Promise.all(
      ['one', 'two'].map((name) =>
        subscribers.create({
          email: `erasure-old-${name}@example.test`,
          status: 'pending',
          consent: {
            requestedAt: '2026-01-01T00:00:00Z',
            extra: 'remove-private-consent',
          },
          metadata: { note: 'remove-private-metadata' },
          preferences: { tag: 'remove-private-preference' },
        }),
      ),
    );
    for (const row of old) {
      await db.query(
        "UPDATE subscribers SET created_at = now() - interval '31 days' WHERE id = $1",
        [row.id],
      );
    }
    const recent = await subscribers.create({
      email: 'erasure-recent@example.test',
      status: 'pending',
    });
    await db.query(
      "UPDATE subscribers SET created_at = now() - interval '29 days' WHERE id = $1",
      [recent.id],
    );
    await x.requested('erasure-live@example.test');
    const live = await subscribers.getByEmail('erasure-live@example.test');
    await db.query(
      `UPDATE subscribers SET created_at = now() - interval '40 days',
      confirmation_requested_at = now() - interval '40 days',
      confirmation_delivery_expires_at = now() - interval '1 day' WHERE id = $1`,
      [live?.id ?? null],
    );

    const firstRequest = randomUUID();
    const [first, confirmed] = await Promise.all([
      eraseAbandonedPending(db, 1, firstRequest),
      x.form('/confirm', { token: x.links().confirm }),
    ]);
    expect(first).toEqual({ erased: 1 });
    expect(confirmed.status).toBe(200);
    expect(await eraseAbandonedPending(db, 1, randomUUID())).toEqual({
      erased: 1,
    });
    expect(await eraseAbandonedPending(db, 1, randomUUID())).toEqual({
      erased: 0,
    });
    expect((await subscribers.getById(recent.id))?.data.status).toBe('pending');
    expect(
      (await subscribers.getByEmail('erasure-live@example.test'))?.data.status,
    ).toBe('subscribed');

    for (const row of old) {
      expect(await subscribers.getByEmail(row.data.email)).toBeNull();
      const [record] = await db.query(
        'SELECT data, erased_at FROM subscribers WHERE id = $1',
        [row.id],
      );
      expect(record).toEqual({
        data: {
          status: 'erased',
          consent: { requestedAt: '2026-01-01T00:00:00Z' },
        },
        erased_at: expect.any(Date),
      });
      expect(
        (await subscribers.history(row.id)).items.map(({ action }) => action),
      ).toEqual(['erased']);
      expect(
        await subscribers.updateMetadata(row.id, { override: true }),
      ).toBeNull();
    }
    expect(
      await db.query(
        "SELECT data FROM audit_events WHERE data->>'requestId' = $1",
        [firstRequest],
      ),
    ).toEqual([
      {
        data: {
          action: 'maintenance.erasePending',
          outcome: 'allowed',
          credentialId: null,
          requestId: firstRequest,
          resourceId: null,
          erased: 1,
        },
      },
    ]);
  });

  it('erases a confirmed record via the operator operation and permanently excludes its ID', async () => {
    const x = fixture();
    const email = 'erasure-confirmed@example.test';
    await x.requested(email);
    const links = x.links();
    expect((await x.form('/confirm', { token: links.confirm })).status).toBe(
      200,
    );
    const row = await subscribers.getByEmail(email);
    if (!row) throw new Error('Missing synthetic subscriber.');
    const path = `${base}/subscribers/${row.id}/erase`;
    expect((await x.app.request(path, { method: 'POST' })).status).toBe(401);
    expect(
      (
        await x.app.request(path, {
          method: 'POST',
          headers: await issue(['subscribers:manage']),
        })
      ).status,
    ).toBe(404);
    const confirmedAt = '2026-01-01T00:00:00.123456789Z';
    await db.query(
      `UPDATE subscribers SET data = jsonb_set(data, '{consent,confirmedAt}', to_jsonb($2::text))
       WHERE id = $1`,
      [row.id, confirmedAt],
    );
    const requestId = randomUUID();
    expect(await eraseSubscriber(db, row.id, requestId)).toEqual({ erased: 1 });
    expect(await eraseSubscriber(db, row.id, randomUUID())).toEqual({
      erased: 0,
    });
    expect(await subscribers.getById(row.id)).toBeNull();
    expect(await subscribers.getByEmail(email)).toBeNull();
    expect(
      await db.query('SELECT id FROM tokens WHERE subscriber_id = $1', [
        row.id,
      ]),
    ).toEqual([]);
    const [stored] = await db.query(
      'SELECT data FROM subscribers WHERE id = $1',
      [row.id],
    );
    expect(stored).toEqual({
      data: {
        status: 'erased',
        consent: {
          requestedAt: row.data.consent?.requestedAt,
          confirmedAt,
          version: 'v1',
        },
      },
    });
    await expect(
      db.query(
        'UPDATE subscribers SET erased_at = NULL, data = $2::jsonb WHERE id = $1',
        [row.id, JSON.stringify(row.data)],
      ),
    ).rejects.toMatchObject({ code: '55000' });
    expect(
      (await subscribers.eligibleRecipients({ limit: 100 })).items.map(
        ({ id }) => id,
      ),
    ).not.toContain(row.id);
    expect(
      (await subscribers.history(row.id)).items.map(({ action }) => action),
    ).toEqual(['erased', 'confirmed', 'requested']);
    expect(
      await db.query(
        "SELECT data FROM audit_events WHERE data->>'requestId' = $1",
        [requestId],
      ),
    ).toEqual([
      {
        data: {
          action: 'maintenance.eraseSubscriber',
          outcome: 'allowed',
          credentialId: null,
          requestId,
          resourceId: row.id,
        },
      },
    ]);
    expect((await x.requested(email)).status).toBe(202);
    expect((await subscribers.getByEmail(email))?.id).not.toBe(row.id);
  });

  it('keeps erased bounces and complaints suppressed across concurrent signup and key rotation', async () => {
    const x = fixture();
    const cases = await Promise.all(
      (['bounced', 'complained'] as const).map((status) =>
        subscribers.create({ email: `erasure-${status}@example.test`, status }),
      ),
    );
    for (const row of cases) {
      await expect(eraseSubscriber(db, row.id, randomUUID())).rejects.toThrow(
        'Suppression keys are unavailable',
      );
      expect((await subscribers.getById(row.id))?.data.status).toBe(
        row.data.status,
      );
      const [erasure, retry] = await Promise.all([
        eraseSubscriber(db, row.id, randomUUID(), syntheticKeys),
        x.requested(row.data.email),
      ]);
      expect(erasure).toEqual({ erased: 1 });
      expect(retry.status).toBe(202);
      expect(await subscribers.getByEmail(row.data.email)).toBeNull();
    }
    const fingerprints = await db.query(
      "SELECT key_id, encode(fingerprint, 'hex') AS digest FROM suppression_fingerprints",
    );
    expect(fingerprints).toHaveLength(2);
    expect(x.provider.messages).toHaveLength(0);
    for (const row of cases) {
      expect(fingerprints).toContainEqual({
        key_id: 'test-key',
        digest: syntheticKeys?.proofs(row.data.email)['test-key']?.fingerprint,
      });
      expect(JSON.stringify(fingerprints)).not.toContain(row.data.email);
    }

    const rotated = fixture('100', {
      keyring: JSON.stringify({
        'test-key': 'ab'.repeat(32),
        'next-key': 'cd'.repeat(32),
      }),
      activeKey: 'next-key',
    });
    const missingOld = fixture('100', {
      keyring: JSON.stringify({ 'next-key': 'cd'.repeat(32) }),
      activeKey: 'next-key',
    });
    const wrongOld = fixture('100', {
      keyring: JSON.stringify({ 'test-key': 'ef'.repeat(32) }),
    });
    for (const row of cases) {
      expect(
        (await rotated.requested(row.data.email.toUpperCase())).status,
      ).toBe(202);
      expect((await missingOld.requested(row.data.email)).status).toBe(202);
      expect((await wrongOld.requested(row.data.email)).status).toBe(202);
      expect(await subscribers.getByEmail(row.data.email)).toBeNull();
    }
    expect(rotated.provider.messages).toHaveLength(0);
    expect(missingOld.provider.messages).toHaveLength(0);
    expect(wrongOld.provider.messages).toHaveLength(0);
    await rotated.requested('erasure-unsuppressed@example.test');
    expect(rotated.provider.messages).toHaveLength(1);
  });

  it('bounds cleanup, respects grace, and preserves live tokens and subscriber history', async () => {
    const x = fixture();
    const abandoned = 'retention-fresh-signup@example.test';
    await x.requested(abandoned);
    const stale = x.links();
    const pending = await subscribers.getByEmail(abandoned);
    await db.query(
      `UPDATE tokens SET created_at = now() - interval '12 days',
      expires_at = now() - interval '10 days'
      WHERE subscriber_id = $1 AND purpose = 'subscription_confirmation'`,
      [pending?.id ?? null],
    );
    await db.query(
      `UPDATE subscribers SET confirmation_requested_at = now() - interval '11 days',
      confirmation_delivery_expires_at = now() - interval '10 days' WHERE id = $1`,
      [pending?.id ?? null],
    );
    const suppressed = await subscribers.create({
      email: 'retention-suppressed@example.test',
      status: 'complained',
    });
    const expired = generateToken();
    const recent = generateToken();
    await db.query(
      `INSERT INTO tokens (subscriber_id, token_hash, purpose, created_at, expires_at)
      SELECT $1, decode(digest, 'hex'), 'unsubscribe', now() - interval '20 days', now() - age
      FROM (VALUES ($2::text, interval '15 days'), ($3::text, interval '2 days')) AS fixture(digest, age)`,
      [suppressed.id, expired.digest, recent.digest],
    );
    const active = 'retention-live@example.test';
    await x.requested(active);
    const live = x.links();
    const [first, confirmation] = await Promise.all([
      cleanExpiredTokens(db, 7, 1, randomUUID()),
      x.form('/confirm', { token: live.confirm }),
    ]);
    expect(first.deleted).toBe(1);
    expect(confirmation.status).toBe(200);
    expect(await cleanExpiredTokens(db, 7, 1, randomUUID())).toEqual({
      deleted: 1,
    });
    expect(await cleanExpiredTokens(db, 7, 1, randomUUID())).toEqual({
      deleted: 0,
    });
    expect(
      await db.query(
        "SELECT id FROM tokens WHERE token_hash = decode($1, 'hex')",
        [recent.digest],
      ),
    ).toHaveLength(1);
    expect(
      (await x.form('/unsubscribe', { token: live.unsubscribe })).status,
    ).toBe(200);
    expect((await x.form('/confirm', { token: stale.confirm })).status).toBe(
      400,
    );
    expect((await x.requested(abandoned)).status).toBe(202);
    expect(
      (await x.form('/confirm', { token: x.links().confirm })).status,
    ).toBe(200);
    expect(
      (await x.form('/unsubscribe', { token: stale.unsubscribe })).status,
    ).toBe(200);
    expect((await subscribers.getById(suppressed.id))?.data.status).toBe(
      'complained',
    );
    expect(
      (await subscribers.history(pending?.id ?? '')).items.map(
        ({ action }) => action,
      ),
    ).toEqual(['unsubscribed', 'confirmed', 'requested', 'requested']);
    expect(
      await db.query(
        `SELECT data FROM audit_events WHERE data->>'action' = 'maintenance.expiredTokens'`,
      ),
    ).toEqual(
      expect.arrayContaining(
        [0, 1].map((deleted) => ({
          data: {
            action: 'maintenance.expiredTokens',
            outcome: 'allowed',
            credentialId: null,
            requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
            resourceId: null,
            deleted,
          },
        })),
      ),
    );
  });

  it('skips locked expired tokens and deletes them in a later batch', async () => {
    const subscriber = await subscribers.create({
      email: 'retention-locked@example.test',
      status: 'complained',
    });
    const locked = generateToken();
    const unlocked = generateToken();
    await db.query(
      `INSERT INTO tokens (subscriber_id, token_hash, purpose, created_at, expires_at)
      SELECT $1, decode(digest, 'hex'), 'unsubscribe', now() - interval '20 days', now() - age
      FROM (VALUES ($2::text, interval '15 days'), ($3::text, interval '10 days')) AS fixture(digest, age)`,
      [subscriber.id, locked.digest, unlocked.digest],
    );

    let lockAcquired!: () => void;
    let releaseLock!: () => void;
    const acquired = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const holdingTransaction = db.transaction(async (connection) => {
      await connection.query(
        "SELECT id FROM tokens WHERE token_hash = decode($1, 'hex') FOR UPDATE",
        [locked.digest],
      );
      lockAcquired();
      await hold;
    });
    await acquired;

    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cleanup = await Promise.race([
        cleanExpiredTokens(db, 0, 1, randomUUID()),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Token cleanup waited on a locked row.')),
            2000,
          );
        }),
      ]).finally(() => {
        if (timeout) clearTimeout(timeout);
      });
      expect(cleanup).toEqual({ deleted: 1 });
    } finally {
      releaseLock();
      await holdingTransaction;
    }

    expect(
      await db.query(
        "SELECT id FROM tokens WHERE token_hash = decode($1, 'hex')",
        [locked.digest],
      ),
    ).toHaveLength(1);
    expect(
      await db.query(
        "SELECT id FROM tokens WHERE token_hash = decode($1, 'hex')",
        [unlocked.digest],
      ),
    ).toHaveLength(0);
    expect(await cleanExpiredTokens(db, 0, 1, randomUUID())).toEqual({
      deleted: 1,
    });
    expect(
      await db.query(
        "SELECT id FROM tokens WHERE token_hash = decode($1, 'hex')",
        [locked.digest],
      ),
    ).toHaveLength(0);
  });

  it('reports old pending candidates without mutating state or history', async () => {
    const subscriber = await subscribers.create({
      email: 'retention-report@example.test',
      status: 'pending',
    });
    await db.query(
      "UPDATE subscribers SET created_at = now() - interval '120 days' WHERE id = $1",
      [subscriber.id],
    );
    const original = await subscribers.getById(subscriber.id);
    expect(await reportAbandonedPending(db, 180, 1)).toEqual({ candidates: 0 });
    expect(await reportAbandonedPending(db, 90, 1)).toEqual({ candidates: 1 });
    expect(await reportAbandonedPending(db, 90, 1)).toEqual({ candidates: 1 });
    expect(await subscribers.getById(subscriber.id)).toEqual(original);
  });
});

it('pages credential metadata stably across equal creation times and status filters', async () => {
  const credentials = createCredentialRepository(db);
  const manager = await credentials.create(
    {
      name: 'Synthetic paging manager',
      scopes: ['credentials:manage'],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
    { actorId: null, requestId: randomUUID() },
  );
  if (!manager) throw new Error('Could not create synthetic manager.');
  const app = createApp({ NODE_ENV: 'test' }, undefined, credentials);
  const path = '/api/v1/credentials';
  const headers = { Authorization: `Bearer ${manager.token}` };
  const tokens = [generateToken(), generateToken(), generateToken()];
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
  const expiredToken = generateToken();
  const [expiredFixture] = await db.query<{ id: string }>(
    `INSERT INTO credentials (token_hash, scopes, created_at, expires_at)
    VALUES (decode($1, 'hex'), ARRAY['audit:read'], now() - interval '2 days', now() - interval '1 day')
    RETURNING id`,
    [expiredToken.digest],
  );
  if (!expiredFixture) throw new Error('Could not create expired fixture.');
  tokens.push(expiredToken);
  await db.query(
    `INSERT INTO credentials (id, token_hash, scopes, expires_at, created_at)
    SELECT id, decode(digest, 'hex'), ARRAY['audit:read'], now() + interval '3 days',
      statement_timestamp() + interval '1 day'
    FROM (VALUES ($1::uuid, $4::text), ($2::uuid, $5::text), ($3::uuid, $6::text)) AS fixture(id, digest)`,
    [...ids, ...tokens.slice(0, 3).map(({ digest }) => digest)],
  );
  const page = async (query: string) => {
    const response = await app.request(path + query, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const text = await response.text();
    for (const { token, digest } of tokens) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(digest);
    }
    const [audit] = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_events WHERE data->>'action' = 'credentials.list' AND data->>'requestId' = $1`,
      [response.headers.get('X-Request-Id')],
    );
    expect(audit?.count).toBe(1);
    return JSON.parse(text) as {
      items: { id: string }[];
      nextCursor: string | null;
    };
  };
  // Follow cursors so results do not depend on rows left by other tests.
  const all = async (status = '') => {
    const seen: { id: string }[] = [];
    let cursor: string | null = null;
    do {
      const result = await page(
        `?limit=100${status}${cursor ? `&after=${cursor}` : ''}`,
      );
      seen.push(...result.items);
      cursor = result.nextCursor;
    } while (cursor);
    return seen;
  };
  const first = await page('?limit=2');
  expect(first.items.map(({ id }) => id)).toEqual(ids.slice(0, 2));
  expect(first.nextCursor).toBe(ids[1]);
  const second = await page(`?after=${first.nextCursor}&limit=1`);
  expect(second.items.map(({ id }) => id)).toEqual(ids.slice(2));
  const last = await all();
  const lastId = last.at(-1)?.id;
  expect(lastId).toBeDefined();
  expect(await page(`?after=${lastId}&limit=1`)).toEqual({
    items: [],
    nextCursor: null,
  });
  const expired = (await all('&status=expired')).map(({ id }) => id);
  expect(expired).toContain(expiredFixture.id);
  expect(expired).not.toContain(manager.credential.id);
  expect(last.map(({ id }) => id)).not.toContain(expiredFixture.id);
  expect(last).toHaveLength(new Set(last.map(({ id }) => id)).size);
  for (const query of [
    '?limit=101',
    '?after=invalid',
    `?after=${randomUUID()}`,
  ]) {
    expect((await app.request(path + query, { headers })).status).toBe(400);
  }
  const target = ids[0];
  if (!target) throw new Error('Expected synthetic credential.');
  await db.query(
    'UPDATE credentials SET revoked_at = created_at WHERE id = $1',
    [target],
  );
  expect(await all('&status=revoked')).toContainEqual(
    expect.objectContaining({ id: target }),
  );
  expect((await all()).map(({ id }) => id)).not.toContain(target);
  expect((await app.request(path + '?limit=1')).status).toBe(401);
});
