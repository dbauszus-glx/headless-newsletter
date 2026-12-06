import { z } from 'zod';
import type { SqlExecutor } from '../db/database.js';
import { scopesSchema } from './scopes.js';
import type { Scope } from './scopes.js';
import { generateToken } from './tokens.js';

export const expirationSchema = z.iso
  .datetime({ offset: true })
  .refine((value) => Date.parse(value) > Date.now());
export const credentialInputSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}]+$/u)
    .refine((name) => !/hnl_[A-Za-z0-9_-]{43}/.test(name)),
  scopes: scopesSchema,
  expiresAt: expirationSchema,
});

export const credentialStatusSchema = z.enum(['active', 'revoked', 'expired']);
export const credentialPageQuery = z.strictObject({
  after: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(100))
    .optional(),
  status: credentialStatusSchema.optional(),
});

export type Principal = { credentialId: string; scopes: readonly Scope[] };
type CredentialRow = {
  id: string;
  name: string;
  scopes: Scope[];
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
};
type AuditContext = { requestId: string; actorId: string | null };

const projection = `id, COALESCE(data->>'name', 'Unnamed credential') AS name,
    scopes, created_at AS "createdAt", expires_at AS "expiresAt",
    last_used_at AS "lastUsedAt", revoked_at AS "revokedAt"`;

export function createCredentialRepository(db: SqlExecutor) {
  async function audit(
    context: AuditContext,
    action: string,
    outcome: 'allowed' | 'denied',
    resourceId: string | null = null,
  ) {
    await db.query(
      `INSERT INTO audit_events (data)
       VALUES (jsonb_build_object('action', $1::text, 'outcome', $2::text,
         'credentialId', $3::uuid, 'requestId', $4::uuid, 'resourceId', $5::uuid))`,
      [action, outcome, context.actorId, context.requestId, resourceId],
    );
  }

  return {
    audit,

    async auditAuthenticationFailure(requestId: string) {
      await db.query(
        `WITH budget AS (
           INSERT INTO auth_failure_audit_window (window_start, event_count)
           VALUES (date_trunc('minute', statement_timestamp()), 1)
           ON CONFLICT (singleton) DO UPDATE SET
             window_start = EXCLUDED.window_start,
             event_count = CASE
               WHEN auth_failure_audit_window.window_start < EXCLUDED.window_start THEN 1
               ELSE auth_failure_audit_window.event_count + 1 END
           WHERE auth_failure_audit_window.window_start < EXCLUDED.window_start
              OR (auth_failure_audit_window.window_start = EXCLUDED.window_start
                  AND auth_failure_audit_window.event_count < 20)
           RETURNING singleton
         )
         INSERT INTO audit_events (data)
         SELECT jsonb_build_object('action', 'authentication', 'outcome', 'denied',
           'credentialId', NULL, 'resourceId', NULL, 'requestId', $1::uuid)
         FROM budget`,
        [requestId],
      );
    },

    async authenticate(digest: string): Promise<Principal | null> {
      const [row] = await db.query<{ id: string; scopes: unknown }>(
        `UPDATE credentials SET last_used_at = GREATEST(last_used_at, clock_timestamp())
         WHERE token_hash = decode($1, 'hex')
           AND revoked_at IS NULL AND expires_at > clock_timestamp()
         RETURNING id, scopes`,
        [digest],
      );
      const scopes = scopesSchema.safeParse(row?.scopes);
      return row && scopes.success
        ? { credentialId: row.id, scopes: scopes.data }
        : null;
    },

    async list(
      context: AuditContext,
      input: z.output<typeof credentialPageQuery> = {},
    ) {
      const { after, limit = 50, status = 'active' } = input;
      if (after) {
        const [cursor] = await db.query(
          'SELECT 1 FROM credentials WHERE id = $1',
          [after],
        );
        if (!cursor) {
          await audit(context, 'credentials.list', 'denied');
          return null;
        }
      }
      const rows = await db.query<CredentialRow>(
        `WITH cursor AS (SELECT created_at FROM credentials WHERE id = $1::uuid)
         SELECT ${projection} FROM credentials
         WHERE ($1::uuid IS NULL OR created_at < (SELECT created_at FROM cursor)
           OR (created_at = (SELECT created_at FROM cursor) AND id > $1::uuid))
         AND CASE $2::text
           WHEN 'revoked' THEN revoked_at IS NOT NULL
           WHEN 'expired' THEN revoked_at IS NULL AND expires_at <= statement_timestamp()
           ELSE revoked_at IS NULL AND expires_at > statement_timestamp()
         END
         ORDER BY created_at DESC, id LIMIT $3`,
        [after ?? null, status, limit + 1],
      );
      await audit(context, 'credentials.list', 'allowed');
      const items = rows.slice(0, limit);
      return {
        items,
        nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
      };
    },

    async create(
      input: z.infer<typeof credentialInputSchema>,
      context: AuditContext,
    ) {
      const { token, digest } = generateToken();
      const [credential] = await db.query<CredentialRow>(
        `WITH issued AS (
           INSERT INTO credentials (token_hash, scopes, expires_at, data)
           SELECT decode($1, 'hex'), ARRAY(SELECT jsonb_array_elements_text($2::jsonb)),
             $3::timestamptz, jsonb_build_object('name', $4::text)
           WHERE $3::timestamptz > statement_timestamp()
             AND ($5::uuid IS NULL OR EXISTS (
               SELECT 1 FROM credentials AS actor WHERE actor.id = $5
                 AND actor.revoked_at IS NULL AND actor.expires_at > statement_timestamp()
                 AND actor.expires_at >= $3::timestamptz
                 AND 'credentials:manage' = ANY(actor.scopes)
                 AND ARRAY(SELECT jsonb_array_elements_text($2::jsonb)) <@ actor.scopes
               FOR SHARE OF actor
             ))
           RETURNING ${projection}
         ), logged AS (
           INSERT INTO audit_events (data)
           SELECT jsonb_build_object('action', 'credentials.create', 'outcome', 'allowed',
             'credentialId', $5::uuid, 'requestId', $6::uuid, 'resourceId', id)
           FROM issued
         )
         SELECT * FROM issued`,
        [
          digest,
          JSON.stringify(input.scopes),
          input.expiresAt,
          input.name,
          context.actorId,
          context.requestId,
        ],
      );
      return credential ? { credential, token } : null;
    },

    async revoke(id: string, context: AuditContext) {
      const [revoked] = await db.query<{ id: string }>(
        `WITH changed AS (
           UPDATE credentials AS target SET revoked_at = clock_timestamp()
           WHERE target.id = $1 AND target.revoked_at IS NULL
             AND ($2::uuid IS NULL OR EXISTS (
               SELECT 1 FROM credentials AS actor WHERE actor.id = $2
                 AND actor.revoked_at IS NULL AND actor.expires_at > statement_timestamp()
                 AND 'credentials:manage' = ANY(actor.scopes)
                 AND target.scopes <@ actor.scopes
             ))
           RETURNING target.id
         ), logged AS (
           INSERT INTO audit_events (data)
           SELECT jsonb_build_object('action', 'credentials.revoke', 'outcome', 'allowed',
             'credentialId', $2::uuid, 'requestId', $3::uuid, 'resourceId', id)
           FROM changed
         )
         SELECT id FROM changed`,
        [id, context.actorId, context.requestId],
      );
      return Boolean(revoked);
    },

    // The trusted CLI replaces an active credential with the same scopes and metadata.
    async rotate(id: string, expiresAt: string, requestId: string) {
      const { token, digest } = generateToken();
      const [credential] = await db.query<CredentialRow>(
        `WITH replaced AS (
           UPDATE credentials SET revoked_at = clock_timestamp()
           WHERE id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
             AND $2::timestamptz > statement_timestamp()
           RETURNING id, scopes, data
         ), issued AS (
           INSERT INTO credentials (token_hash, scopes, expires_at, data)
           SELECT decode($3, 'hex'), scopes, $2::timestamptz, data FROM replaced
           RETURNING ${projection}
         ), logged AS (
           INSERT INTO audit_events (data)
           SELECT jsonb_build_object('action', event.action, 'outcome', 'allowed', 'credentialId', NULL,
             'requestId', $4::uuid, 'resourceId', event.resource_id)
           FROM issued CROSS JOIN replaced
           CROSS JOIN LATERAL (VALUES ('credentials.create', issued.id),
             ('credentials.revoke', replaced.id)) AS event(action, resource_id)
         )
         SELECT * FROM issued`,
        [id, expiresAt, digest, requestId],
      );
      return credential ? { credential, token } : null;
    },
  };
}

export type CredentialRepository = ReturnType<
  typeof createCredentialRepository
>;
