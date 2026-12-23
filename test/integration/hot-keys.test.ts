import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, ROOT_KEY, setup } from './helpers';

/** Many requests for one key at once: they share transactions, so the rules must hold inside a batch. */
describe.skipIf(!DB_URL)('hot keys (real Postgres + Redis)', () => {
  let app: FastifyInstance;
  let other: FastifyInstance; // a second replica
  const G = '/v1/games/hot';
  const t = { token: ROOT_KEY };
  const post = (path: string, id: string, body?: object, i = 0) =>
    call(i % 2 ? other : app, 'POST', `${G}${path}`, { ...t, headers: { 'idempotency-key': id }, body } as never);
  beforeAll(async () => {
    app = await setup();
    other = await (await import('../../src/app')).buildApp(app.config);
    await other.ready();
  });
  afterAll(async () => {
    await other?.close();
    await app?.close();
  });

  it('hands out each serial once, replays retries, and stops with the linked stock', async () => {
    await call(app, 'POST', `${G}/stock/sword/get`, { ...t, body: { expectedStock: 60 } });
    await call(app, 'POST', `${G}/serial/sword/get`, { ...t, body: { start: 1, stockKey: 'sword' } });
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const res = await Promise.all([...ids, ...ids].map((id, i) => post('/serial/sword/issue', id, undefined, i).then((r) => ({ id, r }))));

    const byId = new Map<string, Set<number>>();
    for (const { id, r } of res) {
      if (r.status === 200) byId.set(id, (byId.get(id) ?? new Set()).add(r.body.data.serial));
      else expect(r.body.error.code).toBe('SERIAL_EXHAUSTED');
    }
    expect(byId.size).toBe(60);
    expect([...byId.values()].every((s) => s.size === 1)).toBe(true);
    expect([...byId.values()].flatMap((s) => [...s]).sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect((await call(app, 'GET', `${G}/stock/sword`, t)).body.data.stock).toBe(0);
    const led = await app.pg.query(`SELECT count(*)::int AS n, sum(applied)::int AS s FROM stock_ledger WHERE game_id = 'hot' AND op = 'serial_issue'`);
    expect(led.rows[0]).toEqual({ n: 60, s: -60 });
  });

  it('answers a batch for an unknown serial with 404 each', async () => {
    const r = await Promise.all(Array.from({ length: 5 }, () => post('/serial/nope/issue', randomUUID())));
    expect(r.map((x) => x.status)).toEqual([404, 404, 404, 404, 404]);
  });

  it('never oversells, applies mixed operations once, and refuses a reused key with another body', async () => {
    await call(app, 'POST', `${G}/stock/shield/get`, { ...t, body: { expectedStock: 100 } });
    const ids = Array.from({ length: 80 }, () => randomUUID());
    const buy = await Promise.all([...ids, ...ids].map((id, i) => post('/stock/shield/decrease', id, { amount: 3 }, i).then((r) => [id, r.body.data.decremented] as const)));
    expect([...new Map(buy).values()].reduce((a, b) => a + b, 0)).toBe(100);
    for (const id of ids) expect(new Set(buy.filter(([x]) => x === id).map(([, n]) => n)).size).toBe(1);

    const same = randomUUID();
    const mixed = await Promise.all([
      post('/stock/shield/adjust', randomUUID(), { delta: 40 }),
      post('/stock/shield/adjust', same, { delta: 500 }),
      post('/stock/shield/adjust', same, { delta: 1 }),
      post('/stock/shield/set-max', randomUUID(), { targetStockMax: 70 }),
      post('/stock/shield/decrease', randomUUID(), { amount: 10 }),
    ]);
    expect([0, 3, 4].map((i) => mixed[i]!.status)).toEqual([200, 200, 200]);
    // Two bodies under one Idempotency-Key: whichever came first applies, the other is refused.
    expect([mixed[1]!.status, mixed[2]!.status].sort()).toEqual([200, 422]);
    // The order they reached the key in is not fixed; the ledger says which it was, and must add up.
    const led = await app.pg.query(`SELECT op, applied::int, new_value::int FROM stock_ledger WHERE game_id = 'hot' AND stock_key = 'shield' ORDER BY id`);
    let stock = 0;
    for (const l of led.rows) expect((stock += l.applied)).toBe(l.new_value);
    expect(led.rows.length).toBe(1 + ids.length + 4);
    expect((await call(app, 'GET', `${G}/stock/shield`, t)).body.data).toMatchObject({ stock, max: 70 });
  });
});
