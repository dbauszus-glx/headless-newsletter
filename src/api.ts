import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';
import { validator } from 'hono/validator';
import { z } from 'zod';
import type { readConfig } from './config.js';
import { createCredentialRepository } from './auth/credentials.js';
import type { AuthEnv } from './auth/middleware.js';
import { registerCredentialRoutes } from './auth/routes.js';
import { createRuntimeDatabase } from './db/database.js';
import {
  healthPath,
  openApi,
  openApiPath,
  readinessPath,
  serviceInfo,
} from './openapi.js';

const healthQuerySchema = z.strictObject({});

export function createApp(
  config: ReturnType<typeof readConfig>,
  probe?: () => Promise<void>,
  credentials?: ReturnType<typeof createCredentialRepository>,
) {
  const db = createRuntimeDatabase(config.DATABASE_URL, config.DATABASE_DRIVER);
  probe ??= db?.checkConnection;
  credentials ??= db && createCredentialRepository(db);
  const app = new Hono<AuthEnv>();

  app.use(requestId({ headerName: '' }));
  app.use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
      referrerPolicy: 'no-referrer',
      strictTransportSecurity:
        config.NODE_ENV === 'production' ? 'max-age=31536000' : false,
    }),
  );
  app.use(async (c, next) => {
    const started = performance.now();
    c.header('X-Request-Id', c.var.requestId);
    await next();
    const entry = JSON.stringify({
      event: 'http_request',
      requestId: c.var.requestId,
      status: c.res.status,
      durationMs: Math.round(performance.now() - started),
    });
    if (c.res.status >= 500) console.error(entry);
    else console.info(entry);
  });

  app.get('/', (c) => c.json(serviceInfo));
  app.get(
    healthPath,
    validator('query', (query, c) => {
      if (!healthQuerySchema.safeParse(query).success) {
        return c.json(
          {
            error: {
              code: 'INVALID_QUERY',
              message: 'This endpoint accepts no query parameters.',
              requestId: c.var.requestId,
            },
          },
          400,
        );
      }
      return {};
    }),
    (c) => c.json({ status: 'ok' }),
  );
  app.get(readinessPath, async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      if (probe) {
        await probe();
        return c.json({ status: 'ready' }, 200);
      }
    } catch {
      // Provider and driver errors can contain sensitive configuration.
    }
    return c.json(
      {
        error: {
          code: 'NOT_READY',
          message: 'The application is not ready.',
          requestId: c.var.requestId,
        },
      },
      503,
    );
  });
  app.get(openApiPath, (c) => c.json(openApi));

  registerCredentialRoutes(app, credentials);

  app.notFound((c) =>
    c.json(
      {
        error: {
          code: 'NOT_FOUND',
          message: 'Route not found.',
          requestId: c.var.requestId,
        },
      },
      404,
    ),
  );
  app.onError((_error, c) =>
    c.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred.',
          requestId: c.var.requestId,
        },
      },
      500,
    ),
  );

  return app;
}
