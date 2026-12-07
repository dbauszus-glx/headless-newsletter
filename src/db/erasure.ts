import type { createPostgresDatabase, SqlExecutor } from './database.js';
import type { SuppressionKeys } from '../subscriptions/suppression.js';

export const pendingRetentionDays = 30;

export const abandonedPending = `s.data->>'status' = 'pending'
    AND GREATEST(s.created_at, s.confirmation_requested_at) <= statement_timestamp() - $1::int * interval '24 hours'
    AND (s.confirmation_delivery_expires_at IS NULL OR s.confirmation_delivery_expires_at <= statement_timestamp())
    AND NOT EXISTS (
       SELECT 1 FROM tokens WHERE subscriber_id = s.id AND purpose = 'subscription_confirmation'
         AND consumed_at IS NULL AND expires_at > statement_timestamp()
    )`;

// Both commands perform the transition, capability removal and audit atomically.
const eraseSelected = `changed AS (
    UPDATE subscribers AS s SET data = erased_subscriber_data(s.data),
      erased_at = statement_timestamp(), updated_at = clock_timestamp(),
      confirmation_requested_at = NULL, confirmation_delivery_state = NULL,
      confirmation_delivery_expires_at = NULL, confirmation_delivery_attempts = 0
    FROM selected WHERE s.id = selected.id RETURNING s.id
  ), removed AS (
    DELETE FROM tokens USING changed WHERE tokens.subscriber_id = changed.id
  ), evidence AS (
    INSERT INTO subscription_events (subscriber_id, data)
    SELECT id, jsonb_build_object('action', 'erased') FROM changed
  )`;

export async function eraseAbandonedPending(
  db: SqlExecutor,
  limit: number,
  requestId: string,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error('Invalid erasure batch limit.');
  const [result] = await db.query<{ erased: number }>(
    `WITH selected AS (
       SELECT s.id FROM subscribers AS s WHERE ${abandonedPending}
       ORDER BY GREATEST(s.created_at, s.confirmation_requested_at), s.id
       LIMIT $2 FOR UPDATE OF s SKIP LOCKED
     ), ${eraseSelected}, totals AS (
       SELECT count(*)::int AS erased FROM changed
     ), audit AS (
       INSERT INTO audit_events (data)
       SELECT jsonb_build_object('action', 'maintenance.erasePending', 'outcome', 'allowed',
         'credentialId', NULL, 'requestId', $3::uuid, 'resourceId', NULL, 'erased', erased)
       FROM totals
     )
     SELECT erased FROM totals`,
    [pendingRetentionDays, limit, requestId],
  );
  if (!result) throw new Error('Pending erasure returned no counts.');
  return result;
}

export async function eraseSubscriber(
  db: Pick<ReturnType<typeof createPostgresDatabase>, 'transaction'>,
  id: string,
  requestId: string,
  keys?: SuppressionKeys,
) {
  return db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    // Serialise this operator action with signup, before any subscriber row lock.
    await tx.query('SELECT pg_advisory_xact_lock(187942112, 16)');
    const [subscriber] = await tx.query<{ email: string; status: string }>(
      `SELECT data->>'email' AS email, data->>'status' AS status FROM subscribers
       WHERE id = $1 AND erased_at IS NULL AND data->>'status' <> 'pending' FOR UPDATE`,
      [id],
    );
    if (!subscriber) return { erased: 0 };
    if (['bounced', 'complained'].includes(subscriber.status)) {
      if (!keys) throw new Error('Suppression keys are unavailable.');
      const proof = keys.proofs(subscriber.email)[keys.active];
      if (!proof) throw new Error('Active suppression key is unavailable.');
      await tx.query(
        `INSERT INTO suppression_keys (id, verifier) VALUES ($1, decode($2, 'hex'))
         ON CONFLICT (id) DO NOTHING`,
        [keys.active, proof.verifier],
      );
      const [registered] = await tx.query(
        "SELECT 1 FROM suppression_keys WHERE id = $1 AND verifier = decode($2, 'hex')",
        [keys.active, proof.verifier],
      );
      if (!registered)
        throw new Error(
          'Suppression key does not match its registered verifier.',
        );
      await tx.query(
        `INSERT INTO suppression_fingerprints (key_id, fingerprint)
         VALUES ($1, decode($2, 'hex')) ON CONFLICT DO NOTHING`,
        [keys.active, proof.fingerprint],
      );
    }

    const [result] = await tx.query<{ erased: number }>(
      `WITH selected AS (SELECT id FROM subscribers WHERE id = $1), ${eraseSelected}, audit AS (
         INSERT INTO audit_events (data)
         SELECT jsonb_build_object('action', 'maintenance.eraseSubscriber', 'outcome', 'allowed',
           'credentialId', NULL, 'requestId', $2::uuid, 'resourceId', id) FROM changed
       )
       SELECT count(*)::int AS erased FROM changed`,
      [id, requestId],
    );
    if (!result) throw new Error('Subscriber erasure returned no counts.');
    return result;
  });
}
