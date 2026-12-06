import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { credentialInputSchema, credentialPageQuery } from './credentials.js';
import type { CredentialRepository } from './credentials.js';
import { authenticate, requireScope } from './middleware.js';
import type { AuthEnv } from './middleware.js';

export const credentialsPath = '/api/v1/credentials';

export function registerCredentialRoutes(
  app: Hono<AuthEnv>,
  credentials?: CredentialRepository,
) {
  app.use(
    `${credentialsPath}/*`,
    authenticate(credentials),
    requireScope('credentials:manage', credentials),
  );

  app.get(credentialsPath, async (c) => {
    const principal = c.var.principal;
    if (!credentials || !principal)
      throw new Error('Credential service unavailable.');
    const query = credentialPageQuery.safeParse(c.req.query());
    const page =
      query.success &&
      (await credentials.list(
        {
          actorId: principal.credentialId,
          requestId: c.var.requestId,
        },
        query.data,
      ));
    return page
      ? c.json(page)
      : c.json(
          {
            error: {
              code: 'INVALID_INPUT',
              message: 'Invalid credential pagination parameters or cursor.',
              requestId: c.var.requestId,
            },
          },
          400,
        );
  });

  app.post(
    credentialsPath,
    bodyLimit({
      maxSize: 8192,
      onError: (c) =>
        c.json(
          {
            error: {
              code: 'INVALID_INPUT',
              message: 'Credential request is too large.',
              requestId: c.var.requestId,
            },
          },
          413,
        ),
    }),
    async (c) => {
      const principal = c.var.principal;
      if (!credentials || !principal)
        throw new Error('Credential service unavailable.');
      const body: unknown =
        c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() ===
        'application/json'
          ? await c.req.json().catch(() => null)
          : null;
      const parsed = credentialInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: {
              code: 'INVALID_INPUT',
              message:
                'Provide a name, explicit scopes and a future expiration.',
              requestId: c.var.requestId,
            },
          },
          400,
        );
      }
      const context = {
        actorId: principal.credentialId,
        requestId: c.var.requestId,
      };
      const issued = await credentials.create(parsed.data, context);
      if (!issued) {
        await credentials.audit(context, 'credentials.create', 'denied');
        return c.json(
          {
            error: {
              code: 'FORBIDDEN',
              message:
                'The requested credential exceeds the issuer permissions or lifetime.',
              requestId: c.var.requestId,
            },
          },
          403,
        );
      }
      return c.json(issued, 201);
    },
  );

  app.delete(`${credentialsPath}/:id`, async (c) => {
    const principal = c.var.principal;
    if (!credentials || !principal)
      throw new Error('Credential service unavailable.');
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) {
      return c.json(
        {
          error: {
            code: 'INVALID_INPUT',
            message: 'Provide a valid credential ID.',
            requestId: c.var.requestId,
          },
        },
        400,
      );
    }
    const context = {
      actorId: principal.credentialId,
      requestId: c.var.requestId,
    };
    if (!(await credentials.revoke(id.data, context))) {
      await credentials.audit(context, 'credentials.revoke', 'denied', id.data);
      return c.json(
        {
          error: {
            code: 'NOT_FOUND',
            message: 'Credential not found or already revoked.',
            requestId: c.var.requestId,
          },
        },
        404,
      );
    }
    return c.body(null, 204);
  });
}
