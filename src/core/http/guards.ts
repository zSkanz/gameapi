import type { FastifyRequest } from 'fastify';
import { can, canSeeProject } from '../auth/principal';
import { Errors } from '../errors/app-error';
import { IDEMPOTENCY_KEY_REGEX, GAME_ID_REGEX } from '../constants';
import { withTx } from '../db/tx';
import { featureOfRoute } from '../games/features';
import { GameRegistry, type GameInfo } from '../games/registry';

type PreHandler = (req: FastifyRequest) => Promise<void>;

/** preHandler: require a permission globally (platform administration routes). */
export function requireGlobal(perm: string): PreHandler {
  return async (req) => {
    if (!req.principal || !can(req.principal, perm)) throw Errors.forbidden();
  };
}

/**
 * preHandler: require a permission in the project named by `:projectId`. A caller who cannot
 * see the project at all gets PROJECT_NOT_FOUND, so project ids can't be enumerated.
 */
export function requireProject(perm: string): PreHandler {
  return async (req) => {
    const p = req.principal;
    const projectId = (req.params as { projectId?: string }).projectId ?? '';
    if (!p) throw Errors.unauthenticated();
    if (!can(p, perm, projectId)) {
      if (!canSeeProject(p, projectId)) throw Errors.projectNotFound(projectId);
      throw Errors.forbidden();
    }
  };
}

export interface GameGuardOptions {
  /**
   * When the game does not exist yet, create it on the fly (if AUTO_PROVISION_GAMES is on
   * and the caller may manage games in the target project). Return false to disable per call.
   */
  autoProvision?: (req: FastifyRequest) => boolean;
}

/**
 * preHandler for `/v1/games/:gameId/...` routes: resolves the game (req.game), rejects
 * disabled games/projects and features turned off in the panel, and checks `perm` in the game's project. `perm` may depend on the
 * request (preHandlers run after the body is parsed).
 */
export function requireGame(perm: string | null | ((req: FastifyRequest) => string), opts: GameGuardOptions = {}): PreHandler {
  return async (req) => {
    const needed = typeof perm === 'function' ? perm(req) : perm;
    const p = req.principal;
    if (!p) throw Errors.unauthenticated();
    const gameId = (req.params as { gameId?: string }).gameId ?? '';
    if (!GAME_ID_REGEX.test(gameId)) throw Errors.validation('gameId must match ^[A-Za-z0-9:_.-]{1,64}$.');

    const app = req.server;
    let game = await app.games.get(gameId);

    if (!game && app.config.env.AUTO_PROVISION_GAMES && opts.autoProvision?.(req)) {
      game = await autoProvision(req, gameId);
    }
    if (!game || game.deleted || !canSeeProject(p, game.projectId)) throw Errors.gameNotFound(gameId);
    // A key pinned to one game cannot address the other games of its project.
    if (p.gameId !== undefined && p.gameId !== gameId) throw Errors.gameNotFound(gameId);
    // null = any access to the project is enough (public-data proxies such as /roblox).
    if (needed !== null && !can(p, needed, game.projectId)) throw Errors.forbidden();
    if (game.projectStatus !== 'active') throw Errors.projectDisabled(game.projectId);
    if (game.status !== 'active') throw Errors.gameDisabled(gameId);
    const feature = featureOfRoute(req.routeOptions.url);
    if (feature && feature in game.disabledFeatures) throw Errors.featureDisabled(feature, game.disabledFeatures[feature] ?? null);
    req.game = game;
  };
}

/**
 * Create a missing game. Target project: an API key's own project; for a root key, a project
 * with the same id as the game (the pre-multi-project behaviour). People create games through
 * the admin API instead.
 */
async function autoProvision(req: FastifyRequest, gameId: string): Promise<GameInfo | null> {
  const p = req.principal!;
  const app = req.server;
  if (p.gameId !== undefined) return null; // a pinned key never creates games
  const projectId = p.kind === 'api_key' ? p.homeProjectId : p.kind === 'root' ? gameId : undefined;
  if (!projectId || !can(p, 'games:manage', projectId)) return null;

  const info = await withTx(app.pg, async (c) => {
    if (p.kind === 'root') {
      await c.query(`INSERT INTO project (project_id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [projectId]);
    }
    await c.query(
      `INSERT INTO game (game_id, name, project_id) VALUES ($1, $1, $2) ON CONFLICT (game_id) DO NOTHING`,
      [gameId, projectId],
    );
    return GameRegistry.load(c, gameId);
  });
  app.games.invalidate(gameId);
  return info;
}

/**
 * preHandler: require + validate the Idempotency-Key header on a mutation. Missing →
 * IDEMPOTENCY_KEY_REQUIRED; malformed → VALIDATION_ERROR. Stored on req.idempotencyKey.
 */
export function requireIdempotencyKey(action: string): PreHandler {
  return async (req) => {
    const raw = req.headers['idempotency-key'];
    if (typeof raw !== 'string' || raw.length === 0) throw Errors.idempotencyKeyRequired(action);
    if (!IDEMPOTENCY_KEY_REGEX.test(raw)) {
      throw Errors.validation('Idempotency-Key must match ^[A-Za-z0-9_-]{8,128}$.');
    }
    req.idempotencyKey = raw;
  };
}
