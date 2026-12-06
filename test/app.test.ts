import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/api.js';

const createTestApp = () => createApp({ NODE_ENV: 'test' });

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe('public API', () => {
  it('returns the service name and version', async () => {
    const response = await createTestApp().request('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      name: 'headless-newsletter',
      version: '0.1.0',
    });
  });

  it('reports application liveness', async () => {
    const response = await createTestApp().request('/api/v1/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('returns OpenAPI with all public paths', async () => {
    const response = await createTestApp().request('/api/v1/openapi.json');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      openapi: '3.1.0',
      paths: {
        '/': { get: { operationId: 'getServiceInfo' } },
        '/api/v1/health': { get: { operationId: 'getHealth' } },
        '/api/v1/ready': { get: { operationId: 'getReadiness' } },
        '/api/v1/subscribe': { post: { operationId: 'requestSubscription' } },
        '/api/v1/confirm': {
          get: { operationId: 'showSubscriptionConfirmation' },
          post: { operationId: 'confirmSubscription' },
        },
        '/api/v1/unsubscribe/one-click': {
          post: { operationId: 'oneClickUnsubscribe' },
        },
        '/api/v1/subscribers': { get: { security: [{ bearerAuth: [] }] } },
        '/api/v1/openapi.json': { get: { operationId: 'getOpenApi' } },
      },
    });
  });

  it('rejects unsupported health query parameters without echoing their values', async () => {
    const response = await createTestApp().request(
      '/api/v1/health?token=sensitive',
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: 'INVALID_QUERY',
        message: 'This endpoint accepts no query parameters.',
        requestId: response.headers.get('x-request-id'),
      },
    });
  });

  it.each(['/missing'])('returns a structured 404 for %s', async (path) => {
    const response = await createTestApp().request(path);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found.',
        requestId: response.headers.get('x-request-id'),
      },
    });
  });

  it('returns a safe 500 and logs only allowlisted fields', async () => {
    const app = createApp({ NODE_ENV: 'production' });
    app.post('/throw', () => {
      throw new Error('sensitive exception text');
    });
    const response = await app.request('/throw?token=sensitive', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sensitive',
        'x-request-id': 'sensitive',
      },
      body: 'sensitive request body',
    });
    const requestId = response.headers.get('x-request-id');
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred.',
        requestId,
      },
    });
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const calls = vi.mocked(console.error).mock.calls;
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.[0]))).toEqual({
      event: 'http_request',
      requestId,
      status: 500,
      durationMs: expect.any(Number),
    });
  });

  it('applies security headers and leaves cross-origin requests disabled', async () => {
    const app = createApp({ NODE_ENV: 'production' });
    const response = await app.request('/', {
      headers: { origin: 'https://example.com' },
    });
    expect(response.headers.get('content-security-policy')).toContain(
      "default-src 'none'",
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('strict-transport-security')).toBe(
      'max-age=31536000',
    );
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
    const local = await createTestApp().request('/');
    expect(local.headers.has('strict-transport-security')).toBe(false);
  });
});

describe('database readiness', () => {
  it('checks the database only on the readiness route', async () => {
    const probe = vi.fn(async () => {});
    const app = createApp({ NODE_ENV: 'test' }, probe);
    expect((await app.request('/api/v1/health')).status).toBe(200);
    expect(probe).not.toHaveBeenCalled();
    const response = await app.request('/api/v1/ready');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ready' });
    expect(probe).toHaveBeenCalledOnce();
  });

  it.each([
    undefined,
    async () => {
      throw new Error('private database credentials');
    },
  ])(
    'returns only a generic 503 when the database is unavailable',
    async (probe) => {
      const app = createApp({ NODE_ENV: 'test' }, probe);
      const response = await app.request('/api/v1/ready');
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: {
          code: 'NOT_READY',
          message: 'The application is not ready.',
          requestId: response.headers.get('x-request-id'),
        },
      });
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
        'credentials',
      );
      expect((await app.request('/api/v1/health')).status).toBe(200);
    },
  );
});
