import { WILDCARD } from '../access/permissions';

/**
 * A resolved caller.
 *  - root:    a key from API_KEYS (env). Global '*'. Used for bootstrap and server-to-server.
 *  - user:    a person, via a session token. Global roles + one role per project membership.
 *  - api_key: a key created in a project. Permissions only in that project.
 */
export interface Principal {
  kind: 'root' | 'user' | 'api_key';
  /** 'env:primary' | user uuid | key id (gk_...). */
  id: string;
  /** e-mail or key name, for logs and audit. */
  label: string;
  /** Permissions that apply to every project (and global-only ones). May contain '*'. */
  global: ReadonlySet<string>;
  /** Per-project permissions. A set may contain '*' (all project permissions). */
  projects: ReadonlyMap<string, ReadonlySet<string>>;
  /** For api keys: the project the key belongs to. */
  homeProjectId?: string;
  /** For api keys pinned to one game: the only game it may address. */
  gameId?: string;
  /** For user sessions: when the session stops being valid (ms epoch). */
  expiresAt?: number;
}

/** Does the principal hold `perm` globally, or in `projectId` when given? */
export function can(p: Principal, perm: string, projectId?: string): boolean {
  if (p.global.has(WILDCARD) || p.global.has(perm)) return true;
  if (!projectId) return false;
  const s = p.projects.get(projectId);
  return !!s && (s.has(WILDCARD) || s.has(perm));
}

/** Holds '*' in that scope (global '*' covers every project). */
export function hasWildcard(p: Principal, projectId?: string): boolean {
  if (p.global.has(WILDCARD)) return true;
  return projectId ? !!p.projects.get(projectId)?.has(WILDCARD) : false;
}

/** Can the principal see this project at all (any permission in it, or a global read)? */
export function canSeeProject(p: Principal, projectId: string): boolean {
  return can(p, 'project:read', projectId) || (p.projects.get(projectId)?.size ?? 0) > 0;
}

/**
 * Anti-escalation: the permissions a principal may hand out (in a role or an API key) must be
 * a subset of what it holds in that scope. Returns the ones it may not grant.
 * scope = a projectId, or null for global roles.
 */
export function ungrantable(p: Principal, projectId: string | null, perms: readonly string[]): string[] {
  if (projectId === null) {
    if (p.global.has(WILDCARD)) return [];
    return perms.filter((perm) => perm === WILDCARD || !p.global.has(perm));
  }
  if (hasWildcard(p, projectId)) return [];
  return perms.filter((perm) => perm === WILDCARD || !can(p, perm, projectId));
}

/** Project ids where the principal has any access (used to filter lists). 'all' when global read. */
export function visibleProjects(p: Principal): 'all' | string[] {
  if (p.global.has(WILDCARD) || p.global.has('project:read')) return 'all';
  return [...p.projects.keys()];
}

/**
 * How the caller is recorded in ledgers and audit columns: `user:<uuid>` for a person,
 * the key id (gk_...) for an API key, `env:<n>` for a root key.
 */
export function actorId(p: Principal): string {
  return p.kind === 'user' ? `user:${p.id}` : p.id;
}

/** What the panel shows as the account type. Derived from roles, never stored. */
export type PanelRole = 'owner' | 'admin' | 'member';

/** A person signed in to the panel with a session cookie. */
export interface PanelSession {
  userId: string;
  username: string;
  role: PanelRole;
  mustChangePassword: boolean;
}

/** owner = global '*'; admin = any other global role; member = project roles only. */
export function panelRoleOf(p: Principal): PanelRole {
  if (p.global.has(WILDCARD)) return 'owner';
  return p.global.size > 0 ? 'admin' : 'member';
}
