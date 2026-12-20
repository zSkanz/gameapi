-- Webhook relay: game servers hand a message to the API, the API delivers it to Discord (or any
-- https webhook) from its own address.
--
-- Why: Discord rate-limits and often blocks requests that come from Roblox's shared egress
-- addresses, so a game that posts to Discord straight from HttpService loses messages. Here the
-- game gets an instant "queued", and delivery happens from the API's own IP, one webhook at a
-- time, obeying Discord's rate-limit headers instead of hammering it.
--
-- Entirely optional: a game with no relay_target rows never touches these tables.

CREATE TABLE IF NOT EXISTS relay_target (
  game_id         TEXT NOT NULL REFERENCES game(game_id),
  name            TEXT NOT NULL,            -- what the game sends to: POST /relay/<name>
  kind            TEXT NOT NULL CHECK (kind IN ('discord', 'generic')),
  url             TEXT NOT NULL,            -- bearer secret: written, never read back to a browser
  enabled         BOOLEAN NOT NULL DEFAULT true,
  -- panel: created by a person. direct: created on the fly by POST /relay/discord/:id/:token.
  origin          TEXT NOT NULL DEFAULT 'panel' CHECK (origin IN ('panel', 'direct')),
  allow_mentions  BOOLEAN NOT NULL DEFAULT false, -- discord: let @everyone / roles / users ping
  username        TEXT,                     -- discord: default name when the message has none
  avatar_url      TEXT,                     -- discord: default avatar when the message has none
  signing_secret  TEXT,                     -- generic: HMAC-SHA256 key for X-GameApi-Signature
  -- Scheduling. One worker owns a target at a time (lease), and nobody sends to it before
  -- blocked_until (Discord's rate-limit reset, or a 429's retry_after).
  lease_until     TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  blocked_until   TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  sent_count      BIGINT NOT NULL DEFAULT 0,
  failed_count    BIGINT NOT NULL DEFAULT 0,
  last_status     INT,
  last_error      TEXT,
  last_ok_at      TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, name)
);

CREATE TABLE IF NOT EXISTS relay_message (
  id              BIGSERIAL PRIMARY KEY,
  game_id         TEXT NOT NULL,
  target          TEXT NOT NULL,
  -- The exact JSON text that will be POSTed (TEXT, not JSONB: JSONB reorders keys, and a
  -- generic receiver verifying a signature needs the bytes we signed).
  body            TEXT NOT NULL,
  thread_id       TEXT,                     -- discord: post into this thread (?thread_id=)
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status     INT,
  last_error      TEXT,
  idem_key        TEXT,                     -- Idempotency-Key: a retried send is queued once
  sender          TEXT,                     -- key:<id> / panel:<userId> / root
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at         TIMESTAMPTZ,
  FOREIGN KEY (game_id, target) REFERENCES relay_target (game_id, name) ON DELETE CASCADE ON UPDATE CASCADE
);

-- The worker's question: "what is waiting, per target, oldest first".
CREATE INDEX IF NOT EXISTS relay_message_pending_idx ON relay_message (game_id, target, id) WHERE status = 'pending';
-- The panel's list (newest first) and the retention purge.
CREATE INDEX IF NOT EXISTS relay_message_game_idx ON relay_message (game_id, id DESC);
CREATE INDEX IF NOT EXISTS relay_message_done_idx ON relay_message (done_at) WHERE status <> 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS relay_message_idem_idx ON relay_message (game_id, idem_key) WHERE idem_key IS NOT NULL;

-- System roles: managing targets goes with the roles that manage game data; reading with the
-- read-only ones. relay:send is for API keys (game servers), granted per key in the panel.
UPDATE role SET permissions = permissions || '{relay:read,relay:write,relay:send}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer', 'global:operator') AND NOT ('relay:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{relay:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('relay:read' = ANY (permissions));
