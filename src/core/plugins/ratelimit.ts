import type { FastifyInstance } from 'fastify';
import { Errors, isAppError } from '../errors/app-error';

export interface RateLimiter {
  /**
   * Charge one hit to each `[id, limitPerMin]` in ONE Redis round trip and throw RATE_LIMITED at
   * the first bucket over its limit. Buckets after the refusing one are refunded, so a caller
   * already over its own limit does not also spend a shared (per-game) budget.
   * Fails OPEN (logs, allows) if Redis is down.
   */
  take(...checks: [id: string, limitPerMin: number][]): Promise<void>;
  /** Same, with a cost above 1 (e.g. a batch lookup that misses the cache 100 times). */
  charge(checks: [id: string, limitPerMin: number][], cost: number): Promise<void>;
}

const WINDOW_MS = 60_000;

/**
 * Sliding-window-counter rate limiter (no Lua). Weights the previous fixed window by how much of
 * it still overlaps, avoiding the 2x burst a plain fixed window allows at the minute boundary.
 */
export async function rateLimitPlugin(app: FastifyInstance): Promise<void> {
  const prefix = app.config.env.REDIS_KEY_PREFIX;

  async function charge(checks: [string, number][], cost: number): Promise<void> {
    const now = Date.now();
    const win = Math.floor(now / WINDOW_MS);
    const elapsed = now % WINDOW_MS;
    const cur = (id: string) => `${prefix}rl:${id}:${win}`;
    const multi = app.redis.multi();
    for (const [id] of checks) multi.incrby(cur(id), cost).expire(cur(id), 120).get(`${prefix}rl:${id}:${win - 1}`);
    let res: [Error | null, unknown][] | null;
    try {
      res = await multi.exec();
    } catch (err) {
      app.log.warn({ err }, 'rate limiter unavailable — failing open');
      return;
    }
    const weight = (WINDOW_MS - elapsed) / WINDOW_MS;
    const over = checks.findIndex(([, limit], i) => {
      const count = Number(res?.[i * 3]?.[1] ?? 0);
      const prev = Number(res?.[i * 3 + 2]?.[1] ?? 0);
      return count + prev * weight > limit;
    });
    if (over === -1) return;
    const refund = checks.slice(over + 1);
    if (refund.length > 0) {
      const r = app.redis.multi();
      for (const [id] of refund) r.decrby(cur(id), cost);
      r.exec().catch(() => {}); // best effort
    }
    throw Errors.rateLimited(Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000)));
  }

  const limiter: RateLimiter = { take: (...checks) => charge(checks, 1), charge };
  app.decorate('rateLimiter', limiter);
  /** Meter anything else (Roblox cache misses, config writes): throws RATE_LIMITED, fails open. */
  app.decorate('rateLimit', async (id: string, limit: number, cost = 1): Promise<void> => {
    try {
      await charge([[id, limit]], cost);
    } catch (err) {
      if (isAppError(err)) throw err;
      app.log.warn({ err, id }, 'rate limiter unavailable — failing open');
    }
  });
}

/** Per-request limits: per principal, and per game (fairness). Register AFTER the auth hook. */
export function registerRateLimitHook(app: FastifyInstance): void {
  const { env } = app.config;
  app.addHook('onRequest', async (req) => {
    if (req.routeOptions.config?.public) return;
    const principal = req.principal;
    if (!principal) return; // auth already rejected (or an anonymous panel route)
    const gameId = (req.params as { gameId?: string } | undefined)?.gameId;
    try {
      if (req.routeOptions.config?.rateLimitBucket === 'config-poll') {
        // Every server of a game polls its config; metered apart so polling never eats the budget
        // purchases depend on. 10x the key budget is ~15,000 servers at the default interval.
        await app.rateLimiter.take([`poll:key:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN * 10]);
        return;
      }
      const checks: [string, number][] = [[`key:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN]];
      if (gameId) checks.push([`game:${gameId}`, env.RATE_LIMIT_GAME_PER_MIN]);
      await app.rateLimiter.take(...checks);
    } catch (err) {
      if (isAppError(err)) throw err;
      app.log.warn({ err }, 'rate limiter error — failing open');
    }
  });
}
