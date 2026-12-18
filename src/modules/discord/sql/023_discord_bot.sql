-- One Discord bot per game, created by the game's owner in the Discord Developer Portal and
-- linked here. Discord delivers slash commands to /v1/discord/interactions/<game_id> over HTTPS
-- (the Interactions Endpoint), so no gateway process runs and any replica can answer.
--
-- Its own table, like game_roblox: bot_token is a secret that goes in and never comes back out.

CREATE TABLE IF NOT EXISTS discord_bot (
  game_id             TEXT        PRIMARY KEY REFERENCES game(game_id),
  application_id      TEXT        NOT NULL,          -- digits; General Information -> Application ID
  public_key          TEXT        NOT NULL,          -- hex; General Information -> Public Key
  bot_token           TEXT,                          -- Bot -> Token; only needed to register commands
  guild_id            TEXT,                          -- register commands in one server (instant) instead of globally
  enabled             BOOLEAN     NOT NULL DEFAULT true,
  permissions         TEXT[]      NOT NULL DEFAULT '{images:read,images:write,groups:read,rap:read,scripts:run}',
  builtins            JSONB       NOT NULL DEFAULT '{"image": true, "leaderboard": true, "rap": true}'::jsonb,
  commands            JSONB       NOT NULL DEFAULT '[]'::jsonb, -- custom commands bound to game scripts
  interactions        BIGINT      NOT NULL DEFAULT 0,
  last_interaction_at TIMESTAMPTZ,
  last_error          TEXT,
  last_error_at       TIMESTAMPTZ,
  last_sync_at        TIMESTAMPTZ,
  last_sync_error     TEXT,
  created_by          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (application_id)
);
