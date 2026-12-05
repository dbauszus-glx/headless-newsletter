import { serve } from '@hono/node-server';
import { createApp } from './api.js';
import { readConfig, readPort } from './config.js';

const config = readConfig({
  ...process.env,
  NODE_ENV: process.env.NODE_ENV ?? 'development',
});
const port = readPort(process.env.PORT);

serve(
  { fetch: createApp(config).fetch, hostname: '127.0.0.1', port },
  (info) => {
    console.info(JSON.stringify({ event: 'server_started', port: info.port }));
  },
);
