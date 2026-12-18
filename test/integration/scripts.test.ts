import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

const SOURCE = `
route('POST', '/upload', async (req) => {
  const { data, who } = req.body || {};
  if (!data) throw fail(400, 'MISSING_DATA', 'Send data.');
  const image = await api.post('/images', { data, uploaderId: 'discord:' + who });
  const n = await kv.incr('uploads:' + who);
  console.log('uploaded', image.code);
  return { code: image.code, uploads: n };
});
route('GET', '/players/:id', async (req) => ({ id: req.params.id, q: req.query.x || null, caller: req.caller.kind }));
route('GET', '/stock/:key', async (req) => api.get('/stock/' + req.params.key));
route('GET', '/loop', () => { for (;;) {} });
route('GET', '/hang', () => new Promise(() => {}));
route('GET', '/boom', () => { null.x; });
route('GET', '/kv', async () => { await kv.set('temp', { a: 1 }, { ttl: 60 }); return { got: await kv.get('temp'), list: (await kv.list('te')).map((e) => e.key) }; });
route('GET', '/escape', async () => { try { await api.get('/../../v1/panel/me'); } catch (e) { return e.code; } });
route('GET', '/recursive', async () => { try { await api.get('/scripts'); } catch (e) { return e.code; } });
route('GET', '/private', async () => { try { await http.fetch('https://127.0.0.1/'); } catch (e) { return e.code; } });
`;

describe.skipIf(!DB_URL)('game scripts (real Postgres + Redis)', () => {
  let app: FastifyInstance;
  const S = '/v1/games/gs/scripts';
  const t = { token: ROOT_KEY };
  let png = '';
  beforeAll(async () => {
    app = await setup();
    // the game must exist: any auto-provisioning write creates it
    await call(app, 'POST', '/v1/games/gs/stock/sword/get', { ...t, body: { expectedStock: 5 }, idem: idem() });
    png = (await sharp({ create: { width: 20, height: 10, channels: 4, background: '#ff8800' } }).png().toBuffer()).toString('base64');
  });
  afterAll(async () => {
    await app?.close();
  });

  it('refuses broken scripts and lists the routes of a good one', async () => {
    const bad = await call(app, 'PUT', `${S}/demo`, { ...t, body: { name: 'Demo', source: 'route("GET", "/x", () => 1); foo(' } });
    expect(bad.body.error.code).toBe('SCRIPT_INVALID');
    const none = await call(app, 'PUT', `${S}/demo`, { ...t, body: { name: 'Demo', source: 'const a = 1;' } });
    expect(none.body.error.message).toMatch(/no routes/);
    const io = await call(app, 'PUT', `${S}/demo`, { ...t, body: { name: 'Demo', source: 'kv.get("x"); route("GET", "/", () => 1)' } });
    expect(io.status).toBe(200); // host calls at load time reject inside the script, they do not crash it
    const reserved = await call(app, 'PUT', `${S}/kv`, { ...t, body: { name: 'x', source: SOURCE } });
    expect(reserved.status).toBe(400);

    const ok = await call(app, 'PUT', `${S}/demo`, { ...t, body: { name: 'Demo', source: SOURCE, timeoutMs: 1000 } });
    expect(ok.status).toBe(200);
    expect(ok.body.data.version).toBe(2);
    expect(ok.body.data.routes).toContainEqual({ method: 'POST', path: '/upload' });
    const stale = await call(app, 'PUT', `${S}/demo`, { ...t, body: { name: 'Demo', source: SOURCE, expectedVersion: 1 } });
    expect(stale.body.error.code).toBe('SCRIPT_VERSION_CONFLICT');
  });

  it('runs routes with params and query, and reaches the game API as the caller', async () => {
    const p = await call(app, 'GET', `${S}/demo/run/players/42?x=y`, t);
    expect(p.body.data).toEqual({ id: '42', q: 'y', caller: 'root' });
    const st = await call(app, 'GET', `${S}/demo/run/stock/sword`, t);
    expect(st.body.data).toMatchObject({ stockKey: 'sword', stock: 5 });

    const up = await call(app, 'POST', `${S}/demo/run/upload`, { ...t, body: { data: png, who: '7' } });
    expect(up.status).toBe(200);
    expect(up.body.data.code).toMatch(/^[A-Z0-9]{5}$/);
    expect(up.body.data.uploads).toBe(1);
    const again = await call(app, 'POST', `${S}/demo/run/upload`, { ...t, body: { data: png, who: '7' } });
    expect(again.body.data).toMatchObject({ code: up.body.data.code, uploads: 2 });
    const img = await call(app, 'GET', `/v1/games/gs/images/${up.body.data.code}/info`, t);
    expect(img.body.data.uploaderId).toBe('discord:7');

    const missing = await call(app, 'POST', `${S}/demo/run/upload`, { ...t, body: {} });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('MISSING_DATA');
    expect((await call(app, 'GET', `${S}/demo/run/nope`, t)).body.error.code).toBe('SCRIPT_ROUTE_NOT_FOUND');
  });

  it('stops runaway scripts and reports script errors', async () => {
    const loop = await call(app, 'GET', `${S}/demo/run/loop`, t);
    expect(loop.status).toBe(504);
    expect(loop.body.error.code).toBe('SCRIPT_TIMEOUT');
    expect((await call(app, 'GET', `${S}/demo/run/hang`, t)).body.error.code).toBe('SCRIPT_TIMEOUT');
    const boom = await call(app, 'GET', `${S}/demo/run/boom`, t);
    expect(boom.status).toBe(500);
    expect(boom.body.error).toMatchObject({ code: 'SCRIPT_ERROR' });
    expect(boom.body.error.message).toMatch(/TypeError/);
  });

  it('keeps scripts inside their game and off private networks', async () => {
    expect((await call(app, 'GET', `${S}/demo/run/escape`, t)).body.data).toBe('BAD_API_PATH');
    expect((await call(app, 'GET', `${S}/demo/run/recursive`, t)).body.data).toBe('BAD_API_PATH');
    expect((await call(app, 'GET', `${S}/demo/run/private`, t)).body.data).toBe('BAD_URL');
    const kv = await call(app, 'GET', `${S}/demo/run/kv`, t);
    expect(kv.body.data).toEqual({ got: { a: 1 }, list: ['temp'] });
  });

  it('test-runs drafts with logs, keeps recent runs, and can be turned off', async () => {
    const draft = await call(app, 'POST', `${S}/demo/test`, {
      ...t,
      body: { source: 'route("GET", "/", () => { console.log("draft!", { a: 1 }); return 7; })', method: 'GET', path: '/' },
    });
    expect(draft.body.data).toMatchObject({ ok: true, data: 7 });
    expect(draft.body.data.logs[0]).toMatchObject({ level: 'info', msg: 'draft! {"a":1}' });
    const failed = await call(app, 'POST', `${S}/demo/test`, { ...t, body: { method: 'GET', path: '/boom' } });
    expect(failed.status).toBe(200);
    expect(failed.body.data).toMatchObject({ ok: false, error: { code: 'SCRIPT_ERROR' } });

    const runs = await call(app, 'GET', `${S}/demo/runs`, t);
    expect(runs.body.data.length).toBeGreaterThan(3);
    const list = await call(app, 'GET', S, t);
    expect(list.body.data[0]).toMatchObject({ scriptId: 'demo' });
    expect(list.body.data[0].runs).toBeGreaterThan(3);
    expect(list.body.data[0].source).toBeUndefined();

    await call(app, 'PATCH', `${S}/demo`, { ...t, body: { enabled: false } });
    expect((await call(app, 'GET', `${S}/demo/run/players/1`, t)).body.error.code).toBe('SCRIPT_DISABLED');
    expect((await call(app, 'DELETE', `${S}/demo`, t)).body.data).toEqual({ deleted: true });
    expect((await call(app, 'GET', `${S}/demo/run/players/1`, t)).body.error.code).toBe('SCRIPT_NOT_FOUND');
  });
});
