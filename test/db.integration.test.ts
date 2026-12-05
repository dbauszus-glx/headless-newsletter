import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { createPostgresDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { createSubscriberRepository } from '../src/db/subscribers.js';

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
  [process.env.DATABASE_URL, process.env.DATABASE_URL_DIRECT].some(
    (url) => databaseTarget(url) === databaseTarget(testUrl),
  ) ||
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
    expect(await runMigrations(db, directory, 'status')).toEqual([
      { name: '0001_initial.sql', status: 'pending' },
    ]);
    expect(
      await db.query("SELECT to_regclass('schema_migrations') AS relation"),
    ).toEqual([{ relation: null }]);
    const results = await Promise.all([
      runMigrations(db, directory, 'apply'),
      runMigrations(db, directory, 'apply'),
    ]);
    expect(
      results
        .flat()
        .map(({ status }) => status)
        .sort(),
    ).toEqual(['applied', 'applied now']);
    expect(await runMigrations(db, directory, 'apply')).toEqual([
      { name: '0001_initial.sql', status: 'applied' },
    ]);
    expect(
      await db.query('SELECT name, checksum FROM schema_migrations'),
    ).toEqual([
      {
        name: '0001_initial.sql',
        checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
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
      await writeFile(join(scratch, '0001_initial.sql'), original);
      await writeFile(
        join(scratch, '0002_table.sql'),
        'CREATE TABLE should_rollback (id int);',
      );
      await writeFile(
        join(scratch, '0003_invalid.sql'),
        'SELECT missing_column FROM should_rollback;',
      );
      await expect(runMigrations(db, scratch, 'apply')).rejects.toThrow(
        '0003_invalid.sql (SQLSTATE 42703)',
      );
      expect(
        await db.query("SELECT to_regclass('should_rollback') AS relation"),
      ).toEqual([{ relation: null }]);
      expect(await db.query('SELECT name FROM schema_migrations')).toEqual([
        { name: '0001_initial.sql' },
      ]);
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
