export const requiredMigrations = [
  '0001_initial.sql',
  '0002_authentication.sql',
  '0003_subscriber_lifecycle.sql',
  '0004_withdrawal_document_reserve.sql',
  '0005_confirmation_delivery.sql',
  '0006_confirmation_document_reserve.sql',
  '0007_maintenance_pagination.sql',
  '0008_subscriber_erasure.sql',
] as const;

export const migrationNamesQuery = 'SELECT name FROM schema_migrations';

export function assertSchemaReady(rows: { name: string }[]) {
  const applied = new Set(rows.map(({ name }) => name));
  if (requiredMigrations.some((name) => !applied.has(name))) {
    throw new Error('Required database migrations are missing.');
  }
}
