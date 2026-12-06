import { describe, expect, it } from 'vitest';
import { readConfig, readPort } from '../src/config.js';

describe('configuration', () => {
  it('defaults to production and port 3000', () => {
    expect(readConfig({})).toEqual({ NODE_ENV: 'production' });
    expect(readPort(undefined)).toBe(3000);
  });

  it('accepts development and a custom port', () => {
    expect(readConfig({ NODE_ENV: 'development' })).toEqual({
      NODE_ENV: 'development',
    });
    expect(readPort('4500')).toBe(4500);
  });

  it('rejects invalid environments without echoing their values', () => {
    expect(() => readConfig({ NODE_ENV: 'sensitive' })).toThrow(
      /^Invalid configuration: NODE_ENV must be development, test or production\.$/,
    );
  });

  it.each(['', '0', '65536', '1.5', '1e3', 'sensitive'])(
    'rejects invalid port %j',
    (port) => {
      expect(() => readPort(port)).toThrow(
        /^Invalid configuration: PORT must be an integer from 1 to 65535\.$/,
      );
    },
  );
});

describe('database configuration', () => {
  it('allows startup without a database', () => {
    expect(readConfig({ DATABASE_URL: '' }).DATABASE_URL).toBeUndefined();
  });

  it.each(['postgres', 'postgresql'])('accepts %s URLs', (scheme) => {
    const url = `${scheme}://example_user:example_password@localhost/db?sslmode=require`;
    expect(
      readConfig({ DATABASE_URL: url, DATABASE_DRIVER: 'postgres' }),
    ).toMatchObject({
      DATABASE_URL: url,
      DATABASE_DRIVER: 'postgres',
    });
  });

  it.each([
    'sensitive',
    'https://example_user:sensitive@example.test/db',
    'postgresql://example.test/db',
    'postgresql://example_user:sensitive@example.test/',
    'postgresql://example_user:bad%encoding@example.test/db',
  ])('rejects malformed database URLs with a safe message', (url) => {
    expect(() => readConfig({ DATABASE_URL: url })).toThrow(
      /^Invalid configuration: DATABASE_URL must be a PostgreSQL connection URL\.$/,
    );
  });

  it('rejects unknown drivers', () => {
    expect(() => readConfig({ DATABASE_DRIVER: 'sensitive' })).toThrow(
      /^Invalid configuration: DATABASE_DRIVER must be neon or postgres\.$/,
    );
  });
});

it('validates the direct migration URL independently', () => {
  const direct = 'postgresql://test@localhost/isolated';
  expect(readConfig({ DATABASE_URL_DIRECT: direct })).toMatchObject({
    DATABASE_URL_DIRECT: direct,
  });
  expect(() =>
    readConfig({ DATABASE_URL_DIRECT: 'private-invalid-value' }),
  ).toThrow(
    /^Invalid configuration: DATABASE_URL_DIRECT must be a PostgreSQL connection URL\.$/,
  );
});

it('validates the maintenance URL independently of the migration URL', () => {
  const maintenance = 'postgresql://maintenance@localhost/isolated';
  const config = readConfig({ DATABASE_URL_MAINTENANCE: maintenance });
  expect(config).toMatchObject({ DATABASE_URL_MAINTENANCE: maintenance });
  expect(config.DATABASE_URL_DIRECT).toBeUndefined();
  expect(() =>
    readConfig({ DATABASE_URL_MAINTENANCE: 'private-invalid-value' }),
  ).toThrow(
    /^Invalid configuration: DATABASE_URL_MAINTENANCE must be a PostgreSQL connection URL\.$/,
  );
});
