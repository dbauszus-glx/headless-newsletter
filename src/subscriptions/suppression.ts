import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { subscriberEmail } from './input.js';

const keyringSchema = z.record(
  z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/),
  z.string().regex(/^[a-f0-9]{64}$/),
);

export function readSuppressionKeys(encoded?: string, active?: string) {
  if (!encoded && !active) return undefined;
  try {
    const keys = keyringSchema.parse(JSON.parse(encoded ?? ''));
    const entries = Object.entries(keys);
    if (!active || !Object.hasOwn(keys, active) || entries.length > 16)
      throw new Error();
    const sign = (key: string, value: string) =>
      createHmac('sha256', Buffer.from(key, 'hex')).update(value).digest('hex');
    return {
      active,
      proofs(email: string) {
        const canonical = subscriberEmail.parse(email);
        return Object.fromEntries(
          entries.map(([id, key]) => [
            id,
            {
              verifier: sign(key, `headless-newsletter:suppression-key:${id}`),
              fingerprint: sign(
                key,
                `headless-newsletter:suppression-email:${canonical}`,
              ),
            },
          ]),
        );
      },
    };
  } catch {
    throw new Error('Invalid suppression keyring configuration.');
  }
}

export type SuppressionKeys = NonNullable<
  ReturnType<typeof readSuppressionKeys>
>;
