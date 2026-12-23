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
  /**
   * take() for every request's own limits: counted in memory and sent to Redis every SYNC_MS, so
   * the request pays no round trip. Processes learn of each other's hits with that delay, so a
   * caller can pass its limit by what the other processes accept meanwhile (about 1-2%). A limit
   * under EXACT_BELOW is still checked in Redis: there the overshoot would matter and the traffic
   * is small.
   */
  takeFast(...checks: [id: string, limitPerMin: number][]): Promise<void>;
}

const WINDOW_MS = 60_000;
const SYNC_MS = 100;
const EXACT_BELOW = 1_000;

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

  // ---- takeFast ----
  /** One id in the current window. `shared` = the total Redis last reported, plus what we sent since. */
  interface Bucket {
    win: number;
    shared: number;
    prev: number;
    unsent: number;
  }
  const buckets = new Map<string, Bucket>();
  /** Hits of a window that ended before they were sent. */
  let late: { key: string; n: number }[] = [];
  const keyOf = (id: string, win: number) => `${prefix}rl:${id}:${win}`;

  async function sync(ids: Iterable<string>): Promise<void> {
    const multi = app.redis.multi();
    const lateNow = late;
    late = [];
    for (const l of lateNow) multi.incrby(l.key, l.n).expire(l.key, 120);
    const sent: Bucket[] = [];
    for (const id of ids) {
      const b = buckets.get(id);
      if (!b) continue;
      multi.incrby(keyOf(id, b.win), b.unsent).expire(keyOf(id, b.win), 120).get(keyOf(id, b.win - 1));
      b.shared += b.unsent;
      b.unsent = 0;
      sent.push(b);
    }
    if (sent.length === 0 && lateNow.length === 0) return;
    let res: [Error | null, unknown][] | null;
    try {
      res = await multi.exec();
    } catch (err) {
      app.log.warn({ err }, 'rate limiter unavailable — each process counts alone');
      return;
    }
    sent.forEach((b, i) => {
      const at = lateNow.length * 2 + i * 3;
      b.shared = Math.max(b.shared, Number(res?.[at]?.[1] ?? 0));
      b.prev = Math.max(b.prev, Number(res?.[at + 2]?.[1] ?? 0));
    });
  }

  const timer = setInterval(() => {
    const win = Math.floor(Date.now() / WINDOW_MS);
    const dirty: string[] = [];
    for (const [id, b] of buckets) {
      if (b.unsent > 0) dirty.push(id);
      else if (b.win < win - 1) buckets.delete(id);
    }
    void sync(dirty);
  }, SYNC_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  async function takeFast(...checks: [string, number][]): Promise<void> {
    if (checks.some(([, limit]) => limit < EXACT_BELOW)) return charge(checks, 1);
    const now = Date.now();
    const win = Math.floor(now / WINDOW_MS);
    const elapsed = now % WINDOW_MS;
    const fresh: string[] = [];
    for (const [id] of checks) {
      const b = buckets.get(id);
      if (b && b.win >= win) continue;
      if (b && b.unsent > 0) late.push({ key: keyOf(id, b.win), n: b.unsent });
      buckets.set(id, { win, shared: 0, prev: b && b.win === win - 1 ? b.shared + b.unsent : 0, unsent: 0 });
      fresh.push(id);
    }
    if (fresh.length > 0) await sync(fresh); // the first hit of a window learns the shared counts
    const weight = (WINDOW_MS - elapsed) / WINDOW_MS;
    for (const [id, limit] of checks) {
      const b = buckets.get(id)!;
      b.unsent++; // like charge(): the refusing bucket is charged, the ones after it are not
      if (b.shared + b.unsent + b.prev * weight > limit) throw Errors.rateLimited(Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000)));
    }
  }

  const limiter: RateLimiter = { take: (...checks) => charge(checks, 1), charge, takeFast };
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
        await app.rateLimiter.takeFast([`poll:key:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN * 10]);
        return;
      }
      const checks: [string, number][] = [[`key:${principal.id}`, env.RATE_LIMIT_KEY_PER_MIN]];
      if (gameId) checks.push([`game:${gameId}`, env.RATE_LIMIT_GAME_PER_MIN]);
      await app.rateLimiter.takeFast(...checks);
    } catch (err) {
      if (isAppError(err)) throw err;
      app.log.warn({ err }, 'rate limiter error — failing open');
    }
  });
}
