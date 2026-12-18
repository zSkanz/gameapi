import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ok } from '../http/envelope';
import { parseBody, parseInput } from '../http/validation';
import { requireGlobal } from '../http/guards';
import { Errors } from '../errors/app-error';
import { can, ungrantable } from '../auth/principal';
import { hashPassword } from '../auth/crypto';
import { paginate, withTx, type Queryable } from '../db/tx';
import { audit } from './audit';
import { loadRole } from './roles';
import { toRole, toUser } from './mappers';
import { CreateUserBody, SetGlobalRolesBody, UpdateUserBody, UserListQuery, UserParams } from './schemas';

async function globalRolesOf(db: Queryable, userId: string): Promise<{ role_id: string; permissions: string[] }[]> {
  const r = await db.query(
    `SELECT ro.* FROM user_global_role g JOIN role ro ON ro.role_id = g.role_id WHERE g.user_id = $1 ORDER BY ro.name`,
    [userId],
  );
  return r.rows;
}

/** Managing a user who holds global powers you don't have would let you take over their account. */
async function assertCanManageUser(db: Queryable, req: FastifyRequest, userId: string): Promise<void> {
  const perms = (await globalRolesOf(db, userId)).flatMap((r) => r.permissions);
  const missing = ungrantable(req.principal!, null, perms);
  if (missing.length > 0) throw Errors.privilegeEscalation(missing);
}

/** Platform-level user administration (global permissions users:read / users:manage / global_roles:manage). */
export function registerUserRoutes(app: FastifyInstance, base = '/v1'): void {
  app.post(
    `${base}/users`,
    {
      preHandler: [requireGlobal('users:manage')],
      config: {
        docs: {
          group: 'Users',
          summary: 'Create a person who can sign in. Optionally give global roles (you can only grant what you hold).',
          body: CreateUserBody,
          requestExample: { email: 'ana@studio.com', name: 'Ana', password: 'a-long-password' },
        },
      },
    },
    async (req) => {
      const b = parseBody(CreateUserBody, req.body);
      const hash = await hashPassword(b.password);
      const user = await withTx(app.pg, async (c) => {
        const roles = [];
        for (const roleId of b.globalRoleIds ?? []) roles.push(await loadRole(c, roleId, 'global'));
        const missing = ungrantable(req.principal!, null, roles.flatMap((r) => r.permissions));
        if (missing.length > 0) throw Errors.privilegeEscalation(missing);
        if (roles.length > 0 && !can(req.principal!, 'global_roles:manage')) throw Errors.forbidden();

        const exists = await c.query(`SELECT 1 FROM app_user WHERE lower(email) = $1`, [b.email]);
        if (exists.rowCount) throw Errors.conflict('A user with this e-mail already exists.');
        const r = await c.query(
          `INSERT INTO app_user (email, name, password_hash) VALUES ($1, $2, $3) RETURNING *`,
          [b.email, b.name, hash],
        );
        const u = r.rows[0];
        for (const role of roles) {
          await c.query(`INSERT INTO user_global_role (user_id, role_id, granted_by) VALUES ($1, $2, $3)`, [u.user_id, role.role_id, req.principal!.id]);
        }
        await audit(c, req, { action: 'user.create', targetType: 'user', targetId: u.user_id, details: { email: b.email, globalRoleIds: b.globalRoleIds ?? [] } });
        return u;
      });
      return ok({ ...toUser(user), globalRoleIds: b.globalRoleIds ?? [] }, req.id);
    },
  );

  app.get(
    `${base}/users`,
    { preHandler: [requireGlobal('users:read')], config: { docs: { group: 'Users', summary: 'List users, paginated. Query: ?q=<e-mail or name>&limit=100&offset=0.' } } },
    async (req) => {
      const { limit, offset, q } = parseInput(UserListQuery, req.query);
      const where = q ? `WHERE email ILIKE $1 OR name ILIKE $1` : '';
      const params = q ? [`%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`] : [];
      const n = params.length;
      const { rows, total } = await paginate(
        app.pg,
        `SELECT *, COUNT(*) OVER() AS total FROM app_user ${where} ORDER BY lower(email) LIMIT $${n + 1} OFFSET $${n + 2}`,
        `SELECT COUNT(*) FROM app_user ${where}`,
        params,
        limit,
        offset,
      );
      return ok({ total, limit, offset, items: rows.map(toUser) }, req.id);
    },
  );

  app.get(
    `${base}/users/:userId`,
    { config: { docs: { group: 'Users', summary: 'A user with global roles and project memberships (users:read, or yourself).' } } },
    async (req) => {
      const { userId } = parseInput(UserParams, req.params);
      const p = req.principal!;
      if (!(p.kind === 'user' && p.id === userId) && !can(p, 'users:read')) throw Errors.forbidden();
      const u = (await app.pg.query(`SELECT * FROM app_user WHERE user_id = $1`, [userId])).rows[0];
      if (!u) throw Errors.userNotFound(userId);
      const globalRoles = await globalRolesOf(app.pg, userId);
      const m = await app.pg.query(
        `SELECT m.project_id, pr.name AS project_name, m.role_id, ro.name AS role_name
         FROM project_member m JOIN project pr ON pr.project_id = m.project_id JOIN role ro ON ro.role_id = m.role_id
         WHERE m.user_id = $1 ORDER BY pr.name`,
        [userId],
      );
      return ok(
        {
          ...toUser(u),
          globalRoles: globalRoles.map((r) => toRole(r as never)),
          memberships: m.rows.map((r) => ({ projectId: r.project_id, projectName: r.project_name, roleId: r.role_id, roleName: r.role_name })),
        },
        req.id,
      );
    },
  );

  app.patch(
    `${base}/users/:userId`,
    {
      preHandler: [requireGlobal('users:manage')],
      config: {
        docs: {
          group: 'Users',
          summary: 'Rename, disable/enable or reset the password of a user. Disabling or a reset signs them out everywhere.',
          body: UpdateUserBody,
          requestExample: { status: 'disabled' },
        },
      },
    },
    async (req) => {
      const { userId } = parseInput(UserParams, req.params);
      const b = parseBody(UpdateUserBody, req.body);
      const hash = b.password ? await hashPassword(b.password) : null;
      const user = await withTx(app.pg, async (c) => {
        const cur = (await c.query(`SELECT * FROM app_user WHERE user_id = $1 FOR UPDATE`, [userId])).rows[0];
        if (!cur) throw Errors.userNotFound(userId);
        await assertCanManageUser(c, req, userId);
        const r = await c.query(
          `UPDATE app_user SET name = COALESCE($2, name), status = COALESCE($3, status),
             password_hash = COALESCE($4, password_hash), updated_at = now()
           WHERE user_id = $1 RETURNING *`,
          [userId, b.name ?? null, b.status ?? null, hash],
        );
        if (b.status === 'disabled' || hash) await c.query(`DELETE FROM user_session WHERE user_id = $1`, [userId]);
        await audit(c, req, {
          action: 'user.update',
          targetType: 'user',
          targetId: userId,
          details: { name: b.name, status: b.status, passwordReset: !!hash },
        });
        return r.rows[0];
      });
      app.auth.invalidateAll();
      return ok(toUser(user), req.id);
    },
  );

  app.put(
    `${base}/users/:userId/global-roles`,
    {
      preHandler: [requireGlobal('global_roles:manage')],
      config: {
        docs: {
          group: 'Users',
          summary: 'Replace the global roles of a user. Global roles apply to every project.',
          body: SetGlobalRolesBody,
          requestExample: { roleIds: ['global:auditor'] },
        },
      },
    },
    async (req) => {
      const { userId } = parseInput(UserParams, req.params);
      const { roleIds } = parseBody(SetGlobalRolesBody, req.body);
      const unique = [...new Set(roleIds)];
      const roles = await withTx(app.pg, async (c) => {
        const u = (await c.query(`SELECT 1 FROM app_user WHERE user_id = $1 FOR UPDATE`, [userId])).rows[0];
        if (!u) throw Errors.userNotFound(userId);
        await assertCanManageUser(c, req, userId); // can't strip someone above you
        const next = [];
        for (const id of unique) next.push(await loadRole(c, id, 'global'));
        const missing = ungrantable(req.principal!, null, next.flatMap((r) => r.permissions));
        if (missing.length > 0) throw Errors.privilegeEscalation(missing);

        await c.query(`DELETE FROM user_global_role WHERE user_id = $1`, [userId]);
        for (const r of next) {
          await c.query(`INSERT INTO user_global_role (user_id, role_id, granted_by) VALUES ($1, $2, $3)`, [userId, r.role_id, req.principal!.id]);
        }
        // Never lock everyone out: without root keys, at least one active full admin must remain.
        if (app.config.apiKeys.length === 0) {
          const left = await c.query(
            `SELECT 1 FROM user_global_role g JOIN role ro ON ro.role_id = g.role_id JOIN app_user u ON u.user_id = g.user_id
             WHERE '*' = ANY(ro.permissions) AND u.status = 'active' LIMIT 1`,
          );
          if (!left.rowCount) throw Errors.conflict('At least one active user must keep a full-access global role.');
        }
        await audit(c, req, { action: 'user.global_roles.set', targetType: 'user', targetId: userId, details: { roleIds: unique } });
        return next;
      });
      app.auth.invalidateAll();
      return ok({ userId, globalRoles: roles.map((r) => toRole(r as never)) }, req.id);
    },
  );
}
