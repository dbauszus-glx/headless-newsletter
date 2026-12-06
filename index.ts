import { waitUntil } from '@vercel/functions';
import type { Hono } from 'hono';
import { createApp } from './src/api.js';
import { readConfig } from './src/config.js';

// Vercel discovers the Hono import and serves the default export.
export default createApp(readConfig(process.env), undefined, undefined, {
  waitUntil,
}) satisfies Pick<Hono, 'fetch'>;
