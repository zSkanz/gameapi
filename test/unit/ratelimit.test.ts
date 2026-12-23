import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { rateLimitPlugin, registerRateLimitHook } from '../../src/core/plugins/ratelimit';
import { registerErrorHandler } from '../../src/core/plugins/error-handler';

/** Just enough of ioredis for the limiter: MULTI with incrby/expire/get/decrby. */
function fakeRedis() {
  const store = new Map<string, number>();
  let roundTrips = 0;
  const multi = () => {
    const ops: Array<() => [null, unknown]> = [];
    const chain = {
      incrby: (k: string, n: number) => (ops.push(() => [null, store.set(k, (store.get(k) ?? 0) + n).get(k)]), chain),
      decrby: (k: string, n: number) => (ops.push(() => [null, store.set(k, (store.get(k) ?? 0) - n).get(k)]), chain),
      expire: () => (ops.push(() => [null, 1]), chain),
      get: (k: string) => (ops.push(() => [null, store.has(k) ? String(store.get(k)) : null]), chain),
      exec: async () => {
        roundTrips++;
        return ops.map((op) => op());
      },
    };
    return chain;
  };
  return { redis: { multi }, store, trips: () => roundTrips };
}

const KEY_LIMIT = 3;
const GAME_LIMIT = 100;
let app: FastifyInstance;
let fake: ReturnType<typeof fakeRedis>;

beforeEach(async () => {
  fake = fakeRedis();
  app = Fastify();
  registerErrorHandler(app);
  app.decorate('config', { env: { REDIS_KEY_PREFIX: 't:', RATE_LIMIT_KEY_PER_MIN: KEY_LIMIT, RATE_LIMIT_GAME_PER_MIN: GAME_LIMIT } } as never);
  app.decorate('redis', fake.redis as never);
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (req) => {
    req.principal = { kind: 'api_key', id: String(req.headers['x-key']), label: 'k', global: new Set(), projects: new Map() };
  });
  await rateLimitPlugin(app);
  registerRateLimitHook(app);
  app.get('/games/:gameId/x', async () => ({ ok: true }));
  await app.ready();
});

const hit = (key: string) => app.inject({ method: 'GET', url: '/games/g1/x', headers: { 'x-key': key } });
const gameCount = () => [...fake.store].filter(([k]) => k.startsWith('t:rl:game:g1:')).reduce((n, [, v]) => n + v, 0);

describe('request rate limiter', () => {
  it('charges the key and the game in one Redis round trip', async () => {
    expect((await hit('a')).statusCode).toBe(200);
    expect(fake.trips()).toBe(1);
    expect(gameCount()).toBe(1);
  });

  it('429s a key over its limit', async () => {
    for (let i = 0; i < KEY_LIMIT; i++) expect((await hit('a')).statusCode).toBe(200);
    expect((await hit('a')).statusCode).toBe(429);
  });

  // The game bucket is shared by every key of the game: a key already refused for its own limit
  // must not keep spending it, exactly as when the two were checked one after the other.
  it('refunds the game bucket for a request its key already refused', async () => {
    for (let i = 0; i < KEY_LIMIT + 5; i++) await hit('a');
    await new Promise((r) => setImmediate(r)); // the refund is fire-and-forget
    expect(gameCount()).toBe(KEY_LIMIT);
    expect((await hit('b')).statusCode).toBe(200); // another key of the game is unaffected
  });
});

// Limits of 1,000 and up are counted in memory and sent to Redis in the background.
describe('request rate limiter, high limits', () => {
  const LIMIT = 1000;
  const start = async (redis: unknown) => {
    const a = Fastify();
    a.decorate('config', { env: { REDIS_KEY_PREFIX: 't:' } } as never);
    a.decorate('redis', redis as never);
    await rateLimitPlugin(a);
    await a.ready();
    return a;
  };
  const accepted = async (a: FastifyInstance, n: number) => {
    let ok = 0;
    for (let i = 0; i < n; i++) await a.rateLimiter.takeFast(['key:k', LIMIT], ['game:g', LIMIT * 10]).then(() => ok++, () => undefined);
    return ok;
  };

  beforeEach(() => void vi.useFakeTimers({ now: 60_000 * 100 + 1000 }));
  afterEach(() => void vi.useRealTimers());

  it('refuses past the limit without a round trip per request, and does not charge the game for refusals', async () => {
    const f = fakeRedis();
    const a = await start(f.redis);
    expect(await accepted(a, LIMIT + 200)).toBe(LIMIT);
    expect(f.trips()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.trips()).toBe(2);
    expect(f.store.get('t:rl:game:g:100')).toBe(LIMIT);
    await a.close();
  });

  it('counts what other processes accepted, once synced', async () => {
    const f = fakeRedis();
    const [a, b] = [await start(f.redis), await start(f.redis)];
    expect(await accepted(a, 600)).toBe(600);
    await vi.advanceTimersByTimeAsync(100);
    expect(await accepted(b, 600)).toBe(400);
    await a.close();
    await b.close();
  });

  it('carries the previous window over, including hits not yet sent when it ended', async () => {
    const f = fakeRedis();
    const a = await start(f.redis);
    await accepted(a, LIMIT);
    vi.setSystemTime(60_000 * 101); // the next window, before any background sync
    expect(await accepted(a, 10)).toBe(0);
    vi.setSystemTime(60_000 * 101 + 30_000); // half of the previous window still weighs
    expect(await accepted(a, LIMIT)).toBeGreaterThan(400);
    expect(f.store.get('t:rl:key:k:100')).toBe(LIMIT);
    await a.close();
  });

  it('keeps answering, counting alone, when Redis is down', async () => {
    const broken = fakeRedis();
    const multi = broken.redis.multi;
    const a = await start({ multi: () => Object.assign(multi(), { exec: async () => Promise.reject(new Error('down')) }) });
    expect(await accepted(a, LIMIT + 50)).toBe(LIMIT);
    await a.close();
  });
});
