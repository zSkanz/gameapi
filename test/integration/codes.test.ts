import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

describe.skipIf(!DB_URL)('redeem codes', () => {
  let app: FastifyInstance;
  let game: { token: string };
  let service: { token: string };
  let reader: { token: string };
  const root = { token: ROOT_KEY };
  const C = '/v1/games/rc/codes';
  const D = '/v1/games/rc/deliveries';
  const cash = [{ type: 'currency', id: 'Cash', amount: 500 }];
  const DAY = 86_400_000;

  const key = async (permissions: string[]) => {
    const k = await call(app, 'POST', '/v1/projects/rc/api-keys', { ...root, body: { name: 'k', permissions } });
    return { token: (k.body.data.key ?? k.body.data.apiKey ?? k.body.data.fullKey) as string };
  };
  const good = async (method: Method, url: string, opts: object) => {
    const r = await call(app, method, url, opts);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data;
  };
  const fails = async (method: Method, url: string, opts: object) => {
    const r = await call(app, method, url, opts);
    return [r.status, r.body.error?.code];
  };
  const create = (body: object = {}, k = idem()) => good('POST', C, { ...service, idem: k, body: { rewards: cash, ...body } });
  const batch = (body: object, k = idem()) => good('POST', `${C}/batch`, { ...service, idem: k, body: { rewards: cash, ...body } });
  const redeem = (code: string, playerId: unknown) => good('POST', `${C}/redeem`, { ...game, body: { code, playerId } });
  const refused = (code: string, playerId: unknown) => fails('POST', `${C}/redeem`, { ...game, body: { code, playerId } });
  const list = (query = '', who = service) => good('GET', `${C}?${query}`, who);
  const expire = (codeId: string) => app.pg.query(`UPDATE redeem_code SET expires_at = now() WHERE code_id = $1`, [codeId]);

  beforeAll(async () => {
    app = await setup();
    for (const g of ['rc', 'other']) await call(app, 'POST', `/v1/games/${g}/stock/x/get`, { ...root, body: { expectedStock: 1 } });
    game = await key(['codes:redeem', 'deliveries:confirm']);
    service = await key(['codes:create', 'codes:read']);
    reader = await key(['codes:read']);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('creates a code once per key, and it expires in 30 days unless told otherwise', async () => {
    const body = { reason: 'Raffle', source: 'bot' };
    const made = await create(body, 'raffle-winner-1');
    expect(made).toMatchObject({ status: 'active', rewards: cash, ...body, replayed: false, redeemedBy: null, deliveryId: null });
    expect(made.code).toMatch(/^([2-9A-HJKMNP-Z]{4}-){2}[2-9A-HJKMNP-Z]{4}$/);
    expect(made.codeHint).toBe(`${made.code.slice(0, 4)}-****-****`);
    expect(Date.parse(made.expiresAt) - Date.parse(made.createdAt)).toBe(30 * DAY);
    expect(await create(body, 'raffle-winner-1')).toMatchObject({ code: made.code, codeId: made.codeId, replayed: true });
    expect(await fails('POST', C, { ...service, idem: 'raffle-winner-1', body: { rewards: cash, reason: 'Other' } })).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const short = await create({ expiresInSeconds: 3600 });
    expect(Date.parse(short.expiresAt) - Date.parse(short.createdAt)).toBe(3_600_000);
    const many = await Promise.all(Array.from({ length: 10 }, () => create({}, 'same-key-many')));
    expect(new Set(many.map((c) => c.code)).size).toBe(1);
  });

  it('refuses bad bodies', async () => {
    const V = [400, 'VALIDATION_ERROR'];
    const bad = (body: object, path = C) => fails('POST', path, { ...service, idem: idem(), body });
    expect(await bad({})).toEqual(V);
    expect(await bad({ rewards: [] })).toEqual(V);
    for (const expiresInSeconds of [null, 0, 59, 1.5, 315_360_001]) expect(await bad({ rewards: cash, expiresInSeconds })).toEqual(V);
    for (const quantity of [undefined, 0, 101, 1.5]) expect(await bad({ rewards: cash, quantity }, `${C}/batch`)).toEqual(V);
    expect(await fails('POST', C, { ...service, body: { rewards: cash } })).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
  });

  it('any player redeems it once, however it is typed, and gets a delivery to confirm', async () => {
    const made = await create({ reason: 'Prize', source: 'bot' });
    const typed = `  ${made.code.toLowerCase().replaceAll('-', ' ')}`;
    const got = await redeem(typed, 101);
    expect(got).toMatchObject({ codeId: made.codeId, replayed: false, delivery: { status: 'pending', playerId: '101', rewards: cash, reason: 'Prize', source: 'bot' } });
    // The answer was lost: the same player asks again.
    expect(await redeem(made.code, '101')).toMatchObject({ replayed: true, delivery: { deliveryId: got.delivery.deliveryId, status: 'pending' } });
    expect(await refused(made.code, '102')).toEqual([409, 'CODE_ALREADY_REDEEMED']);
    expect((await good('POST', `${D}/pending`, { ...game, body: { playerIds: ['101'] } })).items).toMatchObject([{ deliveryId: got.delivery.deliveryId }]);
    await good('POST', `${D}/confirm`, { ...game, body: { deliveryIds: [got.delivery.deliveryId] } });
    expect((await redeem(made.code, '101')).delivery.status).toBe('delivered');
    expect(await good('GET', `${C}/${made.codeId}`, service)).toMatchObject({ status: 'redeemed', redeemedBy: '101', deliveryId: got.delivery.deliveryId });
  });

  it('players racing for one code: exactly one wins', async () => {
    const { code } = await create();
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => call(app, 'POST', `${C}/redeem`, { ...game, body: { code, playerId: `race${i}` } })));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    expect(all.filter((r) => r.body.error?.code === 'CODE_ALREADY_REDEEMED')).toHaveLength(11);
    const n = await app.pg.query(`SELECT count(*)::int AS n FROM player_delivery WHERE player_id LIKE 'race%'`);
    expect(n.rows[0].n).toBe(1);
  });

  it('expired and canceled codes give nothing', async () => {
    const old = await create();
    await expire(old.codeId);
    expect(await refused(old.code, 'e1')).toEqual([410, 'CODE_EXPIRED']);
    expect(await fails('POST', `${C}/${old.codeId}/cancel`, service)).toEqual([410, 'CODE_EXPIRED']);

    const c = await create();
    const canceled = await good('POST', `${C}/${c.codeId}/cancel`, { ...service, body: { reason: 'Refund' } });
    expect(canceled).toMatchObject({ status: 'canceled', cancelReason: 'Refund' });
    expect(await good('POST', `${C}/${c.codeId}/cancel`, service)).toEqual(canceled);
    expect(await refused(c.code, 'e1')).toEqual([410, 'CODE_CANCELED']);

    const used = await create();
    await redeem(used.code, 'e2');
    expect(await fails('POST', `${C}/${used.codeId}/cancel`, service)).toEqual([409, 'CODE_ALREADY_REDEEMED']);
  });

  it('canceling or deleting while someone redeems: one of them wins, never both', async () => {
    for (let i = 0; i < 15; i++) {
      const c = await create();
      const [r, x] = await Promise.all([
        call(app, 'POST', `${C}/redeem`, { ...game, body: { code: c.code, playerId: `x${i}` } }),
        i % 2 ? call(app, 'POST', `${C}/${c.codeId}/cancel`, { ...service, body: {} }) : call(app, 'DELETE', `${C}/${c.codeId}`, service),
      ]);
      const after = await good('GET', `${C}/${c.codeId}`, service);
      expect(after.status).toBe(r.status === 200 ? 'redeemed' : 'canceled');
      if (i % 2) expect(x.status).toBe(r.status === 200 ? 409 : 200);
    }
  });

  it('a deleted code leaves the list, cannot be redeemed, and is not made again', async () => {
    const c = await create({ reason: 'todelete' }, 'delete-me-1');
    expect(await good('DELETE', `${C}/${c.codeId}`, service)).toMatchObject({ codeId: c.codeId, status: 'canceled' });
    await good('DELETE', `${C}/${c.codeId}`, service);
    expect((await list('q=todelete')).total).toBe(0);
    expect(await refused(c.code, 'd1')).toEqual([410, 'CODE_CANCELED']);
    const again = await create({ reason: 'todelete' }, 'delete-me-1');
    expect(again).toMatchObject({ codeId: c.codeId, status: 'canceled', replayed: true });
    expect(again.deletedAt).not.toBeNull();

    const used = await create();
    const { delivery } = await redeem(used.code, 'd2');
    expect(await good('DELETE', `${C}/${used.codeId}`, service)).toMatchObject({ status: 'redeemed', canceledAt: null });
    expect((await redeem(used.code, 'd2')).delivery.deliveryId).toBe(delivery.deliveryId);
    expect(await refused(used.code, 'd3')).toEqual([409, 'CODE_ALREADY_REDEEMED']);
    expect(await fails('DELETE', `${C}/5b0c7a52-6f0e-4b0e-9a57-0c8f4a1d2e3b`, service)).toEqual([404, 'CODE_NOT_FOUND']);
  });

  it('makes many at once, the same ones when asked again', async () => {
    const { items } = await batch({ quantity: 100, source: 'party' }, 'party-codes-1');
    expect(new Set(items.map((c: any) => c.code)).size).toBe(100);
    const again = await batch({ quantity: 100, source: 'party' }, 'party-codes-1');
    expect(again.items.map((c: any) => [c.code, c.replayed])).toEqual(items.map((c: any) => [c.code, true]));
    expect(await fails('POST', `${C}/batch`, { ...service, idem: 'party-codes-1', body: { rewards: cash, quantity: 99, source: 'party' } })).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect((await list('source=party&limit=1')).total).toBe(100);
    const same = await Promise.all(Array.from({ length: 5 }, () => batch({ quantity: 20, source: 'burst' }, 'burst-codes-1')));
    expect(new Set(same.flatMap((b) => b.items.map((c: any) => c.code))).size).toBe(20);
  });

  it('ten wrong codes and the player waits; good codes never count', async () => {
    for (let i = 0; i < 12; i++) await redeem((await create()).code, 'lucky');
    expect(await refused('NOPE', 'lucky')).toEqual([404, 'CODE_NOT_FOUND']);
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => call(app, 'POST', `${C}/redeem`, { ...game, body: { code: `WRONG${i}`, playerId: 'guesser' } })));
    expect(burst.filter((r) => r.status === 404)).toHaveLength(10);
    const limited = burst.find((r) => r.status === 429)!;
    expect(limited.body.error.code).toBe('CODE_TOO_MANY_ATTEMPTS');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(500);
    const { code } = await create();
    expect(await refused(code, 'guesser')).toEqual([429, 'CODE_TOO_MANY_ATTEMPTS']);
    await redeem(code, 'patient');
  });

  it('sorts by every column and searches', async () => {
    const [b, a] = [await create({ source: 'sorting', reason: 'beta', rewards: [{ type: 'xp', amount: 1 }], expiresInSeconds: 60 }), await create({ source: 'sorting', reason: 'Alpha', rewards: [{ type: 'item', id: 'Axe_1%' }] })];
    await redeem(b.code, 'finder');
    const ids = async (q: string) => (await list(`source=sorting&${q}`)).items.map((c: any) => c.codeId);
    for (const [sort, first] of [['reason', a], ['rewards', a], ['status', a], ['created', a], ['expires', a], ['redeemedBy', b], ['redeemed', b], ['code', a.code < b.code ? a : b]] as const) {
      const other = first === a ? b : a;
      expect(await ids(`sort=${sort}`), sort).toEqual([first.codeId, other.codeId]);
      // Blanks go last both ways.
      expect(await ids(`sort=${sort}&order=${['created', 'expires'].includes(sort) ? 'asc' : 'desc'}`), sort).toEqual(sort.startsWith('redeemed') ? [b.codeId, a.codeId] : [other.codeId, first.codeId]);
    }
    expect(await ids('sort=source')).toHaveLength(2);
    expect(await fails('GET', `${C}?sort=nope`, service)).toEqual([400, 'VALIDATION_ERROR']);
    for (const q of [a.code, a.code.toLowerCase().slice(5), 'alpha', 'axe_1%', a.codeHint.slice(0, 4)]) expect(await ids(`q=${encodeURIComponent(q)}`), q).toContain(a.codeId);
    expect(await ids(`q=${encodeURIComponent('axe1%')}`)).toEqual([]);
    expect(await ids('q=finder')).toEqual([b.codeId]);
    expect(await ids('status=redeemed')).toEqual([b.codeId]);
    expect((await list('playerId=finder')).total).toBe(1);
  });

  it('each key does only its part, and a reader never learns a whole code', async () => {
    const F = [403, 'FORBIDDEN'];
    const c = await create({ source: 'secret' });
    for (const who of [game, reader]) {
      expect(await fails('POST', C, { ...who, idem: idem(), body: { rewards: cash } })).toEqual(F);
      expect(await fails('POST', `${C}/batch`, { ...who, idem: idem(), body: { rewards: cash, quantity: 1 } })).toEqual(F);
      expect(await fails('POST', `${C}/${c.codeId}/cancel`, { ...who, body: {} })).toEqual(F);
      expect(await fails('DELETE', `${C}/${c.codeId}`, who)).toEqual(F);
    }
    expect(await fails('GET', C, game)).toEqual(F);
    for (const who of [service, reader]) expect(await fails('POST', `${C}/redeem`, { ...who, body: { code: c.code, playerId: '1' } })).toEqual(F);

    expect((await list('source=secret')).items[0].code).toBe(c.code);
    expect((await list('source=secret', reader)).items[0]).toMatchObject({ code: null, codeHint: c.codeHint });
    expect((await good('GET', `${C}/${c.codeId}`, reader)).code).toBeNull();
    expect((await list(`source=secret&q=${c.code.slice(0, 4)}`, reader)).total).toBe(1);
    expect((await list(`source=secret&q=${c.code.slice(0, 6)}`, reader)).total).toBe(0);
    expect((await list(`source=secret&q=${c.code.slice(5)}`, reader)).total).toBe(0);
  });

  it('stays inside its game, can be turned off, and is in the reference', async () => {
    const c = await create();
    expect(await fails('GET', `/v1/games/other/codes/${c.codeId}`, root)).toEqual([404, 'CODE_NOT_FOUND']);
    expect(await fails('POST', '/v1/games/other/codes/redeem', { ...root, body: { code: c.code, playerId: '1' } })).toEqual([404, 'CODE_NOT_FOUND']);
    expect(await fails('DELETE', `/v1/games/other/codes/${c.codeId}`, root)).toEqual([404, 'CODE_NOT_FOUND']);
    await good('PUT', '/v1/games/rc/status/codes', { ...root, body: { enabled: false } });
    expect(await refused(c.code, '1')).toEqual([403, 'FEATURE_DISABLED']);
    await good('PUT', '/v1/games/rc/status/codes', { ...root, body: { enabled: true } });
    const docs = JSON.stringify((await call(app, 'GET', '/docs.json')).body);
    for (const path of ['/codes/redeem', '/codes/batch', '/codes/:codeId/cancel']) expect(docs).toContain(path);
  });

  it('puts the prefix of the game on new codes, and the old ones still work', async () => {
    const S = `${C}/settings`;
    const F = [403, 'FORBIDDEN'];
    const plain = await create();
    expect(await good('GET', S, game)).toEqual({ prefix: '', prefixes: [''], randomLength: 12 });
    const put = (prefix: string) => good('PUT', S, { ...root, body: { prefix } });
    expect(await put(' n-h ')).toEqual({ prefix: 'NH', prefixes: ['NH', ''], randomLength: 12 });
    expect((await good('GET', S, reader)).prefix).toBe('NH');

    const nh = await create({ source: 'prefix' }, 'prefix-code-1');
    expect(nh.code).toMatch(/^NH(-[2-9A-HJKMNP-Z]{4}){3}$/);
    expect(nh.codeHint).toBe(`${nh.code.slice(0, 7)}-****-****`);
    expect((await batch({ quantity: 3, source: 'prefix' })).items.every((c: any) => c.code.startsWith('NH-'))).toBe(true);
    expect((await list(`source=prefix&q=${nh.code.slice(0, 7)}`, reader)).total).toBe(1);
    expect((await list(`source=prefix&q=${nh.code.slice(0, 9)}`, reader)).total).toBe(0);
    expect((await list(`source=prefix&q=${nh.code}`)).total).toBe(1);

    expect((await put('GIFT')).prefixes).toEqual(['GIFT', '', 'NH']);
    expect((await create()).code).toMatch(/^GIFT-/);
    expect((await create({ source: 'prefix' }, 'prefix-code-1')).code).toBe(nh.code);
    await redeem(nh.code.toLowerCase(), 'pre1');
    await redeem(plain.code, 'pre2');
    expect(await refused(nh.code.slice(3), 'pre3')).toEqual([404, 'CODE_NOT_FOUND']);
    await app.pg.query(`UPDATE redeem_code SET expires_at = now() WHERE code LIKE 'NH%' AND length(code) = 14`);
    expect((await good('GET', S, game)).prefixes).toEqual(['GIFT', '']);

    for (const prefix of ['A', 'ABCDEFGHI', 'ÇÃ', undefined]) expect(await fails('PUT', S, { ...root, body: { prefix } })).toEqual([400, 'VALIDATION_ERROR']);
    for (const who of [game, service, reader]) expect(await fails('PUT', S, { ...who, body: { prefix: 'XX' } })).toEqual(F);
    expect(await fails('GET', S, await key(['stock:read']))).toEqual(F);
    expect((await good('GET', '/v1/games/other/codes/settings', root)).prefix).toBe('');
    expect((await put('')).prefix).toBe('');
  });

  it('works from the panel, only with a session and the role for it', async () => {
    const P = '/v1/panel/games/rc/codes';
    const signIn = async (email: string, role: string) => {
      const u = await call(app, 'POST', '/v1/users', { ...root, body: { email, name: 'Someone', password: 'panel-password-1' } });
      expect(u.status, JSON.stringify(u.body)).toBe(200);
      const m = await call(app, 'POST', '/v1/projects/rc/members', { ...root, body: { email, roleId: role } });
      expect(m.status, JSON.stringify(m.body)).toBe(200);
      const l = await call(app, 'POST', '/v1/panel/auth/login', { body: { username: email, password: 'panel-password-1' }, headers: { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' } });
      expect(l.status, JSON.stringify(l.body)).toBe(200);
      return { headers: { cookie: String(l.headers['set-cookie']).split(';')[0]!, 'sec-fetch-site': 'same-origin' } };
    };
    const admin = await signIn('codes-admin@studio.com', 'project:admin');
    const viewer = await signIn('codes-viewer@studio.com', 'project:viewer');

    const { items } = await good('POST', `${P}/batch`, { ...admin, idem: idem(), body: { quantity: 2, rewards: cash, source: 'panel', expiresInSeconds: 3600 } });
    expect(items).toHaveLength(2);
    expect((await good('GET', `${P}?source=panel&sort=expires&order=asc`, admin)).items.map((c: any) => c.code).sort()).toEqual(items.map((c: any) => c.code).sort());
    expect((await good('GET', `${P}?source=panel`, viewer)).items.map((c: any) => c.code)).toEqual([null, null]);
    expect(await fails('DELETE', `${P}/${items[0].codeId}`, viewer)).toEqual([403, 'FORBIDDEN']);
    await good('POST', `${P}/${items[0].codeId}/cancel`, { ...admin, body: {} });
    await good('DELETE', `${P}/${items[0].codeId}`, admin);
    expect((await good('GET', `${P}?source=panel`, admin)).total).toBe(1);
    expect((await call(app, 'GET', P, service)).status).toBe(401);
  });
});
