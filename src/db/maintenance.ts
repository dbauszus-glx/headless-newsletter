import { parseArgs } from 'node:util';
import { z } from 'zod';
import { ConfigurationError, readConfig } from '../config.js';
import { createPostgresDatabase } from './database.js';
import { cleanExpiredTokens, reportAbandonedPending } from './retention.js';

const number = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));
const limit = number(1, 1000).optional();
const options = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('expired-tokens'),
    limit,
    'grace-days': number(1, 3650).optional(),
  }),
  z.strictObject({
    command: z.literal('pending-report'),
    limit,
    'retention-days': number(1, 3650).optional(),
  }),
]);

function parseCommand() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        limit: { type: 'string', multiple: true },
        'grace-days': { type: 'string', multiple: true },
        'retention-days': { type: 'string', multiple: true },
      },
    });
    if (
      positionals.length !== 1 ||
      Object.values(values).some((value) => value.length !== 1)
    )
      return null;
    const result = options.safeParse({
      command: positionals[0],
      ...Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, value[0]]),
      ),
    });
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseCommand();
  if (!args) {
    console.error(
      'Usage: npm run db:maintenance -- expired-tokens [--limit N] [--grace-days N]\n' +
        '       npm run db:maintenance -- pending-report [--limit N] [--retention-days N]',
    );
    process.exitCode = 1;
    return;
  }
  const { DATABASE_URL_DIRECT } = readConfig(process.env);
  if (!DATABASE_URL_DIRECT)
    throw new ConfigurationError(
      'DATABASE_URL_DIRECT is required for database maintenance.',
    );
  const db = createPostgresDatabase({
    connectionString: DATABASE_URL_DIRECT,
    max: 1,
    statement_timeout: 30000,
  });
  try {
    const limit = args.limit ?? 500;
    const result =
      args.command === 'expired-tokens'
        ? await cleanExpiredTokens(db, args['grace-days'] ?? 7, limit)
        : await reportAbandonedPending(db, args['retention-days'] ?? 90, limit);
    console.info(JSON.stringify(result));
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : 'Database maintenance failed. Check the connection, privileges and migration status.',
  );
  process.exitCode = 1;
});
