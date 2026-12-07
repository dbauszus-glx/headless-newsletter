import { z } from 'zod';
import { subscriberEmail } from '../subscriptions/input.js';
import type { SqlExecutor } from './database.js';

const statuses = [
  'pending',
  'subscribed',
  'unsubscribed',
  'bounced',
  'complained',
] as const;
export const statusSchema = z.enum(statuses);

const jsonObject = z.record(z.string(), z.json());
const consentTimestampSchema = z.iso.datetime({ offset: true });
const subscriberSchema = z
  .object({
    email: subscriberEmail,
    status: statusSchema,
    consent: z
      .object({ confirmedAt: consentTimestampSchema.optional() })
      .catchall(z.json())
      .optional(),
    preferences: jsonObject.optional(),
    metadata: jsonObject.optional(),
  })
  .catchall(z.json());

const pageSchema = z.object({
  after: z.uuid().optional(),
  limit: z.int().min(1).max(100).default(50),
});
const searchSchema = pageSchema.extend({
  status: statusSchema.optional(),
  emailPrefix: z.string().trim().toLowerCase().min(1).max(254).optional(),
});

export type Subscriber = {
  id: string;
  data: z.output<typeof subscriberSchema>;
  created_at: Date;
  updated_at: Date;
};
type Recipient = { id: string; email: string };
type Status = z.output<typeof statusSchema>;

function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid subscriber input.');
  return parsed.data;
}

function page<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export function createSubscriberRepository(db: SqlExecutor) {
  return {
    // Internal fixture/import building block. Public signup uses the suppression-aware lifecycle.
    async create(input: unknown) {
      const data = validated(subscriberSchema, input);
      const [row] = await db.query<Subscriber>(
        'INSERT INTO subscribers (data) VALUES ($1::jsonb) RETURNING *',
        [JSON.stringify(data)],
      );
      if (!row) throw new Error('Subscriber insert returned no row.');
      return row;
    },

    async getById(id: string) {
      const [row] = await db.query<Subscriber>(
        `SELECT * FROM subscribers WHERE id = $1 AND data->>'status' <> 'erased'`,
        [validated(z.uuid(), id)],
      );
      return row ?? null;
    },

    async getByEmail(email: string) {
      const [row] = await db.query<Subscriber>(
        `SELECT * FROM subscribers WHERE erased_at IS NULL AND lower((data->>'email') COLLATE "C") = $1`,
        [validated(subscriberEmail, email)],
      );
      return row ?? null;
    },

    async search(input: z.input<typeof searchSchema> = {}) {
      const options = validated(searchSchema, input);
      const rows = await db.query<Subscriber>(
        `SELECT * FROM subscribers
         WHERE data->>'status' <> 'erased' AND ($1::uuid IS NULL OR id > $1)
           AND ($2::text IS NULL OR data->>'status' = $2)
           AND ($3::text IS NULL OR starts_with(lower((data->>'email') COLLATE "C"), $3))
         ORDER BY id LIMIT $4`,
        [
          options.after ?? null,
          options.status ?? null,
          options.emailPrefix ?? null,
          options.limit + 1,
        ],
      );
      return page(rows, options.limit);
    },

    async updateMetadata(
      id: string,
      patch: unknown,
      audit?: { credentialId: string; requestId: string },
    ) {
      const [row] = await db.query<Subscriber>(
        `WITH changed AS (
           UPDATE subscribers
           SET data = jsonb_set(data, '{metadata}', COALESCE(data->'metadata', '{}'::jsonb) || $2::jsonb),
               updated_at = clock_timestamp()
           WHERE id = $1 AND data->>'status' <> 'erased' RETURNING *
         ), logged AS (
           INSERT INTO audit_events (data)
           SELECT jsonb_build_object('action', 'subscribers.updateMetadata', 'outcome', 'allowed',
             'credentialId', $3::uuid, 'requestId', $4::uuid, 'resourceId', id)
           FROM changed WHERE $3::uuid IS NOT NULL
         )
         SELECT * FROM changed`,
        [
          validated(z.uuid(), id),
          JSON.stringify(validated(jsonObject, patch)),
          audit?.credentialId ?? null,
          audit?.requestId ?? null,
        ],
      );
      return row ?? null;
    },

    async history(id: string, input: z.input<typeof pageSchema> = {}) {
      const { after, limit } = validated(pageSchema, input);
      const rows = await db.query<{
        id: string;
        action: string | null;
        channel: string | null;
        source: string | null;
        consent_version: string | null;
        created_at: Date;
      }>(
        `SELECT id, data->>'action' AS action, data->>'channel' AS channel,
                data->>'source' AS source, data->>'consentVersion' AS consent_version, created_at
         FROM subscription_events
         WHERE subscriber_id = $1 AND ($2::uuid IS NULL OR (created_at, id) < (
           SELECT created_at, id FROM subscription_events WHERE subscriber_id = $1 AND id = $2
         ))
         ORDER BY created_at DESC, id DESC LIMIT $3`,
        [validated(z.uuid(), id), after ?? null, limit + 1],
      );
      return page(rows, limit);
    },

    async statistics() {
      const rows = await db.query<{ status: Status; count: string }>(
        `SELECT data->>'status' AS status, count(*)::text AS count
         FROM subscribers WHERE data->>'status' <> 'erased' GROUP BY 1`,
      );
      const counts: Record<Status, number> = {
        pending: 0,
        subscribed: 0,
        unsubscribed: 0,
        bounced: 0,
        complained: 0,
      };
      for (const row of rows) counts[row.status] = Number(row.count);
      return counts;
    },

    async eligibleRecipients(input: z.input<typeof pageSchema> = {}) {
      const { after, limit } = validated(pageSchema, input);
      const rows = await db.query<Recipient & { confirmed_at: string }>(
        `SELECT id, lower((data->>'email') COLLATE "C") AS email,
                data #>> '{consent,confirmedAt}' AS confirmed_at
         FROM subscribers
         WHERE data->>'status' = 'subscribed'
           AND jsonb_typeof(data #> '{consent,confirmedAt}') = 'string'
           AND data #>> '{consent,confirmedAt}' <> ''
           AND ($1::uuid IS NULL OR id > $1)
         ORDER BY id LIMIT $2`,
        [after ?? null, limit + 1],
      );
      const recipients = rows.flatMap(({ id, email, confirmed_at }) =>
        consentTimestampSchema.safeParse(confirmed_at).success
          ? [{ id, email }]
          : [],
      );
      const result = page(recipients, limit);
      return result.nextCursor || rows.length <= limit
        ? result
        : { ...result, nextCursor: rows.at(-1)?.id ?? null };
    },
  };
}
