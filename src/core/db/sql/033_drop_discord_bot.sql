-- The per-game Discord bot is no longer part of the API (it lived in modules/discord, migrations
-- 023, 024 and 026). Drops its settings, bot tokens included, and forgets those migrations.
-- On a new database there is nothing to drop.
DROP TABLE IF EXISTS discord_bot;

DELETE FROM schema_migrations
 WHERE filename IN (
   'modules/discord/sql/023_discord_bot.sql',
   'modules/discord/sql/024_discord_bot_access.sql',
   'modules/discord/sql/026_discord_bot_language.sql'
 );
