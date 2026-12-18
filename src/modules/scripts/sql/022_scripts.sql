-- Game scripts: small JavaScript programs, edited in the panel, that add custom endpoints to a
-- game without a deploy. They run in a QuickJS sandbox (WebAssembly) with time and memory
-- limits and reach the rest of the API only as the caller who invoked them.

CREATE TABLE IF NOT EXISTS game_script (
  game_id       TEXT        NOT NULL REFERENCES game(game_id),
  script_id     TEXT        NOT NULL,                  -- URL segment: /scripts/<script_id>/run/...
  name          TEXT        NOT NULL,
  description   TEXT,
  source        TEXT        NOT NULL CHECK (octet_length(source) <= 262144),
  enabled       BOOLEAN     NOT NULL DEFAULT true,
  timeout_ms    INT         NOT NULL DEFAULT 3000 CHECK (timeout_ms BETWEEN 50 AND 15000),
  memory_mb     INT         NOT NULL DEFAULT 32 CHECK (memory_mb BETWEEN 4 AND 128),
  routes        JSONB       NOT NULL DEFAULT '[]'::jsonb, -- what the script registered, found at save
  version       INT         NOT NULL DEFAULT 1,
  runs          BIGINT      NOT NULL DEFAULT 0,
  errors        BIGINT      NOT NULL DEFAULT 0,
  total_ms      BIGINT      NOT NULL DEFAULT 0,
  last_run_at   TIMESTAMPTZ,
  last_error    TEXT,
  last_error_at TIMESTAMPTZ,
  updated_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, script_id)
);

-- Key/value storage shared by the scripts of a game.
CREATE TABLE IF NOT EXISTS game_script_kv (
  game_id    TEXT        NOT NULL REFERENCES game(game_id),
  key        TEXT        NOT NULL,
  value      JSONB       NOT NULL,
  expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, key),
  CHECK (octet_length(value::text) <= 65536)
);
CREATE INDEX IF NOT EXISTS game_script_kv_expiry_idx ON game_script_kv (expires_at) WHERE expires_at IS NOT NULL;

UPDATE role SET permissions = permissions || '{scripts:read,scripts:write,scripts:run}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer') AND NOT ('scripts:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{scripts:read,scripts:run}'::text[]
 WHERE role_id = 'global:operator' AND NOT ('scripts:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{scripts:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('scripts:read' = ANY (permissions));
