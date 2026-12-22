-- Feature switches: one row = that feature is turned OFF for the game's servers, by hand, from
-- the panel. No row = on, so a game nobody touched costs nothing.
CREATE TABLE IF NOT EXISTS game_feature_switch (
  game_id           TEXT NOT NULL REFERENCES game(game_id) ON DELETE CASCADE,
  feature           TEXT NOT NULL,
  reason            TEXT,          -- optional; game servers receive it
  disabled_by       TEXT NOT NULL, -- actor id, as in the ledgers
  disabled_by_label TEXT NOT NULL, -- e-mail or key name: shown in the panel only
  disabled_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, feature)
);
