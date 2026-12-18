-- Groups module: generic player groups (guilds, clans, parties, crews...).
-- A group belongs to a game and has a `kind` ('guild', 'clan', ...). A player can be in at
-- most one group of each kind per game. Every group has ranked roles (Roblox-style rank
-- 1..255), exactly one leader (the only member holding rank 255), free-form JSON data,
-- per-currency balances and an item inventory.

CREATE TABLE IF NOT EXISTS player_group (
  game_id         TEXT        NOT NULL REFERENCES game(game_id),
  group_id        UUID        NOT NULL DEFAULT gen_random_uuid(),
  kind            TEXT        NOT NULL,
  name            TEXT        NOT NULL,
  tag             TEXT,
  leader_id       TEXT        NOT NULL,
  default_role_id TEXT        NOT NULL,
  max_members     INT,                              -- NULL = unlimited
  member_count    INT         NOT NULL DEFAULT 0,
  data            JSONB       NOT NULL DEFAULT '{}'::jsonb,
  data_version    INT         NOT NULL DEFAULT 1,   -- bumped on every data write (optimistic concurrency)
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, group_id),
  CHECK (max_members IS NULL OR max_members >= 1),
  CHECK (member_count >= 0),
  CHECK (jsonb_typeof(data) = 'object'),
  CHECK (octet_length(data::text) <= 65536)
);
CREATE UNIQUE INDEX IF NOT EXISTS player_group_name_uidx ON player_group (game_id, kind, lower(name));
CREATE INDEX IF NOT EXISTS player_group_list_idx ON player_group (game_id, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS group_role (
  game_id     TEXT     NOT NULL,
  group_id    UUID     NOT NULL,
  role_id     TEXT     NOT NULL,
  name        TEXT     NOT NULL,
  rank        SMALLINT NOT NULL CHECK (rank BETWEEN 1 AND 255),
  permissions TEXT[]   NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, group_id, role_id),
  UNIQUE (game_id, group_id, rank),
  FOREIGN KEY (game_id, group_id) REFERENCES player_group (game_id, group_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS group_member (
  game_id   TEXT NOT NULL,
  group_id  UUID NOT NULL,
  kind      TEXT NOT NULL,
  player_id TEXT NOT NULL,
  role_id   TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, group_id, player_id),
  FOREIGN KEY (game_id, group_id) REFERENCES player_group (game_id, group_id) ON DELETE CASCADE,
  FOREIGN KEY (game_id, group_id, role_id) REFERENCES group_role (game_id, group_id, role_id)
);
-- one group per kind per player; also serves "which groups is this player in?"
CREATE UNIQUE INDEX IF NOT EXISTS group_member_kind_uidx ON group_member (game_id, player_id, kind);
CREATE INDEX IF NOT EXISTS group_member_role_idx ON group_member (game_id, group_id, role_id);

CREATE TABLE IF NOT EXISTS group_balance (
  game_id  TEXT   NOT NULL,
  group_id UUID   NOT NULL,
  currency TEXT   NOT NULL,
  amount   BIGINT NOT NULL DEFAULT 0 CHECK (amount >= 0),
  PRIMARY KEY (game_id, group_id, currency),
  FOREIGN KEY (game_id, group_id) REFERENCES player_group (game_id, group_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS group_item (
  game_id    TEXT   NOT NULL,
  group_id   UUID   NOT NULL,
  item_key   TEXT   NOT NULL,
  quantity   BIGINT NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, group_id, item_key),
  FOREIGN KEY (game_id, group_id) REFERENCES player_group (game_id, group_id) ON DELETE CASCADE
);

-- Idempotency for group mutations that must apply exactly once (create, balance, inventory).
CREATE TABLE IF NOT EXISTS group_event (
  game_id     TEXT  NOT NULL,
  event_id    TEXT  NOT NULL,           -- == Idempotency-Key
  fingerprint TEXT  NOT NULL,
  response    JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, event_id)
);
CREATE INDEX IF NOT EXISTS group_event_time_idx ON group_event (created_at);

-- Grant the new permissions to the system roles.
UPDATE role SET permissions = permissions || '{groups:read,groups:write}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer') AND NOT ('groups:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{groups:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('groups:read' = ANY (permissions));
