import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };

export const serviceInfo = { name: pkg.name, version: pkg.version };
export const healthPath = '/api/v1/health';
export const openApiPath = '/api/v1/openapi.json';

export const serviceSchema = z.object({
  name: z.string(),
  version: z.string(),
});
export const healthSchema = z.object({ status: z.literal('ok') });
const errorSchema = z.object({
  error: z.object({
    code: z.enum(['INVALID_QUERY', 'NOT_FOUND', 'INTERNAL_ERROR']),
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

export const openApi = {
  openapi: '3.1.0',
  info: { title: serviceInfo.name, version: serviceInfo.version },
  paths: {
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
