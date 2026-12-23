-- Game events: what happened inside the game (trades, rare drops, bans...), logged by the game
-- servers and searched in the panel's Events tab. Append-only; old rows leave by retention.

-- Substring search. A trusted extension: the database owner can create it, no superuser needed.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- One row per type the game has used, created by the first event that names it. It holds the
-- setting (how long to keep), so it survives a data reset.
CREATE TABLE IF NOT EXISTS game_event_type (
  game_id        TEXT NOT NULL REFERENCES game(game_id),
  type           TEXT NOT NULL,
  retention_days INT  NOT NULL DEFAULT 90 CHECK (retention_days >= 0), -- 0 = forever
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, type)
);

CREATE TABLE IF NOT EXISTS game_event (
  game_id     TEXT NOT NULL,
  -- Made by the game server, once per event: a batch sent twice is stored once.
  event_id    TEXT NOT NULL,
  type        TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  message     TEXT,
  players     JSONB NOT NULL DEFAULT '[]', -- [{ id, name?, items: [...] }]; in a trade, items = what they gave
  items       JSONB NOT NULL DEFAULT '[]', -- items of the event itself, not of one player
  data        JSONB,                       -- anything else the game sent
  server_id   TEXT,
  -- Derived when written, for filtering and sorting. Lower case.
  item_count  BIGINT NOT NULL DEFAULT 0,   -- units, on every side
  player_refs TEXT[] NOT NULL DEFAULT '{}', -- names, and ids as '#123'
  item_refs   TEXT[] NOT NULL DEFAULT '{}', -- 'golden-crown #7 ', from every side
  search      TEXT NOT NULL DEFAULT '',     -- all of the above and data, as text
  PRIMARY KEY (game_id, event_id)
);

CREATE INDEX IF NOT EXISTS game_event_time_idx ON game_event (game_id, occurred_at DESC, event_id);
-- One type over time; also the retention sweep and the newest event of each type.
CREATE INDEX IF NOT EXISTS game_event_type_idx ON game_event (game_id, type, occurred_at DESC, event_id);
-- Every text filter goes through this one.
CREATE INDEX IF NOT EXISTS game_event_search_idx ON game_event USING gin (search gin_trgm_ops);

-- System roles: the same as the other game data modules.
UPDATE role SET permissions = permissions || '{events:read,events:write}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer', 'global:operator') AND NOT ('events:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{events:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('events:read' = ANY (permissions));
