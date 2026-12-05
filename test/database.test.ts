import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNeonDatabase,
  createPostgresDatabase,
} from '../src/db/database.js';

const pgPool = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
}));

vi.mock('pg', () => ({
  Pool: class {
    on = vi.fn();
    connect = pgPool.connect;
    query = pgPool.query;
    end = pgPool.end;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const result = { rows: [], fields: [], rowCount: 0, command: 'SELECT' };

describe('Neon HTTP database access', () => {
  it('makes no connection until queried and sends SQL separately from parameters', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(result));
    vi.stubGlobal('fetch', fetch);
    const db = createNeonDatabase(
      'postgresql://test@ep-example.neon.tech/test',
    );
    expect(fetch).not.toHaveBeenCalled();

    const value = "'; SELECT dangerous(); --";
    await expect(db.query('SELECT $1::text', [value])).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      query: 'SELECT $1::text',
      params: [value],
    });
  });

  it('sends fixed statements as one HTTP transaction', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ results: [result, result] }));
    vi.stubGlobal('fetch', fetch);
    const db = createNeonDatabase(
      'postgresql://test@ep-example.neon.tech/test',
    );
    await expect(
      db.transaction([
        { text: 'SELECT $1::text', parameters: ['first'] },
        { text: 'SELECT $1::text', parameters: ['second'] },
      ]),
    ).resolves.toEqual([[], []]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      queries: [
        { query: 'SELECT $1::text', params: ['first'] },
        { query: 'SELECT $1::text', params: ['second'] },
      ],
    });
  });

  describe('PostgreSQL transactions', () => {
    it('discards clients that emit an error while checked out', async () => {
      const client = new EventEmitter() as EventEmitter & {
        query: ReturnType<typeof vi.fn>;
        release: ReturnType<typeof vi.fn>;
      };
      client.query = vi.fn(async (text: string) => {
        if (text === 'SELECT 1') {
          client.emit('error', new Error('connection lost'));
          throw new Error('query failed');
        }
        return { rows: [], command: text };
      });
      client.release = vi.fn();
      pgPool.connect.mockResolvedValue(client);
      const db = createPostgresDatabase({});

      await expect(
        db.transaction(async (tx) => {
          expect(client.listenerCount('error')).toBe(1);
          await tx.query('SELECT 1');
        }),
      ).rejects.toThrow('query failed');

      expect(client.release).toHaveBeenCalledWith(true);
      expect(client.listenerCount('error')).toBe(0);
    });
  });
});
