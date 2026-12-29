import type { FastifyInstance, FastifyRequest } from 'fastify';
import { orderBy, type SortColumns } from '../../core/http/sorting';

/** Counts sort by their output column (an alias is allowed alone in ORDER BY). */
const GAME_COLUMNS: SortColumns<'game' | 'project' | 'status' | 'stockKeys' | 'serials' | 'activeKeys' | 'keyLimit' | 'created'> = {
  game: ['lower(g.name)', 'asc'],
  project: ['lower(p.name)', 'asc'],
  status: ['g.status', 'asc'],
  stockKeys: ['stock_keys', 'desc'],
  serials: ['serial_keys', 'desc'],
  activeKeys: ['active_keys', 'desc'],
  keyLimit: ['g.max_keys', 'desc'],
  created: ['g.created_at', 'desc'],
};
import { ok } from '../../core/http/envelope';
import { Errors } from '../../core/errors/app-error';
import { withTx } from '../../core/db/tx';
import { can, hasWildcard, visibleProjects, type Principal } from '../../core/auth/principal';
import { panelActor, panelGame, panelGlobal } from './panel.plugin';
import { CreateGameBody, GameListQuery, GameParams, parseBody } from './panel.schemas';

/** What the signed-in person may do in this game's project. The SPA shows only what is allowed. */
function capabilities(p: Principal, projectId: string) {
  return {
    manage: can(p, 'games:manage', projectId),
    keys: can(p, 'keys:read', projectId),
    keysManage: can(p, 'keys:manage', projectId),
    members: can(p, 'members:read', projectId),
    membersManage: can(p, 'members:manage', projectId),
    purge: hasWildcard(p, projectId),
    stock: can(p, 'stock:read', projectId),
    stockWrite: can(p, 'stock:write', projectId),
    serial: can(p, 'serial:read', projectId),
    serialWrite: can(p, 'serial:write', projectId),
    funnel: can(p, 'funnel:read', projectId),
    funnelWrite: can(p, 'funnel:write', projectId),
    events: can(p, 'events:read', projectId),
    config: can(p, 'config:read', projectId),
    configWrite: can(p, 'config:write', projectId),
    groups: can(p, 'groups:read', projectId),
    groupsWrite: can(p, 'groups:write', projectId),
    rap: can(p, 'rap:read', projectId),
    rapWrite: can(p, 'rap:write', projectId),
    images: can(p, 'images:read', projectId),
    imagesWrite: can(p, 'images:write', projectId),
    codes: can(p, 'codes:read', projectId),
    codesWrite: can(p, 'codes:create', projectId),
    scripts: can(p, 'scripts:read', projectId),
    scriptsWrite: can(p, 'scripts:write', projectId),
    relay: can(p, 'relay:read', projectId),
    relayWrite: can(p, 'relay:write', projectId),
    projectUpdate: can(p, 'project:update', projectId),
    roles: can(p, 'roles:manage', projectId),
    audit: can(p, 'audit:read', projectId),
  };
}

const mapGame = (row: Record<string, unknown>, p: Principal) => ({
  gameId: row.game_id as string,
  name: row.name as string,
  projectId: row.project_id as string,
  projectName: (row.project_name as string | undefined) ?? (row.project_id as string),
  status: row.status as string,
  maxKeys: Number(row.max_keys),
  createdAt: (row.created_at as Date).toISOString(),
  deletedAt: row.deleted_at ? (row.deleted_at as Date).toISOString() : null,
  stockKeys: Number(row.stock_keys ?? 0),
  serialKeys: Number(row.serial_keys ?? 0),
  activeKeys: Number(row.active_keys ?? 0),
  funnels: Number(row.funnels ?? 0),
  configs: Number(row.configs ?? 0),
  can: capabilities(p, row.project_id as string),
});

/** Per-game counts for the list, the detail header and the tab badges. */
const COUNTS = `
  (SELECT COUNT(*) FROM stock  s WHERE s.game_id = g.game_id AND s.deleted_at IS NULL) AS stock_keys,
  (SELECT COUNT(*) FROM serial x WHERE x.game_id = g.game_id AND x.deleted_at IS NULL) AS serial_keys,
  (SELECT COUNT(*) FROM api_key k WHERE k.project_id = g.project_id AND k.revoked_at IS NULL
      AND (k.game_id IS NULL OR k.game_id = g.game_id)) AS active_keys,
  (SELECT COUNT(*) FROM funnel f WHERE f.game_id = g.game_id AND f.deleted_at IS NULL) AS funnels,
  (SELECT COUNT(*) FROM game_config c,
     LATERAL (SELECT jsonb_object_keys(c.published) UNION SELECT jsonb_object_keys(COALESCE(c.draft, '{}'::jsonb))) AS k
   WHERE c.game_id = g.game_id) AS configs`;

const SELECT = `SELECT g.game_id, g.name, g.project_id, p.name AS project_name, g.status, g.max_keys, g.created_at, g.deleted_at,
${COUNTS}
  FROM game g JOIN project p ON p.project_id = g.project_id`;

/** Games as the panel sees them: only the ones in projects the person can see. */
export function registerPanelGamesRoutes(app: FastifyInstance): void {
  const session = { session: true } as const;
  const principal = (req: FastifyRequest) => req.principal!;

  app.get('/games', { config: session, preHandler: [panelGlobal(null)] }, async (req) => {
    const { q, includeDeleted, projectId, limit, offset, sort, order } = GameListQuery.parse(req.query);
    const visible = visibleProjects(principal(req));
    const r = await app.pg.query(
      `${SELECT.replace('SELECT g.game_id', 'SELECT COUNT(*) OVER() AS total, g.game_id')}
       WHERE ($1::text IS NULL OR g.game_id ILIKE '%' || $1 || '%' OR g.name ILIKE '%' || $1 || '%' OR p.name ILIKE '%' || $1 || '%')
         AND ($4::boolean OR g.deleted_at IS NULL)
         AND ($5::text[] IS NULL OR g.project_id = ANY($5::text[]))
         AND ($6::text IS NULL OR g.project_id = $6)
       ORDER BY ${sort ? orderBy(GAME_COLUMNS, { sort, order }, 'game', 'g.game_id') : 'p.name, g.game_id'} LIMIT $2 OFFSET $3`,
      [q ?? null, limit, offset, includeDeleted, visible === 'all' ? null : visible, projectId ?? null],
    );
    const total = r.rowCount && r.rowCount > 0 ? Number(r.rows[0].total) : 0;
    return ok({ total, limit, offset, items: r.rows.map((row) => mapGame(row, principal(req))) }, req.id);
  });

  /** One game (deleted ones too, so they can be restored). */
  app.get('/games/:gameId', { config: session, preHandler: [panelGame(null)] }, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const r = await app.pg.query(`${SELECT} WHERE g.game_id = $1`, [gameId]);
    if (!r.rows[0]) throw Errors.notFound('Game not found.');
    return ok(mapGame(r.rows[0], principal(req)), req.id);
  });

  /**
   * Soft delete: the game stops answering game traffic and its pinned keys stop authenticating
   * (within the credential cache TTL). Everything stays; restore brings it all back.
   */
  app.delete('/games/:gameId', { config: session, preHandler: [panelGame('games:manage')] }, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const r = await app.pg.query(
      `UPDATE game SET deleted_at = now(), deleted_by = $2, updated_at = now()
       WHERE game_id = $1 AND deleted_at IS NULL
       RETURNING deleted_at,
         (SELECT COUNT(*) FROM api_key k WHERE k.game_id = game.game_id AND k.revoked_at IS NULL) AS active_keys`,
      [gameId, panelActor(req)],
    );
    if (r.rowCount === 0) throw Errors.conflict('That game is already deleted.', { gameId });
    app.games.invalidate(gameId);
    app.auth.invalidateAll();
    return ok(
      {
        gameId,
        deletedAt: (r.rows[0].deleted_at as Date).toISOString(),
        keysDisabled: Number(r.rows[0].active_keys),
        effectiveWithinSeconds: Math.max(app.config.env.AUTH_CACHE_TTL_SECONDS, app.config.env.GAME_CACHE_TTL_SECONDS),
      },
      req.id,
    );
  });

  app.post('/games/:gameId/restore', { config: session, preHandler: [panelGame('games:manage')] }, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const r = await app.pg.query(
      `UPDATE game SET deleted_at = NULL, deleted_by = NULL, updated_at = now()
       WHERE game_id = $1 AND deleted_at IS NOT NULL RETURNING game_id`,
      [gameId],
    );
    if (r.rowCount === 0) throw Errors.conflict('That game is not deleted.', { gameId });
    app.games.invalidate(gameId);
    app.auth.invalidateAll();
    return ok({ gameId, restored: true, effectiveWithinSeconds: app.config.env.GAME_CACHE_TTL_SECONDS }, req.id);
  });

  /**
   * Create a game. In an existing project (needs games:manage there), or — without projectId —
   * in a new project with the same id (needs projects:create). A person without global access
   * who creates a project becomes its owner.
   */
  app.post('/games', { config: session, preHandler: [panelGlobal(null)] }, async (req, reply) => {
    const p = principal(req);
    const { gameId, name, maxKeys, projectId } = parseBody(CreateGameBody, req.body, 'VALIDATION_ERROR');
    const target = projectId ?? gameId;
    await withTx(app.pg, async (c) => {
      if (projectId) {
        const ex = await c.query(`SELECT 1 FROM project WHERE project_id = $1`, [projectId]);
        if (!ex.rows[0] || !(can(p, 'games:manage', projectId) || can(p, 'project:read', projectId))) throw Errors.projectNotFound(projectId);
        if (!can(p, 'games:manage', projectId)) throw Errors.forbidden('Your role in this project cannot create games.');
      } else {
        if (!can(p, 'projects:create')) throw Errors.forbidden('Pick a project you manage, or ask an admin to create one.');
        const ins = await c.query(`INSERT INTO project (project_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1`, [target, name]);
        if (!ins.rows[0]) throw Errors.conflict('A project with that id already exists. Choose it as the project.', { projectId: target });
        if (p.kind === 'user' && !hasWildcard(p)) {
          await c.query(`INSERT INTO project_member (project_id, user_id, role_id, added_by) VALUES ($1, $2, 'project:owner', $3)`, [
            target,
            p.id,
            panelActor(req),
          ]);
        }
      }
      const g = await c.query(
        `INSERT INTO game (game_id, name, max_keys, project_id) VALUES ($1, $2, $3, $4) ON CONFLICT (game_id) DO NOTHING RETURNING 1`,
        [gameId, name, maxKeys, target],
      );
      if (!g.rows[0]) throw Errors.conflict('That game already exists.', { gameId });
    });
    app.games.invalidate(gameId);
    app.auth.invalidateAll();
    // The creator may have just become a project owner: rebuild their permissions now.
    const fresh = p.kind === 'user' ? await app.auth.loadUserPrincipal(p.id, p.label) : p;
    const r = await app.pg.query(`${SELECT} WHERE g.game_id = $1`, [gameId]);
    reply.code(201);
    return ok(mapGame(r.rows[0], fresh), req.id);
  });

  /** The projects the person can create games in (for the "new game" form). */
  app.get('/projects', { config: session, preHandler: [panelGlobal(null)] }, async (req) => {
    const p = principal(req);
    const visible = visibleProjects(p);
    const r = await app.pg.query(
      `SELECT p.project_id, p.name, p.status, p.created_at,
         (SELECT COUNT(*) FROM game g WHERE g.project_id = p.project_id AND g.deleted_at IS NULL) AS games,
         (SELECT COUNT(*) FROM project_member m WHERE m.project_id = p.project_id) AS members,
         (SELECT COUNT(*) FROM api_key k WHERE k.project_id = p.project_id AND k.revoked_at IS NULL) AS api_keys
       FROM project p WHERE ($1::text[] IS NULL OR p.project_id = ANY($1::text[])) ORDER BY p.name`,
      [visible === 'all' ? null : visible],
    );
    return ok(
      {
        canCreateProject: can(p, 'projects:create'),
        items: r.rows.map((row) => ({
          projectId: row.project_id as string,
          name: row.name as string,
          status: row.status as string,
          createdAt: (row.created_at as Date).toISOString(),
          counts: { games: Number(row.games), members: Number(row.members), apiKeys: Number(row.api_keys) },
          canCreateGames: can(p, 'games:manage', row.project_id as string),
          can: capabilities(p, row.project_id as string),
        })),
      },
      req.id,
    );
  });
}
