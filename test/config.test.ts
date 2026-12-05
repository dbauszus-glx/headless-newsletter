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
