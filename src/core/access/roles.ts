import type { FastifyRequest } from 'fastify';
import type { Queryable } from '../db/tx';
import { Errors } from '../errors/app-error';
import { ungrantable } from '../auth/principal';
import { invalidPermissions, WILDCARD } from './permissions';

export interface RoleRow {
  role_id: string;
  scope: 'global' | 'project';
  project_id: string | null;
  name: string;
  description: string;
  permissions: string[];
  is_system: boolean;
}

/** Load a role usable in `projectId` (system project roles + that project's custom roles), or a global role. */
export async function loadRole(db: Queryable, roleId: string, scope: 'global' | 'project', projectId?: string): Promise<RoleRow> {
  const r = await db.query(`SELECT * FROM role WHERE role_id = $1 AND scope = $2`, [roleId, scope]);
  const row = r.rows[0] as RoleRow | undefined;
  if (!row) throw Errors.roleNotFound(roleId);
  if (scope === 'project' && row.project_id !== null && row.project_id !== projectId) throw Errors.roleNotFound(roleId);
  return row;
}

/** Throw unless every permission is valid for the scope and the caller may grant it. */
export function assertGrantable(req: FastifyRequest, scope: 'global' | 'project', projectId: string | null, perms: readonly string[]): void {
  const invalid = invalidPermissions(scope, perms);
  if (invalid.length > 0) throw Errors.validation(`Unknown permission(s) for a ${scope} role: ${invalid.join(', ')}.`, { invalid });
  const missing = ungrantable(req.principal!, projectId, perms);
  if (missing.length > 0) throw Errors.privilegeEscalation(missing);
}

export const isFullRole = (perms: readonly string[]): boolean => perms.includes(WILDCARD);

/** Members of the project holding a '*' role (owners), locked so concurrent demotions serialize. */
export async function countOwners(db: Queryable, projectId: string): Promise<number> {
  const r = await db.query(
    `SELECT m.user_id FROM project_member m JOIN role ro ON ro.role_id = m.role_id
     WHERE m.project_id = $1 AND '*' = ANY(ro.permissions)
     FOR UPDATE OF m`,
    [projectId],
  );
  return r.rowCount ?? 0;
}
