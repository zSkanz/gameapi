import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { EventRepository } from '../../src/modules/events/events.repository';
import { call, DB_URL, ROOT_KEY, setup } from './helpers';

describe.skipIf(!DB_URL)('game events', () => {
  let app: FastifyInstance;
  let server: { token: string };
  const root = { token: ROOT_KEY };
  const G = '/v1/games/ev';
  const now = () => Date.now() / 1000;

  const log = async (events: unknown[], extra: object = {}) => {
    const r = await call(app, 'POST', `${G}/events/log`, { ...server, body: { events, ...extra } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data;
  };
  const find = async (q: Record<string, string>) => {
    const r = await call(app, 'GET', `${G}/events?${new URLSearchParams(q)}`, root);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data;
  };
  const ids = async (q: Record<string, string>) => (await find(q)).items.map((e: any) => e.eventId);

  beforeAll(async () => {
    app = await setup();
    for (const g of ['ev', 'other']) await call(app, 'POST', `/v1/games/${g}/stock/x/get`, { ...root, body: { expectedStock: 1 } });
    const k = await call(app, 'POST', '/v1/projects/ev/api-keys', { ...root, body: { name: 'servers', permissions: ['events:write'] } });
    server = { token: k.body.data.key ?? k.body.data.apiKey ?? k.body.data.fullKey };
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(async () => {
    await app.pg.query('DELETE FROM game_event');
    await app.pg.query('DELETE FROM game_event_type');
  });

  const trades = () => [
    {
      type: 'Trade', eventId: 'trade-0001', at: now() - 60,
      players: [
        { id: 111, name: 'Builderman', items: [{ item: 'legendary-sword', serial: 43 }] },
        { id: 222, name: 'Shedletsky', items: [{ item: 'golden-crown', serial: 7, quantity: 1 }, 'shield'] },
      ],
      data: { place: 'Plaza' },
    },
    {
      type: 'trade', eventId: 'trade-0002', at: now() - 30,
      players: [
        { id: 333, name: 'Ana111', items: [{ item: 'golden-crown', serial: 70 }] },
        { id: 1110, name: 'Zeca', items: [{ item: 'coin', quantity: 500 }] },
      ],
    },
    { type: 'rare-drop', eventId: 'drop-00001', at: now() - 10, players: [222], items: ['dragon_egg'], message: 'Found it 100%', data: { zone: 'Volcano' } },
  ];

  it('stores a trade whole, and reads it back', async () => {
    expect(await log(trades(), { serverId: 'job-1' })).toEqual({ accepted: 3, duplicates: 0, rejected: [] });
    const { items, total, totalCapped } = await find({ q: 'plaza' });
    expect([total, totalCapped]).toEqual([1, false]);
    expect(items[0]).toMatchObject({
      eventId: 'trade-0001', type: 'trade', itemCount: 3, serverId: 'job-1', data: { place: 'Plaza' },
      players: [
        { id: '111', name: 'Builderman', items: [{ item: 'legendary-sword', serial: 43 }] },
        { id: '222', name: 'Shedletsky', items: [{ item: 'golden-crown', serial: 7, quantity: 1 }, { item: 'shield' }] },
      ],
    });
  });

  it('finds by item on either side, player, type, text and date', async () => {
    await log(trades());
    expect(await ids({ item: 'sword' })).toEqual(['trade-0001']);
    expect(await ids({ item: 'crown' })).toEqual(['trade-0002', 'trade-0001']); // one side each
    expect(await ids({ item: 'golden-crown #7' })).toEqual(['trade-0001']); // not #70
    expect(await ids({ item: 'sword #7' })).toEqual([]); // the words must be about ONE item
    expect(await ids({ item: 'plaza' })).toEqual([]); // data is not an item
    expect(await ids({ item: 'dragon_egg' })).toEqual(['drop-00001']);
    expect(await ids({ item: 'dragon%egg' })).toEqual([]); // no wildcards from outside
    expect(await ids({ player: 'BUILDER' })).toEqual(['trade-0001']);
    expect(await ids({ player: '222' })).toEqual(['drop-00001', 'trade-0001']);
    expect(await ids({ player: '111' })).toEqual(['trade-0002', 'trade-0001']); // whole id, or part of a name; never id 1110
    expect(await ids({ player: '11' })).toEqual(['trade-0002']);
    expect(await ids({ type: 'Trade', player: '222' })).toEqual(['trade-0001']);
    expect(await ids({ q: 'volcano 100%' })).toEqual(['drop-00001']);
    expect(await ids({ from: new Date(Date.now() - 45_000).toISOString(), to: new Date(Date.now() - 20_000).toISOString() })).toEqual(['trade-0002']);
    expect((await call(app, 'GET', '/v1/games/other/events', root)).body.data.total).toBe(0);
  });

  it('sorts by every column, and pages', async () => {
    await log(trades());
    const [a, b, c] = ['trade-0001', 'trade-0002', 'drop-00001'];
    expect(await ids({})).toEqual([c, b, a]);
    expect(await ids({ sort: 'when', order: 'asc' })).toEqual([a, b, c]);
    expect(await ids({ sort: 'type' })).toEqual([c, b, a]);
    expect(await ids({ sort: 'player' })).toEqual([c, b, a]); // #222, ana111, builderman
    expect(await ids({ sort: 'item' })).toEqual([c, b, a]);
    expect(await ids({ sort: 'units' })).toEqual([b, a, c]);
    expect(await ids({ limit: '1', offset: '1' })).toEqual([b]);
    expect((await call(app, 'GET', `${G}/events?sort=search`, root)).status).toBe(400);
  });

  it('a batch sent again is stored once', async () => {
    await log(trades());
    expect(await log(trades())).toMatchObject({ accepted: 0, duplicates: 3 });
    expect(await log([{ type: 'x', eventId: 'same-id-1' }, { type: 'x', eventId: 'same-id-1' }])).toMatchObject({ accepted: 1, duplicates: 1 });
  });

  it('one bad event never costs the others', async () => {
    const r = await log([
      { type: 'ok' },
      { players: [1] },
      { type: 'ok', players: ['', 1] },
      { type: 'big', data: { x: 'y'.repeat(20_000) } },
      { type: 'odd', message: 'a\u0000b', data: { 'k\u0000': '\u0000\ud800', deep: [{}, null] } },
      { type: 'empty-tables', players: [], items: [], data: [] }, // how Luau encodes {}
      7,
    ]);
    expect(r.accepted).toBe(3);
    expect(r.rejected.map((x: any) => x.index)).toEqual([1, 2, 3, 6]);
    expect((await find({ type: 'odd' })).items[0]).toMatchObject({ message: 'ab', data: { k: '\ufffd', deep: [{}, null] } });
    expect((await find({ type: 'empty-tables' })).items[0].data).toBeNull();
  });

  it('does not trust the clock of the game', async () => {
    await log([{ type: 'x', eventId: 'future-01', at: now() + 9_999 }, { type: 'x', eventId: 'ancient-1', at: 5 }]);
    const by = Object.fromEntries((await find({})).items.map((e: any) => [e.eventId, Date.now() - Date.parse(e.at)]));
    expect(by['future-01']).toBeLessThan(60_000);
    expect(by['ancient-1']).toBeLessThan(86_400_000 + 60_000);
  });

  it('stops at 100 types', async () => {
    const batch = (from: number) => Array.from({ length: 60 }, (_, i) => ({ type: `t${from + i}` }));
    const [one, two] = await Promise.all([log(batch(0)), log(batch(60))]);
    expect(one.accepted + two.accepted).toBe(100);
    expect(one.rejected.length + two.rejected.length).toBe(20);
    expect((await call(app, 'GET', `${G}/events/types`, root)).body.data.items).toHaveLength(100);
  });

  it('keeps each type for its own time', async () => {
    await log(['trade', 'spam', 'fresh'].map((type) => ({ type, eventId: `${type}-event` })));
    await app.pg.query(`UPDATE game_event SET occurred_at = now() - interval '100 days' WHERE type <> 'fresh'`);
    const put = (type: string, retentionDays: unknown, as = root) => call(app, 'PUT', `${G}/events/types/${type}`, { ...as, body: { retentionDays } });
    expect((await put('trade', 0)).body.data).toEqual({ type: 'trade', retentionDays: 0 });
    expect((await put('trade', 1, server)).status).toBe(403); // a game key cannot delete history
    expect((await put('nope', 5)).status).toBe(404);
    expect((await put('spam', -1)).status).toBe(400);
    expect(await new EventRepository(app.pg).sweep()).toBe(1);
    expect((await ids({})).sort()).toEqual(['fresh-event', 'trade-event']);
    const types = (await call(app, 'GET', `${G}/events/types`, root)).body.data.items;
    expect(types.map((t: any) => [t.type, t.events, t.retentionDays])).toEqual([['fresh', 1, 90], ['spam', 0, 90], ['trade', 1, 0]]);
    const a = await app.pg.query(`SELECT details FROM audit_log WHERE action = 'game.event_retention'`);
    expect(a.rows).toEqual([{ details: { type: 'trade', from: 90, to: 0 } }]);
  });

  it('events:write only writes, and the reference documents it all', async () => {
    expect((await call(app, 'GET', `${G}/events`, server)).status).toBe(403);
    expect((await call(app, 'POST', `${G}/events/log`, { body: { events: [{ type: 'x' }] } })).status).toBe(401);
    const docs = await call(app, 'GET', '/docs.json');
    expect(docs.status).toBe(200);
    expect(JSON.stringify(docs.body)).toContain('/events/types/:type');
    expect(JSON.stringify(docs.body)).toContain('eventId');
  });
});
