import { describe, expect, it } from 'vitest';
import { Coalescer } from '../../src/core/db/coalesce';

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('Coalescer', () => {
  it('runs a lone request at once and groups what arrives meanwhile, per key and in order', async () => {
    const runs: string[] = [];
    const c = new Coalescer<number, number>(async (key, items) => {
      runs.push(`${key}:${items.join(',')}`);
      await tick();
      return items.map((i) => i * 10);
    });
    const out = await Promise.all([c.submit('a', 1), c.submit('a', 2), c.submit('b', 9), c.submit('a', 3)]);
    expect(out).toEqual([10, 20, 90, 30]);
    expect(runs).toEqual(['a:1', 'b:9', 'a:2,3']);
    await c.submit('a', 4); // idle again: starts over
    expect(runs.at(-1)).toBe('a:4');
  });

  it('fails only the item whose result is an Error, and the whole batch when run throws', async () => {
    const c = new Coalescer<number, number>(async (_k, items) => {
      await tick();
      if (items.includes(99)) throw new Error('db down');
      return items.map((i) => (i === 2 ? new Error('sold out') : i));
    });
    const r = await Promise.allSettled([1, 2, 3].map((i) => c.submit('a', i)));
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    const bad = await Promise.allSettled([0, 99, 5].map((i) => c.submit('a', i)));
    expect(bad.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    expect(await c.submit('a', 7)).toBe(7); // the key is not stuck
  });

  it('refuses with a retryable 503 when the queue is full or the wait is too long, without running', async () => {
    const seen: number[] = [];
    const c = new Coalescer<number, number>(
      async (_k, items) => {
        seen.push(...items);
        await new Promise((r) => setTimeout(r, 40));
        return items;
      },
      { maxBatch: 1, maxQueue: 2, maxWaitMs: 20 },
    );
    const r = await Promise.allSettled([1, 2, 3, 4].map((i) => c.submit('a', i)));
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected']);
    for (const x of r.slice(1)) expect((x as PromiseRejectedResult).reason).toMatchObject({ statusCode: 503, retryAfter: 1 });
    expect(seen).toEqual([1]);
  });
});
