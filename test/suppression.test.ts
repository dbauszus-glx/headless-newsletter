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
