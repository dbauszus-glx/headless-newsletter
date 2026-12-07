import { createHash, randomBytes } from 'node:crypto';
import type { SqlExecutor } from '../db/database.js';
import { confirmationEmail } from './email.js';
import type { DeliveryOutcome, EmailProvider } from './email.js';
import type { SuppressionKeys } from './suppression.js';
import type { SubscriptionInput } from './input.js';

type Action = 'subscribe' | 'confirm' | 'unsubscribe';
type Audit = { credentialId: string; requestId: string };
export type SubscriptionOptions = {
  organisation: string;
  sender: string;
  baseUrl: string;
  confirmationHours: number;
  cooldownSeconds: number;
  consentVersion: string;
};

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function token() {
  return `hns_${randomBytes(32).toString('base64url')}`;
}

export function createLifecycle(db: SqlExecutor, keys?: SuppressionKeys) {
  // All state-changing paths lock the subscriber before touching token rows.
  async function unsubscribe(value: string, audit?: Audit) {
    const [found] = await db.query<{ id: string }>(
      `WITH target AS (
         SELECT id FROM subscribers WHERE id = $2::uuid AND data->>'status' <> 'erased'
         UNION ALL
         SELECT subscriber_id FROM tokens WHERE token_hash = decode($1, 'hex')
           AND purpose = 'unsubscribe' AND expires_at > clock_timestamp()
       ), changed AS (
         UPDATE subscribers AS s SET
           data = jsonb_set(
             jsonb_set(s.data - 'confirmationTokenId', '{status}',
               to_jsonb(CASE WHEN s.data->>'status' IN ('bounced', 'complained')
                             THEN s.data->>'status' ELSE 'unsubscribed' END)),
             '{consent}', COALESCE(s.data->'consent', '{}'::jsonb) ||
               jsonb_build_object('withdrawnAt', statement_timestamp())),
           updated_at = clock_timestamp()
         FROM target WHERE s.id = target.id
           AND s.data->>'status' <> 'erased'
           AND (s.data->>'status' IN ('pending', 'subscribed')
                OR s.data #>> '{consent,withdrawnAt}' IS NULL)
         RETURNING s.id, s.data #>> '{consent,version}' AS consent_version
       ), event AS (
         INSERT INTO subscription_events (subscriber_id, data)
         SELECT id, jsonb_strip_nulls(jsonb_build_object('action', 'unsubscribed', 'channel',
           CASE WHEN $3::uuid IS NULL THEN 'public' ELSE 'admin' END,
           'consentVersion', consent_version)) FROM changed
       ), logged AS (
         INSERT INTO audit_events (data)
         SELECT jsonb_build_object('action', 'subscribers.unsubscribe', 'outcome', 'allowed',
           'credentialId', $3::uuid, 'requestId', $4::uuid, 'resourceId', id)
         FROM target WHERE $3::uuid IS NOT NULL
       )
       SELECT id FROM target`,
      [
        audit ? null : digest(value),
        audit ? value : null,
        audit?.credentialId ?? null,
        audit?.requestId ?? null,
      ],
    );
    return Boolean(found);
  }

  return {
    unsubscribe,

    async takeBudget(action: Action, limit: number) {
      const [row] = await db.query<{ accepted: boolean }>(
        `INSERT INTO subscription_request_budgets (action, window_start, request_count)
         VALUES ($1, date_trunc(CASE WHEN $1 = 'subscribe' THEN 'hour' ELSE 'minute' END, statement_timestamp()), 1)
         ON CONFLICT (action) DO UPDATE SET window_start = EXCLUDED.window_start,
           request_count = CASE WHEN subscription_request_budgets.window_start < EXCLUDED.window_start
                                THEN 1 ELSE subscription_request_budgets.request_count + 1 END
         WHERE subscription_request_budgets.window_start < EXCLUDED.window_start
           OR (subscription_request_budgets.window_start = EXCLUDED.window_start
               AND subscription_request_budgets.request_count < $2)
         RETURNING true AS accepted`,
        [action, limit],
      );
      return row?.accepted === true;
    },

    async requestSubscription(
      input: SubscriptionInput,
      options: SubscriptionOptions,
      provider: EmailProvider,
    ) {
      if (!keys) throw new Error('Suppression keys are unavailable.');
      const confirmation = token();
      const unsubscribeToken = token();
      const tokenId = crypto.randomUUID();
      const [pending] = await db.query<{ id: string }>(
        `WITH pending AS (
           INSERT INTO subscribers (
             data, confirmation_requested_at, confirmation_delivery_state,
             confirmation_delivery_expires_at, confirmation_delivery_attempts
           )
           SELECT jsonb_build_object('email', $1::text, 'status', 'pending',
             'consent', jsonb_strip_nulls(jsonb_build_object('requestedAt', statement_timestamp(), 'source', $2::text, 'version', $9::text)),
             'metadata', $3::jsonb, 'confirmationTokenId', $4::uuid), statement_timestamp(), 'sending',
             statement_timestamp() + $7::int * interval '1 hour', 1
           WHERE subscription_identity_allowed($10::jsonb)
           ON CONFLICT (lower((data->>'email') COLLATE "C")) WHERE erased_at IS NULL DO UPDATE SET
             data = subscribers.data || jsonb_build_object('status', 'pending',
               'consent', EXCLUDED.data->'consent', 'confirmationTokenId', $4::uuid),
             updated_at = clock_timestamp(), confirmation_requested_at = EXCLUDED.confirmation_requested_at,
             confirmation_delivery_state = EXCLUDED.confirmation_delivery_state,
             confirmation_delivery_expires_at = EXCLUDED.confirmation_delivery_expires_at,
             confirmation_delivery_attempts = CASE
               WHEN subscribers.data->>'status' = 'pending'
                 AND subscribers.confirmation_delivery_expires_at > statement_timestamp()
               THEN subscribers.confirmation_delivery_attempts + 1 ELSE 1 END
           WHERE subscribers.data->>'status' IN ('pending', 'unsubscribed')
             AND (subscribers.confirmation_requested_at IS NULL
               OR subscribers.confirmation_requested_at <= statement_timestamp() - $5::int * interval '1 second')
             AND (subscribers.data->>'status' = 'unsubscribed'
               OR subscribers.confirmation_delivery_expires_at IS NULL
               OR subscribers.confirmation_delivery_expires_at <= statement_timestamp()
               OR (subscribers.confirmation_delivery_state = 'definitive_failure'
                 AND subscribers.confirmation_delivery_attempts < 3))
           RETURNING id, confirmation_delivery_expires_at
         ), issued AS (
           INSERT INTO tokens (id, subscriber_id, token_hash, purpose, expires_at, data)
           SELECT $4::uuid, id, decode($6, 'hex'), 'subscription_confirmation',
             confirmation_delivery_expires_at, '{"delivery":"sending"}'::jsonb FROM pending
           UNION ALL
           SELECT gen_random_uuid(), id, decode($8, 'hex'), 'unsubscribe',
             statement_timestamp() + interval '5 years', '{}'::jsonb FROM pending
         ), event AS (
           INSERT INTO subscription_events (subscriber_id, data)
           SELECT id, jsonb_strip_nulls(jsonb_build_object('action', 'requested', 'source', $2::text, 'consentVersion', $9::text))
           FROM pending
         )
         SELECT id FROM pending`,
        [
          input.email,
          input.source ?? null,
          JSON.stringify(input.metadata ?? {}),
          tokenId,
          options.cooldownSeconds,
          digest(confirmation),
          options.confirmationHours,
          digest(unsubscribeToken),
          options.consentVersion,
          JSON.stringify(keys.proofs(input.email)),
        ],
      );
      if (!pending) return;

      let status: DeliveryOutcome['status'];
      try {
        const outcome = await provider.send(
          confirmationEmail(
            options,
            input.email,
            confirmation,
            unsubscribeToken,
          ),
        );
        status = outcome.status;
      } catch {
        status = 'ambiguous';
      }

      // Finalise the reserved attempt without overwriting a later request.
      await db.query(
        `WITH target AS MATERIALIZED (
           SELECT id FROM subscribers WHERE id = $1 FOR UPDATE
         ), current_attempt AS (
           UPDATE subscribers AS s SET confirmation_delivery_state = $3
           FROM target WHERE s.id = target.id AND s.data->>'confirmationTokenId' = $2::text
         )
         UPDATE tokens AS t SET data = jsonb_set(t.data, '{delivery}', to_jsonb($3::text))
         FROM target WHERE t.id = $2::uuid AND t.subscriber_id = target.id`,
        [pending.id, tokenId, status],
      );
    },

    async confirm(value: string) {
      const [row] = await db.query<{ id: string }>(
        `WITH candidate AS (
           SELECT id, subscriber_id, expires_at FROM tokens WHERE token_hash = decode($1, 'hex')
             AND purpose = 'subscription_confirmation' AND consumed_at IS NULL
             AND expires_at > statement_timestamp()
         ), confirmed AS (
           UPDATE subscribers AS s SET
             data = jsonb_set(jsonb_set(s.data - 'confirmationTokenId', '{status}', '"subscribed"'),
               '{consent}', s.data->'consent' || jsonb_build_object('confirmedAt', statement_timestamp())),
             updated_at = clock_timestamp()
           FROM candidate AS t WHERE s.id = t.subscriber_id AND s.data->>'status' = 'pending'
             AND s.data->>'confirmationTokenId' = t.id::text AND t.expires_at > clock_timestamp()
             AND s.confirmation_delivery_state IS DISTINCT FROM 'definitive_failure'
           RETURNING s.id, t.id AS token_id, s.data #>> '{consent,version}' AS consent_version
         ), consumed AS (
           UPDATE tokens SET consumed_at = statement_timestamp()
           FROM confirmed WHERE tokens.id = confirmed.token_id
         ), event AS (
           INSERT INTO subscription_events (subscriber_id, data)
           SELECT id, jsonb_strip_nulls(jsonb_build_object('action', 'confirmed',
             'consentVersion', consent_version)) FROM confirmed
         )
         SELECT id FROM confirmed`,
        [digest(value)],
      );
      return Boolean(row);
    },
  };
}
export type Lifecycle = ReturnType<typeof createLifecycle>;
