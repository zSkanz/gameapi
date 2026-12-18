import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

describe.skipIf(!DB_URL)('stock + serial (real Postgres + Redis)', () => {
  let app: FastifyInstance;
  const G = '/v1/games/g1';
  beforeAll(async () => {
    app = await setup();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('root key auto-provisions the game and creates stock', async () => {
    const r = await call(app, 'POST', `${G}/stock/sword/get`, { token: ROOT_KEY, body: { expectedStock: 10 } });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ stock: 10, max: 10, created: true });
    const g = await app.pg.query(`SELECT project_id FROM game WHERE game_id = 'g1'`);
    expect(g.rows[0].project_id).toBe('g1');
  });

  it('accepts X-Api-Key as well as Bearer', async () => {
    const r = await app.inject({ method: 'GET', url: `${G}/stock/sword`, headers: { 'x-api-key': ROOT_KEY } });
    expect(r.statusCode).toBe(200);
  });

  it('a read right after a decrease is fresh (cache invalidated)', async () => {
    await call(app, 'GET', `${G}/stock/sword`, { token: ROOT_KEY }); // warm the cache
    const d = await call(app, 'POST', `${G}/stock/sword/decrease`, { token: ROOT_KEY, body: { amount: 3 }, idem: idem() });
    expect(d.body.data).toMatchObject({ decremented: 3, stock: 7 });
    const r = await call(app, 'GET', `${G}/stock/sword`, { token: ROOT_KEY });
    expect(r.body.data.stock).toBe(7);
  });

  it('replays an idempotent decrease and rejects key reuse with another payload', async () => {
    const key = idem();
    const a = await call(app, 'POST', `${G}/stock/sword/decrease`, { token: ROOT_KEY, body: { amount: 1 }, idem: key });
    const b = await call(app, 'POST', `${G}/stock/sword/decrease`, { token: ROOT_KEY, body: { amount: 1 }, idem: key });
    expect(b.body.data).toEqual(a.body.data);
    const c = await call(app, 'POST', `${G}/stock/sword/decrease`, { token: ROOT_KEY, body: { amount: 2 }, idem: key });
    expect(c.status).toBe(422);
    expect(c.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('adjust and set-max clamp, report and replay correctly', async () => {
    await call(app, 'POST', `${G}/stock/gems/get`, { token: ROOT_KEY, body: { expectedStock: 100 } });
    const dec = await call(app, 'POST', `${G}/stock/gems/decrease`, { token: ROOT_KEY, body: { amount: 30 }, idem: idem() });
    expect(dec.body.data).toMatchObject({ stock: 70 });
    const key = idem();
    const up = await call(app, 'POST', `${G}/stock/gems/adjust`, { token: ROOT_KEY, body: { delta: 50 }, idem: key });
    expect(up.body.data).toMatchObject({ applied: 30, stock: 100, max: 100, capped: true, clamped: false });
    const again = await call(app, 'POST', `${G}/stock/gems/adjust`, { token: ROOT_KEY, body: { delta: 50 }, idem: key });
    expect(again.body.data).toEqual(up.body.data);
    const down = await call(app, 'POST', `${G}/stock/gems/adjust`, { token: ROOT_KEY, body: { delta: -500 }, idem: idem() });
    expect(down.body.data).toMatchObject({ applied: -100, stock: 0, clamped: true });
    await call(app, 'POST', `${G}/stock/gems/adjust`, { token: ROOT_KEY, body: { delta: 80 }, idem: idem() });
    const sm = await call(app, 'POST', `${G}/stock/gems/set-max`, { token: ROOT_KEY, body: { targetStockMax: 40 }, idem: idem() });
    expect(sm.body.data).toMatchObject({ max: 40, stock: 40, stockClamped: true });
    const r = await call(app, 'GET', `${G}/stock/gems`, { token: ROOT_KEY });
    expect(r.body.data).toMatchObject({ stock: 40, max: 40 });
    const nf = await call(app, 'POST', `${G}/stock/nope/decrease`, { token: ROOT_KEY, body: { amount: 1 }, idem: idem() });
    expect(nf.body.error.code).toBe('STOCK_KEY_NOT_FOUND');
  });

  it('never oversells under 200 concurrent purchases', async () => {
    await call(app, 'POST', `${G}/stock/conc/get`, { token: ROOT_KEY, body: { expectedStock: 50 } });
    const results = await Promise.all(
      Array.from({ length: 200 }, () =>
        call(app, 'POST', `${G}/stock/conc/decrease`, { token: ROOT_KEY, body: { amount: 1 }, idem: idem() }),
      ),
    );
    const sold = results.reduce((n, r) => n + (r.body.data?.decremented ?? 0), 0);
    expect(sold).toBe(50);
    const s = await app.pg.query(`SELECT current_stock FROM stock WHERE stock_key = 'conc'`);
    expect(Number(s.rows[0].current_stock)).toBe(0);
  });

  it('serial issue linked to stock writes the stock ledger and refreshes the cached stock', async () => {
    await call(app, 'POST', `${G}/stock/ed-stock/get`, { token: ROOT_KEY, body: { expectedStock: 3 } });
    await call(app, 'GET', `${G}/stock/ed-stock`, { token: ROOT_KEY }); // warm cache
    const g = await call(app, 'POST', `${G}/serial/ed/get`, { token: ROOT_KEY, body: { stockKey: 'ed-stock' } });
    expect(g.body.data).toMatchObject({ remaining: 3, created: true });
    // Content-Type: application/json with an EMPTY body must be accepted (Roblox sends it).
    const i = await app.inject({
      method: 'POST',
      url: `${G}/serial/ed/issue`,
      headers: { authorization: `Bearer ${ROOT_KEY}`, 'content-type': 'application/json', 'idempotency-key': idem() },
    });
    expect(i.statusCode).toBe(200);
    expect(JSON.parse(i.body).data).toMatchObject({ serial: 1, remaining: 2 });
    const r = await call(app, 'GET', `${G}/stock/ed-stock`, { token: ROOT_KEY });
    expect(r.body.data.stock).toBe(2);
    const ledger = await app.pg.query(`SELECT SUM(applied) AS s FROM stock_ledger WHERE stock_key = 'ed-stock'`);
    expect(Number(ledger.rows[0].s)).toBe(2); // create +3, serial_issue -1
  });

  it('enforces the per-game key quota', async () => {
    await app.pg.query(`UPDATE game SET max_keys = 5 WHERE game_id = 'g1'`); // sword, gems, conc, ed-stock exist
    const a = await call(app, 'POST', `${G}/stock/k4/get`, { token: ROOT_KEY, body: { expectedStock: 1 } });
    expect(a.status).toBe(200);
    const b = await call(app, 'POST', `${G}/stock/k5/get`, { token: ROOT_KEY, body: { expectedStock: 1 } });
    expect(b.status).toBe(409);
    expect(b.body.error.code).toBe('QUOTA_EXCEEDED');
    await app.pg.query(`UPDATE game SET max_keys = 10000 WHERE game_id = 'g1'`);
  });

  it('rejects calls to a disabled game', async () => {
    await app.pg.query(`UPDATE game SET status = 'disabled' WHERE game_id = 'g1'`);
    const r = await call(app, 'POST', `${G}/stock/sword/decrease`, { token: ROOT_KEY, body: { amount: 1 }, idem: idem() });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('GAME_DISABLED');
    await app.pg.query(`UPDATE game SET status = 'active' WHERE game_id = 'g1'`);
  });

  it('answers GAME_NOT_FOUND (not 500) when auto-provision cannot apply', async () => {
    const r = await call(app, 'GET', `/v1/games/missing/stock/x`, { token: ROOT_KEY });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('GAME_NOT_FOUND');
  });

  it('keeps router errors and pagination totals consistent', async () => {
    const long = 'a'.repeat(300);
    const r = await call(app, 'GET', `/v1/games/${long}/stock/x`, { token: ROOT_KEY });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    const p = await call(app, 'GET', `${G}/stock?limit=10&offset=500`, { token: ROOT_KEY });
    expect(p.body.data.items).toEqual([]);
    expect(p.body.data.total).toBeGreaterThan(0);
  });

  it('serves metrics at /metrics and docs at /docs', async () => {
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(200);
    const d = await app.inject({ method: 'GET', url: '/docs' });
    expect(d.statusCode).toBe(200);
    expect(d.body).toContain('API reference');
    const j = await call(app, 'GET', '/docs.json');
    const issue = j.body.data.endpoints.find((e: { path: string }) => e.path.endsWith('/serial/:serialKey/issue'));
    expect(issue.roblox).toContain('const HttpService');
    expect(issue.roblox).not.toContain('Content-Type'); // no body -> no JSON header
    expect(d.body).toContain('/docs/client/GameApiClient.rbxmx');
  });

  it('serves the Roblox package for download from the docs', async () => {
    const m = await app.inject({ method: 'GET', url: '/docs/client/GameApiClient.rbxmx' });
    expect(m.statusCode).toBe(200);
    expect(m.headers['content-disposition']).toContain('GameApiClient.rbxmx');
    expect(m.body).toContain('<Item class="ModuleScript"');
    expect(m.body).toContain('<string name="Name">GameApiClient</string>');
    const l = await app.inject({ method: 'GET', url: '/docs/client/GameApiClient.lua' });
    expect(l.statusCode).toBe(200);
    expect(l.body.startsWith('--!strict')).toBe(true);
  });
});

describe.skipIf(!DB_URL)('rate limiting', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await setup({ RATE_LIMIT_KEY_PER_MIN: 5, RATE_LIMIT_AUTH_FAIL_PER_MIN: 3 });
  });
  afterAll(async () => {
    await app?.close();
  });

  it('answers 429 with Retry-After past the per-key limit', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await call(app, 'GET', '/v1/games', { token: ROOT_KEY })).status);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    const last = await call(app, 'GET', '/v1/games', { token: ROOT_KEY });
    expect(last.status).toBe(429);
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('cuts off repeated failed authentication from one IP', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await call(app, 'GET', '/v1/me', { token: `wrong-${i}` })).status);
    expect(codes.slice(0, 3)).toEqual([401, 401, 401]);
    expect(codes[4]).toBe(429);
  });
});
