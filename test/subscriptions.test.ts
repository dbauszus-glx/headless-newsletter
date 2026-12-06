import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/api.js';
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
