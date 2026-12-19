import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

describe.skipIf(!DB_URL)('groups + rap (real Postgres + Redis)', () => {
  let app: FastifyInstance;
  const G = '/v1/games/gg/groups';
  const R = '/v1/games/gg/rap';
  const t = { token: ROOT_KEY };
  let gid = '';
  beforeAll(async () => {
    app = await setup();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('creates a group idempotently with roles and the leader as member', async () => {
    const body = {
      kind: 'guild',
      name: 'Night Raiders',
      tag: 'NR',
      leaderId: 'L',
      maxMembers: 4,
      data: { serverId: 'srv-1' },
      roles: [
        { roleId: 'officer', name: 'Officer', rank: 100, permissions: ['invite', 'kick', 'manage_ranks', 'withdraw'] },
        { roleId: 'veteran', name: 'Veteran', rank: 50, permissions: ['deposit'] },
        { roleId: 'member', name: 'Member', rank: 1, permissions: ['deposit'] },
      ],
    };
    const key = idem();
    const a = await call(app, 'POST', G, { ...t, body, idem: key });
    expect(a.status).toBe(200);
    expect(a.body.data).toMatchObject({ kind: 'guild', leaderId: 'L', memberCount: 1, defaultRoleId: 'member', replayed: false });
    expect(a.body.data.roles.map((r: any) => r.roleId)).toEqual(['leader', 'officer', 'veteran', 'member']);
    gid = a.body.data.groupId;
    const b = await call(app, 'POST', G, { ...t, body, idem: key });
    expect(b.body.data).toMatchObject({ groupId: gid, replayed: true });
    const dup = await call(app, 'POST', G, { ...t, body: { ...body, name: 'night raiders', leaderId: 'X' }, idem: idem() });
    expect(dup.body.error.code).toBe('GROUP_NAME_TAKEN');
    const busy = await call(app, 'POST', G, { ...t, body: { ...body, name: 'Other' }, idem: idem() });
    expect(busy.body.error.code).toBe('PLAYER_ALREADY_IN_GROUP');
    // another kind is fine
    const party = await call(app, 'POST', G, { ...t, body: { kind: 'party', name: 'Party', leaderId: 'L' }, idem: idem() });
    expect(party.status).toBe(200);
    const mine = await call(app, 'GET', `${G}/players/L`, t);
    expect(mine.body.data.map((g: any) => g.kind)).toEqual(['guild', 'party']);
  });

  it('adds members, enforces member limit, ranks and actor permissions', async () => {
    const add = (playerId: string, extra: object = {}) => call(app, 'POST', `${G}/${gid}/members`, { ...t, body: { playerId, ...extra } });
    expect((await add('O', { roleId: 'officer' })).body.data).toMatchObject({ roleId: 'officer', rank: 100 });
    expect((await add('M1', { actorId: 'O' })).body.data).toMatchObject({ roleId: 'member' });
    // officer can't hand out a role at/above their rank
    expect((await add('M2', { actorId: 'O', roleId: 'officer' })).body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    // a plain member can't invite
    expect((await add('M2', { actorId: 'M1' })).body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    expect((await add('M2')).status).toBe(200);
    expect((await add('M3')).body.error.code).toBe('GROUP_FULL');
    expect((await add('M1')).body.error.code).toBe('PLAYER_ALREADY_IN_GROUP');
    const g = await call(app, 'GET', `${G}/${gid}`, t);
    expect(g.body.data.memberCount).toBe(4);
  });

  it('promotes, demotes, kicks, leaves and transfers leadership', async () => {
    const promote = await call(app, 'POST', `${G}/${gid}/members/M1/promote`, { ...t, body: { actorId: 'O' } });
    expect(promote.body.data).toMatchObject({ roleId: 'veteran', previousRoleId: 'member' });
    // officer can't promote veteran to officer (own rank)
    const tooHigh = await call(app, 'POST', `${G}/${gid}/members/M1/promote`, { ...t, body: { actorId: 'O' } });
    expect(tooHigh.body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    const demote = await call(app, 'POST', `${G}/${gid}/members/M1/demote`, { ...t, body: {} });
    expect(demote.body.data.roleId).toBe('member');
    const floor = await call(app, 'POST', `${G}/${gid}/members/M1/demote`, { ...t, body: {} });
    expect(floor.body.error.code).toBe('GROUP_RANK_LIMIT');
    // member can't kick officer; officer kicks member
    expect((await call(app, 'DELETE', `${G}/${gid}/members/O?actorId=M2`, t)).body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    expect((await call(app, 'DELETE', `${G}/${gid}/members/M2?actorId=O`, t)).body.data.removed).toBe(true);
    // leave
    expect((await call(app, 'DELETE', `${G}/${gid}/members/M1?actorId=M1`, t)).status).toBe(200);
    // leader can't leave
    expect((await call(app, 'DELETE', `${G}/${gid}/members/L?actorId=L`, t)).body.error.code).toBe('GROUP_LEADER_MUST_TRANSFER');
    // only the leader transfers
    expect((await call(app, 'POST', `${G}/${gid}/leader`, { ...t, body: { actorId: 'O', playerId: 'O' } })).body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    const tr = await call(app, 'POST', `${G}/${gid}/leader`, { ...t, body: { actorId: 'L', playerId: 'O' } });
    expect(tr.body.data).toMatchObject({ leaderId: 'O', previousLeaderId: 'L', previousLeaderRoleId: 'officer' });
    const members = await call(app, 'GET', `${G}/${gid}/members`, t);
    expect(members.body.data.items.map((m: any) => [m.playerId, m.roleId, m.isLeader])).toEqual([
      ['O', 'leader', true],
      ['L', 'officer', false],
    ]);
    expect(members.body.data.total).toBe(2);
  });

  it('manages roles with anti-escalation and reassignment', async () => {
    const mk = await call(app, 'POST', `${G}/${gid}/roles`, { ...t, body: { actorId: 'O', roleId: 'recruit', name: 'Recruit', rank: 5, permissions: ['deposit'] } });
    expect(mk.status).toBe(200);
    const esc = await call(app, 'POST', `${G}/${gid}/roles`, { ...t, body: { actorId: 'L', roleId: 'x', name: 'X', rank: 6, permissions: ['edit_data'] } });
    expect(esc.body.error.code).toBe('GROUP_ACTOR_FORBIDDEN'); // L (officer) has no manage_roles at all
    const dupRank = await call(app, 'POST', `${G}/${gid}/roles`, { ...t, body: { roleId: 'x', name: 'X', rank: 5 } });
    expect(dupRank.body.error.code).toBe('GROUP_ROLE_EXISTS');
    await call(app, 'POST', `${G}/${gid}/members`, { ...t, body: { playerId: 'R1', roleId: 'recruit' } });
    expect((await call(app, 'DELETE', `${G}/${gid}/roles/recruit`, t)).body.error.code).toBe('GROUP_ROLE_IN_USE');
    const del = await call(app, 'DELETE', `${G}/${gid}/roles/recruit?reassignTo=member`, t);
    expect(del.body.data).toMatchObject({ deleted: true, reassigned: 1 });
    expect((await call(app, 'DELETE', `${G}/${gid}/roles/member`, t)).body.error.code).toBe('GROUP_ROLE_PROTECTED');
    expect((await call(app, 'DELETE', `${G}/${gid}/roles/leader`, t)).body.error.code).toBe('GROUP_ROLE_PROTECTED');
  });

  it('custom data: replace, merge with null removal, compare-and-set', async () => {
    const put = await call(app, 'PUT', `${G}/${gid}/data`, { ...t, body: { data: { serverId: 'srv-2', level: 1, motd: 'hi' }, expectedVersion: 1 } });
    expect(put.body.data).toMatchObject({ dataVersion: 2 });
    const stale = await call(app, 'PUT', `${G}/${gid}/data`, { ...t, body: { data: {}, expectedVersion: 1 } });
    expect(stale.body.error.code).toBe('GROUP_DATA_VERSION_MISMATCH');
    const merge = await call(app, 'PATCH', `${G}/${gid}/data`, { ...t, body: { data: { level: 2, motd: null } } });
    expect(merge.body.data.data).toEqual({ serverId: 'srv-2', level: 2 });
    const denied = await call(app, 'PATCH', `${G}/${gid}/data`, { ...t, body: { actorId: 'R1', data: { level: 9 } } });
    expect(denied.body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
  });

  it('balances and inventory are exactly-once and never negative, even under concurrency', async () => {
    const bal = (delta: number, key = idem(), actorId?: string) =>
      call(app, 'POST', `${G}/${gid}/balances/coins/adjust`, { ...t, body: { delta, ...(actorId ? { actorId } : {}) }, idem: key });
    const k = idem();
    expect((await bal(1000, k)).body.data).toMatchObject({ balance: 1000, replayed: false });
    expect((await bal(1000, k)).body.data).toMatchObject({ balance: 1000, replayed: true });
    expect((await bal(-5, idem(), 'R1')).body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    const results = await Promise.all(Array.from({ length: 40 }, () => bal(-50)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(20);
    expect(results.filter((r) => r.body.error?.code === 'INSUFFICIENT_FUNDS')).toHaveLength(20);
    expect((await call(app, 'GET', `${G}/${gid}`, t)).body.data.balances).toEqual({ coins: 0 });

    const inv = (delta: number) => call(app, 'POST', `${G}/${gid}/inventory/sword/adjust`, { ...t, body: { delta }, idem: idem() });
    expect((await inv(3)).body.data).toMatchObject({ quantity: 3 });
    expect((await inv(-4)).body.error.code).toBe('INSUFFICIENT_ITEMS');
    const list = await call(app, 'GET', `${G}/${gid}/inventory`, t);
    expect(list.body.data.items).toEqual([{ itemKey: 'sword', quantity: 3 }]);
  });

  it('disband: only the leader, and everything goes', async () => {
    expect((await call(app, 'DELETE', `${G}/${gid}?actorId=L`, t)).body.error.code).toBe('GROUP_ACTOR_FORBIDDEN');
    expect((await call(app, 'DELETE', `${G}/${gid}?actorId=O`, t)).body.data.disbanded).toBe(true);
    expect((await call(app, 'GET', `${G}/${gid}`, t)).body.error.code).toBe('GROUP_NOT_FOUND');
    const left = await app.pg.query(`SELECT count(*)::int AS n FROM group_member WHERE group_id = $1`, [gid]);
    expect(left.rows[0].n).toBe(0);
  });

  it('RAP: first sale sets it, then moves 10% per unit, replays, and keeps history', async () => {
    const sale = (price: number, quantity = 1, key = idem()) => call(app, 'POST', `${R}/hat/sales`, { ...t, body: { price, quantity }, idem: key });
    expect((await call(app, 'GET', `${R}/hat`, t)).body.data).toMatchObject({ rap: null, salesCount: 0 });
    expect((await sale(1000)).body.data).toMatchObject({ rapBefore: null, rap: 1000 });
    const k = idem();
    expect((await sale(2000, 1, k)).body.data).toMatchObject({ rapBefore: 1000, rap: 1100, replayed: false });
    expect((await sale(2000, 1, k)).body.data).toMatchObject({ rap: 1100, replayed: true });
    expect((await sale(3000, 1, k)).status).toBe(422);
    const two = await sale(100, 2); // 100 + (1100 - 100) * 0.81 = 910
    expect(two.body.data.rap).toBe(910);
    const item = await call(app, 'GET', `${R}/hat`, t);
    expect(item.body.data).toMatchObject({ rap: 910, salesCount: 3, volume: 4, lastPrice: 100 });
    const hist = await call(app, 'GET', `${R}/hat/history`, t);
    expect(hist.body.data).toHaveLength(1);
    expect(hist.body.data[0]).toMatchObject({ sales: 3, volume: 4, minPrice: 100, maxPrice: 2000, rap: 910 });
    const sales = await call(app, 'GET', `${R}/hat/sales?limit=2`, t);
    expect(sales.body.data.map((s: any) => s.price)).toEqual([100, 2000]);
    const batch = await call(app, 'POST', `${R}/batch`, { ...t, body: { itemKeys: ['hat', 'nope'] } });
    expect(batch.body.data.items.hat.rap).toBe(910);
    expect(batch.body.data.items.nope.rap).toBeNull();
  });

  it('RAP: concurrent sales on one item each apply exactly once', async () => {
    await call(app, 'POST', `${R}/gem/set`, { ...t, body: { rap: 0 } });
    await Promise.all(Array.from({ length: 50 }, () => call(app, 'POST', `${R}/gem/sales`, { ...t, body: { price: 1000 }, idem: idem() })));
    const g = await call(app, 'GET', `${R}/gem`, t);
    expect(g.body.data.salesCount).toBe(50);
    // 1000 * (1 - 0.9^50) ≈ 994.8
    expect(g.body.data.rapExact).toBeCloseTo(1000 * (1 - 0.9 ** 50), 6);
  });

  it('RAP list sorts by any column, both ways', async () => {
    const keys = async (q: string) => (await call(app, 'GET', `${R}?${q}`, t)).body.data.items.map((i: any) => i.itemKey);
    // hat: rap 910, 3 sales, volume 4, last 100. gem: rap ~995, 50 sales, volume 50, last 1000.
    expect(await keys('sort=rap')).toEqual(['gem', 'hat']);
    expect(await keys('sort=rap&order=asc')).toEqual(['hat', 'gem']);
    expect(await keys('sort=item')).toEqual(['gem', 'hat']);
    expect(await keys('sort=item&order=desc')).toEqual(['hat', 'gem']);
    expect(await keys('sort=sales')).toEqual(['gem', 'hat']);
    expect(await keys('sort=lastPrice&order=asc')).toEqual(['hat', 'gem']);
    expect(await keys('sort=volume')).toEqual(['gem', 'hat']);
    expect(await keys('sort=recent')).toEqual(['gem', 'hat']);
    expect((await call(app, 'GET', `${R}?sort=nope`, t)).status).toBe(400);
  });

  it('RAP history per hour or per day', async () => {
    const hourly = await call(app, 'GET', `${R}/hat/history?days=1&interval=hour`, t);
    expect(hourly.body.data).toHaveLength(1);
    expect(hourly.body.data[0]).toMatchObject({ sales: 3, volume: 4, minPrice: 100, maxPrice: 2000, rap: 910 });
    expect(new Date(hourly.body.data[0].at).getUTCMinutes()).toBe(0);
    const daily = await call(app, 'GET', `${R}/hat/history?days=7`, t);
    expect(daily.body.data[0].at).toMatch(/T00:00:00.000Z$/);
    expect((await call(app, 'GET', `${R}/hat/history?days=90&interval=hour`, t)).status).toBe(400);
  });
});
