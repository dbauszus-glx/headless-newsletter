import { readdir } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/api.js';
import { readConfig } from '../src/config.js';
import { migrationNamesQuery, requiredMigrations } from '../src/db/schema.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('schema-aware readiness', () => {
  it('embeds exactly the versioned files available to the migration CLI', async () => {
    const files = await readdir(new URL('../migrations/', import.meta.url));
    expect(requiredMigrations).toEqual(
      files.filter((name) => name.endsWith('.sql')).sort(),
    );
  });

  const current = [...requiredMigrations, '9999_future.sql'];
  const behind = requiredMigrations.slice(1);

  it.each([
    { label: 'current', names: current, status: 200 },
    { label: 'behind', names: behind, status: 503 },
    { label: 'missing history table', names: null, status: 503 },
  ])(
    'handles $label without disclosing database details',
    async ({ names, status }) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () =>
          names
            ? Response.json({
                fields: [{ name: 'name', dataTypeID: 25 }],
                rows: names.map((name) => [name]),
              })
            : Response.json(
                {
                  message: 'relation "schema_migrations" does not exist',
                  code: '42P01',
                },
                { status: 400 },
              ),
        );
      vi.stubGlobal('fetch', fetch);
      const app = createApp(
        readConfig({
          NODE_ENV: 'test',
          DATABASE_URL: 'postgresql://test@ep-example.neon.tech/test',
        }),
      );
      expect((await app.request('/api/v1/health')).status).toBe(200);
      expect(fetch).not.toHaveBeenCalled();
      const response = await app.request('/api/v1/ready');
      expect(response.status).toBe(status);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).query).toBe(
        migrationNamesQuery,
      );
      if (status === 503) {
        expect(await response.json()).toEqual({
          error: {
            code: 'NOT_READY',
            message: 'The application is not ready.',
            requestId: response.headers.get('X-Request-Id'),
          },
        });
      } else {
        expect(await response.json()).toEqual({ status: 'ready' });
      }
    },
  );
});
