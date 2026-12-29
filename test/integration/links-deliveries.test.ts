import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

describe.skipIf(!DB_URL)('account links and deliveries', () => {
  let app: FastifyInstance;
  let game: { token: string };
  let service: { token: string };
  let reader: { token: string };
  const root = { token: ROOT_KEY };
  const L = '/v1/games/ld/links';
  const D = '/v1/games/ld/deliveries';
  const points = [{ type: 'points', amount: 100 }];

  const key = async (project: string, permissions: string[]) => {
    const k = await call(app, 'POST', `/v1/projects/${project}/api-keys`, { ...root, body: { name: 'k', permissions } });
    return { token: (k.body.data.key ?? k.body.data.apiKey ?? k.body.data.fullKey) as string };
  };
  const good = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, opts: object) => {
    const r = await call(app, method, url, opts);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data;
  };
  const fails = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, opts: object) => {
    const r = await call(app, method, url, opts);
    return [r.status, r.body.error?.code];
  };
  const link = async (playerId: string, externalId: string, provider = 'chat') => {
    const { code } = await good('POST', `${L}/codes`, { ...game, body: { playerId, provider } });
    return good('POST', `${L}/confirm`, { ...service, body: { code, provider, externalId } });
  };
  const account = (id: string) => good('GET', `${L}/accounts/chat/${id}`, reader);
  const create = (body: object, k = idem()) => good('POST', D, { ...service, idem: k, body: { rewards: points, ...body } });
  const pending = async (...playerIds: unknown[]) => good('POST', `${D}/pending`, { ...game, body: { playerIds } });
  const confirm = async (...deliveryIds: string[]) => (await good('POST', `${D}/confirm`, { ...game, body: { deliveryIds } })).items;

  beforeAll(async () => {
    app = await setup();
    for (const g of ['ld', 'other']) await call(app, 'POST', `/v1/games/${g}/stock/x/get`, { ...root, body: { expectedStock: 1 } });
    game = await key('ld', ['links:read', 'links:player', 'deliveries:confirm']);
    service = await key('ld', ['links:account', 'deliveries:create']);
    reader = await key('ld', ['links:read', 'deliveries:read']);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('links from either side, once per code, and a retried confirm gets the same answer', async () => {
    const made = await good('POST', `${L}/codes`, { ...game, body: { playerId: 101, provider: 'chat' } });
    expect(made).toMatchObject({ side: 'player', provider: 'chat' });
    expect(made.code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    const typed = ` ${made.code.slice(0, 4).toLowerCase()}-${made.code.slice(4)} `;
    const body = { code: typed, provider: 'chat', externalId: '240561290012240561' };
    const first = await good('POST', `${L}/confirm`, { ...service, body });
    expect(first).toMatchObject({ playerId: '101', provider: 'chat', externalId: '240561290012240561', active: true });
    expect(await good('POST', `${L}/confirm`, { ...service, body })).toEqual(first);
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { ...body, externalId: 'someone-else' } })).toEqual([409, 'LINK_CODE_USED']);

    const back = await good('POST', `${L}/codes`, { ...service, body: { provider: 'site', externalId: 'ana@site' } });
    expect(back.side).toBe('account');
    expect(await good('POST', `${L}/confirm`, { ...game, body: { code: back.code, playerId: '101' } })).toMatchObject({ playerId: '101', provider: 'site' });
    expect((await good('GET', `${L}/players/101`, reader)).items.map((l: any) => l.provider)).toEqual(['chat', 'site']);
    expect((await good('GET', `${L}/accounts/site/${encodeURIComponent('ana@site')}`, reader)).activePlayerId).toBe('101');
  });

  it('refuses expired, replaced, unknown and wrong-side codes', async () => {
    const code = async () => (await good('POST', `${L}/codes`, { ...game, body: { playerId: 'p2', provider: 'chat' } })).code as string;
    const who = { provider: 'chat', externalId: 'e2' };
    const old = await code();
    const fresh = await code();
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code: old, ...who } })).toEqual([404, 'LINK_CODE_NOT_FOUND']);
    expect(await fails('POST', `${L}/confirm`, { ...game, body: { code: fresh, playerId: 'p3' } })).toEqual([409, 'LINK_CODE_WRONG_SIDE']);
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code: fresh, provider: 'site', externalId: 'e2' } })).toEqual([404, 'LINK_CODE_NOT_FOUND']);
    await app.pg.query(`UPDATE account_link_code SET expires_at = now() WHERE code = $1`, [fresh]);
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code: fresh, ...who } })).toEqual([410, 'LINK_CODE_EXPIRED']);
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code: 'ZZZZZZZZ', ...who } })).toEqual([404, 'LINK_CODE_NOT_FOUND']);
    expect(await fails('POST', `${L}/codes`, { ...service, body: { provider: 'chat', externalId: 240561290012 } })).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('one account has many players and one active; the oldest takes over', async () => {
    for (const p of ['a1', 'a2', 'a3']) await link(p, 'multi');
    expect(await account('multi')).toMatchObject({ activePlayerId: 'a1', items: [{ playerId: 'a1', active: true }, { playerId: 'a2', active: false }, { playerId: 'a3', active: false }] });

    const { code } = await good('POST', `${L}/codes`, { ...game, body: { playerId: 'a1', provider: 'chat' } });
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code, provider: 'chat', externalId: 'another' } })).toEqual([409, 'LINK_PLAYER_TAKEN']);

    const active = (playerId: string) => ({ ...service, body: { playerId } });
    expect(await good('PUT', `${L}/accounts/chat/multi/active`, active('a3'))).toMatchObject({ playerId: 'a3', active: true });
    expect((await account('multi')).items.filter((l: any) => l.active)).toHaveLength(1);
    expect(await fails('PUT', `${L}/accounts/chat/multi/active`, active('101'))).toEqual([404, 'LINK_NOT_FOUND']);

    // Unlinking someone who is not active changes nothing else; the active one is replaced.
    expect(await good('DELETE', `${L}/accounts/chat/multi/players/a1`, service)).toEqual({ unlinked: true });
    expect((await account('multi')).activePlayerId).toBe('a3');
    expect(await good('DELETE', `${L}/players/a3/chat`, game)).toEqual({ unlinked: true });
    expect((await account('multi')).activePlayerId).toBe('a2');
    expect(await good('DELETE', `${L}/accounts/chat/multi/players/a3`, service)).toEqual({ unlinked: false });
    await good('DELETE', `${L}/accounts/chat/multi/players/a2`, service);
    expect(await account('multi')).toMatchObject({ activePlayerId: null, items: [] });
  });

  it('caps the players of an account, and links arriving together leave exactly one active', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => link(`c${i}`, 'crowd')));
    expect((await account('crowd')).items.filter((l: any) => l.active)).toHaveLength(1);
    await app.pg.query(
      `INSERT INTO account_link (game_id, provider, external_id, player_id, created_by, active) SELECT 'ld', 'chat', 'crowd', 'x' || n, 't', false FROM generate_series(1, 38) n`,
    );
    const { code } = await good('POST', `${L}/codes`, { ...game, body: { playerId: 'late', provider: 'chat' } });
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code, provider: 'chat', externalId: 'crowd' } })).toEqual([409, 'LINK_ACCOUNT_FULL']);
  });

  it('the first use: a service rewards an account, the game gives it and confirms', async () => {
    await link('201', 'inviter');
    const body = { account: { provider: 'chat', externalId: 'inviter' }, rewards: points, reason: '10 invites', source: 'invite-counter' };
    const made = await good('POST', D, { ...service, idem: 'invites-10-inviter', body });
    expect(made).toMatchObject({ status: 'pending', playerId: '201', account: body.account, rewards: points, reason: '10 invites', replayed: false });
    expect(await good('POST', D, { ...service, idem: 'invites-10-inviter', body })).toMatchObject({ deliveryId: made.deliveryId, replayed: true });
    expect(await fails('POST', D, { ...service, idem: 'invites-10-inviter', body: { ...body, rewards: [{ type: 'points', amount: 999 }] } })).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);

    const got = await pending(201, 'nobody');
    expect(got).toMatchObject({ items: [{ deliveryId: made.deliveryId, playerId: '201', rewards: points }], morePlayerIds: [] });
    expect(await confirm(made.deliveryId)).toEqual([{ deliveryId: made.deliveryId, result: 'delivered', alreadyDelivered: false }]);
    expect(await confirm(made.deliveryId)).toEqual([{ deliveryId: made.deliveryId, result: 'delivered', alreadyDelivered: true }]);
    expect((await pending('201')).items).toEqual([]);
    const after = await good('GET', `${D}/${made.deliveryId}`, reader);
    expect(after.status).toBe('delivered');
    expect(after.deliveredAt).not.toBeNull();
    expect(await good('POST', D, { ...service, idem: 'invites-10-inviter', body })).toMatchObject({ status: 'delivered', replayed: true });
  });

  it('keeps every field of a reward, in the format the redeem codes use', async () => {
    const rewards = [{ id: 'Cash', type: 'currency', amount: 500 }, { type: 'xp', amount: 200 }, { id: 'SmallHealthPotion', type: 'item', amount: 5, extra: { nested: ['é', null] } }];
    await create({ playerId: '301', rewards });
    expect((await pending('301')).items[0].rewards).toEqual(rewards);
    expect((await good('GET', `${D}?type=xp&playerId=301`, reader)).total).toBe(1);
    expect((await good('GET', `${D}?type=spin&playerId=301`, reader)).total).toBe(0);
  });

  it('goes to the active player of the moment, waits when there is none, and never moves', async () => {
    const to = { account: { provider: 'chat', externalId: 'waiter' } };
    const early = await create(to);
    expect(early.playerId).toBeNull();
    expect(await confirm(early.deliveryId)).toMatchObject([{ result: 'waiting_for_link' }]);
    await link('w1', 'waiter');
    await link('w2', 'waiter');
    expect((await pending('w1', 'w2')).items.map((d: any) => [d.deliveryId, d.playerId])).toEqual([[early.deliveryId, 'w1']]);
    await good('PUT', `${L}/accounts/chat/waiter/active`, { ...service, body: { playerId: 'w2' } });
    const later = await create(to);
    expect(later.playerId).toBe('w2');
    await good('DELETE', `${L}/players/w1/chat`, game);
    expect((await pending('w1', 'w2')).items.map((d: any) => d.playerId)).toEqual(['w1', 'w2']);
  });

  it('a delivery created while the account is being linked is never stranded', async () => {
    const rounds = Array.from({ length: 15 }, (_, i) => i);
    await Promise.all(rounds.flatMap((i) => [link(`r${i}`, `race${i}`), create({ account: { provider: 'chat', externalId: `race${i}` } })]));
    expect((await pending(...rounds.map((i) => `r${i}`))).items).toHaveLength(rounds.length);
  });

  it('the same key sent many times at once creates one, and one confirmation wins', async () => {
    const made = await Promise.all(Array.from({ length: 10 }, () => create({ playerId: '401' }, 'same-key-401')));
    expect(new Set(made.map((d) => d.deliveryId)).size).toBe(1);
    expect(made.filter((d) => !d.replayed)).toHaveLength(1);
    const results = (await Promise.all(Array.from({ length: 10 }, () => confirm(made[0].deliveryId)))).flat();
    expect(results.filter((r: any) => !r.alreadyDelivered)).toHaveLength(1);
  });

  it('cancels and expires', async () => {
    const a = await create({ playerId: '501' });
    expect(await good('POST', `${D}/${a.deliveryId}/cancel`, { ...service, body: { reason: 'fake' } })).toMatchObject({ status: 'canceled', cancelReason: 'fake' });
    expect(await good('POST', `${D}/${a.deliveryId}/cancel`, service)).toMatchObject({ status: 'canceled', cancelReason: 'fake' });
    expect(await confirm(a.deliveryId)).toMatchObject([{ result: 'canceled' }]);

    const b = await create({ playerId: '501', expiresInSeconds: 60 });
    const expire = (ago: string) => app.pg.query(`UPDATE player_delivery SET expires_at = now() - $2::interval WHERE delivery_id = $1`, [b.deliveryId, ago]);
    await expire('11 minutes');
    expect((await pending('501')).items).toEqual([]);
    expect((await good('GET', `${D}/${b.deliveryId}`, reader)).status).toBe('expired');
    expect((await good('GET', `${D}?status=expired`, reader)).total).toBe(1);
    expect(await fails('POST', `${D}/${b.deliveryId}/cancel`, service)).toEqual([409, 'DELIVERY_EXPIRED']);
    expect(await confirm(b.deliveryId)).toMatchObject([{ result: 'expired' }]);
    await expire('1 minute'); // given just before it expired
    expect(await confirm(b.deliveryId)).toMatchObject([{ result: 'delivered' }]);
    expect(await fails('POST', `${D}/${b.deliveryId}/cancel`, service)).toEqual([409, 'DELIVERY_ALREADY_DELIVERED']);
  });

  it('fetches at most 10 per player and says who has more', async () => {
    for (let i = 0; i < 12; i++) await create({ playerId: '601' });
    await create({ playerId: '602' });
    const got = await pending('601', '602');
    expect(got.items.map((d: any) => d.playerId)).toEqual([...Array(10).fill('601'), '602']);
    expect(got.morePlayerIds).toEqual(['601']);
    await confirm(...got.items.map((d: any) => d.deliveryId));
    expect((await pending('601', '602')).items).toHaveLength(2);
  });

  it('refuses bad bodies', async () => {
    const bad = (body: object) => fails('POST', D, { ...service, idem: idem(), body });
    const V = [400, 'VALIDATION_ERROR'];
    expect(await bad({ rewards: points })).toEqual(V);
    expect(await bad({ rewards: points, playerId: '1', account: { provider: 'chat', externalId: '1' } })).toEqual(V);
    expect(await bad({ playerId: '1', rewards: [] })).toEqual(V);
    expect(await bad({ playerId: '1', rewards: [{ amount: 1 }] })).toEqual(V);
    expect(await bad({ playerId: '1', rewards: [{ type: 'x', note: 'a\u0000b' }] })).toEqual(V);
    expect(await bad({ playerId: '1', rewards: [{ type: 'x', note: 'a'.repeat(9000) }] })).toEqual(V);
    expect(await fails('POST', D, { ...service, body: { playerId: '1', rewards: points } })).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    expect(await fails('GET', `${D}/not-a-uuid`, reader)).toEqual(V);
  });

  it('each key does only its half', async () => {
    const d = await create({ playerId: '701' });
    const F = [403, 'FORBIDDEN'];
    expect(await fails('POST', `${D}/pending`, { ...service, body: { playerIds: ['701'] } })).toEqual(F);
    expect(await fails('POST', `${D}/confirm`, { ...service, body: { deliveryIds: [d.deliveryId] } })).toEqual(F);
    expect(await fails('GET', `${D}/${d.deliveryId}`, service)).toEqual(F);
    expect(await fails('POST', D, { ...game, idem: idem(), body: { playerId: '701', rewards: points } })).toEqual(F);
    expect(await fails('POST', `${D}/${d.deliveryId}/cancel`, game)).toEqual(F);
    // The game never speaks for an account, nor the service for a player.
    expect(await fails('POST', `${L}/codes`, { ...game, body: { provider: 'chat', externalId: 'e' } })).toEqual(F);
    expect(await fails('POST', `${L}/codes`, { ...service, body: { playerId: '701', provider: 'chat' } })).toEqual(F);
    expect(await fails('POST', `${L}/confirm`, { ...game, body: { code: 'ZZZZZZZZ', provider: 'chat', externalId: 'e' } })).toEqual(F);
    expect(await fails('POST', `${L}/confirm`, { ...service, body: { code: 'ZZZZZZZZ', playerId: '701' } })).toEqual(F);
    // Both at once is nobody's half.
    expect(await fails('POST', `${L}/confirm`, { ...root, body: { code: 'ZZZZZZZZ', playerId: '701', provider: 'chat', externalId: 'e' } })).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('stays inside its game, can be turned off, and is in the reference', async () => {
    const d = await create({ playerId: '801' });
    expect(await fails('GET', `/v1/games/other/deliveries/${d.deliveryId}`, root)).toEqual([404, 'DELIVERY_NOT_FOUND']);
    expect((await good('POST', '/v1/games/other/deliveries/pending', { ...root, body: { playerIds: ['801'] } })).items).toEqual([]);
    expect((await good('POST', '/v1/games/other/deliveries/confirm', { ...root, body: { deliveryIds: [d.deliveryId] } })).items).toMatchObject([{ result: 'not_found' }]);

    const status = await good('GET', '/v1/games/ld/status', game);
    expect(status.features).toMatchObject({ links: { state: 'on' }, deliveries: { state: 'on' } });
    await good('PUT', '/v1/games/ld/status/deliveries', { ...root, body: { enabled: false } });
    expect(await fails('POST', `${D}/pending`, { ...game, body: { playerIds: ['801'] } })).toEqual([403, 'FEATURE_DISABLED']);
    await good('PUT', '/v1/games/ld/status/deliveries', { ...root, body: { enabled: true } });

    const docs = JSON.stringify((await call(app, 'GET', '/docs.json')).body);
    for (const path of ['/links/codes', '/links/confirm', '/deliveries/pending', '/deliveries/confirm']) expect(docs).toContain(path);
  });
});
