-- Account links: which account of an outside platform (any provider: a chat app, a website, a
-- store...) belongs to which players of a game. Made with a one-time code: one side creates it,
-- the other side confirms it.

CREATE TABLE IF NOT EXISTS account_link (
  game_id     TEXT        NOT NULL REFERENCES game(game_id),
  provider    TEXT        NOT NULL,
  external_id TEXT        NOT NULL,
  player_id   TEXT        NOT NULL,
  created_by  TEXT        NOT NULL,          -- the key that confirmed the code
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  active      BOOLEAN     NOT NULL,          -- the player who gets what is sent to the account
  PRIMARY KEY (game_id, player_id, provider) -- a player has one account per provider; an account, many players
);
CREATE INDEX IF NOT EXISTS account_link_account_idx ON account_link (game_id, provider, external_id, created_at, player_id);
CREATE UNIQUE INDEX IF NOT EXISTS account_link_active_idx ON account_link (game_id, provider, external_id) WHERE active;

CREATE TABLE IF NOT EXISTS account_link_code (
  game_id     TEXT        NOT NULL REFERENCES game(game_id),
  code        TEXT        NOT NULL,
  side        TEXT        NOT NULL CHECK (side IN ('player', 'account')), -- who created it
  provider    TEXT        NOT NULL,
  subject_id  TEXT        NOT NULL,          -- the creator: a player id, or an external id
  created_by  TEXT        NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_by     TEXT,                          -- the other side's id; kept so a retried confirm gets its answer
  PRIMARY KEY (game_id, code)
);
CREATE INDEX IF NOT EXISTS account_link_code_subject_idx ON account_link_code (game_id, side, provider, subject_id);
CREATE INDEX IF NOT EXISTS account_link_code_expiry_idx ON account_link_code (game_id, expires_at);

-- System roles: the same as the other game data modules.
UPDATE role SET permissions = permissions || '{links:read,links:player,links:account}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer', 'global:operator') AND NOT ('links:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{links:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('links:read' = ANY (permissions));
