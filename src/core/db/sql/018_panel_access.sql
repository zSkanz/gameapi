-- Admin panel on top of the project/role model.
--   * people sign in to the panel with their app_user account (cookie session in Redis)
--   * an API key can be pinned to ONE game of its project (the panel's per-game keys)
--   * funnel / config permissions for the modules that came with the panel
--   * global:operator = the panel's former "admin" account type

ALTER TABLE app_user ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS created_by TEXT;

ALTER TABLE api_key ADD COLUMN IF NOT EXISTS game_id TEXT REFERENCES game(game_id);
CREATE INDEX IF NOT EXISTS api_key_game_idx ON api_key (game_id) WHERE game_id IS NOT NULL;

UPDATE role SET permissions = permissions || '{funnel:read,funnel:write,config:read,config:write}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer') AND NOT ('funnel:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{funnel:read,config:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('funnel:read' = ANY (permissions));

INSERT INTO role (role_id, scope, name, description, permissions, is_system) VALUES
  ('global:operator', 'global', 'operator', 'Runs every game day to day: reads and changes game data, never keys or accounts.',
   '{project:read,games:read,members:read,stock:read,stock:write,serial:read,serial:write,groups:read,groups:write,rap:read,rap:write,funnel:read,funnel:write,config:read,config:write}', true)
ON CONFLICT (role_id) DO NOTHING;
