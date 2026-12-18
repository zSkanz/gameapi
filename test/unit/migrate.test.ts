import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { listMigrations, migrationChecksum } from '../../src/core/db/migrate';

describe('migrations', () => {
  it('are identified by relative path and ordered by file name', async () => {
    const files = await listMigrations(path.resolve(__dirname, '../../src'));
    const ids = files.map((f) => f.id);
    expect(ids).toEqual([
      'core/db/sql/000_core_init.sql',
      'modules/stock/sql/001_init.sql',
      'modules/serial/sql/002_init.sql',
      'core/db/sql/003_access_control.sql',
      'core/db/sql/004_statement_timeout.sql',
      'modules/groups/sql/005_groups.sql',
      'modules/rap/sql/006_rap.sql',
    ]);
  });

  it('checksums ignore CRLF vs LF', () => {
    expect(migrationChecksum('a\r\nb\r\n')).toBe(migrationChecksum('a\nb\n'));
    expect(migrationChecksum('a')).not.toBe(migrationChecksum('b'));
  });
});
