-- Multi-project access control.
--
--   project ──< game                 a project groups one or more games (tenants of the modules)
--   app_user ──< project_member >── project    each member has ONE role in that project
--   app_user ──< user_global_role >── role     global roles apply to every project
--   role: scope 'global' or 'project'; project_id NULL = system/shared role, set = custom role of that project
--   api_key: belongs to one project, carries an explicit permission list
--   user_session: opaque bearer tokens for people (sha256 stored, never the token)
--   audit_log: who did what (admin actions)

CREATE TABLE IF NOT EXISTS project (
  project_id TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Backfill: every pre-existing game becomes its own project (same id), so nothing loses access.
INSERT INTO project (project_id, name)
SELECT game_id, name FROM game
ON CONFLICT (project_id) DO NOTHING;

ALTER TABLE game ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES project(project_id);
ALTER TABLE game ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
UPDATE game SET project_id = game_id WHERE project_id IS NULL;
ALTER TABLE game ALTER COLUMN project_id SET NOT NULL;
UPDATE game SET status = 'disabled' WHERE status NOT IN ('active', 'disabled');
ALTER TABLE game DROP CONSTRAINT IF EXISTS game_status_chk;
ALTER TABLE game ADD CONSTRAINT game_status_chk CHECK (status IN ('active', 'disabled'));
CREATE INDEX IF NOT EXISTS game_project_idx ON game (project_id);

CREATE TABLE IF NOT EXISTS app_user (
  user_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS app_user_email_uidx ON app_user (lower(email));

CREATE TABLE IF NOT EXISTS role (
  role_id     TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK (scope IN ('global', 'project')),
  project_id  TEXT REFERENCES project(project_id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  permissions TEXT[] NOT NULL DEFAULT '{}',
  is_system   BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (scope = 'project' OR project_id IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS role_name_uidx ON role (scope, COALESCE(project_id, ''), lower(name));

-- System roles. '*' = every permission of that scope.
INSERT INTO role (role_id, scope, name, description, permissions, is_system) VALUES
  ('global:super_admin', 'global', 'super_admin', 'Full access to every project and to platform administration.', '{*}', true),
  ('global:auditor', 'global', 'auditor', 'Read-only access to every project, user and audit log.',
     '{project:read,games:read,members:read,keys:read,audit:read,stock:read,serial:read,users:read}', true),
  ('project:owner', 'project', 'owner', 'Full control of the project, including other owners.', '{*}', true),
  ('project:admin', 'project', 'admin', 'Manages games, members, roles and API keys.',
     '{project:read,project:update,games:read,games:manage,members:read,members:manage,roles:manage,keys:read,keys:manage,audit:read,stock:read,stock:write,serial:read,serial:write}', true),
  ('project:developer', 'project', 'developer', 'Reads and changes game data; reads project settings.',
     '{project:read,games:read,members:read,keys:read,stock:read,stock:write,serial:read,serial:write}', true),
  ('project:viewer', 'project', 'viewer', 'Read-only access to the project.',
     '{project:read,games:read,members:read,stock:read,serial:read}', true)
ON CONFLICT (role_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS user_global_role (
  user_id    UUID NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  role_id    TEXT NOT NULL REFERENCES role(role_id) ON DELETE RESTRICT,
  granted_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE IF NOT EXISTS project_member (
  project_id TEXT NOT NULL REFERENCES project(project_id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  role_id    TEXT NOT NULL REFERENCES role(role_id) ON DELETE RESTRICT,
  added_by   TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS project_member_user_idx ON project_member (user_id);
CREATE INDEX IF NOT EXISTS project_member_role_idx ON project_member (role_id);

CREATE TABLE IF NOT EXISTS user_session (
  token_hash   TEXT PRIMARY KEY,
  user_id      UUID NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX IF NOT EXISTS user_session_user_idx ON user_session (user_id);
CREATE INDEX IF NOT EXISTS user_session_expires_idx ON user_session (expires_at);

-- The placeholder table from 000_core_init was never used by the code. Drop it only when empty.
DO $$
BEGIN
  IF to_regclass('public.api_keys') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM api_keys) THEN
    DROP TABLE api_keys;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS api_key (
  key_id       TEXT PRIMARY KEY,               -- public part, e.g. gk_1a2b3c4d5e6f
  project_id   TEXT NOT NULL REFERENCES project(project_id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  secret_hash  TEXT NOT NULL,                   -- sha256(secret) hex; keys are 256-bit random, so a fast hash is enough
  permissions  TEXT[] NOT NULL,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS api_key_project_idx ON api_key (project_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_kind  TEXT NOT NULL,       -- root | user | api_key
  actor_id    TEXT NOT NULL,
  actor_label TEXT,
  action      TEXT NOT NULL,       -- e.g. member.add, role.update, api_key.revoke
  project_id  TEXT,
  target_type TEXT,
  target_id   TEXT,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_id  TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_project_time_idx ON audit_log (project_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_time_idx ON audit_log (at DESC);
