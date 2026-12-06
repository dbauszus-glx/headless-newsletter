import { describe, expect, it } from 'vitest';
import { parseMaintenanceCommand } from '../src/db/maintenance-command.js';

describe('maintenance command parsing', () => {
  it('accepts each command with optional bounded options', () => {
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
