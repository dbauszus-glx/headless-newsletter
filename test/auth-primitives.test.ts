import { describe, expect, it } from 'vitest';
import { scopesSchema } from '../src/auth/scopes.js';
import { bearerDigest, generateToken } from '../src/auth/tokens.js';

describe('API token format', () => {
  it('generates independent 256-bit bearer tokens and derives their digests', () => {
    const { token, digest } = generateToken();
    expect(Buffer.from(token.slice(4), 'base64url')).toHaveLength(32);
    expect(generateToken().token).not.toBe(token);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(bearerDigest(`bEaReR ${token}`)).toBe(digest);
  });

  it('rejects missing, malformed, and combined authorisation headers', () => {
    const { token } = generateToken();
    for (const header of [
      undefined,
      token,
      `Basic ${token}`,
      'Bearer example',
      `Bearer ${token}, Bearer ${token}`,
    ]) {
      expect(bearerDigest(header)).toBeUndefined();
    }
  });
});

describe('permission scope validation', () => {
  it('accepts explicit distinct permissions and rejects wildcards or duplicates', () => {
    expect(
      scopesSchema.parse(['campaigns:create', 'subscribers:stats']),
    ).toEqual(['campaigns:create', 'subscribers:stats']);
    for (const invalid of [
      [],
      ['*'],
      ['campaigns:*'],
      ['campaigns:create', 'campaigns:create'],
    ]) {
      expect(scopesSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
