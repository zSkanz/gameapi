import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

/**
 * The admin panel on top of projects and roles: cookie sessions, account types derived from
 * global roles, game access from project membership, pinned per-game keys, soft delete.
 */
describe.skipIf(!DB_URL)('admin panel', () => {
  let app: FastifyInstance;
  let ownerCookie = '';
  let ownerId = '';
  let memberCookie = '';
  let gameKey = '';

  /** A panel request with a session cookie. */
  const panel = async (
    method: InjectOptions['method'],
    url: string,
    opts: { cookie?: string; body?: unknown; idem?: string; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.idem) headers['idempotency-key'] = opts.idem;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const r = await app.inject({
      method,
      url: `/v1/panel${url}`,
      headers,
      payload: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const setCookie = r.headers['set-cookie'];
    const cookie = typeof setCookie === 'string' ? setCookie.split(';')[0]! : undefined;
    return { status: r.statusCode, body: JSON.parse(r.body), cookie };
  };

  const login = async (email: string, password: string) => {
    const r = await panel('POST', '/auth/login', { body: { username: email, password } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.cookie).toMatch(/^__Host-gapi_panel=/);
    return { cookie: r.cookie!, data: r.body.data };
  };

  beforeAll(async () => {
    app = await setup();
    const u = await call(app, 'POST', '/v1/users', {
      token: ROOT_KEY,
      body: { email: 'owner@studio.com', name: 'Owner', password: 'owner-password-1', globalRoleIds: ['global:super_admin'] },
    });
    expect(u.status).toBe(200);
    ownerId = u.body.data.userId;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('an existing account signs in to the panel with its e-mail', async () => {
    const bad = await panel('POST', '/auth/login', { body: { username: 'owner@studio.com', password: 'wrong-password' } });
    expect(bad.status).toBe(401);
    const { cookie, data } = await login('OWNER@studio.com', 'owner-password-1');
    ownerCookie = cookie;
    expect(data.role).toBe('owner');
    const me = await panel('GET', '/auth/me', { cookie: ownerCookie });
    expect(me.body.data).toMatchObject({ role: 'owner', canManageUsers: true, canCreateProjects: true });
  });

  it('panel routes refuse API keys and bearer tokens, API routes refuse the cookie', async () => {
    const withKey = await panel('GET', '/games', { headers: { 'x-api-key': ROOT_KEY } });
    expect(withKey.status).toBe(401);
    const apiWithCookie = await call(app, 'GET', '/v1/projects', { headers: { cookie: ownerCookie } });
    expect(apiWithCookie.status).toBe(401);
  });

  it('creates a game in a new project, then a second game in the same project', async () => {
    const g1 = await panel('POST', '/games', { cookie: ownerCookie, body: { gameId: 'g1', name: 'Game One' } });
    expect(g1.status, JSON.stringify(g1.body)).toBe(201);
    expect(g1.body.data).toMatchObject({ gameId: 'g1', projectId: 'g1' });
    expect(g1.body.data.can.purge).toBe(true);
    const g2 = await panel('POST', '/games', { cookie: ownerCookie, body: { gameId: 'g2', name: 'Game Two', projectId: 'g1' } });
    expect(g2.status, JSON.stringify(g2.body)).toBe(201);
    expect(g2.body.data.projectId).toBe('g1');
  });

  it('a key minted in the panel works for its game only', async () => {
    const k = await panel('POST', '/games/g1/keys', { cookie: ownerCookie, body: { label: 'server', scopes: ['stock:read', 'stock:write'] } });
    expect(k.status, JSON.stringify(k.body)).toBe(201);
    gameKey = k.body.data.fullKey;
    const ok = await call(app, 'POST', '/v1/games/g1/stock/sword/get', { token: gameKey, body: { expectedStock: 10 } });
    expect(ok.status).toBe(200);
    const other = await call(app, 'POST', '/v1/games/g2/stock/sword/get', { token: gameKey, body: { expectedStock: 10 } });
    expect(other.status).toBe(404);
    const list = await panel('GET', '/games/g2/keys', { cookie: ownerCookie });
    expect(list.body.data.items).toHaveLength(0);
  });

  it('new accounts must change the generated password first', async () => {
    const created = await panel('POST', '/users', { cookie: ownerCookie, body: { username: 'mem@studio.com', role: 'member' } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.user.role).toBe('member');
    const first = await login('mem@studio.com', created.body.data.password);
    expect(first.data.mustChangePassword).toBe(true);
    const blocked = await panel('GET', '/games', { cookie: first.cookie });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PANEL_PASSWORD_CHANGE_REQUIRED');
    const changed = await panel('POST', '/auth/password', {
      cookie: first.cookie,
      body: { currentPassword: created.body.data.password, newPassword: 'member-password-1' },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    memberCookie = changed.cookie!;
    // The old cookie died with the password change.
    expect((await panel('GET', '/auth/me', { cookie: first.cookie })).status).toBe(401);
  });

  it('a member sees only the projects they belong to, with their role there', async () => {
    let games = await panel('GET', '/games', { cookie: memberCookie });
    expect(games.status).toBe(200);
    expect(games.body.data.items).toHaveLength(0);
    expect((await panel('GET', '/games/g1/stock', { cookie: memberCookie })).status).toBe(404);

    const owner = await call(app, 'POST', '/v1/auth/login', { body: { email: 'owner@studio.com', password: 'owner-password-1' } });
    const add = await call(app, 'POST', '/v1/projects/g1/members', {
      token: owner.body.data.token,
      body: { email: 'mem@studio.com', roleId: 'project:viewer' },
    });
    expect(add.status, JSON.stringify(add.body)).toBe(200);

    games = await panel('GET', '/games', { cookie: memberCookie });
    expect(games.body.data.items.map((g: { gameId: string }) => g.gameId).sort()).toEqual(['g1', 'g2']);
    expect(games.body.data.items[0].can).toMatchObject({ stock: true, stockWrite: false, keysManage: false, purge: false });
    expect((await panel('GET', '/games/g1/stock', { cookie: memberCookie })).status).toBe(200);
    const write = await panel('POST', '/games/g1/stock', {
      cookie: memberCookie,
      idem: idem(),
      body: { stockKey: 'shield', stock: 1, max: 1 },
    });
    expect(write.status).toBe(403);
    expect((await panel('GET', '/users', { cookie: memberCookie })).status).toBe(403);
  });

  it('every list sorts by each of its columns, both ways', async () => {
    for (const [k, n] of [['zeta', 3], ['alpha', 9], ['mid', 1]] as const) {
      await panel('POST', '/games/g1/stock', { cookie: ownerCookie, idem: idem(), body: { stockKey: `sort-${k}`, stock: n, max: 10 } });
    }
    const stockKeys = async (q: string) =>
      (await panel('GET', `/games/g1/stock?q=sort-&${q}`, { cookie: ownerCookie })).body.data.items.map((i: { stockKey: string }) => i.stockKey);
    expect(await stockKeys('sort=key')).toEqual(['sort-alpha', 'sort-mid', 'sort-zeta']);
    expect(await stockKeys('sort=key&order=desc')).toEqual(['sort-zeta', 'sort-mid', 'sort-alpha']);
    expect(await stockKeys('sort=stock')).toEqual(['sort-alpha', 'sort-zeta', 'sort-mid']);
    expect(await stockKeys('sort=stock&order=asc')).toEqual(['sort-mid', 'sort-zeta', 'sort-alpha']);

    const lists: [string, string[]][] = [
      ['/games/g1/stock', ['key', 'stock', 'max', 'state', 'linked']],
      ['/games/g1/serial', ['key', 'next', 'issued', 'remaining', 'start', 'max', 'stock', 'state']],
      ['/games/g1/keys', ['label', 'keyId', 'scopes', 'created', 'lastUsed', 'state']],
      ['/games', ['game', 'project', 'status', 'stockKeys', 'serials', 'activeKeys', 'keyLimit', 'created']],
      ['/admin/projects/g1/members', ['person', 'role', 'status', 'joined']],
      ['/admin/projects/g1/audit', ['when', 'action', 'who', 'project', 'target', 'details']],
      ['/games/g1/groups', ['group', 'kind', 'members', 'leader', 'created']],
    ];
    for (const [path, cols] of lists) {
      for (const col of cols) {
        for (const order of ['asc', 'desc']) {
          const r = await panel('GET', `${path}?sort=${col}&order=${order}`, { cookie: ownerCookie });
          expect(r.status, `${path} ${col} ${order}: ${JSON.stringify(r.body)}`).toBe(200);
        }
      }
      expect((await panel('GET', `${path}?sort=nope`, { cookie: ownerCookie })).status).toBe(400);
    }
  });

  it('funnel charts group per hour or per day', async () => {
    const now = Math.floor(Date.now() / 1000);
    const log = await call(app, 'POST', '/v1/games/g1/funnel/log', {
      token: ROOT_KEY,
      body: { funnelName: 'onboarding', kind: 'onboarding', steps: ['a', 'b'], events: [{ playerId: 1, step: 1, at: now - 60 }, { playerId: 1, step: 2, at: now - 30 }] },
    });
    expect(log.status, JSON.stringify(log.body)).toBe(200);
    const get = (q: string) => panel('GET', `/games/g1/funnels/onboarding?${q}`, { cookie: ownerCookie });
    const hourly = await get('range=1d&interval=hour&tz=America/Sao_Paulo');
    expect(hourly.status, JSON.stringify(hourly.body)).toBe(200);
    const hb = hourly.body.data.buckets as { at: string; entrants: number }[];
    expect(hb.length).toBeGreaterThanOrEqual(24);
    expect(hb.every((b) => new Date(b.at).getUTCMinutes() === 0)).toBe(true);
    expect(hb.reduce((n, b) => n + b.entrants, 0)).toBe(1);
    const daily = await get('range=7d&interval=day&tz=America/Sao_Paulo');
    const db = daily.body.data.buckets as { at: string; entrants: number }[];
    expect(db.length).toBeGreaterThanOrEqual(7);
    expect(db.length).toBeLessThanOrEqual(8);
    expect(db.every((b) => new Date(b.at).getUTCHours() === 3)).toBe(true); // midnight in São Paulo
    expect(db.reduce((n, b) => n + b.entrants, 0)).toBe(1);
    expect((await get('range=7d&interval=week')).status).toBe(400);
  });

  it('funnels split by the platforms the game names', async () => {
    const log = async (events: Record<string, unknown>[]) => {
      const r = await call(app, 'POST', '/v1/games/g1/funnel/log', {
        token: ROOT_KEY,
        body: { funnelName: 'Shop', kind: 'custom', steps: ['open', 'buy'], events },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    const get = async (q = '') => {
      const r = await panel('GET', `/games/g1/funnels/Shop?range=1d${q}`, { cookie: ownerCookie });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data;
    };
    await log([
      { playerId: 1, step: 1, platform: 'Console', subplatform: 'PlayStation' },
      { playerId: 1, step: 2, msSincePrev: 1000, platform: 'Console', subplatform: 'PlayStation' },
      { playerId: 2, step: 1, platform: ' console\u0000 ', subplatform: 'Xbox' },
      { playerId: 3, step: 1, platform: 'Mobile' },
      { playerId: 4, step: 1 },
      { playerId: 5, step: 1, subplatform: 'PlayStation' }, // a detail of nothing
      { playerId: 6, step: 1, platform: 'Console' },
    ]);
    // Later steps: 3 moves to another device, 4 is identified late, 6 gets its detail late.
    await log([
      { playerId: 3, step: 2, msSincePrev: 3000, platform: 'Console', subplatform: 'Xbox' },
      { playerId: 4, step: 2, msSincePrev: 5000, platform: 'Smart Fridge' },
      { playerId: 6, step: 2, msSincePrev: 7000, platform: 'CONSOLE', subplatform: 'Xbox' },
    ]);

    const all = await get();
    const tree = Object.fromEntries(
      all.platforms.map((p: any) => [p.platform, [p.entrants, p.completed, Object.fromEntries(p.subplatforms.map((s: any) => [s.subplatform, s.entrants]))]]),
    );
    expect(tree).toEqual({
      Console: [3, 2, { PlayStation: 1, Xbox: 2 }],
      Mobile: [1, 1, {}],
      'Smart Fridge': [1, 1, {}],
      null: [1, 0, {}],
    });
    expect(all.entrants).toBe(6);
    expect(all.steps[1].avgMs).toBe(4000);

    const shape = (d: any) => [d.entrants, d.completed, d.steps[1].avgMs, d.buckets.reduce((n: number, b: any) => n + b.entrants, 0)];
    const console_ = await get('&platform=console');
    expect(shape(console_)).toEqual([3, 2, 4000, 3]);
    expect(console_.platforms).toEqual(all.platforms); // the filter never shrinks its own list
    expect(shape(await get('&platform=Console&subplatform=Xbox'))).toEqual([2, 1, 7000, 2]);
    expect(shape(await get('&platform=Mobile'))).toEqual([1, 1, 3000, 1]);
    expect(shape(await get('&noPlatform=true'))).toEqual([1, 0, null, 1]);
    expect(shape(await get('&platform=Console&noSubplatform=true'))).toEqual([0, 0, null, 0]);
    expect(shape(await get('&platform=Nope'))).toEqual([0, 0, null, 0]);
  });

  it('takes a full funnel batch where every event has a session and a platform', async () => {
    const events = Array.from({ length: 100 }, (_, i) => ({
      playerId: 9_000_000_000 + i, step: 12, sessionId: 'a'.repeat(36), at: Math.floor(Date.now() / 1000), msSincePrev: 4210,
      platform: 'Console', subplatform: 'PlayStation',
    }));
    const body = { funnelName: 'Big', kind: 'custom', events };
    expect(JSON.stringify(body).length).toBeGreaterThan(16_384);
    const r = await call(app, 'POST', '/v1/games/g1/funnel/log', { token: ROOT_KEY, body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.accepted).toBe(100);
  });

  it('soft delete hides a stock key from the game; restore brings it back; purge frees the name', async () => {
    const c = await panel('POST', '/games/g1/stock', { cookie: ownerCookie, idem: idem(), body: { stockKey: 'crown', stock: 5, max: 5 } });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect((await call(app, 'GET', '/v1/games/g1/stock/crown', { token: gameKey })).status).toBe(200);

    expect((await panel('DELETE', '/games/g1/stock/crown', { cookie: ownerCookie, idem: idem() })).status).toBe(200);
    expect((await call(app, 'GET', '/v1/games/g1/stock/crown', { token: gameKey })).status).toBe(404);
    const dec = await call(app, 'POST', '/v1/games/g1/stock/crown/decrease', { token: gameKey, body: { amount: 1 }, idem: idem() });
    expect(dec.status).toBe(404);
    const listed = await panel('GET', '/games/g1/stock?includeDeleted=true', { cookie: ownerCookie });
    expect(listed.body.data.items.find((i: { stockKey: string }) => i.stockKey === 'crown').deletedAt).not.toBeNull();

    expect((await panel('POST', '/games/g1/stock/crown/restore', { cookie: ownerCookie, idem: idem() })).status).toBe(200);
    const back = await call(app, 'GET', '/v1/games/g1/stock/crown', { token: gameKey });
    expect(back.body.data.stock).toBe(5);

    const early = await panel('POST', '/games/g1/stock/crown/purge', { cookie: ownerCookie, body: { confirm: 'crown' } });
    expect(early.status).toBe(409);
    await panel('DELETE', '/games/g1/stock/crown', { cookie: ownerCookie, idem: idem() });
    const purged = await panel('POST', '/games/g1/stock/crown/purge', { cookie: ownerCookie, body: { confirm: 'crown' } });
    expect(purged.status, JSON.stringify(purged.body)).toBe(200);
    expect(purged.body.data.ledgerRowsDeleted).toBeGreaterThan(0);
  });

  it('a deleted game stops answering its keys and comes back on restore', async () => {
    expect((await panel('DELETE', '/games/g1', { cookie: ownerCookie })).status).toBe(200);
    expect((await call(app, 'GET', '/v1/games/g1/stock/sword', { token: gameKey })).status).toBe(401);
    expect((await panel('POST', '/games/g1/restore', { cookie: ownerCookie })).status).toBe(200);
    expect((await call(app, 'GET', '/v1/games/g1/stock/sword', { token: gameKey })).status).toBe(200);
  });

  it('never leaves the platform without an owner, and admins cannot mint owners', async () => {
    const demote = await panel('PATCH', `/users/${ownerId}`, { cookie: ownerCookie, body: { role: 'admin' } });
    expect(demote.status).toBe(409);

    const admin = await panel('POST', '/users', { cookie: ownerCookie, body: { username: 'ops@studio.com', role: 'admin' } });
    expect(admin.status).toBe(201);
    expect(admin.body.data.user.role).toBe('admin');
    expect(admin.body.data.user.globalRoles).toEqual(['global:operator']);
    const first = await login('ops@studio.com', admin.body.data.password);
    const changed = await panel('POST', '/auth/password', {
      cookie: first.cookie,
      body: { currentPassword: admin.body.data.password, newPassword: 'operator-password-1' },
    });
    const opsCookie = changed.cookie!;
    // Operators run every game's data, but not accounts or keys.
    expect((await panel('GET', '/games/g2/stock', { cookie: opsCookie })).status).toBe(200);
    expect((await panel('GET', '/users', { cookie: opsCookie })).status).toBe(403);
    const key = await panel('POST', '/games/g2/keys', { cookie: opsCookie, body: { label: 'x', scopes: ['stock:read'] } });
    expect(key.status).toBe(403);

    // Disabling an account kills its session immediately.
    const users = await panel('GET', '/users', { cookie: ownerCookie });
    const ops = users.body.data.items.find((u: { username: string }) => u.username === 'ops@studio.com');
    expect((await panel('PATCH', `/users/${ops.userId}`, { cookie: ownerCookie, body: { disabled: true } })).status).toBe(200);
    expect((await panel('GET', '/games', { cookie: opsCookie })).status).toBe(401);
  });

  it('exposes projects, members, roles, groups and RAP to the panel with the same rules', async () => {
    const projects = await panel('GET', '/admin/projects', { cookie: ownerCookie });
    expect(projects.status, JSON.stringify(projects.body)).toBe(200);
    expect(projects.body.data.items.map((p: { projectId: string }) => p.projectId)).toContain('g1');
    const members = await panel('GET', '/admin/projects/g1/members', { cookie: ownerCookie });
    expect(members.status).toBe(200);
    expect(members.body.data.items.some((m: { email: string }) => m.email === 'mem@studio.com')).toBe(true);
    expect((await panel('GET', '/admin/projects/g1/roles', { cookie: ownerCookie })).status).toBe(200);
    expect((await panel('GET', '/admin/permissions', { cookie: ownerCookie })).status).toBe(200);
    // The panel's project list carries counts and what the person may do in each project.
    const mine = await panel('GET', '/projects', { cookie: memberCookie });
    const g1 = mine.body.data.items.find((p: { projectId: string }) => p.projectId === 'g1');
    expect(g1.counts.members).toBeGreaterThan(0);
    expect(g1.can.groups).toBe(true);
    expect(g1.can.membersManage).toBe(false);
    expect(g1.can.roles).toBe(false);
    const filtered = await panel('GET', '/games?projectId=g1', { cookie: ownerCookie });
    expect(filtered.body.data.items.every((g: { projectId: string }) => g.projectId === 'g1')).toBe(true);
    // The viewer member sees the project but cannot change its members.
    const denied = await panel('POST', '/admin/projects/g1/members', {
      cookie: memberCookie,
      body: { email: 'owner@studio.com', roleId: 'project:viewer' },
    });
    expect(denied.status).toBe(403);
    // A bearer token cannot reach the panel copy of the API routes.
    expect((await call(app, 'GET', '/v1/panel/admin/projects', { token: ROOT_KEY })).status).toBe(401);

    const group = await panel('POST', '/games/g2/groups', {
      cookie: ownerCookie,
      idem: idem(),
      body: { kind: 'guild', name: 'Night Raiders', leaderId: '42' },
    });
    expect(group.status, JSON.stringify(group.body)).toBe(200);
    const groups = await panel('GET', '/games/g2/groups', { cookie: memberCookie });
    expect(groups.status).toBe(200);
    expect(groups.body.data.total).toBe(1);
    const memberWrite = await panel('POST', '/games/g2/groups', {
      cookie: memberCookie,
      idem: idem(),
      body: { kind: 'clan', name: 'Nope', leaderId: '43' },
    });
    expect(memberWrite.status).toBe(403);

    const sale = await panel('POST', '/games/g2/rap/dragon-sword/sales', { cookie: ownerCookie, idem: idem(), body: { price: 100 } });
    expect(sale.status, JSON.stringify(sale.body)).toBe(200);
    const rap = await panel('GET', '/games/g2/rap', { cookie: memberCookie });
    expect(rap.body.data.items[0].itemKey).toBe('dragon-sword');
  });

  it('keeps the panel out of the public docs', async () => {
    const r = await app.inject({ method: 'GET', url: '/docs/catalog.json' });
    if (r.statusCode === 200) expect(r.body).not.toContain('/v1/panel');
  });

  it('posts a detailed Discord embed for a panel action, with the result and no secrets', async () => {
    // A public IP literal, so the safety check needs no DNS. fetch is stubbed: nothing leaves.
    await app.pg.query(
      `INSERT INTO game_webhook (game_id, url, enabled, created_by) VALUES ('g1', 'https://93.184.216.34/hook', true, 'test')
       ON CONFLICT (game_id) DO UPDATE SET url = EXCLUDED.url, enabled = true`,
    );
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent.push({ url: String(url), body: JSON.parse(String((init as RequestInit).body)) });
      return new Response(null, { status: 204 });
    });
    try {
      await panel('POST', '/games/g1/stock', { cookie: ownerCookie, idem: idem(), body: { stockKey: 'hook-item', stock: 10, max: 20 } });
      const adj = await panel('POST', '/games/g1/stock/hook-item/adjust', { cookie: ownerCookie, idem: idem(), body: { delta: -4 } });
      expect(adj.status).toBe(200);
      const key = await panel('POST', '/games/g1/keys', { cookie: ownerCookie, body: { label: 'hook key', scopes: ['stock:read'] } });
      expect(key.status).toBeLessThan(300);
      await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(3), { timeout: 3000 });

      type Embed = { title: string; description: string; fields: { name: string; value: string }[]; author: { name: string } };
      const embeds = sent.map((x) => (x.body.embeds as Embed[])[0]!);
      const adjust = embeds.find((e) => e.title.includes('Stock adjusted'))!;
      expect(adjust.fields.find((x) => x.name === 'Stock now')!.value).toBe('6 / 20');
      expect(adjust.fields.find((x) => x.name === 'Game')!.value).toContain('g1');
      expect(adjust.fields.some((x) => x.name === 'Project')).toBe(true);
      expect(adjust.author.name).toContain('Owner');
      // The key-creation response holds the full key: it must never reach the channel.
      const full = (key.body.data as { fullKey: string }).fullKey;
      expect(full).toMatch(/^gk_/);
      expect(JSON.stringify(sent)).not.toContain(full);
      expect(embeds.some((e) => e.title.includes('API key created'))).toBe(true);
      expect(sent.every((x) => (x.body.allowed_mentions as { parse: string[] }).parse.length === 0)).toBe(true);
    } finally {
      spy.mockRestore();
      await app.pg.query(`DELETE FROM game_webhook WHERE game_id = 'g1'`);
    }
  });

  it('routes each kind of action to its own channel, mutes on request, and falls back to the main webhook', async () => {
    await app.pg.query(
      `INSERT INTO game_webhook (game_id, url, enabled, created_by) VALUES ('g2', 'https://93.184.216.34/main', true, 'test')
       ON CONFLICT (game_id) DO UPDATE SET url = EXCLUDED.url, enabled = true`,
    );
    const set = (channel: string, body: unknown) => panel('PUT', `/games/g2/webhook/routes/${channel}`, { cookie: ownerCookie, body });
    expect((await set('groups', { url: 'https://93.184.216.35/groups' })).status).toBe(200);
    expect((await set('stock', { muted: true })).status).toBe(200);
    expect((await set('rap', {})).status).toBe(400); // neither a URL nor muted
    expect((await set('nope', { muted: true })).status).toBe(400);
    // A member without games:manage cannot change routing.
    expect((await panel('PUT', '/games/g2/webhook/routes/rap', { cookie: memberCookie, body: { muted: true } })).status).toBe(403);

    const view = await panel('GET', '/games/g2/webhook', { cookie: ownerCookie });
    expect(view.body.data.routes.map((r: { channel: string; mode: string }) => `${r.channel}:${r.mode}`).sort()).toEqual(['groups:own', 'stock:muted']);
    expect(JSON.stringify(view.body.data)).not.toContain('93.184.216.35/groups'); // URLs stay masked

    const sent: string[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      sent.push(String(url));
      return new Response(null, { status: 204 });
    });
    try {
      await panel('POST', '/games/g2/stock', { cookie: ownerCookie, idem: idem(), body: { stockKey: 'muted-item', stock: 1, max: 1 } });
      await panel('POST', '/games/g2/groups', { cookie: ownerCookie, idem: idem(), body: { kind: 'clan', name: 'Routed', leaderId: '77' } });
      await panel('POST', '/games/g2/rap/routed-item/sales', { cookie: ownerCookie, idem: idem(), body: { price: 5 } });
      await vi.waitFor(() => expect(sent.length).toBe(2), { timeout: 3000 });
      expect(sent.sort()).toEqual(['https://93.184.216.34/main', 'https://93.184.216.35/groups']);

      const t = await panel('POST', '/games/g2/webhook/routes/groups/test', { cookie: ownerCookie });
      expect(t.body.data).toMatchObject({ delivered: true, target: 'own' });
      expect((await panel('POST', '/games/g2/webhook/routes/stock/test', { cookie: ownerCookie })).status).toBe(404); // muted
      expect((await panel('DELETE', '/games/g2/webhook/routes/stock', { cookie: ownerCookie })).status).toBe(200);
    } finally {
      spy.mockRestore();
      await app.pg.query(`DELETE FROM game_webhook_route WHERE game_id = 'g2'`);
      await app.pg.query(`DELETE FROM game_webhook WHERE game_id = 'g2'`);
    }
  });
});

