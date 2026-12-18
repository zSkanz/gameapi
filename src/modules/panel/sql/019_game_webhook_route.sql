-- Optional per-channel Discord webhooks. A game can send each kind of panel action (stock,
-- groups, RAP, people and roles…) to its own Discord channel, or mute that kind. A channel
-- without a row here goes to the game's main webhook (game_webhook), so nothing changes for
-- a game that never sets one up.
CREATE TABLE IF NOT EXISTS game_webhook_route (
  game_id         TEXT NOT NULL REFERENCES game(game_id),
  channel         TEXT NOT NULL,            -- stock, serial, keys, groups, rap, funnels, config, roblox, access, game
  url             TEXT,                     -- bearer secret, write-only like game_webhook.url
  muted           BOOLEAN NOT NULL DEFAULT false,
  last_status     INT,
  last_error      TEXT,
  last_ok_at      TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  created_by      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, channel),
  CONSTRAINT game_webhook_route_target CHECK (muted OR url IS NOT NULL)
);
