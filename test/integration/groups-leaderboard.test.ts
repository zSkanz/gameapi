import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

describe.skipIf(!DB_URL)('group leaderboards (real Postgres + Redis)', () => {
  let app: FastifyInstance;
  const G = '/v1/games/glb/groups';
  const t = { token: ROOT_KEY };
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    app = await setup();
    // name, kind, coins, power (undefined = no power field), swords, extra members
    const groups: [string, string, number, number | string | undefined, number, number][] = [
      ['Alpha', 'guild', 500, 90, 0, 2],
      ['Bravo', 'guild', 1500, 120, 3, 0],
      ['Charlie', 'guild', 1500, 60, 1, 1],
      ['Delta', 'guild', 0, undefined, 0, 0],
      ['Echo', 'guild', 300, 'strong', 0, 0], // not a number: left off the power board
      ['Party One', 'party', 9999, 999, 0, 0],
    ];
    let p = 0;
    for (const [name, kind, coins, power, swords, extra] of groups) {
      const leader = `L${++p}`;
      const g = await call(app, 'POST', G, { ...t, body: { kind, name, leaderId: leader, data: power === undefined ? {} : { stats: { power } } }, idem: idem() });
      const id = g.body.data.groupId;
      ids[name] = id;
      if (coins) await call(app, 'POST', `${G}/${id}/balances/coins/adjust`, { ...t, body: { delta: coins }, idem: idem() });
      if (swords) await call(app, 'POST', `${G}/${id}/inventory/sword/adjust`, { ...t, body: { delta: swords }, idem: idem() });
      for (let i = 0; i < extra; i++) await call(app, 'POST', `${G}/${id}/members`, { ...t, body: { playerId: `${leader}-m${i}` } });
    }
  });
  afterAll(async () => {
    await app?.close();
  });

  const names = (items: any[]) => items.map((i) => `${i.rank}:${i.name}:${i.value}`);

  it('ranks by treasury balance with shared ranks for ties, and counts missing balances as 0', async () => {
    const r = await call(app, 'GET', `${G}/leaderboard?by=balance:coins&kind=guild`, t);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ by: 'balance:coins', order: 'desc', kind: 'guild', total: 5 });
    expect(names(r.body.data.items)).toEqual(['1:Bravo:1500', '1:Charlie:1500', '3:Alpha:500', '4:Echo:300', '5:Delta:0']);
    const page2 = await call(app, 'GET', `${G}/leaderboard?by=balance:coins&kind=guild&limit=2&offset=2`, t);
    expect(names(page2.body.data.items)).toEqual(['3:Alpha:500', '4:Echo:300']);
    // Listing by another column reorders the rows and keeps every group's rank.
    const ranks = new Map(r.body.data.items.map((i: { groupId: string; rank: number }) => [i.groupId, i.rank]));
    for (const sort of ['rank', 'group', 'kind', 'members', 'leader']) {
      for (const sortOrder of ['asc', 'desc']) {
        const s = await call(app, 'GET', `${G}/leaderboard?by=balance:coins&kind=guild&sort=${sort}&sortOrder=${sortOrder}`, t);
        expect(s.status, `${sort} ${sortOrder}`).toBe(200);
        expect(new Map(s.body.data.items.map((i: { groupId: string; rank: number }) => [i.groupId, i.rank]))).toEqual(ranks);
        const names = s.body.data.items.map((i: { name: string }) => i.name.toLowerCase());
        if (sort === 'group') expect(names).toEqual(sortOrder === 'asc' ? [...names].sort() : [...names].sort().reverse());
      }
    }
    expect((await call(app, 'GET', `${G}/leaderboard?by=members&sort=nope`, t)).status).toBe(400);
    const asc = await call(app, 'GET', `${G}/leaderboard?by=balance:coins&kind=guild&order=asc&limit=1`, t);
    expect(names(asc.body.data.items)).toEqual(['1:Delta:0']);
  });

  it('ranks by a number inside the group data, leaving out groups without it', async () => {
    const r = await call(app, 'GET', `${G}/leaderboard?by=data.stats.power&kind=guild`, t);
    expect(names(r.body.data.items)).toEqual(['1:Bravo:120', '2:Alpha:90', '3:Charlie:60']);
    expect(r.body.data.total).toBe(3);
    // every kind
    const all = await call(app, 'GET', `${G}/leaderboard?by=data.stats.power&limit=1`, t);
    expect(names(all.body.data.items)).toEqual(['1:Party One:999']);
  });

  it('ranks by members and inventory, and filters by name keeping overall ranks', async () => {
    const m = await call(app, 'GET', `${G}/leaderboard?by=members&kind=guild&limit=2`, t);
    expect(names(m.body.data.items)).toEqual(['1:Alpha:3', '2:Charlie:2']);
    const i = await call(app, 'GET', `${G}/leaderboard?by=item:sword&kind=guild&limit=2`, t);
    expect(names(i.body.data.items)).toEqual(['1:Bravo:3', '2:Charlie:1']);
    const s = await call(app, 'GET', `${G}/leaderboard?by=balance:coins&kind=guild&search=ech`, t);
    expect(names(s.body.data.items)).toEqual(['4:Echo:300']);
    expect(s.body.data.total).toBe(1);
  });

  it('tells one group its rank, with neighbours', async () => {
    const r = await call(app, 'GET', `${G}/${ids.Alpha}/rank?by=data.stats.power&kind=guild&around=1`, t);
    expect(r.body.data).toMatchObject({ by: 'data.stats.power', rank: 2, value: 90, total: 3 });
    expect(names(r.body.data.around)).toEqual(['1:Bravo:120', '2:Alpha:90', '3:Charlie:60']);
    const off = await call(app, 'GET', `${G}/${ids.Delta}/rank?by=data.stats.power&kind=guild`, t);
    expect(off.body.data).toMatchObject({ rank: null, value: null, total: 3, around: [] });
    const missing = await call(app, 'GET', `${G}/00000000-0000-4000-8000-000000000000/rank?by=members`, t);
    expect(missing.status).toBe(404);
  });

  it('rejects metrics it cannot rank by', async () => {
    for (const by of ['power', 'data.', 'data.a..b', 'balance:', "data.x');drop", 'data.a.b.c.d.e.f']) {
      const r = await call(app, 'GET', `${G}/leaderboard?by=${encodeURIComponent(by)}`, t);
      expect(r.status, by).toBe(400);
    }
  });
});
