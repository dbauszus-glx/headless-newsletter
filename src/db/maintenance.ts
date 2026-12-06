import { randomUUID } from 'node:crypto';
import { ConfigurationError, readConfig } from '../config.js';
import { createPostgresDatabase } from './database.js';
import {
  maintenanceUsage,
  parseMaintenanceCommand,
} from './maintenance-command.js';
import { cleanExpiredTokens, reportAbandonedPending } from './retention.js';

async function main() {
  const args = parseMaintenanceCommand(process.argv.slice(2));
  if (!args) {
    console.error(maintenanceUsage);
    process.exitCode = 1;
    return;
  }
  // Maintenance uses its own least-privileged role, never the migration owner.
  const { DATABASE_URL_MAINTENANCE } = readConfig(process.env);
  if (!DATABASE_URL_MAINTENANCE)
    throw new ConfigurationError(
      'DATABASE_URL_MAINTENANCE is required for database maintenance.',
    );
  const db = createPostgresDatabase({
    connectionString: DATABASE_URL_MAINTENANCE,
    max: 1,
    statement_timeout: 30000,
  });
  try {
    const limit = args.limit ?? 500;
    const result =
      args.command === 'expired-tokens'
        ? await cleanExpiredTokens(
            db,
            args['grace-days'] ?? 7,
            limit,
            randomUUID(),
          )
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
