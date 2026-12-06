import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { CredentialRepository } from '../auth/credentials.js';
import { authenticate, requireScope } from '../auth/middleware.js';
import type { AuthEnv } from '../auth/middleware.js';
import type {
  createSubscriberRepository,
  Subscriber,
} from '../db/subscribers.js';
import { statusSchema } from '../db/subscribers.js';
import { metadataSchema } from './input.js';
import type { Lifecycle } from './lifecycle.js';

export const subscribersPath = '/api/v1/subscribers';

type AdminContext = Context<AuthEnv>;
type Repository = ReturnType<typeof createSubscriberRepository>;

const pageQuery = z.strictObject({
  after: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(100))
    .optional(),
});
const searchQuery = pageQuery.extend({
  status: statusSchema.optional(),
  emailPrefix: z.string().trim().min(1).max(254).optional(),
});
const metadataBody = z.strictObject({ metadata: metadataSchema });

function problem(
  c: AdminContext,
  code: string,
  message: string,
  status: 400 | 404 | 413,
) {
  return c.json(
    { error: { code, message, requestId: c.var.requestId } },
    status,
  );
}

function adminContext(c: AdminContext) {
  const principal = c.var.principal;
  if (!principal) throw new Error('Authenticated principal missing.');
  return { credentialId: principal.credentialId, requestId: c.var.requestId };
}

function summary(row: Subscriber) {
  return {
    id: row.id,
    email: row.data.email,
    status: row.data.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function detail(row: Subscriber) {
  return { ...summary(row), metadata: row.data.metadata ?? {} };
}

export function registerSubscriberAdminRoutes(
  app: Hono<AuthEnv>,
  credentials: CredentialRepository | undefined,
  subscribers: Repository | undefined,
  lifecycle: Lifecycle | undefined,
  maxBodyBytes: number,
) {
  app.use(`${subscribersPath}/*`, authenticate(credentials));
  const read = requireScope('subscribers:read', credentials);
  const manage = requireScope('subscribers:manage', credentials);

  async function audit(
    c: AdminContext,
    action: string,
    id: string | null = null,
    found = true,
  ) {
    const { credentialId, requestId } = adminContext(c);
    await credentials?.audit(
      { actorId: credentialId, requestId },
      action,
      found ? 'allowed' : 'denied',
      id,
    );
  }

  app.get(subscribersPath, read, async (c) => {
    if (!subscribers) throw new Error('Subscriber repository unavailable.');
    const query = searchQuery.safeParse(c.req.query());
    if (!query.success)
      return problem(
        c,
        'INVALID_INPUT',
        'Invalid subscriber search parameters.',
        400,
      );
    const { items, nextCursor } = await subscribers.search(query.data);
    await audit(c, 'subscribers.list');
    return c.json({ items: items.map(summary), nextCursor });
  });

  app.get(
    `${subscribersPath}/stats`,
    requireScope('subscribers:stats', credentials),
    async (c) => {
      if (!subscribers) throw new Error('Subscriber repository unavailable.');
      const counts = await subscribers.statistics();
      await audit(c, 'subscribers.statistics');
      return c.json({ counts });
    },
  );

  app.get(`${subscribersPath}/:id`, read, async (c) => {
    if (!subscribers) throw new Error('Subscriber repository unavailable.');
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success)
      return problem(c, 'INVALID_INPUT', 'Invalid subscriber ID.', 400);
    const row = await subscribers.getById(id.data);
    await audit(c, 'subscribers.read', id.data, Boolean(row));
    return row
      ? c.json(detail(row))
      : problem(c, 'NOT_FOUND', 'Subscriber not found.', 404);
  });

  app.get(`${subscribersPath}/:id/history`, read, async (c) => {
    if (!subscribers) throw new Error('Subscriber repository unavailable.');
    const id = z.uuid().safeParse(c.req.param('id'));
    const query = pageQuery.safeParse(c.req.query());
    if (!id.success || !query.success)
      return problem(c, 'INVALID_INPUT', 'Invalid history request.', 400);
    const row = await subscribers.getById(id.data);
    if (!row) {
      await audit(c, 'subscribers.history', id.data, false);
      return problem(c, 'NOT_FOUND', 'Subscriber not found.', 404);
    }
    const { items, nextCursor } = await subscribers.history(
      id.data,
      query.data,
    );
    await audit(c, 'subscribers.history', id.data);
    const consent = row.data.consent;
    const recorded = (value: unknown) =>
      typeof value === 'string' &&
      z.iso.datetime({ offset: true }).safeParse(value).success
        ? value
        : null;
    return c.json({
      consent: {
        version: typeof consent?.version === 'string' ? consent.version : null,
        requestedAt: recorded(consent?.requestedAt),
        confirmedAt: recorded(consent?.confirmedAt),
        withdrawnAt: recorded(consent?.withdrawnAt),
      },
      items: items.map(
        ({ id, action, channel, source, consent_version, created_at }) => ({
          id,
          action,
          channel,
          source,
          consentVersion: consent_version,
          createdAt: created_at,
        }),
      ),
      nextCursor,
    });
  });

  app.patch(
    `${subscribersPath}/:id/metadata`,
    manage,
    bodyLimit({
      maxSize: maxBodyBytes,
      onError: (c) =>
        problem(c, 'BODY_TOO_LARGE', 'Request body is too large.', 413),
    }),
    async (c) => {
      if (!subscribers) throw new Error('Subscriber repository unavailable.');
      const id = z.uuid().safeParse(c.req.param('id'));
      const body =
        c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() ===
        'application/json'
          ? await c.req.json().catch(() => null)
          : null;
      const input = metadataBody.safeParse(body);
      if (!id.success || !input.success)
        return problem(
          c,
          'INVALID_INPUT',
          'Provide a subscriber ID and a bounded metadata object.',
          400,
        );

      try {
        const row = await subscribers.updateMetadata(
          id.data,
          input.data.metadata,
          adminContext(c),
        );
        if (row) return c.body(null, 204);
        await audit(c, 'subscribers.updateMetadata', id.data, false);
        return problem(c, 'NOT_FOUND', 'Subscriber not found.', 404);
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'constraint' in error &&
          error.constraint === 'subscriber_document_size'
        ) {
          return problem(
            c,
            'INVALID_INPUT',
            'The resulting subscriber document is too large.',
            400,
          );
        }
        throw error;
      }
    },
  );

  app.post(`${subscribersPath}/:id/unsubscribe`, manage, async (c) => {
    if (!lifecycle) throw new Error('Subscription service unavailable.');
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success)
      return problem(c, 'INVALID_INPUT', 'Invalid subscriber ID.', 400);
    if (await lifecycle.unsubscribe(id.data, adminContext(c)))
      return c.body(null, 204);
    await audit(c, 'subscribers.unsubscribe', id.data, false);
    return problem(c, 'NOT_FOUND', 'Subscriber not found.', 404);
  });
}
