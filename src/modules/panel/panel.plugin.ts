import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Errors } from '../../core/errors/app-error';
import { can, canSeeProject, hasWildcard } from '../../core/auth/principal';
import { GameRegistry } from '../../core/games/registry';
import { GAME_ID_REGEX } from '../../core/constants';

/** How a person's action is attributed in ledgers and soft deletes: `user:<userId>`, like the API. */
export const panelActor = (req: { panel?: { userId: string } }): string => `user:${req.panel!.userId}`;

type PreHandler = (req: FastifyRequest) => Promise<void>;

/**
 * Authorize a panel route on `/games/:gameId/...` against the game's PROJECT, with the same
 * permissions the API uses. `perm`:
 *   - a permission ('stock:write', 'keys:manage', ...)
 *   - '*'  : full control of the project (project owner, or a global super admin) — purges
 *   - null : any access to the project (it is visible to you)
 * Deleted games are reachable here (the panel restores them). A game you cannot see is a 404.
 * The resolved game is left on req.game.
 */
export function panelGame(perm: string | null, message?: string): PreHandler {
  return async (req) => {
    const p = req.principal;
    if (!p) throw Errors.panelSessionInvalid();
    const gameId = (req.params as { gameId?: string }).gameId ?? '';
    if (!GAME_ID_REGEX.test(gameId)) throw Errors.validation('gameId must match ^[A-Za-z0-9:_.-]{1,64}$.');
    const game = await GameRegistry.load(req.server.pg, gameId);
    if (!game || !canSeeProject(p, game.projectId)) throw Errors.notFound('Game not found.');
    const allowed = perm === null ? true : perm === '*' ? hasWildcard(p, game.projectId) : can(p, perm, game.projectId);
    if (!allowed) throw Errors.forbidden(message ?? 'Your role in this project does not allow this.');
    req.game = game;
  };
}

/** A platform-wide panel action (accounts): a GLOBAL permission, or just "signed in" for null. */
export function panelGlobal(perm: string | null, message?: string): PreHandler {
  return async (req) => {
    const p = req.principal;
    if (!p) throw Errors.panelSessionInvalid();
    if (perm !== null && !can(p, perm)) throw Errors.forbidden(message ?? 'Your account does not allow this.');
  };
}

/**
 * The gate in front of every /v1/panel route.
 *
 * `requireScope('panel:owner')` cannot carry this on its own: an api-key principal used to be
 * minted with `scopes:'*'`, and hasScope() short-circuits on '*', so the key pasted into every
 * Roblox script would have satisfied it. env-store no longer mints a wildcard, but that is
 * defence in depth — this is the actual control, and it is structural: `req.panel` is set only
 * by the cookie branch of the root auth hook, so an api key can never be on the other side of it.
 *
 * Fails closed in both directions. A panel route that forgets `config.session` gets
 * authenticated by x-api-key, which leaves `req.panel` unset and is refused here. A non-panel
 * route that sets `config.session` takes the cookie branch and 401s for want of a cookie.
 */
export function registerPanelGate(scope: FastifyInstance): void {
  const expectedOrigin = scope.config.env.PANEL_ORIGIN;

  scope.addHook('onRequest', async (req, reply) => {
    const mode = req.routeOptions.config?.session;
    if (!mode) throw Errors.forbidden('This route is not reachable with an API key.');
    if (mode !== 'anon' && !req.panel) throw Errors.panelSessionInvalid();

    // SameSite=Strict kills classic CSRF, but same-site is not same-origin: a sibling host
    // still counts as same-site. Checking Origin closes that gap without a token to mint,
    // store, rotate and hand to the SPA. Skipped when unset (dev only — production boot
    // refuses to start without PANEL_ORIGIN).
    if (expectedOrigin && req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers.origin !== expectedOrigin) throw Errors.forbidden('Request origin is not allowed.');
    }

    // Keyed on the flag, never on a URL list: renaming a route would silently drop a user out
    // of the only endpoints that can clear this, locking them out permanently.
    if (req.panel?.mustChangePassword && !req.routeOptions.config?.pwExempt) {
      throw Errors.panelPasswordChangeRequired();
    }

    // The Origin check does nothing against clickjacking — a framed victim's real clicks carry
    // the correct Origin. Caddy sets this too; set it here so a direct hit is covered as well.
    reply.header('Content-Security-Policy', "frame-ancestors 'none'");
  });
}
