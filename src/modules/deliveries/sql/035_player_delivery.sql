-- Deliveries: rewards a service leaves for a player, handed over by the game server that has the
-- player. Rows are never purged: the idempotency key must keep a reward from being created twice.

CREATE TABLE IF NOT EXISTS player_delivery (
  delivery_id     UUID        PRIMARY KEY,
  game_id         TEXT        NOT NULL REFERENCES game(game_id),
  idempotency_key TEXT        NOT NULL,
  request_hash    TEXT        NOT NULL,
  player_id       TEXT,                       -- NULL = its account is not linked to a player yet
  provider        TEXT,                       -- set when it was addressed to an account
  external_id     TEXT,
  rewards         JSONB       NOT NULL,       -- [{ type, ...anything the game understands }]
  reason          TEXT,
  source          TEXT,
  status          TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'canceled')),
  expires_at      TIMESTAMPTZ,                -- a pending row past this reads as 'expired'
  created_by      TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_by    TEXT,
  delivered_at    TIMESTAMPTZ,
  canceled_by     TEXT,
  canceled_at     TIMESTAMPTZ,
  cancel_reason   TEXT,
  UNIQUE (game_id, idempotency_key),
  CHECK ((provider IS NULL) = (external_id IS NULL)),
  CHECK (player_id IS NOT NULL OR external_id IS NOT NULL)
);
-- What game servers ask for all the time.
CREATE INDEX IF NOT EXISTS player_delivery_pending_idx ON player_delivery (game_id, player_id, created_at, delivery_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS player_delivery_player_idx ON player_delivery (game_id, player_id, created_at DESC);
-- Also finds what waits for an account when it is linked.
CREATE INDEX IF NOT EXISTS player_delivery_account_idx ON player_delivery (game_id, provider, external_id, created_at DESC) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS player_delivery_time_idx ON player_delivery (game_id, created_at DESC);

UPDATE role SET permissions = permissions || '{deliveries:read,deliveries:create,deliveries:confirm}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer', 'global:operator') AND NOT ('deliveries:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{deliveries:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('deliveries:read' = ANY (permissions));
