import { z } from 'zod';

export const subscriberEmail = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(254));
export const subscriptionSource = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
export const linkToken = z
  .string()
  .regex(/^hns_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function validMetadata(value: unknown): value is Record<string, Json> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const entry = stack.pop();
    if (!entry) break;
    const { value: node, depth } = entry;
    if (++nodes > 512 || depth > 6) return false;
    if (
      typeof node === 'string' &&
      (!node.isWellFormed() || node.includes('\0'))
    )
      return false;
    if (typeof node === 'number' && !Number.isFinite(node)) return false;
    if (
      node === null ||
      typeof node === 'string' ||
      typeof node === 'number' ||
      typeof node === 'boolean'
    )
      continue;
    if (typeof node !== 'object') return false;
    if (
      !Array.isArray(node) &&
      Object.getPrototypeOf(node) !== Object.prototype &&
      Object.getPrototypeOf(node) !== null
    )
      return false;
    for (const [key, child] of Object.entries(node)) {
      if (
        key.length > 128 ||
        !key.isWellFormed() ||
        key.includes('\0') ||
        ['__proto__', 'prototype', 'constructor'].includes(key)
      )
        return false;
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return Buffer.byteLength(JSON.stringify(value)) <= 8192;
}

export const metadataSchema = z.custom<Record<string, Json>>(validMetadata);
export const subscribeSchema = z.strictObject({
  email: subscriberEmail,
  consent: z.literal(true),
  source: subscriptionSource.optional(),
  metadata: metadataSchema.optional(),
});
export type SubscriptionInput = z.infer<typeof subscribeSchema>;
