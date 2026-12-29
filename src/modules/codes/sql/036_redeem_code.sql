-- One-time redeem codes: a service creates one with its rewards, whoever types it in the game
-- first gets them. Redeeming creates a delivery (035), which is what the game gives and confirms.
-- Rows are never purged: the idempotency key must keep a code from being created twice.

CREATE TABLE IF NOT EXISTS redeem_code (
  code_id         UUID        PRIMARY KEY,
  game_id         TEXT        NOT NULL REFERENCES game(game_id),
  code            TEXT        NOT NULL,      -- without hyphens. Kept as text: a repeated create must return it
  idempotency_key TEXT        NOT NULL,
  request_hash    TEXT        NOT NULL,
  rewards         JSONB       NOT NULL,
  reason          TEXT,
  source          TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_by      TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  redeemed_by     TEXT,                      -- player id
  redeemed_at     TIMESTAMPTZ,
  delivery_id     UUID        REFERENCES player_delivery(delivery_id),
  canceled_by     TEXT,
  canceled_at     TIMESTAMPTZ,
  cancel_reason   TEXT,
  deleted_by      TEXT,                      -- deleted = hidden from the lists; an unused one is canceled too
  deleted_at      TIMESTAMPTZ,
  UNIQUE (game_id, code),
  UNIQUE (game_id, idempotency_key),
  CHECK (redeemed_at IS NULL OR canceled_at IS NULL)
);
CREATE INDEX IF NOT EXISTS redeem_code_time_idx ON redeem_code (game_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS redeem_code_player_idx ON redeem_code (game_id, redeemed_by, created_at DESC) WHERE redeemed_by IS NOT NULL;

UPDATE role SET permissions = permissions || '{codes:read,codes:create,codes:redeem}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer', 'global:operator') AND NOT ('codes:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{codes:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('codes:read' = ANY (permissions));
