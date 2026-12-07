import { parseArgs } from 'node:util';
import { z } from 'zod';

const number = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(min).max(max));
const limit = number(1, 1000).optional();
const options = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('expired-tokens'),
    limit,
    'grace-days': number(1, 3650).optional(),
  }),
  z.strictObject({ command: z.literal('erase-pending'), limit }),
  z.strictObject({
    command: z.literal('erase-subscriber'),
    id: z.uuid(),
    confirm: z.literal(true),
  }),
  z.strictObject({
    command: z.literal('pending-report'),
    limit,
    'retention-days': number(1, 3650).optional(),
  }),
]);

export type MaintenanceCommand = z.output<typeof options>;

export const maintenanceUsage =
  'Usage: npm run db:maintenance -- expired-tokens [--limit N] [--grace-days N]\n' +
  '       npm run db:maintenance -- pending-report [--limit N] [--retention-days N]\n' +
  '       npm run db:maintenance -- erase-pending [--limit N]\n' +
  '       npm run db:maintenance -- erase-subscriber --id UUID --confirm';

export function parseMaintenanceCommand(
  args: string[],
): MaintenanceCommand | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        id: { type: 'string', multiple: true },
        confirm: { type: 'boolean', multiple: true },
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
