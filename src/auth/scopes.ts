import { z } from 'zod';

export const scopeSchema = z.enum([
  'subscribers:stats',
  'subscribers:read',
  'subscribers:manage',
  'subscribers:import',
  'subscribers:export',
  'campaigns:read',
  'campaigns:create',
  'campaigns:test',
  'campaigns:approve',
  'campaigns:send',
  'campaigns:pause',
  'credentials:manage',
  'audit:read',
]);

export type Scope = z.infer<typeof scopeSchema>;

export const scopesSchema = z
  .array(scopeSchema)
  .min(1)
  .max(scopeSchema.options.length)
  .refine((scopes) => new Set(scopes).size === scopes.length);
