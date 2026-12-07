import { randomUUID } from 'node:crypto';
import { ConfigurationError, readConfig } from '../config.js';
import { createPostgresDatabase } from './database.js';
import {
  maintenanceUsage,
  parseMaintenanceCommand,
} from './maintenance-command.js';
import {
  eraseAbandonedPending,
  eraseSubscriber,
  pendingRetentionDays,
} from './erasure.js';
import { cleanExpiredTokens, reportAbandonedPending } from './retention.js';

async function main() {
  const args = parseMaintenanceCommand(process.argv.slice(2));
  if (!args) {
    console.error(maintenanceUsage);
    process.exitCode = 1;
    return;
  }
  const config = readConfig(process.env);
  const variable =
    args.command === 'erase-subscriber' || args.command === 'erase-pending'
      ? 'DATABASE_URL_ERASURE'
      : 'DATABASE_URL_MAINTENANCE';
  const connectionString = config[variable];
  if (!connectionString)
    throw new ConfigurationError(
      `${variable} is required for this maintenance command.`,
    );
  const db = createPostgresDatabase({
    connectionString,
    max: 1,
    statement_timeout: 30000,
  });
  try {
    const requestId = randomUUID();
    switch (args.command) {
      case 'expired-tokens':
        console.info(
          JSON.stringify(
            await cleanExpiredTokens(
              db,
              args['grace-days'] ?? 7,
              args.limit ?? 500,
              requestId,
            ),
          ),
        );
        break;
      case 'pending-report':
        console.info(
          JSON.stringify(
            await reportAbandonedPending(
              db,
              args['retention-days'] ?? pendingRetentionDays,
              args.limit ?? 500,
            ),
          ),
        );
        break;
      case 'erase-pending':
        console.info(
          JSON.stringify(
            await eraseAbandonedPending(db, args.limit ?? 500, requestId),
          ),
        );
        break;
      case 'erase-subscriber':
        console.info(
          JSON.stringify(
            await eraseSubscriber(
              db,
              args.id,
              requestId,
              config.suppressionKeys,
            ),
          ),
        );
        break;
    }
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
