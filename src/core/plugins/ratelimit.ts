import type { FastifyInstance } from 'fastify';
import { Errors, isAppError } from '../errors/app-error';

export interface RateLimiter {
  /**
   * Count one hit for `id` and throw RATE_LIMITED when the sliding-window estimate exceeds
   * `limitPerMin`. Fails OPEN (logs, allows) when Redis is unreachable.
   */
  take(id: string, limitPerMin: number): Promise<void>;
}

/**
 * Sliding-window-counter rate limiter (no Lua). Weights the previous fixed window by how
 * much of it still overlaps, so it avoids the 2x burst a plain fixed window allows at the
 * minute boundary. One MULTI round-trip per check. Per principal + per game (fairness).
 */
export async function rateLimitPlugin(app: FastifyInstance): Promise<void> {
  const { env } = app.config;
  const prefix = env.REDIS_KEY_PREFIX;
  const WINDOW_MS = 60_000;

  const limiter: RateLimiter = {
    async take(id, limit) {
      const now = Date.now();
      const win = Math.floor(now / WINDOW_MS);
      const elapsed = now % WINDOW_MS;
      const curKey = `${prefix}rl:${id}:${win}`;
      const prevKey = `${prefix}rl:${id}:${win - 1}`;
      let cur = 0;
      let prev = 0;
      try {
        const res = await app.redis.multi().incr(curKey).expire(curKey, 120).get(prevKey).exec();
        cur = Number(res?.[0]?.[1] ?? 0);
        prev = Number(res?.[2]?.[1] ?? 0);
      } catch (err) {
        app.log.warn({ err }, 'rate limiter unavailable — failing open');
        return;
      }
      const estimate = cur + prev * ((WINDOW_MS - elapsed) / WINDOW_MS);
      if (estimate > limit) throw Errors.rateLimited(Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000)));
    },
  };
  app.decorate('rateLimiter', limiter);
}

/** Per-request limits. Register AFTER the auth hook (needs req.principal). */
export function registerRateLimitHook(app: FastifyInstance): void {
  const { env } = app.config;
  const limiter = app.rateLimiter;
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;
    const principal = req.principal;
    if (!principal) return; // auth already rejected
    try {
      await limiter.take(`p:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN);
      const gameId = (req.params as { gameId?: string } | undefined)?.gameId;
      if (gameId) await limiter.take(`game:${gameId}`, env.RATE_LIMIT_GAME_PER_MIN);
    } catch (err) {
      if (isAppError(err)) throw err;
      app.log.warn({ err }, 'rate limiter error — failing open');
    }
  });
}
