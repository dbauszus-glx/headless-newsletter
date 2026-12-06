import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/api.js';
import type { CredentialRepository } from '../src/auth/credentials.js';
import { generateToken } from '../src/auth/tokens.js';

const path = '/api/v1/credentials';
function setup() {
  const credentials = {
    authenticate: vi
      .fn<CredentialRepository['authenticate']>()
      .mockResolvedValue(null),
    auditAuthenticationFailure: vi
      .fn<CredentialRepository['auditAuthenticationFailure']>()
      .mockResolvedValue(undefined),
    audit: vi.fn<CredentialRepository['audit']>().mockResolvedValue(undefined),
    list: vi
      .fn<CredentialRepository['list']>()
      .mockResolvedValue({ items: [], nextCursor: null }),
    create: vi.fn<CredentialRepository['create']>(),
    revoke: vi.fn<CredentialRepository['revoke']>(),
    rotate: vi.fn<CredentialRepository['rotate']>(),
  };
  const app = createApp({ NODE_ENV: 'test' }, undefined, credentials);
  const { digest, token } = generateToken();
  return {
    app,
    credentials,
    digest,
    token,
    headers: { Authorization: `Bearer ${token}` },
  };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('protected credential routes', () => {
  it('requires authentication on every operation and never queries a malformed credential', async () => {
    const { app, credentials } = setup();
    const requests = [
      app.request(path),
      app.request(path, {
        method: 'POST',
        headers: { Authorization: 'Bearer malformed' },
      }),
      app.request(`${path}/00000000-0000-4000-8000-000000000001`, {
        method: 'DELETE',
      }),
    ];
    for (const response of await Promise.all(requests)) {
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect((await response.json()).error.code).toBe('UNAUTHENTICATED');
    }
    expect(credentials.authenticate).not.toHaveBeenCalled();
    expect(credentials.auditAuthenticationFailure).toHaveBeenCalledTimes(3);
  });

  it('passes a digest only and enforces individual scopes', async () => {
    const { app, credentials, digest, headers } = setup();
    credentials.authenticate.mockResolvedValue({
      credentialId: 'synthetic-id',
      scopes: ['campaigns:create'],
    });
    const response = await app.request(path, { headers });
    expect(response.status).toBe(403);
    expect(credentials.authenticate).toHaveBeenCalledExactlyOnceWith(digest);
    expect(credentials.audit).toHaveBeenCalledWith(
      {
        actorId: 'synthetic-id',
        requestId: response.headers.get('X-Request-Id'),
      },
      'scope.require:credentials:manage',
      'denied',
    );
    expect(credentials.list).not.toHaveBeenCalled();
  });

  it('keeps raw credentials and database errors out of responses and logs', async () => {
    const { app, credentials, token, digest, headers } = setup();
    credentials.authenticate.mockRejectedValue(
      new Error(`driver error ${token} ${digest}`),
    );
    const response = await app.request(path, { headers });
    expect(response.status).toBe(500);
    expect((await response.json()).error.code).toBe('INTERNAL_ERROR');
    const output = JSON.stringify([
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.error).mock.calls,
    ]);
    expect(output).not.toContain(token);
    expect(output).not.toContain(digest);
  });

  it('returns a uniform 401 for an unknown well-formed token', async () => {
    const { app, credentials, headers } = setup();
    const response = await app.request(path, { headers });
    expect(response.status).toBe(401);
    expect((await response.json()).error).toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'A valid bearer credential is required.',
    });
    expect(credentials.auditAuthenticationFailure).toHaveBeenCalledWith(
      response.headers.get('X-Request-Id'),
    );
  });
});
