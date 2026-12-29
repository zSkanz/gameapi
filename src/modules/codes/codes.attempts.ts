import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { isAppError } from '../../core/errors/app-error';
import { CodeErrors } from './codes.repository';
import { ATTEMPT_WINDOW_SECONDS, MAX_WRONG_ATTEMPTS } from './codes.schemas';

/**
 * Wrong codes per player in a fixed window. Each try is charged BEFORE the code is looked up, or a
 * burst of parallel guesses would all read the same old count, and given back unless it was wrong.
 * Without Redis nobody is stopped: the codes are too long to guess anyway.
 */
export class CodeAttempts {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly log: FastifyBaseLogger,
  ) {}

  async guard<T>(gameId: string, playerId: string, redeem: () => Promise<T>): Promise<T> {
    const key = `${this.prefix}code-try:${JSON.stringify([gameId, playerId])}`;
    let count = 0;
    let ttl = ATTEMPT_WINDOW_SECONDS;
    try {
      const r = await this.redis.multi().incr(key).expire(key, ATTEMPT_WINDOW_SECONDS, 'NX').ttl(key).exec();
      count = Number(r?.[0]?.[1] ?? 0);
      ttl = Number(r?.[2]?.[1] ?? ttl);
    } catch (err) {
      this.log.warn({ err }, 'redeem code attempts not counted');
    }
    if (count > MAX_WRONG_ATTEMPTS) throw CodeErrors.tooManyAttempts(Math.max(1, ttl));
    try {
      const result = await redeem();
      await this.giveBack(key, count);
      return result;
    } catch (err) {
      if (!isAppError(err) || err.code !== 'CODE_NOT_FOUND') await this.giveBack(key, count);
      throw err;
    }
  }

  private async giveBack(key: string, count: number): Promise<void> {
    if (count === 0) return;
    // Only while the window lives: DECR on a key that just expired would make one with no end.
    await this.redis.eval(`if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('DECR', KEYS[1]) end`, 1, key).catch(() => undefined);
  }
}
