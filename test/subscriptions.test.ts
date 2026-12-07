import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/api.js';
import { generateToken } from '../src/auth/tokens.js';
import type { SqlExecutor } from '../src/db/database.js';
import { readConfig } from '../src/config.js';
import { confirmationEmail } from '../src/subscriptions/email.js';
import { metadataSchema, subscribeSchema } from '../src/subscriptions/input.js';

const synthetic = { email: 'fixture@example.test', consent: true };
const confirmation = `hns_${'A'.repeat(43)}`;

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('subscription boundary', () => {
  it('normalises email and refuses absent consent, invalid email and protected fields', () => {
    expect(
      subscribeSchema.parse({ ...synthetic, email: '  FIXTURE@example.test  ' })
        .email,
    ).toBe(synthetic.email);
    for (const input of [
      { email: synthetic.email },
      { ...synthetic, email: 'not an email' },
      { ...synthetic, consent: false },
      { ...synthetic, status: 'subscribed' },
      { ...synthetic, confirmedAt: '2026-01-01' },
      { ...synthetic, suppression: false },
    ])
      expect(subscribeSchema.safeParse(input).success).toBe(false);
  });

  it('bounds metadata depth, size and unsafe keys without limiting ordinary JSON properties', () => {
    expect(
      metadataSchema.safeParse({ arbitrary: [{ custom: true }, null] }).success,
    ).toBe(true);
    expect(metadataSchema.safeParse({ long: 'x'.repeat(8192) }).success).toBe(
      false,
    );
    expect(
      metadataSchema.safeParse(
        JSON.parse('{"nested":{"__proto__":{"polluted":true}}}'),
      ).success,
    ).toBe(false);
    let deep: unknown = { leaf: true };
    for (let depth = 0; depth < 8; depth++) deep = { deep };
    expect(metadataSchema.safeParse(deep).success).toBe(false);
  });

  it('escapes HTML and uses the configured origin for token links', () => {
    const email = confirmationEmail(
      {
        organisation: 'Example <Newsletter> & Team',
        sender: 'sender@example.test',
        baseUrl: 'https://api.example.test',
        confirmationHours: 24,
      },
      synthetic.email,
      confirmation,
      confirmation,
    );
    expect(email.html).toContain('Example &lt;Newsletter&gt; &amp; Team');
    expect(email.html).not.toContain('<Newsletter>');
    expect(email.text).toContain(
      `https://api.example.test/api/v1/confirm?token=${confirmation}`,
    );
    expect(email.text).toContain(
      `https://api.example.test/api/v1/unsubscribe?token=${confirmation}`,
    );
    expect(email.from).toBe('sender@example.test');
  });

  it('fails closed on production mock configuration and a missing provider', async () => {
    expect(() =>
      readConfig({
        NODE_ENV: 'production',
        SUBSCRIPTION_EMAIL_PROVIDER: 'mock',
      }),
    ).toThrow('Mock subscription email delivery is disabled in production.');
    const app = createApp({ NODE_ENV: 'production' });
    const response = await app.request('/api/v1/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(synthetic),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('serves no-store confirmation forms without database access and rejects oversize bodies', async () => {
    const app = createApp(
      readConfig({ NODE_ENV: 'test', SUBSCRIPTION_MAX_BODY_BYTES: '1024' }),
    );
    const response = await app.request(`/api/v1/confirm?token=${confirmation}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(await response.text()).toContain(
      '<form method="post" action="/api/v1/confirm">',
    );
    const tooLarge = await app.request('/api/v1/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...synthetic, blob: 'a'.repeat(2048) }),
    });
    expect(tooLarge.status).toBe(413);
  });
});

describe('subscription hosting controls', () => {
  it('requires HTTPS in production without disclosing configuration input', () => {
    const url = 'http://api.example.test';
    expect(() =>
      readConfig({ NODE_ENV: 'production', SUBSCRIPTION_PUBLIC_BASE_URL: url }),
    ).toThrow(/^Subscription public base URL must use HTTPS in production\.$/);
    expect(
      readConfig({
        NODE_ENV: 'production',
        SUBSCRIPTION_PUBLIC_BASE_URL: 'https://api.example.test',
      }).subscriptions?.SUBSCRIPTION_PUBLIC_BASE_URL,
    ).toBe('https://api.example.test');
    expect(
      readConfig({
        NODE_ENV: 'development',
        SUBSCRIPTION_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
      }).subscriptions?.SUBSCRIPTION_PUBLIC_BASE_URL,
    ).toBe('http://127.0.0.1:3000');
  });

  const unsubscribe = `hns_${'B'.repeat(42)}A`;
  const queryMarker = 'synthetic-query-marker';
  const bodyMarker = 'synthetic-body-marker';
  const bearer = generateToken().token;
  const headers = { Authorization: `Bearer ${bearer}` };
  const sensitive = [
    confirmation,
    unsubscribe,
    queryMarker,
    bodyMarker,
    bearer,
    synthetic.email,
  ];
  const driverError = () => new Error(sensitive.join(' '));
  const queryReturning = (rows: Record<string, unknown>[]): SqlExecutor => ({
    async query<T>() {
      return rows as T[];
    },
  });

  function expectProtected(response: Response, status: number) {
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.has('Location')).toBe(false);
  }

  function expectSafeOutput(value: string) {
    for (const marker of sensitive) expect(value).not.toContain(marker);
    expect(value).not.toContain('/api/v1/');
  }

  function expectSafeLogs() {
    const calls = [
      ...vi.mocked(console.info).mock.calls,
      ...vi.mocked(console.error).mock.calls,
    ];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call).toHaveLength(1);
      const entry = JSON.parse(String(call[0]));
      const allowedFields =
        entry.event === 'http_request'
          ? ['durationMs', 'event', 'requestId', 'status']
          : ['event', 'requestId'];
      expect(Object.keys(entry).sort()).toEqual(allowedFields);
      expectSafeOutput(String(call[0]));
    }
  }

  it.each([
    ['/api/v1/confirm', confirmation],
    ['/api/v1/unsubscribe', unsubscribe],
  ])(
    'protects %s and displays only a same-origin POST form',
    async (path, token) => {
      const app = createApp({ NODE_ENV: 'test' });
      const res = await app.request(
        `${path}?token=${token}&debug=${queryMarker}`,
        { headers },
      );
      expectProtected(res, 200);
      const html = await res.text();
      expect(html).toContain(`<form method="post" action="${path}">`);
      expect(html).toContain(`name="token" value="${token}"`);
      expect(html).not.toContain(queryMarker);
      expect(html).not.toContain(bearer);
      const invalid = await app.request(
        `${path}?token=${token}&token=${queryMarker}`,
        { headers },
      );
      expectProtected(invalid, 400);
      expectSafeOutput(await invalid.text());
      expectSafeLogs();
    },
  );

  it.each(['urlencoded', 'multipart'])(
    'protects an RFC 8058 %s POST without echoing the token',
    async (encoding) => {
      const db = queryReturning([{ accepted: true }]);
      const app = createApp({ NODE_ENV: 'test' }, undefined, undefined, { db });
      const body =
        encoding === 'multipart' ? new FormData() : new URLSearchParams();
      body.set('List-Unsubscribe', 'One-Click');
      const res = await app.request(
        `/api/v1/unsubscribe/one-click?token=${unsubscribe}&debug=${queryMarker}`,
        {
          method: 'POST',
          headers,
          body,
        },
      );
      expectProtected(res, 200);
      expect(res.headers.get('Content-Type')).toContain('application/json');
      expectSafeOutput(await res.text());
      expectSafeLogs();
    },
  );

  it('keeps one-click validation and database errors generic', async () => {
    const db: SqlExecutor = {
      async query() {
        throw driverError();
      },
    };
    const app = createApp({ NODE_ENV: 'test' }, undefined, undefined, { db });
    const path = `/api/v1/unsubscribe/one-click?token=${unsubscribe}&debug=${queryMarker}`;
    for (const [value, status] of [
      [bodyMarker, 400],
      ['One-Click', 500],
    ] as const) {
      const res = await app.request(path, {
        method: 'POST',
        headers,
        body: new URLSearchParams({ 'List-Unsubscribe': value }),
      });
      expectProtected(res, status);
      expectSafeOutput(await res.text());
    }
    expectSafeLogs();
  });

  it.each(['reservation', 'provider'])(
    'redacts bearer authentication and deferred %s failures',
    async (failure) => {
      const work: Promise<void>[] = [];
      const provider = { send: vi.fn().mockRejectedValue(driverError()) };
      const db: SqlExecutor = {
        query<T extends Record<string, unknown>>(sql: string) {
          if (sql.includes('INSERT INTO subscription_request_budgets'))
            return queryReturning([{ accepted: true }]).query<T>(sql);
          if (failure === 'provider')
            return queryReturning([{ id: crypto.randomUUID() }]).query<T>(sql);
          throw driverError();
        },
      };
      const app = createApp(
        readConfig({
          NODE_ENV: 'test',
          SUPPRESSION_HMAC_KEYS: JSON.stringify({ fixture: 'ab'.repeat(32) }),
          SUPPRESSION_HMAC_ACTIVE_KEY: 'fixture',
          SUBSCRIPTION_SENDER: 'sender@example.test',
          SUBSCRIPTION_PUBLIC_BASE_URL: 'https://api.example.test',
          SUBSCRIPTION_ORGANISATION: 'Synthetic newsletter',
        }),
        undefined,
        undefined,
        { db, provider, waitUntil: (promise) => work.push(promise) },
      );

      const denied = await app.request(
        `/api/v1/credentials?debug=${queryMarker}`,
        { headers },
      );
      expectProtected(denied, 401);
      expectSafeOutput(await denied.text());
      const res = await app.request(`/api/v1/subscribe?debug=${queryMarker}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...synthetic, metadata: { note: bodyMarker } }),
      });
      expectProtected(res, 202);
      expectSafeOutput(await res.text());
      expect(work).toHaveLength(1);
      await Promise.all(work);
      if (failure === 'reservation') {
        expect(provider.send).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          JSON.stringify({
            event: 'subscription_request_failed',
            requestId: res.headers.get('X-Request-Id'),
          }),
        );
      } else {
        expect(provider.send).toHaveBeenCalledOnce();
        const message = provider.send.mock.calls[0]?.[0];
        const tokens = message.text.match(/hns_[A-Za-z0-9_-]{43}/g);
        expect(tokens).toHaveLength(2);
        const logs = JSON.stringify(vi.mocked(console.info).mock.calls);
        for (const token of tokens) expect(logs).not.toContain(token);
        expect(console.error).not.toHaveBeenCalled();
      }
      expectSafeLogs();
    },
  );
});
