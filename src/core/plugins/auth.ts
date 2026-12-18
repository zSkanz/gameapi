import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthService } from '../auth/auth-service';
import { Errors } from '../errors/app-error';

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

  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;

    const token = presentedToken(req);
    const principal = token ? await service.resolve(token) : null;
    if (!principal) {
      await app.rateLimiter.take([`authfail:${req.ip}`, app.config.env.RATE_LIMIT_AUTH_FAIL_PER_MIN]);
      throw Errors.unauthenticated();
    }
    req.principal = principal;
  });
}
