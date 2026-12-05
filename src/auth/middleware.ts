import { createMiddleware } from 'hono/factory';
import type { RequestIdVariables } from 'hono/request-id';
import type { CredentialRepository, Principal } from './credentials.js';
import type { Scope } from './scopes.js';
import { bearerDigest } from './tokens.js';

export type AuthEnv = {
  Variables: RequestIdVariables & { principal?: Principal };
};

export function authenticate(
  credentials:
    | Pick<CredentialRepository, 'authenticate' | 'auditAuthenticationFailure'>
    | undefined,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const digest = bearerDigest(c.req.header('Authorization'));
    const principal = digest ? await credentials?.authenticate(digest) : null;
    if (!principal) {
      // An audit outage must not authenticate a request or change an invalid credential's response.
      try {
        await credentials?.auditAuthenticationFailure(c.var.requestId);
      } catch {
        console.error(
          JSON.stringify({
            event: 'authentication_audit_unavailable',
            requestId: c.var.requestId,
          }),
        );
      }
      c.header('WWW-Authenticate', 'Bearer realm="headless-newsletter"');
      return c.json(
        {
          error: {
            code: 'UNAUTHENTICATED',
            message: 'A valid bearer credential is required.',
            requestId: c.var.requestId,
          },
        },
        401,
      );
    }
    c.set('principal', principal);
    await next();
  });
}

export function requireScope(
  scope: Scope,
  credentials: Pick<CredentialRepository, 'audit'> | undefined,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const principal = c.var.principal;
    if (!principal?.scopes.includes(scope)) {
      if (principal) {
        await credentials?.audit(
          { requestId: c.var.requestId, actorId: principal.credentialId },
          `scope.require:${scope}`,
          'denied',
        );
      }
      return c.json(
        {
          error: {
            code: 'FORBIDDEN',
            message: 'The credential does not have the required permission.',
            requestId: c.var.requestId,
          },
        },
        403,
      );
    }
    await next();
  });
}
