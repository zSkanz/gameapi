-- What a game's codes start with (NH-K7M2-Q9XA-4TBW), so the game can tell them from its own without
-- asking the API. The prefix is part of redeem_code.code: changing it leaves the codes already made as they are.
CREATE TABLE IF NOT EXISTS redeem_code_settings (
  game_id    TEXT        PRIMARY KEY REFERENCES game(game_id),
  prefix     TEXT        NOT NULL DEFAULT '' CHECK (prefix ~ '^([A-Z0-9]{2,8})?$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The prefixes still in use.
CREATE INDEX IF NOT EXISTS redeem_code_expiry_idx ON redeem_code (game_id, expires_at) INCLUDE (code) WHERE deleted_at IS NULL;
