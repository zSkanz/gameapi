import type { FastifyInstance } from 'fastify';
import { Errors, isAppError } from '../errors/app-error';

export interface RateLimiter {
  /**
   * Count one hit for each `id` (in ONE Redis round trip) and throw RATE_LIMITED when any
   * sliding-window estimate exceeds its limit. Fails OPEN (logs, allows) if Redis is down.
   */
  take(...checks: [id: string, limitPerMin: number][]): Promise<void>;
}

const WINDOW_MS = 60_000;

/**
 * Sliding-window-counter rate limiter (no Lua). Weights the previous fixed window by how
 * much of it still overlaps, so it avoids the 2x burst a plain fixed window allows at the
 * minute boundary. All counters of a request go in a single pipelined MULTI.
 */
export async function rateLimitPlugin(app: FastifyInstance): Promise<void> {
  const prefix = app.config.env.REDIS_KEY_PREFIX;

  const limiter: RateLimiter = {
    async take(...checks) {
      const now = Date.now();
      const win = Math.floor(now / WINDOW_MS);
      const elapsed = now % WINDOW_MS;
      const multi = app.redis.multi();
      for (const [id] of checks) {
        const cur = `${prefix}rl:${id}:${win}`;
        multi.incr(cur).pexpire(cur, 2 * WINDOW_MS).get(`${prefix}rl:${id}:${win - 1}`);
      }
      let res: [Error | null, unknown][] | null;
      try {
        res = await multi.exec();
      } catch (err) {
        app.log.warn({ err }, 'rate limiter unavailable — failing open');
        return;
      }
      const weight = (WINDOW_MS - elapsed) / WINDOW_MS;
      checks.forEach(([, limit], i) => {
        const cur = Number(res?.[i * 3]?.[1] ?? 0);
        const prev = Number(res?.[i * 3 + 2]?.[1] ?? 0);
        if (cur + prev * weight > limit) throw Errors.rateLimited(Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000)));
      });
    },
  };
  app.decorate('rateLimiter', limiter);
}

/** Per-request limits: per principal, and per game (fairness). Register AFTER the auth hook. */
export function registerRateLimitHook(app: FastifyInstance): void {
  const { env } = app.config;
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;
    const principal = req.principal;
    if (!principal) return; // auth already rejected
    const gameId = (req.params as { gameId?: string } | undefined)?.gameId;
    try {
      if (gameId) {
        await app.rateLimiter.take([`p:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN], [`game:${gameId}`, env.RATE_LIMIT_GAME_PER_MIN]);
      } else {
        await app.rateLimiter.take([`p:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN]);
      }
    } catch (err) {
      if (isAppError(err)) throw err;
      app.log.warn({ err }, 'rate limiter error — failing open');
    }
  });
}
