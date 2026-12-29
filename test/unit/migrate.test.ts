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
      'modules/stock/sql/007_stock_soft_delete.sql',
      'modules/serial/sql/008_serial_soft_delete.sql',
      'core/db/sql/009_game_soft_delete.sql',
      'modules/panel/sql/010_game_webhook.sql',
      'modules/panel/sql/011_game_roblox.sql',
      'modules/funnel/sql/012_funnel_init.sql',
      'modules/panel/sql/013_game_roblox_optional_key.sql',
      'modules/config/sql/014_game_config.sql',
      'modules/serial/sql/015_serial_stock_link_idx.sql',
      'modules/stock/sql/016_stock_ledger_key_id_idx.sql',
      'modules/serial/sql/017_serial_ledger_key_id_idx.sql',
      'core/db/sql/018_panel_access.sql',
      'modules/panel/sql/019_game_webhook_route.sql',
      'modules/images/sql/020_images.sql',
      'modules/groups/sql/021_group_leaderboards.sql',
      'modules/scripts/sql/022_scripts.sql',
      'modules/images/sql/025_image_expiry.sql',
      'modules/relay/sql/027_webhook_relay.sql',
      'modules/status/sql/028_feature_switch.sql',
      'modules/panel/sql/029_game_reset.sql',
      'modules/funnel/sql/030_funnel_platform.sql',
      'modules/events/sql/032_game_event.sql',
      'core/db/sql/033_drop_discord_bot.sql',
      'modules/links/sql/034_account_link.sql',
      'modules/deliveries/sql/035_player_delivery.sql',
      'modules/codes/sql/036_redeem_code.sql',
      'modules/codes/sql/037_redeem_code_prefix.sql',
    ]);
  });

  it('checksums ignore CRLF vs LF', () => {
    expect(migrationChecksum('a\r\nb\r\n')).toBe(migrationChecksum('a\nb\n'));
    expect(migrationChecksum('a')).not.toBe(migrationChecksum('b'));
  });
});
