import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { readSuppressionKeys } from '../src/subscriptions/suppression.js';

describe('suppression keyring', () => {
  it('normalises canonical email and separates keys and verification domains', () => {
    const keys = readSuppressionKeys(
      JSON.stringify({ old: 'aa'.repeat(32), new: 'bb'.repeat(32) }),
      'new',
    );
    expect(keys?.active).toBe('new');
    const proofs = keys?.proofs('  Synthetic@Example.TEST ');
    expect(proofs).toEqual(keys?.proofs('synthetic@example.test'));
    expect(proofs?.new?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(proofs?.new?.fingerprint).not.toBe(proofs?.old?.fingerprint);
    expect(proofs?.new?.fingerprint).not.toBe(proofs?.new?.verifier);
  });

  it('retains historical key proofs after more than sixteen rotations', () => {
    const entries = Array.from({ length: 18 }, (_, index) => [
      `key-${index}`,
      index.toString(16).padStart(2, '0').repeat(32),
    ]);
    const keys = readSuppressionKeys(
      JSON.stringify(Object.fromEntries(entries)),
      'key-17',
    );
    expect(keys?.active).toBe('key-17');
    const proofs = keys?.proofs('synthetic@example.test') ?? {};
    expect(Object.keys(proofs)).toHaveLength(18);
    expect(proofs['key-0']?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(proofs['key-17']?.fingerprint).not.toBe(
      proofs['key-0']?.fingerprint,
    );
  });

  it('rejects incomplete or invalid keyrings without disclosing values', () => {
    expect(() =>
      readConfig({
        SUPPRESSION_HMAC_KEYS: 'private-invalid-key',
        SUPPRESSION_HMAC_ACTIVE_KEY: 'missing',
      }),
    ).toThrow(/^Invalid suppression keyring configuration\.$/);
    expect(() =>
      readSuppressionKeys(
        JSON.stringify({ fixture: 'ab'.repeat(32) }),
        'missing',
      ),
    ).toThrow(/^Invalid suppression keyring configuration\.$/);
  });
});
