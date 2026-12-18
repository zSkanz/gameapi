import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ok } from '../http/envelope';
import { parseBody, parseInput } from '../http/validation';
import { requireGlobal, requireProject } from '../http/guards';
import { Errors } from '../errors/app-error';
import { withTx } from '../db/tx';
import { audit } from './audit';
import { assertGrantable, loadRole } from './roles';
import { toRole } from './mappers';
import { GLOBAL_ONLY_PERMISSIONS, PERMISSION_DESCRIPTIONS, PROJECT_PERMISSIONS } from './permissions';
import { CreateRoleBody, ProjectParams, ProjectRoleParams, RoleParams, UpdateRoleBody } from './schemas';

type Scope = { scope: 'global'; projectId: null } | { scope: 'project'; projectId: string };

const ROLE_EXAMPLE = { name: 'live-ops', description: 'Runs events: edits stock, reads everything else.', permissions: ['project:read', 'games:read', 'stock:read', 'stock:write'] };

/**
 * Roles. System roles (owner, admin, developer, viewer; super_admin, auditor) are fixed.
 * Custom roles can be created per project (`/v1/projects/:projectId/roles`) or globally
 * (`/v1/roles`). Nobody can put a permission in a role that they don't hold themselves.
 */
export function registerRoleRoutes(app: FastifyInstance, base = '/v1'): void {
  app.get(
    `${base}/permissions`,
    { config: { docs: { group: 'Roles', summary: 'The permission catalog: project permissions and global-only permissions.' } } },
    async (req) => {
      const d = (p: keyof typeof PERMISSION_DESCRIPTIONS) => ({ permission: p, description: PERMISSION_DESCRIPTIONS[p] });
      return ok({ project: PROJECT_PERMISSIONS.map(d), globalOnly: GLOBAL_ONLY_PERMISSIONS.map(d), wildcard: '*' }, req.id);
    },
  );

  // ---- shared handlers ----
  async function create(req: FastifyRequest, s: Scope) {
    const b = parseBody(CreateRoleBody, req.body);
    const perms = [...new Set(b.permissions)];
    assertGrantable(req, s.scope, s.projectId, perms);
    const row = await withTx(app.pg, async (c) => {
      if (s.scope === 'project') {
        const p = await c.query(`SELECT 1 FROM project WHERE project_id = $1`, [s.projectId]);
        if (!p.rowCount) throw Errors.projectNotFound(s.projectId);
      }
      const dup = await c.query(
        `SELECT 1 FROM role WHERE scope = $1 AND (project_id IS NULL OR project_id = $2) AND lower(name) = lower($3)`,
        [s.scope, s.projectId, b.name],
      );
      if (dup.rowCount) throw Errors.conflict('A role with this name already exists here.');
      const r = await c.query(
        `INSERT INTO role (role_id, scope, project_id, name, description, permissions) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [`role_${randomUUID()}`, s.scope, s.projectId, b.name, b.description ?? '', perms],
      );
      await audit(c, req, { action: 'role.create', projectId: s.projectId, targetType: 'role', targetId: r.rows[0].role_id, details: { name: b.name, permissions: perms } });
      return r.rows[0];
    });
    return ok(toRole(row), req.id);
  }

  async function update(req: FastifyRequest, s: Scope, roleId: string) {
    const b = parseBody(UpdateRoleBody, req.body);
    const row = await withTx(app.pg, async (c) => {
      const cur = await loadRole(c, roleId, s.scope, s.projectId ?? undefined);
      if (cur.is_system || cur.project_id !== s.projectId) throw Errors.forbidden('System roles cannot be changed.');
      assertGrantable(req, s.scope, s.projectId, cur.permissions); // you must outrank the role to edit it
      const perms = b.permissions ? [...new Set(b.permissions)] : null;
      if (perms) assertGrantable(req, s.scope, s.projectId, perms);
      const r = await c.query(
        `UPDATE role SET name = COALESCE($2, name), description = COALESCE($3, description),
           permissions = COALESCE($4, permissions), updated_at = now()
         WHERE role_id = $1 RETURNING *`,
        [roleId, b.name ?? null, b.description ?? null, perms],
      );
      await audit(c, req, { action: 'role.update', projectId: s.projectId, targetType: 'role', targetId: roleId, details: b });
      return r.rows[0];
    });
    app.auth.invalidateAll();
    return ok(toRole(row), req.id);
  }

  async function remove(req: FastifyRequest, s: Scope, roleId: string) {
    await withTx(app.pg, async (c) => {
      const cur = await loadRole(c, roleId, s.scope, s.projectId ?? undefined);
      if (cur.is_system || cur.project_id !== s.projectId) throw Errors.forbidden('System roles cannot be deleted.');
      assertGrantable(req, s.scope, s.projectId, cur.permissions);
      const used = await c.query(
        `SELECT 1 FROM project_member WHERE role_id = $1 UNION ALL SELECT 1 FROM user_global_role WHERE role_id = $1 LIMIT 1`,
        [roleId],
      );
      if (used.rowCount) throw Errors.roleInUse(roleId);
      await c.query(`DELETE FROM role WHERE role_id = $1`, [roleId]);
      await audit(c, req, { action: 'role.delete', projectId: s.projectId, targetType: 'role', targetId: roleId, details: { name: cur.name } });
    });
    return ok({ deleted: true, roleId }, req.id);
  }

  // ---- global roles ----
  app.get(
    `${base}/roles`,
    { config: { docs: { group: 'Roles', summary: 'List global roles (system and custom).' } } },
    async (req) => {
      const r = await app.pg.query(`SELECT * FROM role WHERE scope = 'global' ORDER BY is_system DESC, name`);
      return ok({ items: r.rows.map(toRole) }, req.id);
    },
  );
  app.post(
    `${base}/roles`,
    {
      preHandler: [requireGlobal('global_roles:manage')],
      config: { docs: { group: 'Roles', summary: 'Create a custom global role (applies to every project).', body: CreateRoleBody, requestExample: { ...ROLE_EXAMPLE, permissions: ['project:read', 'audit:read', 'users:read'] } } },
    },
    async (req) => create(req, { scope: 'global', projectId: null }),
  );
  app.patch(
    `${base}/roles/:roleId`,
    { preHandler: [requireGlobal('global_roles:manage')], config: { docs: { group: 'Roles', summary: 'Edit a custom global role.', body: UpdateRoleBody } } },
    async (req) => update(req, { scope: 'global', projectId: null }, parseInput(RoleParams, req.params).roleId),
  );
  app.delete(
    `${base}/roles/:roleId`,
    { preHandler: [requireGlobal('global_roles:manage')], config: { docs: { group: 'Roles', summary: 'Delete a custom global role that nobody holds.' } } },
    async (req) => remove(req, { scope: 'global', projectId: null }, parseInput(RoleParams, req.params).roleId),
  );

  // ---- project roles ----
  app.get(
    `${base}/projects/:projectId/roles`,
    { preHandler: [requireProject('members:read')], config: { docs: { group: 'Roles', summary: 'Roles usable in the project: the system roles plus its custom roles.' } } },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const r = await app.pg.query(
        `SELECT * FROM role WHERE scope = 'project' AND (project_id IS NULL OR project_id = $1) ORDER BY is_system DESC, name`,
        [projectId],
      );
      return ok({ items: r.rows.map(toRole) }, req.id);
    },
  );
  app.post(
    `${base}/projects/:projectId/roles`,
    {
      preHandler: [requireProject('roles:manage')],
      config: { docs: { group: 'Roles', summary: 'Create a custom role in this project.', body: CreateRoleBody, requestExample: ROLE_EXAMPLE } },
    },
    async (req) => create(req, { scope: 'project', projectId: parseInput(ProjectParams, req.params).projectId }),
  );
  app.patch(
    `${base}/projects/:projectId/roles/:roleId`,
    { preHandler: [requireProject('roles:manage')], config: { docs: { group: 'Roles', summary: 'Edit a custom role of this project.', body: UpdateRoleBody } } },
    async (req) => {
      const { projectId, roleId } = parseInput(ProjectRoleParams, req.params);
      return update(req, { scope: 'project', projectId }, roleId);
    },
  );
  app.delete(
    `${base}/projects/:projectId/roles/:roleId`,
    { preHandler: [requireProject('roles:manage')], config: { docs: { group: 'Roles', summary: 'Delete a custom role of this project that no member holds.' } } },
    async (req) => {
      const { projectId, roleId } = parseInput(ProjectRoleParams, req.params);
      return remove(req, { scope: 'project', projectId }, roleId);
    },
  );
}
