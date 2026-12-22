import type { FastifyInstance, FastifyRequest } from 'fastify';
import { orderBy, type SortColumns } from '../http/sorting';

const MEMBER_COLUMNS: SortColumns<'person' | 'role' | 'status' | 'joined'> = {
  person: ["lower(COALESCE(NULLIF(u.name, ''), u.email))", 'asc'],
  role: ['lower(ro.name)', 'asc'],
  status: ['u.status', 'asc'],
  joined: ['m.created_at', 'desc'],
};
const AUDIT_COLUMNS: SortColumns<'when' | 'action' | 'who' | 'project' | 'target' | 'details'> = {
  when: ['id', 'desc'],
  action: ['action', 'asc'],
  who: ['lower(COALESCE(actor_label, actor_id))', 'asc'],
  project: ['project_id', 'asc'],
  target: ["lower(COALESCE(target_type, '') || ':' || COALESCE(target_id, ''))", 'asc'],
  details: ["NULLIF(details::text, '{}')", 'asc'],
};
import { ok } from '../http/envelope';
import { ListQuery, parseBody, parseInput } from '../http/validation';
import { requireGlobal, requireProject } from '../http/guards';
import { Errors } from '../errors/app-error';
import { visibleProjects } from '../auth/principal';
import { newApiKey, sha256hex } from '../auth/crypto';
import { paginate, withTx, type Queryable } from '../db/tx';
import { audit } from './audit';
import { assertGrantable, countOwners, isFullRole, loadRole } from './roles';
import { toApiKey, toAudit, toGame, toProject, toUser } from './mappers';
import {
  AddMemberBody,
  AuditQuery,
  MemberListQuery,
  CreateApiKeyBody,
  CreateGameBody,
  CreateProjectBody,
  ProjectGameParams,
  ProjectKeyParams,
  ProjectParams,
  ProjectUserParams,
  UpdateGameBody,
  UpdateMemberBody,
  UpdateProjectBody,
} from './schemas';

async function assertProject(db: Queryable, projectId: string): Promise<void> {
  const r = await db.query(`SELECT 1 FROM project WHERE project_id = $1`, [projectId]);
  if (!r.rowCount) throw Errors.projectNotFound(projectId);
}

/** SQL filter for "projects this caller can see": all, or an explicit id list. */
function visibility(req: FastifyRequest, column: string, paramIndex: number): { where: string; params: unknown[] } {
  const v = visibleProjects(req.principal!);
  if (v === 'all') return { where: 'TRUE', params: [] };
  return { where: `${column} = ANY($${paramIndex})`, params: [v] };
}

/** Projects, their games, members, API keys and audit log. */
export function registerProjectRoutes(app: FastifyInstance, base = '/v1'): void {
  // ------------------------------------------------------------------ projects
  app.post(
    `${base}/projects`,
    {
      preHandler: [requireGlobal('projects:create')],
      config: {
        docs: {
          group: 'Projects',
          summary: 'Create a project. A signed-in creator becomes its owner; ownerUserId makes someone else the owner.',
          body: CreateProjectBody,
          requestExample: { projectId: 'studio-x', name: 'Studio X' },
        },
      },
    },
    async (req) => {
      const b = parseBody(CreateProjectBody, req.body);
      const p = req.principal!;
      const project = await withTx(app.pg, async (c) => {
        const r = await c.query(
          `INSERT INTO project (project_id, name) VALUES ($1, $2) ON CONFLICT (project_id) DO NOTHING RETURNING *`,
          [b.projectId, b.name],
        );
        if (!r.rowCount) throw Errors.conflict('A project with this id already exists.', { projectId: b.projectId });
        const owner = b.ownerUserId ?? (p.kind === 'user' ? p.id : null);
        if (owner) {
          const u = await c.query(`SELECT 1 FROM app_user WHERE user_id = $1`, [owner]);
          if (!u.rowCount) throw Errors.userNotFound(owner);
          await c.query(`INSERT INTO project_member (project_id, user_id, role_id, added_by) VALUES ($1, $2, 'project:owner', $3)`, [b.projectId, owner, p.id]);
        }
        await audit(c, req, { action: 'project.create', projectId: b.projectId, targetType: 'project', targetId: b.projectId, details: { name: b.name, ownerUserId: owner } });
        return r.rows[0];
      });
      app.auth.invalidateAll();
      return ok(toProject(project), req.id);
    },
  );

  app.get(
    `${base}/projects`,
    { config: { docs: { group: 'Projects', summary: 'List the projects you can see (all of them with a global role), paginated.' } } },
    async (req) => {
      const { limit, offset } = parseInput(ListQuery, req.query);
      const v = visibility(req, 'project_id', 1);
      const n = v.params.length;
      const { rows, total } = await paginate(
        app.pg,
        `SELECT *, COUNT(*) OVER() AS total FROM project WHERE ${v.where} ORDER BY project_id LIMIT $${n + 1} OFFSET $${n + 2}`,
        `SELECT COUNT(*) FROM project WHERE ${v.where}`,
        v.params,
        limit,
        offset,
      );
      return ok({ total, limit, offset, items: rows.map(toProject) }, req.id);
    },
  );

  app.get(
    `${base}/projects/:projectId`,
    { preHandler: [requireProject('project:read')], config: { docs: { group: 'Projects', summary: 'A project with counts of games, members and active API keys.' } } },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const r = await app.pg.query(
        `SELECT p.*,
           (SELECT COUNT(*) FROM game g WHERE g.project_id = p.project_id) AS games,
           (SELECT COUNT(*) FROM project_member m WHERE m.project_id = p.project_id) AS members,
           (SELECT COUNT(*) FROM api_key k WHERE k.project_id = p.project_id AND k.revoked_at IS NULL) AS api_keys
         FROM project p WHERE p.project_id = $1`,
        [projectId],
      );
      const row = r.rows[0];
      if (!row) throw Errors.projectNotFound(projectId);
      return ok({ ...toProject(row), counts: { games: Number(row.games), members: Number(row.members), apiKeys: Number(row.api_keys) } }, req.id);
    },
  );

  app.patch(
    `${base}/projects/:projectId`,
    {
      preHandler: [requireProject('project:update')],
      config: { docs: { group: 'Projects', summary: 'Rename, or disable/enable a project. A disabled project rejects every game call.', body: UpdateProjectBody, requestExample: { status: 'disabled' } } },
    },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const b = parseBody(UpdateProjectBody, req.body);
      const row = await withTx(app.pg, async (c) => {
        const r = await c.query(
          `UPDATE project SET name = COALESCE($2, name), status = COALESCE($3, status), updated_at = now() WHERE project_id = $1 RETURNING *`,
          [projectId, b.name ?? null, b.status ?? null],
        );
        if (!r.rowCount) throw Errors.projectNotFound(projectId);
        await audit(c, req, { action: 'project.update', projectId, targetType: 'project', targetId: projectId, details: b });
        return r.rows[0];
      });
      app.games.invalidate();
      return ok(toProject(row), req.id);
    },
  );

  // ------------------------------------------------------------------ games
  app.get(
    `${base}/games`,
    { config: { docs: { group: 'Games', summary: 'List every game you can see, across projects, paginated. Query: ?limit=100&offset=0.' } } },
    async (req) => {
      const { limit, offset } = parseInput(ListQuery, req.query);
      const v = visibility(req, 'project_id', 1);
      const n = v.params.length;
      const { rows, total } = await paginate(
        app.pg,
        `SELECT *, COUNT(*) OVER() AS total FROM game WHERE ${v.where} ORDER BY game_id LIMIT $${n + 1} OFFSET $${n + 2}`,
        `SELECT COUNT(*) FROM game WHERE ${v.where}`,
        v.params,
        limit,
        offset,
      );
      return ok({ total, limit, offset, items: rows.map(toGame) }, req.id);
    },
  );

  app.get(
    `${base}/projects/:projectId/games`,
    { preHandler: [requireProject('games:read')], config: { docs: { group: 'Games', summary: 'List the games of a project, paginated.' } } },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const { limit, offset } = parseInput(ListQuery, req.query);
      const { rows, total } = await paginate(
        app.pg,
        `SELECT *, COUNT(*) OVER() AS total FROM game WHERE project_id = $1 ORDER BY game_id LIMIT $2 OFFSET $3`,
        `SELECT COUNT(*) FROM game WHERE project_id = $1`,
        [projectId],
        limit,
        offset,
      );
      return ok({ total, limit, offset, items: rows.map(toGame) }, req.id);
    },
  );

  app.post(
    `${base}/projects/:projectId/games`,
    {
      preHandler: [requireProject('games:manage')],
      config: {
        docs: {
          group: 'Games',
          summary: 'Add a game to the project. gameId is global (it is the :gameId in every game URL).',
          body: CreateGameBody,
          requestExample: { gameId: 'sword-sim', name: 'Sword Simulator', maxKeys: 10000 },
        },
      },
    },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const b = parseBody(CreateGameBody, req.body);
      const row = await withTx(app.pg, async (c) => {
        await assertProject(c, projectId);
        const r = await c.query(
          `INSERT INTO game (game_id, name, project_id, max_keys) VALUES ($1, $2, $3, COALESCE($4, 10000))
           ON CONFLICT (game_id) DO NOTHING RETURNING *`,
          [b.gameId, b.name ?? b.gameId, projectId, b.maxKeys ?? null],
        );
        if (!r.rowCount) throw Errors.conflict('A game with this id already exists.', { gameId: b.gameId });
        await audit(c, req, { action: 'game.create', projectId, targetType: 'game', targetId: b.gameId, details: b });
        return r.rows[0];
      });
      app.games.invalidate(b.gameId);
      return ok(toGame(row), req.id);
    },
  );

  app.patch(
    `${base}/projects/:projectId/games/:gameId`,
    {
      preHandler: [requireProject('games:manage')],
      config: { docs: { group: 'Games', summary: 'Rename a game, disable/enable it, or change its key quota.', body: UpdateGameBody, requestExample: { status: 'disabled' } } },
    },
    async (req) => {
      const { projectId, gameId } = parseInput(ProjectGameParams, req.params);
      const b = parseBody(UpdateGameBody, req.body);
      const row = await withTx(app.pg, async (c) => {
        const r = await c.query(
          `UPDATE game SET name = COALESCE($3, name), status = COALESCE($4, status), max_keys = COALESCE($5, max_keys), updated_at = now()
           WHERE game_id = $1 AND project_id = $2 RETURNING *`,
          [gameId, projectId, b.name ?? null, b.status ?? null, b.maxKeys ?? null],
        );
        if (!r.rowCount) throw Errors.gameNotFound(gameId);
        await audit(c, req, { action: 'game.update', projectId, targetType: 'game', targetId: gameId, details: b });
        return r.rows[0];
      });
      app.games.invalidate(gameId);
      return ok(toGame(row), req.id);
    },
  );

  // ------------------------------------------------------------------ members
  app.get(
    `${base}/projects/:projectId/members`,
    { preHandler: [requireProject('members:read')], config: { docs: { group: 'Members', summary: 'List the people in the project with their role, paginated.' } } },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const { limit, offset, sort, order } = parseInput(MemberListQuery, req.query);
      const { rows, total } = await paginate(
        app.pg,
        `SELECT u.*, m.role_id, ro.name AS role_name, m.created_at AS joined_at, COUNT(*) OVER() AS total
         FROM project_member m JOIN app_user u ON u.user_id = m.user_id JOIN role ro ON ro.role_id = m.role_id
         WHERE m.project_id = $1 ORDER BY ${orderBy(MEMBER_COLUMNS, { sort, order }, 'person', 'u.user_id')} LIMIT $2 OFFSET $3`,
        `SELECT COUNT(*) FROM project_member WHERE project_id = $1`,
        [projectId],
        limit,
        offset,
      );
      const items = rows.map((r) => ({ ...toUser(r), roleId: r.role_id as string, roleName: r.role_name as string, joinedAt: (r.joined_at as Date).toISOString() }));
      return ok({ total, limit, offset, items }, req.id);
    },
  );

  app.post(
    `${base}/projects/:projectId/members`,
    {
      preHandler: [requireProject('members:manage')],
      config: {
        docs: {
          group: 'Members',
          summary: 'Add an existing user to the project with a role (by e-mail or userId). You can only give roles whose permissions you hold.',
          body: AddMemberBody,
          requestExample: { email: 'ana@studio.com', roleId: 'project:developer' },
        },
      },
    },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const b = parseBody(AddMemberBody, req.body);
      const out = await withTx(app.pg, async (c) => {
        await assertProject(c, projectId);
        const role = await loadRole(c, b.roleId, 'project', projectId);
        assertGrantable(req, 'project', projectId, role.permissions);
        const u = b.userId
          ? (await c.query(`SELECT * FROM app_user WHERE user_id = $1`, [b.userId])).rows[0]
          : (await c.query(`SELECT * FROM app_user WHERE lower(email) = $1`, [b.email])).rows[0];
        if (!u) throw Errors.userNotFound(b.userId ?? b.email ?? '');
        const r = await c.query(
          `INSERT INTO project_member (project_id, user_id, role_id, added_by) VALUES ($1, $2, $3, $4)
           ON CONFLICT (project_id, user_id) DO NOTHING`,
          [projectId, u.user_id, role.role_id, req.principal!.id],
        );
        if (!r.rowCount) throw Errors.conflict('This user is already a member. Change their role instead.');
        await audit(c, req, { action: 'member.add', projectId, targetType: 'user', targetId: u.user_id, details: { email: u.email, roleId: role.role_id } });
        return { ...toUser(u), roleId: role.role_id, roleName: role.name };
      });
      app.auth.invalidateAll();
      return ok(out, req.id);
    },
  );

  app.patch(
    `${base}/projects/:projectId/members/:userId`,
    {
      preHandler: [requireProject('members:manage')],
      config: { docs: { group: 'Members', summary: "Change a member's role. You must hold every permission of both the old and the new role.", body: UpdateMemberBody, requestExample: { roleId: 'project:admin' } } },
    },
    async (req) => {
      const { projectId, userId } = parseInput(ProjectUserParams, req.params);
      const { roleId } = parseBody(UpdateMemberBody, req.body);
      const out = await withTx(app.pg, async (c) => {
        const cur = (await c.query(`SELECT role_id FROM project_member WHERE project_id = $1 AND user_id = $2 FOR UPDATE`, [projectId, userId])).rows[0];
        if (!cur) throw Errors.memberNotFound(userId);
        const oldRole = await loadRole(c, cur.role_id, 'project', projectId);
        const newRole = await loadRole(c, roleId, 'project', projectId);
        assertGrantable(req, 'project', projectId, oldRole.permissions);
        assertGrantable(req, 'project', projectId, newRole.permissions);
        if (isFullRole(oldRole.permissions) && !isFullRole(newRole.permissions) && (await countOwners(c, projectId)) <= 1) {
          throw Errors.lastOwner();
        }
        await c.query(`UPDATE project_member SET role_id = $3, updated_at = now() WHERE project_id = $1 AND user_id = $2`, [projectId, userId, roleId]);
        await audit(c, req, { action: 'member.role_change', projectId, targetType: 'user', targetId: userId, details: { from: oldRole.role_id, to: roleId } });
        return { userId, projectId, roleId, roleName: newRole.name };
      });
      app.auth.invalidateAll();
      return ok(out, req.id);
    },
  );

  app.delete(
    `${base}/projects/:projectId/members/:userId`,
    { config: { docs: { group: 'Members', summary: 'Remove a member (members:manage), or leave a project yourself. The last owner cannot leave.' } } },
    async (req) => {
      const { projectId, userId } = parseInput(ProjectUserParams, req.params);
      const p = req.principal!;
      const self = p.kind === 'user' && p.id === userId;
      if (!self) await requireProject('members:manage')(req);
      await withTx(app.pg, async (c) => {
        const cur = (await c.query(`SELECT role_id FROM project_member WHERE project_id = $1 AND user_id = $2 FOR UPDATE`, [projectId, userId])).rows[0];
        if (!cur) throw Errors.memberNotFound(userId);
        const role = await loadRole(c, cur.role_id, 'project', projectId);
        if (!self) assertGrantable(req, 'project', projectId, role.permissions);
        if (isFullRole(role.permissions) && (await countOwners(c, projectId)) <= 1) throw Errors.lastOwner();
        await c.query(`DELETE FROM project_member WHERE project_id = $1 AND user_id = $2`, [projectId, userId]);
        await audit(c, req, { action: self ? 'member.leave' : 'member.remove', projectId, targetType: 'user', targetId: userId, details: { roleId: role.role_id } });
      });
      app.auth.invalidateAll();
      return ok({ removed: true, userId, projectId }, req.id);
    },
  );

  // ------------------------------------------------------------------ API keys
  app.get(
    `${base}/projects/:projectId/api-keys`,
    { preHandler: [requireProject('keys:read')], config: { docs: { group: 'API keys', summary: 'List the API keys of the project (the secret is never shown again).' } } },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const r = await app.pg.query(`SELECT * FROM api_key WHERE project_id = $1 ORDER BY created_at DESC`, [projectId]);
      return ok({ items: r.rows.map(toApiKey) }, req.id);
    },
  );

  app.post(
    `${base}/projects/:projectId/api-keys`,
    {
      preHandler: [requireProject('keys:manage')],
      config: {
        docs: {
          group: 'API keys',
          summary: 'Create an API key for game servers. The full key is returned ONCE; store it as a Roblox secret.',
          body: CreateApiKeyBody,
          requestExample: { name: 'sword-sim production servers', permissions: ['stock:read', 'stock:write', 'serial:read', 'serial:write'] },
          responseExample: { keyId: 'gk_1a2b3c4d5e6f', key: 'gk_1a2b3c4d5e6f_…', name: 'sword-sim production servers', permissions: ['stock:read', 'stock:write'] },
        },
      },
    },
    async (req) => {
      const { projectId } = parseInput(ProjectParams, req.params);
      const b = parseBody(CreateApiKeyBody, req.body);
      const perms = [...new Set(b.permissions)];
      assertGrantable(req, 'project', projectId, perms);
      const { keyId, secret, token } = newApiKey();
      const row = await withTx(app.pg, async (c) => {
        await assertProject(c, projectId);
        const r = await c.query(
          `INSERT INTO api_key (key_id, project_id, name, secret_hash, permissions, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [keyId, projectId, b.name, sha256hex(secret), perms, req.principal!.id],
        );
        await audit(c, req, { action: 'api_key.create', projectId, targetType: 'api_key', targetId: keyId, details: { name: b.name, permissions: perms } });
        return r.rows[0];
      });
      return ok({ ...toApiKey(row), key: token }, req.id);
    },
  );

  app.delete(
    `${base}/projects/:projectId/api-keys/:keyId`,
    { preHandler: [requireProject('keys:manage')], config: { docs: { group: 'API keys', summary: 'Revoke an API key. It stops working within AUTH_CACHE_TTL_SECONDS on every server.' } } },
    async (req) => {
      const { projectId, keyId } = parseInput(ProjectKeyParams, req.params);
      const row = await withTx(app.pg, async (c) => {
        const r = await c.query(
          `UPDATE api_key SET revoked_at = COALESCE(revoked_at, now()) WHERE key_id = $1 AND project_id = $2 RETURNING *`,
          [keyId, projectId],
        );
        if (!r.rowCount) throw Errors.apiKeyNotFound(keyId);
        await audit(c, req, { action: 'api_key.revoke', projectId, targetType: 'api_key', targetId: keyId });
        return r.rows[0];
      });
      app.auth.invalidateAll();
      return ok(toApiKey(row), req.id);
    },
  );

  // ------------------------------------------------------------------ audit
  const auditList = async (req: FastifyRequest, projectId: string | null) => {
    const { limit, offset, action, sort, order } = parseInput(AuditQuery, req.query);
    const conds: string[] = [];
    const params: unknown[] = [];
    if (projectId) conds.push(`project_id = $${params.push(projectId)}`);
    if (action) conds.push(`action = $${params.push(action)}`);
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const n = params.length;
    const { rows, total } = await paginate(
      app.pg,
      `SELECT *, COUNT(*) OVER() AS total FROM audit_log ${where} ORDER BY ${orderBy(AUDIT_COLUMNS, { sort, order }, 'when', 'id DESC')} LIMIT $${n + 1} OFFSET $${n + 2}`,
      `SELECT COUNT(*) FROM audit_log ${where}`,
      params,
      limit,
      offset,
    );
    return ok({ total, limit, offset, items: rows.map(toAudit) }, req.id);
  };

  app.get(
    `${base}/projects/:projectId/audit`,
    { preHandler: [requireProject('audit:read')], config: { docs: { group: 'Audit', summary: 'Audit log of the project, newest first. Query: ?action=member.add&limit=100&offset=0.' } } },
    async (req) => auditList(req, parseInput(ProjectParams, req.params).projectId),
  );

  app.get(
    `${base}/audit`,
    { preHandler: [requireGlobal('audit:read')], config: { docs: { group: 'Audit', summary: 'Audit log of the whole platform (global audit:read).' } } },
    async (req) => auditList(req, null),
  );
}
