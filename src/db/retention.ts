import type { SqlExecutor } from './database.js';

export async function cleanExpiredTokens(
  db: SqlExecutor,
  graceDays: number,
  limit: number,
  requestId: string,
) {
  const [result] = await db.query<{ deleted: number }>(
    `WITH batch AS (
       SELECT id FROM tokens
       WHERE expires_at < statement_timestamp() - $1::int * interval '24 hours'
       ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED
     ), deleted AS (
       DELETE FROM tokens USING batch WHERE tokens.id = batch.id RETURNING 1
     ), totals AS (
       SELECT count(*)::int AS deleted FROM deleted
     ), audit AS (
       INSERT INTO audit_events (data)
       SELECT jsonb_build_object('action', 'maintenance.expiredTokens', 'outcome', 'allowed',
         'credentialId', NULL, 'requestId', $3::uuid, 'resourceId', NULL, 'deleted', deleted)
       FROM totals
     )
     SELECT deleted FROM totals`,
    [graceDays, limit, requestId],
  );
  if (!result) throw new Error('Token cleanup returned no counts.');
  return result;
}

export async function reportAbandonedPending(
  db: SqlExecutor,
  retentionDays: number,
  limit: number,
) {
  const [result] = await db.query<{ candidates: number }>(
    `SELECT count(*)::int AS candidates FROM (
       SELECT s.id FROM subscribers AS s
       WHERE s.data->>'status' = 'pending'
         AND GREATEST(s.created_at, s.confirmation_requested_at, s.confirmation_delivery_expires_at)
             < statement_timestamp() - $1::int * interval '24 hours'
         AND NOT EXISTS (
           SELECT 1 FROM tokens WHERE subscriber_id = s.id
             AND purpose = 'subscription_confirmation' AND consumed_at IS NULL
             AND expires_at > statement_timestamp()
         )
       ORDER BY GREATEST(s.created_at, s.confirmation_requested_at, s.confirmation_delivery_expires_at), s.id
       LIMIT $2
     ) AS candidates`,
    [retentionDays, limit],
  );
  if (!result) throw new Error('Pending report returned no counts.');
  return result;
}
