import { z } from 'zod';

const integer = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(min).max(max))
    .optional();
export const defaultConsentVersion = 'v1';
const schema = z.object({
  SUBSCRIPTION_EMAIL_PROVIDER: z.literal('mock').optional(),
  SUBSCRIPTION_ORGANISATION: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u)
    .optional(),
  SUBSCRIPTION_SENDER: z.email().optional(),
  SUBSCRIPTION_PUBLIC_BASE_URL: z
    .url({ protocol: /^https?$/ })
    .refine((value) => {
      const url = URL.parse(value);
      return Boolean(
        url &&
        url.pathname === '/' &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password,
      );
    })
    .optional(),
  SUBSCRIPTION_CONSENT_VERSION: z
    .string()
    .min(1)
    .max(48)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    .optional(),
  SUBSCRIPTION_CONFIRMATION_HOURS: integer(1, 168),
  SUBSCRIPTION_COOLDOWN_SECONDS: integer(60, 86400),
  SUBSCRIPTION_MAX_BODY_BYTES: integer(1024, 65536),
  SUBSCRIPTION_REQUESTS_PER_HOUR: integer(1, 10000),
  SUBSCRIPTION_ACTIONS_PER_MINUTE: integer(1, 10000),
});

export type SubscriptionSettings = z.infer<typeof schema>;

export function parseSubscriptionSettings(
  env: Record<string, string | undefined>,
  production: boolean,
) {
  const values = Object.fromEntries(
    Object.keys(schema.shape).flatMap((key) =>
      env[key] ? [[key, env[key]]] : [],
    ),
  );
  const parsed = schema.safeParse(values);
  if (!parsed.success)
    return { error: 'Invalid subscription configuration.' } as const;
  if (production && parsed.data.SUBSCRIPTION_EMAIL_PROVIDER) {
    return {
      error: 'Mock subscription email delivery is disabled in production.',
    } as const;
  }
  if (
    production &&
    parsed.data.SUBSCRIPTION_PUBLIC_BASE_URL &&
    new URL(parsed.data.SUBSCRIPTION_PUBLIC_BASE_URL).protocol !== 'https:'
  ) {
    return {
      error: 'Subscription public base URL must use HTTPS in production.',
    } as const;
  }
  return {
    settings: Object.keys(values).length ? parsed.data : undefined,
  } as const;
}
