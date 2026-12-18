import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthService } from '../auth/auth-service';
import { Errors } from '../errors/app-error';
import { readSessionCookie } from '../auth/cookie';
import { PanelSessions } from '../auth/session';
import { INTERNAL_HEADER, resolveInternal } from '../auth/internal-calls';

/** Credential from `Authorization: Bearer <token>` or `X-Api-Key: <token>`. */
export function presentedToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.length > 7 && auth.slice(0, 7).toLowerCase() === 'bearer ') {
    return auth.slice(7).trim();
  }
  const key = req.headers['x-api-key'];
  return typeof key === 'string' && key.length > 0 ? key : null;
}

/**
 * Authentication. Runs on every non-public route as an onRequest hook. Missing and invalid
 * credentials return an identical 401 (no oracle). Repeated failures from one IP are cut off
 * with 429 so a brute-force loop cannot hammer the credential lookup.
 *
 * Authorization (which project, which permission) happens per route in preHandlers — see
 * core/http/guards.ts.
 */
export async function authPlugin(app: FastifyInstance): Promise<void> {
  const service = new AuthService(app.pg, app.config.apiKeys, app.config.env.AUTH_CACHE_TTL_SECONDS * 1000);
  app.decorate('auth', service);
  const { env } = app.config;
  const sessions = new PanelSessions(
    app.redis,
    env.REDIS_KEY_PREFIX,
    env.PANEL_SESSION_IDLE_MINUTES * 60,
    env.PANEL_SESSION_ABSOLUTE_HOURS * 3600,
  );
  app.decorate('panelSessions', sessions);

  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;

    // Panel routes: session cookie only, never a bearer token or API key. A route that forgets
    // `config.session` falls through to the API path, where the panel gate refuses it.
    const mode = req.routeOptions.config?.session;
    if (mode) {
      const raw = readSessionCookie(req.headers.cookie);
      const sess = raw ? await sessions.resolve(raw) : null;
      const principal = sess ? await service.resolveUser(sess.userId) : null;
      if (!sess || !principal) {
        if (mode === 'anon') return; // login/logout work without a session
        throw Errors.panelSessionInvalid();
      }
      req.panel = sess;
      req.principal = principal;
      return;
    }

    // A game script calling the API as the person or key that ran it (see internal-calls.ts).
    const internal = req.headers[INTERNAL_HEADER];
    if (typeof internal === 'string') {
      const p = resolveInternal(internal);
      if (!p) throw Errors.unauthenticated();
      req.principal = p;
      return;
    }

    const token = presentedToken(req);
    const principal = token ? await service.resolve(token) : null;
    if (!principal) {
      await app.rateLimiter.take([`authfail:${req.ip}`, app.config.env.RATE_LIMIT_AUTH_FAIL_PER_MIN]);
      throw Errors.unauthenticated();
    }
    req.principal = principal;
  });
}
