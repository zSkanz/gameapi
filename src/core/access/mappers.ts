/** Row -> JSON shapes for the admin API (camelCase, ISO dates). */
type Row = Record<string, unknown>;
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

export const toProject = (r: Row) => ({
  projectId: r.project_id as string,
  name: r.name as string,
  status: r.status as string,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export const toGame = (r: Row) => ({
  gameId: r.game_id as string,
  projectId: r.project_id as string,
  name: r.name as string,
  status: r.status as string,
  maxKeys: Number(r.max_keys),
  createdAt: iso(r.created_at),
});

export const toUser = (r: Row) => ({
  userId: r.user_id as string,
  email: r.email as string,
  name: r.name as string,
  status: r.status as string,
  createdAt: iso(r.created_at),
});

export const toRole = (r: Row) => ({
  roleId: r.role_id as string,
  scope: r.scope as 'global' | 'project',
  projectId: (r.project_id as string | null) ?? null,
  name: r.name as string,
  description: r.description as string,
  permissions: r.permissions as string[],
  isSystem: r.is_system as boolean,
});

export const toApiKey = (r: Row) => ({
  keyId: r.key_id as string,
  projectId: r.project_id as string,
  name: r.name as string,
  permissions: r.permissions as string[],
  createdBy: (r.created_by as string | null) ?? null,
  createdAt: iso(r.created_at),
  lastUsedAt: iso(r.last_used_at),
  revokedAt: iso(r.revoked_at),
});

export const toAudit = (r: Row) => ({
  id: Number(r.id),
  at: iso(r.at),
  actor: { kind: r.actor_kind as string, id: r.actor_id as string, label: (r.actor_label as string | null) ?? null },
  action: r.action as string,
  projectId: (r.project_id as string | null) ?? null,
  target: r.target_type ? { type: r.target_type as string, id: (r.target_id as string | null) ?? null } : null,
  details: r.details as Record<string, unknown>,
  requestId: (r.request_id as string | null) ?? null,
});
