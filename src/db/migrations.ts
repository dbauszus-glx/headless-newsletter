import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { createPostgresDatabase } from './database.js';

const migrationName = /^(\d{4})_[a-z0-9_]+\.sql$/;
export class MigrationError extends Error {}

type Mode = 'apply' | 'status';
type History = { name: string; checksum: string };

export async function runMigrations(
  database: Pick<ReturnType<typeof createPostgresDatabase>, 'transaction'>,
  directory: string | URL,
  mode: Mode,
) {
  const names = (await readdir(directory))
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const versions = names.map((name) => migrationName.exec(name)?.[1]);
  if (
    !names.length ||
    versions.includes(undefined) ||
    new Set(versions).size !== names.length
  ) {
    throw new MigrationError(
      'Migration directory must contain uniquely versioned SQL files.',
    );
  }
  const migrations = await Promise.all(
    names.map(async (name) => {
      const sql = await readFile(
        directory instanceof URL
          ? new URL(name, directory)
          : join(directory, name),
        'utf8',
      );
      return {
        name,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    }),
  );

  return database.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await tx.query('SELECT pg_advisory_xact_lock(187942112, 1)');
    const [row] = await tx.query<{ present: boolean }>(
      `SELECT to_regclass(format('%I.schema_migrations', current_schema())) IS NOT NULL AS present`,
    );
    if (!row?.present && mode === 'apply') {
      await tx.query(`CREATE TABLE schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    }

    const history = row?.present
      ? await tx.query<History>(
          'SELECT name, checksum FROM schema_migrations ORDER BY name',
        )
      : [];
    for (const [index, applied] of history.entries()) {
      const local = migrations[index];
      if (local?.name !== applied.name) {
        throw new MigrationError(
          'Applied migration history differs from the ordered migration files.',
        );
      }
      if (local.checksum !== applied.checksum) {
        throw new MigrationError(
          `Applied migration checksum differs: ${local.name}.`,
        );
      }
    }

    const statuses = migrations.map(({ name }, index) => ({
      name,
      status: index < history.length ? 'applied' : 'pending',
    }));
    if (mode === 'apply') {
      for (const migration of migrations.slice(history.length)) {
        try {
          await tx.query(migration.sql);
          await tx.query(
            'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
            [migration.name, migration.checksum],
          );
        } catch (error) {
          throw new MigrationError(
            `Migration failed: ${migration.name}${sqlState(error)}. Pending changes were not committed.`,
          );
        }
      }
    }

    return statuses.map(({ name, status }) => ({
      name,
      status: mode === 'apply' && status === 'pending' ? 'applied now' : status,
    }));
  });
}

export function sqlState(error: unknown) {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9]{5}$/.test(error.code)
  ) {
    return ` (SQLSTATE ${error.code})`;
  }
  return '';
}
