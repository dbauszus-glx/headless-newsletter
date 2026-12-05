import { resolve } from 'node:path';
import { ConfigurationError, readConfig } from '../config.js';
import { createPostgresDatabase } from './database.js';
import { MigrationError, runMigrations, sqlState } from './migrations.js';

async function main() {
  const mode = process.argv[2];
  if (mode !== 'apply' && mode !== 'status')
    throw new MigrationError('Choose apply or status.');
  const { DATABASE_URL_DIRECT } = readConfig(process.env);
  if (!DATABASE_URL_DIRECT)
    throw new MigrationError('DATABASE_URL_DIRECT is required for migrations.');
  const db = createPostgresDatabase({
    connectionString: DATABASE_URL_DIRECT,
    max: 1,
  });
  try {
    const statuses = await runMigrations(db, resolve('migrations'), mode);
    for (const { name, status } of statuses) console.info(`${name}  ${status}`);
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  const message =
    error instanceof MigrationError || error instanceof ConfigurationError
      ? error.message
      : `Could not run migrations${sqlState(error)}. Check the database connection, role and migration directory.`;
  console.error(message);
  process.exitCode = 1;
});
