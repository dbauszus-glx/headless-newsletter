import { z } from 'zod';

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
});

const portSchema = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.int().min(1).max(65535));

export function readConfig(env: Record<string, string | undefined>) {
  const result = environmentSchema.safeParse(env);
  if (!result.success) {
    throw new Error(
      'Invalid configuration: NODE_ENV must be development, test or production.',
    );
  }
  return result.data;
}

export function readPort(value: string | undefined): number {
  const result = portSchema.safeParse(value ?? '3000');
  if (!result.success) {
    throw new Error(
      'Invalid configuration: PORT must be an integer from 1 to 65535.',
    );
  }
  return result.data;
}
