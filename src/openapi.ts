import { z } from 'zod';
import {
  credentialInputSchema,
  credentialStatusSchema,
} from './auth/credentials.js';
import { credentialsPath } from './auth/routes.js';
import { scopeSchema } from './auth/scopes.js';
import { subscribersPath } from './subscriptions/admin.js';
import {
  subscribePath,
  confirmPath,
  unsubscribePath,
  oneClickPath,
} from './subscriptions/public.js';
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
      'RATE_LIMITED',
      'BODY_TOO_LARGE',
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

const idParameter = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};
const tokenParameter = {
  name: 'token',
  in: 'query',
  required: true,
  schema: { type: 'string' },
};
const pageParameters = [
  { name: 'after', in: 'query', schema: { type: 'string', format: 'uuid' } },
  {
    name: 'limit',
    in: 'query',
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  },
];
const metadata = { type: 'object', additionalProperties: true };
const tokenBody = {
  type: 'object',
  required: ['token'],
  properties: { token: { type: 'string' } },
  additionalProperties: false,
};
const formContent = (schema: object) => ({
  'application/x-www-form-urlencoded': { schema },
  'multipart/form-data': { schema },
});
const jsonBody = (schema: object) => ({
  required: true,
  content: { 'application/json': { schema } },
});
const linkBody = {
  required: true,
  content: { ...jsonBody(tokenBody).content, ...formContent(tokenBody) },
};
const htmlContent = { 'text/html': { schema: { type: 'string' } } };

function subscriptionResponse(description: string, error = false) {
  const response = jsonResponse(
    description,
    error
      ? z.toJSONSchema(errorSchema)
      : z.toJSONSchema(z.object({ message: z.string() })),
  );
  return { ...response, content: { ...response.content, ...htmlContent } };
}

const publicErrors = {
  400: subscriptionResponse('Invalid request or link.', true),
  413: subscriptionResponse('Request body exceeds the configured limit.', true),
  429: {
    ...subscriptionResponse(
      'Request budget exhausted. Valid unsubscribe tokens bypass the miss budget.',
      true,
    ),
    headers: {
      ...jsonResponse('', {}).headers,
      'Retry-After': { schema: { type: 'integer' } },
    },
  },
  503: subscriptionResponse('Subscription operation unavailable.', true),
};

const adminResponses = {
  ...credentialResponses,
  400: jsonResponse('Invalid subscriber request.', z.toJSONSchema(errorSchema)),
  404: jsonResponse('Subscriber not found.', z.toJSONSchema(errorSchema)),
};
const subscriberStatus = z.enum([
  'pending',
  'subscribed',
  'unsubscribed',
  'bounced',
  'complained',
]);
const subscriberSummary = z.object({
  id: z.uuid(),
  email: z.email(),
  status: subscriberStatus,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const subscriberDetail = {
  ...z.toJSONSchema(subscriberSummary),
  required: [...Object.keys(subscriberSummary.shape), 'metadata'],
  properties: { ...z.toJSONSchema(subscriberSummary).properties, metadata },
};
const cursor = z.uuid().nullable();
const eventSchema = z.object({
  id: z.uuid(),
  action: z.string().nullable(),
  channel: z.string().nullable(),
  source: z.string().nullable(),
  consentVersion: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
const consentDate = z.iso.datetime({ offset: true }).nullable();
const statistics = z.record(subscriberStatus, z.number().int().nonnegative());

function linkPage(operationId: string, description: string) {
  return {
    operationId,
    description,
    parameters: [tokenParameter],
    responses: {
      200: {
        description: 'HTML form requiring an explicit POST.',
        content: htmlContent,
      },
      400: { description: 'Invalid link.', content: htmlContent },
    },
  };
}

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
    [subscribePath]: {
      post: {
        operationId: 'requestSubscription',
        description:
          'Request asynchronous double opt-in processing. Accepted responses never disclose registration or suppression status. Forms use consent=on or consent=true.',
        requestBody: {
          required: true,
          content: {
            ...formContent({
              type: 'object',
              required: ['email', 'consent'],
              additionalProperties: false,
              properties: {
                email: { type: 'string', format: 'email' },
                consent: { type: 'string', enum: ['on', 'true'] },
                source: { type: 'string', maxLength: 80 },
              },
            }),
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'consent'],
                additionalProperties: false,
                properties: {
                  email: { type: 'string', format: 'email' },
                  consent: { const: true },
                  source: { type: 'string', maxLength: 80 },
                  metadata,
                },
              },
            },
          },
        },
        responses: {
          202: subscriptionResponse('Request accepted.'),
          ...publicErrors,
        },
      },
    },
    [confirmPath]: {
      get: linkPage(
        'showSubscriptionConfirmation',
        'Display a confirmation form without changing subscriber state.',
      ),
      post: {
        operationId: 'confirmSubscription',
        requestBody: linkBody,
        responses: {
          200: subscriptionResponse('Subscription confirmed.'),
          ...publicErrors,
        },
      },
    },
    [unsubscribePath]: {
      get: linkPage(
        'showUnsubscribe',
        'Display an unsubscribe form without changing subscriber state.',
      ),
      post: {
        operationId: 'unsubscribe',
        requestBody: linkBody,
        responses: {
          200: subscriptionResponse('Unsubscribe request processed.'),
          ...publicErrors,
        },
      },
    },
    [oneClickPath]: {
      post: {
        operationId: 'oneClickUnsubscribe',
        description:
          'Process an RFC 8058 one-click request without redirect or authentication.',
        parameters: [tokenParameter],
        requestBody: {
          required: true,
          content: formContent({
            type: 'object',
            required: ['List-Unsubscribe'],
            additionalProperties: false,
            properties: { 'List-Unsubscribe': { const: 'One-Click' } },
          }),
        },
        responses: {
          200: jsonResponse('Unsubscribe request processed.', {
            type: 'object',
            required: ['message'],
            properties: { message: { type: 'string' } },
          }),
          ...publicErrors,
        },
      },
    },
    [subscribersPath]: {
      get: {
        operationId: 'listSubscribers',
        description:
          'Requires subscribers:read. The email filter is a literal prefix.',
        security: credentialSecurity,
        parameters: [
          ...pageParameters,
          { name: 'emailPrefix', in: 'query', schema: { type: 'string' } },
          {
            name: 'status',
            in: 'query',
            schema: z.toJSONSchema(subscriberStatus),
          },
        ],
        responses: {
          200: jsonResponse(
            'Subscriber summaries.',
            z.toJSONSchema(
              z.object({
                items: z.array(subscriberSummary),
                nextCursor: cursor,
              }),
            ),
          ),
          ...adminResponses,
        },
      },
    },
    [`${subscribersPath}/stats`]: {
      get: {
        operationId: 'getSubscriberStatistics',
        description: 'Requires subscribers:stats.',
        security: credentialSecurity,
        responses: {
          200: jsonResponse(
            'Counts by subscription status.',
            z.toJSONSchema(z.object({ counts: statistics })),
          ),
          ...adminResponses,
        },
      },
    },
    [`${subscribersPath}/{id}`]: {
      get: {
        operationId: 'getSubscriber',
        description: 'Requires subscribers:read.',
        security: credentialSecurity,
        parameters: [idParameter],
        responses: {
          200: jsonResponse('Subscriber details.', subscriberDetail),
          ...adminResponses,
        },
      },
    },
    [`${subscribersPath}/{id}/history`]: {
      get: {
        operationId: 'getSubscriptionHistory',
        description: 'Requires subscribers:read.',
        security: credentialSecurity,
        parameters: [idParameter, ...pageParameters],
        responses: {
          200: jsonResponse(
            'Current consent and recorded events.',
            z.toJSONSchema(
              z.object({
                consent: z.object({
                  version: z.string().nullable(),
                  requestedAt: consentDate,
                  confirmedAt: consentDate,
                  withdrawnAt: consentDate,
                }),
                items: z.array(eventSchema),
                nextCursor: cursor,
              }),
            ),
          ),
          ...adminResponses,
        },
      },
    },
    [`${subscribersPath}/{id}/metadata`]: {
      patch: {
        operationId: 'updateSubscriberMetadata',
        description:
          'Requires subscribers:manage. Merges top-level metadata keys only.',
        security: credentialSecurity,
        parameters: [idParameter],
        requestBody: jsonBody({
          type: 'object',
          required: ['metadata'],
          properties: { metadata },
          additionalProperties: false,
        }),
        responses: {
          204: { description: 'Metadata updated.' },
          413: jsonResponse(
            'Request body exceeds the configured limit.',
            z.toJSONSchema(errorSchema),
          ),
          ...adminResponses,
        },
      },
    },
    [`${subscribersPath}/{id}/unsubscribe`]: {
      post: {
        operationId: 'adminUnsubscribe',
        description:
          'Requires subscribers:manage. Suppression status is preserved.',
        security: credentialSecurity,
        parameters: [idParameter],
        responses: {
          204: { description: 'Unsubscribe processed.' },
          ...adminResponses,
        },
      },
    },
    [credentialsPath]: {
      get: {
        operationId: 'listCredentials',
        description:
          'Requires credentials:manage. Lists active credentials by default, ordered by creation time descending then ID ascending.',
        security: credentialSecurity,
        parameters: [
          ...pageParameters,
          {
            name: 'status',
            in: 'query',
            schema: {
              ...z.toJSONSchema(credentialStatusSchema),
              default: 'active',
            },
          },
        ],
        responses: {
          200: jsonResponse(
            'Credential metadata without secrets.',
            z.toJSONSchema(
              z.object({ items: z.array(credential), nextCursor: cursor }),
            ),
          ),
          400: jsonResponse(
            'Invalid pagination parameters or unknown cursor.',
            z.toJSONSchema(errorSchema),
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
        description:
          'Checks database connectivity and the migration history required by this build. Results are not cacheable.',
        responses: {
          200: jsonResponse(
            'The database is reachable and the required migrations are recorded.',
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
