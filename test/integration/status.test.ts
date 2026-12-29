import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';
import { FeatureProbes, probeIo } from '../../src/modules/status/status.probes';

describe.skipIf(!DB_URL)('game status and feature switches (real Postgres + Redis, fake Roblox)', () => {
  let app: FastifyInstance;
  const G = '/v1/games/status-g';
  const root = { token: ROOT_KEY };
  let gameKey: { token: string };
  let robloxAnswers: () => Response;
  const realFetch = probeIo.fetch;

  beforeAll(async () => {
    probeIo.fetch = async () => robloxAnswers();
    robloxAnswers = () => new Response('{}', { status: 200 });
    app = await setup();
    await call(app, 'POST', `${G}/stock/sword/get`, { ...root, body: { expectedStock: 5 } }); // creates the game
    const k = await call(app, 'POST', '/v1/projects/status-g/api-keys', { ...root, body: { name: 'servers', permissions: ['stock:read', 'stock:write'] } });
    gameKey = { token: k.body.data.key ?? k.body.data.apiKey ?? k.body.data.fullKey };
  });
  afterAll(async () => {
    probeIo.fetch = realFetch;
    await app?.close();
  });
  beforeEach(() => {
    robloxAnswers = () => new Response('{}', { status: 200 });
  });

  it('reports every feature on, to any key of the game, and to nobody else', async () => {
    const s = await call(app, 'GET', `${G}/status`, gameKey);
    expect(s.status).toBe(200);
    expect(s.body.data.status).toBe('ok');
    expect(Object.keys(s.body.data.features)).toHaveLength(14);
    expect(s.body.data.features.stock).toEqual({ state: 'on', reason: null });
    expect((await call(app, 'GET', `${G}/status`)).status).toBe(401);
    expect((await call(app, 'GET', '/v1/games/other/status', gameKey)).status).toBe(404);
  });

  it('turns a feature off for game traffic only, and back on', async () => {
    const off = await call(app, 'PUT', `${G}/status/stock`, { ...root, body: { enabled: false, reason: '  Fixing prices ' } });
    expect(off.body.data).toMatchObject({ feature: 'stock', enabled: false, reason: 'Fixing prices' });

    const buy = await call(app, 'POST', `${G}/stock/sword/decrease`, { ...gameKey, body: { amount: 1 }, idem: idem() });
    expect(buy.status).toBe(403);
    expect(buy.body.error).toMatchObject({ code: 'FEATURE_DISABLED', details: { feature: 'stock', reason: 'Fixing prices' } });
    expect((await call(app, 'GET', `${G}/rap`, root)).status).toBe(200); // the others keep working

    const s = await call(app, 'GET', `${G}/status`, gameKey);
    expect(s.body.data.status).toBe('partial');
    expect(s.body.data.features.stock).toEqual({ state: 'off', reason: 'Fixing prices' }); // never who did it

    await call(app, 'PUT', `${G}/status/stock`, { ...root, body: { enabled: true } });
    const again = await call(app, 'POST', `${G}/stock/sword/decrease`, { ...gameKey, body: { amount: 1 }, idem: idem() });
    expect(again.body.data).toMatchObject({ decremented: 1, stock: 4 }); // the refused purchase took nothing

    const log = await app.pg.query(`SELECT action, details FROM audit_log WHERE action LIKE 'game.feature_%' ORDER BY id`);
    expect(log.rows).toEqual([
      { action: 'game.feature_off', details: { feature: 'stock', reason: 'Fixing prices' } },
      { action: 'game.feature_on', details: { feature: 'stock' } },
    ]);
  });

  it('every feature name is enforced on its own module', async () => {
    const reads: Record<string, string> = {
      stock: '/stock', serial: '/serial', groups: '/groups', rap: '/rap', images: '/images', scripts: '/scripts',
      funnel: '/funnel', events: '/events', config: '/config', roblox: '/roblox/universes?ids=1', relay: '/relay/targets',
      links: '/links/players/1', deliveries: '/deliveries', codes: '/codes',
    };
    for (const [feature, path] of Object.entries(reads)) {
      await call(app, 'PUT', `${G}/status/${feature}`, { ...root, body: { enabled: false } });
      const r = await call(app, 'GET', `${G}${path}`, root);
      expect([feature, r.status, r.body.error?.code]).toEqual([feature, 403, 'FEATURE_DISABLED']);
    }
    expect((await call(app, 'GET', `${G}/status`, gameKey)).body.data.status).toBe('down');
    for (const feature of Object.keys(reads)) await call(app, 'PUT', `${G}/status/${feature}`, { ...root, body: { enabled: true } });
    expect((await call(app, 'GET', `${G}/status`, gameKey)).body.data.status).toBe('ok');
  });

  it('only games:manage may switch, and only known features', async () => {
    expect((await call(app, 'PUT', `${G}/status/stock`, { ...gameKey, body: { enabled: false } })).status).toBe(403);
    expect((await call(app, 'PUT', `${G}/status/nope`, { ...root, body: { enabled: false } })).status).toBe(400);
    expect((await call(app, 'PUT', `${G}/status/stock`, { ...root, body: {} })).status).toBe(400);
  });

  it('names exactly what is broken', async () => {
    const probes = new FeatureProbes(app.pg, app.log);
    expect([...(await probes.down())]).toEqual([]);

    await app.pg.query('ALTER TABLE rap_item RENAME TO rap_item_gone');
    robloxAnswers = () => new Response(null, { status: 503 });
    try {
      expect([...(await probes.down())]).toEqual([]); // shared for a few seconds
      probes.reset();
      expect([...(await probes.down())]).toEqual(['rap', 'roblox']);
    } finally {
      await app.pg.query('ALTER TABLE rap_item_gone RENAME TO rap_item');
    }
    robloxAnswers = () => new Response(null, { status: 429 }); // slow down is not down
    probes.reset();
    expect([...(await probes.down())]).toEqual([]);
  });
});
