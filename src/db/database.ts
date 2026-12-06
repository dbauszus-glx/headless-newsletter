import { neon } from '@neondatabase/serverless';
import { Pool } from 'pg';
import type { PoolConfig, QueryResult } from 'pg';
import { assertSchemaReady, migrationNamesQuery } from './schema.js';

type Parameter = string | number | boolean | null;
type Row = Record<string, unknown>;

export interface SqlExecutor {
  query<T extends Row = Row>(
    text: string,
    parameters?: Parameter[],
  ): Promise<T[]>;
}

interface Statement {
  text: string;
  parameters?: Parameter[];
}

export function createNeonDatabase(url: string) {
  const sql = neon(url);

  return {
    async query<T extends Row = Row>(
      text: string,
      parameters?: Parameter[],
    ): Promise<T[]> {
      return (await sql.query(text, parameters)) as T[];
    },
    // All statements run in one transaction, but cannot depend on earlier results in JS.
    transaction(statements: Statement[]) {
      return sql.transaction(
        statements.map(({ text, parameters }) => sql.query(text, parameters)),
      );
    },
    async checkSchema() {
      const rows = (await sql.query(migrationNamesQuery, [], {
        fetchOptions: { signal: AbortSignal.timeout(3000) },
      })) as { name: string }[];
      assertSchemaReady(rows);
    },
  };
}

function resultRows<T extends Row>(result: QueryResult<T> | QueryResult<T>[]) {
  return Array.isArray(result) ? (result.at(-1)?.rows ?? []) : result.rows;
}

export function createPostgresDatabase(config: PoolConfig) {
  const pool = new Pool({ max: 4, connectionTimeoutMillis: 3000, ...config });
  // Idle client failures must not become unhandled events or emit driver details.
  pool.on('error', () => {
    console.error(JSON.stringify({ event: 'database_idle_connection_error' }));
  });

  return {
    async query<T extends Row = Row>(
      text: string,
      parameters?: Parameter[],
    ): Promise<T[]> {
      return resultRows(await pool.query<T>(text, parameters));
    },
    async transaction<T>(
      work: (connection: SqlExecutor) => Promise<T>,
    ): Promise<T> {
      const client = await pool.connect();
      let discard = false;
      const onClientError = () => {
        discard = true;
      };
      client.on('error', onClientError);
      try {
        await client.query('BEGIN');
        const result = await work({
          async query<R extends Row = Row>(
            text: string,
            parameters?: Parameter[],
          ) {
            return resultRows(await client.query<R>(text, parameters));
          },
        });
        const commit = await client.query('COMMIT');
        if (commit.command !== 'COMMIT')
          throw new Error('Database transaction did not commit.');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.removeListener('error', onClientError);
        client.release(discard);
      }
    },
    close: () => pool.end(),
  };
}

export function createRuntimeDatabase(
  url?: string,
  driver: 'neon' | 'postgres' = 'neon',
) {
  if (!url) return undefined;
  if (driver === 'neon') return createNeonDatabase(url);

  const db = createPostgresDatabase({
    connectionString: url,
    query_timeout: 3000,
    statement_timeout: 3000,
    allowExitOnIdle: true,
  });
  return {
    ...db,
    async checkSchema() {
      assertSchemaReady(await db.query<{ name: string }>(migrationNamesQuery));
    },
  };
}
