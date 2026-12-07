import { z } from 'zod';
import { readSuppressionKeys } from './subscriptions/suppression.js';
import { parseSubscriptionSettings } from './subscriptions/config.js';

const postgresUrl = z.url({ protocol: /^postgres(?:ql)?$/ }).refine((value) => {
  const url = URL.parse(value);
  if (!url?.hostname || !url.username || url.pathname.length <= 1 || url.hash)
    return false;
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.pathname);
    return true;
  } catch {
    return false;
  }
});

const optionalDatabaseUrl = z.preprocess(
  (value) => (value === '' ? undefined : value),
  postgresUrl.optional(),
);

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  DATABASE_URL: optionalDatabaseUrl,
  DATABASE_URL_DIRECT: optionalDatabaseUrl,
  DATABASE_URL_MAINTENANCE: optionalDatabaseUrl,
  DATABASE_URL_ERASURE: optionalDatabaseUrl,
  DATABASE_DRIVER: z.enum(['neon', 'postgres']).optional(),
});

const portSchema = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.int().min(1).max(65535));

export class ConfigurationError extends Error {}

export function readConfig(env: Record<string, string | undefined>): z.output<
  typeof environmentSchema
> & {
  suppressionKeys?: ReturnType<typeof readSuppressionKeys>;
  subscriptions?: import('./subscriptions/config.js').SubscriptionSettings;
} {
  const result = environmentSchema.safeParse(env);
  if (!result.success) {
    const invalid = result.error.issues[0]?.path[0];
    if (
      invalid === 'DATABASE_URL' ||
      invalid === 'DATABASE_URL_DIRECT' ||
      invalid === 'DATABASE_URL_MAINTENANCE' ||
      invalid === 'DATABASE_URL_ERASURE'
    ) {
      throw new ConfigurationError(
        `Invalid configuration: ${invalid} must be a PostgreSQL connection URL.`,
      );
    }
    if (invalid === 'DATABASE_DRIVER') {
      throw new ConfigurationError(
        'Invalid configuration: DATABASE_DRIVER must be neon or postgres.',
      );
    }
    throw new ConfigurationError(
      'Invalid configuration: NODE_ENV must be development, test or production.',
    );
  }
  const subscription = parseSubscriptionSettings(
    env,
    result.data.NODE_ENV === 'production',
  );
  if (subscription.error) throw new ConfigurationError(subscription.error);
  let suppressionKeys;
  try {
    suppressionKeys = readSuppressionKeys(
      env.SUPPRESSION_HMAC_KEYS,
      env.SUPPRESSION_HMAC_ACTIVE_KEY,
    );
  } catch {
    throw new ConfigurationError('Invalid suppression keyring configuration.');
  }
  return {
    ...result.data,
    ...(subscription.settings && { subscriptions: subscription.settings }),
    ...(suppressionKeys && { suppressionKeys }),
  };
}

export function readPort(value: string | undefined): number {
  const result = portSchema.safeParse(value ?? '3000');
  if (!result.success) {
    throw new ConfigurationError(
      'Invalid configuration: PORT must be an integer from 1 to 65535.',
    );
  }
  return result.data;
}
