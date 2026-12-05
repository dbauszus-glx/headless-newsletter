import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNeonDatabase } from '../src/db/database.js';

afterEach(() => vi.unstubAllGlobals());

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
});
