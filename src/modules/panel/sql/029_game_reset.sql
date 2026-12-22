-- Reset a game's data from the panel (e.g. before an official launch), with a backup.
--   * game_reset      one row per reset or restore: who, what, how far it got
--   * game_reset_row  the backup: every erased row, as JSON, written by the same statement that
--                     erases it, so nothing is ever deleted without its copy
-- Backups expire (see RESET_BACKUP_DAYS in panel/reset.ts); the game_reset row stays as history.

CREATE TABLE IF NOT EXISTS game_reset (
  reset_id     BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game_id      TEXT        NOT NULL REFERENCES game(game_id),
  kind         TEXT        NOT NULL CHECK (kind IN ('reset', 'restore')),
  source_id    BIGINT      REFERENCES game_reset(reset_id),      -- restore: the backup it brings back
  items        TEXT[]      NOT NULL,
  done_items   TEXT[]      NOT NULL DEFAULT '{}',
  records      JSONB       NOT NULL DEFAULT '{}'::jsonb,         -- { item: rows in this backup }
  status       TEXT        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  error        TEXT,
  actor        TEXT        NOT NULL,
  actor_label  TEXT        NOT NULL,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),               -- stops moving if the process died
  finished_at  TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS game_reset_game_idx ON game_reset (game_id, reset_id DESC);
-- One at a time per game, whatever the number of API replicas.
CREATE UNIQUE INDEX IF NOT EXISTS game_reset_running_uidx ON game_reset (game_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS game_reset_row (
  id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reset_id BIGINT NOT NULL REFERENCES game_reset(reset_id) ON DELETE CASCADE,
  item     TEXT   NOT NULL,
  tbl      TEXT   NOT NULL,
  data     JSONB  NOT NULL
);
CREATE INDEX IF NOT EXISTS game_reset_row_read_idx ON game_reset_row (reset_id, item, tbl, id);
