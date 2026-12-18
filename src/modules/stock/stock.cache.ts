import type { Redis } from 'ioredis';

export interface StockView {
  stock: number;
  max: number;
}

/**
 * Short read cache for the *displayed* stock (Redis, a few seconds), so heavy polling skips
 * Postgres. Every mutation deletes the entry after its transaction commits, so a reader sees
 * its own write immediately; another replica can still serve a value older than the TTL only
 * if it raced the delete. The exact mutation path never reads the cache, so it can't oversell.
 * Fail-open: Redis down -> Postgres.
 */
export class StockCache {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly ttlSeconds: number,
  ) {}

  private key(gameId: string, stockKey: string): string {
    return `${this.prefix}rc:${gameId}:${stockKey}`;
  }

  async get(gameId: string, stockKey: string): Promise<StockView | null> {
    if (this.ttlSeconds <= 0) return null;
    try {
      const raw = await this.redis.get(this.key(gameId, stockKey));
      return raw ? (JSON.parse(raw) as StockView) : null;
    } catch {
      return null;
    }
  }

  async set(gameId: string, stockKey: string, v: StockView): Promise<void> {
    if (this.ttlSeconds <= 0) return;
    try {
      await this.redis.set(this.key(gameId, stockKey), JSON.stringify(v), 'EX', this.ttlSeconds);
    } catch {
      /* fail-open */
    }
  }

  async invalidate(gameId: string, stockKey: string): Promise<void> {
    if (this.ttlSeconds <= 0) return;
    try {
      await this.redis.del(this.key(gameId, stockKey));
    } catch {
      /* fail-open: the entry expires by TTL */
    }
  }
}
