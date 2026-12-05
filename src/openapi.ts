import { z } from 'zod';
import { credentialInputSchema } from './auth/credentials.js';
import { credentialsPath } from './auth/routes.js';
import { scopeSchema } from './auth/scopes.js';
import pkg from '../package.json' with { type: 'json' };

export const serviceInfo = { name: pkg.name, version: pkg.version };
export const healthPath = '/api/v1/health';
export const readinessPath = '/api/v1/ready';
export const openApiPath = '/api/v1/openapi.json';

export const serviceSchema = z.object({
  name: z.string(),
  version: z.string(),
});
export const healthSchema = z.object({ status: z.literal('ok') });
const errorSchema = z.object({
  error: z.object({
    code: z.enum([
      'INVALID_QUERY',
      'NOT_FOUND',
      'INTERNAL_ERROR',
      'NOT_READY',
      'UNAUTHENTICATED',
      'FORBIDDEN',
      'INVALID_INPUT',
    ]),
    message: z.string(),
    requestId: z.uuid(),
  }),
});

function jsonResponse(description: string, schema: object) {
  return {
    description,
    headers: {
      'X-Request-Id': {
        description: 'Server-generated request identifier.',
        schema: { type: 'string', format: 'uuid' },
      },
    },
    content: { 'application/json': { schema } },
  };
}

const internalError = jsonResponse(
  'Unexpected application error.',
  z.toJSONSchema(errorSchema),
);

const authenticationRequired = {
  ...jsonResponse(
    'A valid bearer credential is required.',
    z.toJSONSchema(errorSchema),
  ),
  headers: {
    ...jsonResponse('', {}).headers,
    'WWW-Authenticate': { schema: { type: 'string' } },
  },
};
const forbidden = jsonResponse(
  'The required permission or delegation authority is missing.',
  z.toJSONSchema(errorSchema),
);
const invalidInput = jsonResponse(
  'Invalid credential input.',
  z.toJSONSchema(errorSchema),
);
const credential = z.object({
  id: z.uuid(),
  name: z.string(),
  scopes: z.array(scopeSchema),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
const credentialSecurity = [{ bearerAuth: [] }];
const credentialResponses = {
  401: authenticationRequired,
  403: forbidden,
  500: internalError,
};

export const openApi = {
  openapi: '3.1.0',
  info: { title: serviceInfo.name, version: serviceInfo.version },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'A scoped API credential.',
      },
    },
  },
  paths: {
    [credentialsPath]: {
      get: {
        operationId: 'listCredentials',
        description: 'Requires credentials:manage.',
        security: credentialSecurity,
        responses: {
          200: jsonResponse(
            'Credential metadata without secrets.',
            z.toJSONSchema(z.object({ items: z.array(credential) })),
          ),
          ...credentialResponses,
        },
      },
      post: {
        operationId: 'createCredential',
        description:
          'Requires credentials:manage. The new credential is limited to the issuer’s scopes and expiration.',
        security: credentialSecurity,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: z.toJSONSchema(credentialInputSchema),
            },
          },
        },
        responses: {
          201: jsonResponse(
            'The token is returned once. Store it securely.',
            z.toJSONSchema(z.object({ credential, token: z.string() })),
          ),
          400: invalidInput,
          413: jsonResponse(
            'Credential request exceeds 8 KiB.',
            z.toJSONSchema(errorSchema),
          ),
          ...credentialResponses,
        },
      },
    },
    [`${credentialsPath}/{id}`]: {
      delete: {
        operationId: 'revokeCredential',
        description:
          'Requires credentials:manage and the scopes of the target credential.',
        security: credentialSecurity,
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        responses: {
          204: { description: 'Credential revoked.' },
          400: invalidInput,
          404: jsonResponse(
            'Credential unavailable or already revoked.',
            z.toJSONSchema(errorSchema),
          ),
          ...credentialResponses,
        },
      },
    },
    '/': {
      get: {
        operationId: 'getServiceInfo',
        responses: {
          200: jsonResponse(
            'Service information.',
            z.toJSONSchema(serviceSchema),
          ),
          500: internalError,
        },
      },
    },
    [healthPath]: {
      get: {
        operationId: 'getHealth',
        description:
          'Application liveness. This endpoint accepts no query parameters.',
        responses: {
          200: jsonResponse(
            'The application is running.',
            z.toJSONSchema(healthSchema),
          ),
          400: jsonResponse(
            'Unexpected query parameters.',
            z.toJSONSchema(errorSchema),
          ),
          500: internalError,
        },
      },
    },
    [readinessPath]: {
      get: {
        operationId: 'getReadiness',
        description: 'Checks database connectivity. Results are not cacheable.',
        responses: {
          200: jsonResponse(
            'The database is reachable.',
            z.toJSONSchema(z.object({ status: z.literal('ready') })),
          ),
          503: jsonResponse(
            'The application is not ready.',
            z.toJSONSchema(errorSchema),
          ),
          500: internalError,
        },
      },
    },
    [openApiPath]: {
      get: {
        operationId: 'getOpenApi',
        responses: {
          200: jsonResponse('The OpenAPI 3.1 document.', { type: 'object' }),
          500: internalError,
        },
      },
    },
  },
};
