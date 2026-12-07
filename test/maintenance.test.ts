import { describe, expect, it } from 'vitest';
import { parseMaintenanceCommand } from '../src/db/maintenance-command.js';

describe('maintenance command parsing', () => {
  it('accepts each command with optional bounded options', () => {
    expect(parseMaintenanceCommand(['erase-pending', '--limit', '1'])).toEqual({
      command: 'erase-pending',
      limit: 1,
    });
    expect(
      parseMaintenanceCommand([
        'erase-subscriber',
        '--id',
        '00000000-0000-4000-8000-000000000001',
        '--confirm',
      ]),
    ).toEqual({
      command: 'erase-subscriber',
      id: '00000000-0000-4000-8000-000000000001',
      confirm: true,
    });
    expect(parseMaintenanceCommand(['expired-tokens'])).toEqual({
      command: 'expired-tokens',
    });
    expect(
      parseMaintenanceCommand([
        'expired-tokens',
        '--limit',
        '1000',
        '--grace-days',
        '7',
      ]),
    ).toEqual({ command: 'expired-tokens', limit: 1000, 'grace-days': 7 });
    expect(
      parseMaintenanceCommand([
        'pending-report',
        '--limit=1',
        '--retention-days=3650',
      ]),
    ).toEqual({ command: 'pending-report', limit: 1, 'retention-days': 3650 });
  });

  it.each([
    [[]],
    [['unknown']],
    [['erase-pending', '--retention-days', '1']],
    [['erase-pending', '--limit', '1001']],
    [['erase-subscriber', '--id', '00000000-0000-4000-8000-000000000001']],
    [['erase-subscriber', '--id', 'invalid', '--confirm']],
    [['expired-tokens', 'pending-report']],
    [['expired-tokens', '--limit', '0']],
    [['expired-tokens', '--limit', '1001']],
    [['expired-tokens', '--limit', '1.5']],
    [['expired-tokens', '--limit', '-1']],
    [['expired-tokens', '--grace-days', '0']],
    [['expired-tokens', '--limit', '1', '--limit', '2']],
    [['expired-tokens', '--retention-days', '90']],
    [['pending-report', '--grace-days', '7']],
    [['pending-report', '--retention-days', '3651']],
    [['expired-tokens', '--unknown', '1']],
    [['expired-tokens', '--limit']],
  ])('rejects %j', (args) => {
    expect(parseMaintenanceCommand(args)).toBeNull();
  });
});
