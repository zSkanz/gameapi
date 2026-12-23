import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';

const ITEMS = ['groups', 'rap', 'sales', 'stock', 'serial', 'funnels', 'events', 'images', 'scriptData', 'config'] as const;
type Item = (typeof ITEMS)[number];

/** Which tables each kind owns. rap_item is shared by rap and sales, so it is checked apart. */
const TABLES: Record<Item, string[]> = {
  groups: ['player_group', 'group_role', 'group_member', 'group_balance', 'group_item', 'group_event'],
  rap: [],
  sales: ['rap_sale', 'rap_daily'],
  stock: ['stock', 'stock_ledger'],
  serial: ['serial', 'serial_ledger'],
  funnels: ['funnel', 'funnel_step', 'funnel_event', 'funnel_run'],
  events: ['game_event'],
  images: ['image_code', 'image_upload_day'],
  scriptData: ['game_script_kv'],
  config: ['game_config_revision'],
};
const KEPT = ['api_key', 'game_script', 'game_webhook', 'image_settings', 'relay_target', 'game_event_type'];

describe.skipIf(!DB_URL)('reset of a game’s data', () => {
  let app: FastifyInstance;
  let owner = '';
  let member = '';
  const root = { token: ROOT_KEY };

  const panel = async (method: InjectOptions['method'], url: string, cookie: string, body?: unknown) => {
    const r = await app.inject({
      method, url: `/v1/panel${url}`,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.statusCode, body: JSON.parse(r.body), cookie: String(r.headers['set-cookie'] ?? '').split(';')[0]! };
  };

  const rows = async (table: string, game: string): Promise<string[]> =>
    (await app.pg.query(`SELECT to_jsonb(t)::text AS j FROM ${table} t WHERE game_id = $1 ORDER BY 1`, [game])).rows.map((r) => r.j);
  const snapshot = async (game: string) => {
    const out: Record<string, string[]> = {};
    for (const t of [...Object.values(TABLES).flat(), ...KEPT]) out[t] = await rows(t, game);
    return out;
  };
  const rapItems = async (game: string) =>
    (await app.pg.query(`SELECT item_key, rap, sales_count::int, volume::int, last_price::int, last_sale_at FROM rap_item WHERE game_id = $1 ORDER BY 1`, [game])).rows;

  const settled = async (game: string, resetId: number) => {
    for (let i = 0; i < 200; i++) {
      const h = await panel('GET', `/games/${game}/reset/history`, owner);
      const job = h.body.data.items.find((j: any) => j.resetId === resetId);
      if (job.status !== 'running') return job;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('the job never finished');
  };
  const reset = async (game: string, items: readonly Item[]) => {
    const r = await panel('POST', `/games/${game}/reset`, owner, { items, confirm: 'My Game' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return settled(game, r.body.data.resetId);
  };
  const restore = async (game: string, resetId: number) => {
    const r = await panel('POST', `/games/${game}/reset/${resetId}/restore`, owner, { confirm: 'My Game' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return settled(game, r.body.data.resetId);
  };

  async function seed(game: string) {
    const G = `/v1/games/${game}`;
    const good = async (p: ReturnType<typeof call>) => {
      const r = await p;
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return r.body.data;
    };
    await app.pg.query(`INSERT INTO project (project_id, name) VALUES ($1, $1)`, [game]);
    await app.pg.query(`INSERT INTO game (game_id, name, project_id) VALUES ($1, 'My  Game ', $1)`, [game]);
    await good(call(app, 'POST', `/v1/projects/${game}/api-keys`, { ...root, body: { name: 'k', permissions: ['stock:read'] } }));
    for (const [i, kind] of (['guild', 'clan'] as const).entries()) {
      const g = await good(call(app, 'POST', `${G}/groups`, { ...root, idem: idem(), body: { kind, name: `Group ${i}`, leaderId: '1', data: { level: 3, nothing: null } } }));
      const id = g.groupId ?? g.group.groupId;
      await good(call(app, 'POST', `${G}/groups/${id}/members`, { ...root, body: { playerId: '2' } }));
      await good(call(app, 'POST', `${G}/groups/${id}/balances/gold/adjust`, { ...root, idem: idem(), body: { delta: 50 } }));
      await good(call(app, 'POST', `${G}/groups/${id}/inventory/sword/adjust`, { ...root, idem: idem(), body: { delta: 2 } }));
    }
    for (const price of [100, 133]) await good(call(app, 'POST', `${G}/rap/sword/sales`, { ...root, idem: idem(), body: { price, sellerId: '1' } }));
    await good(call(app, 'POST', `${G}/rap/shield/set`, { ...root, body: { rap: 70 } })); // a RAP with no sales
    await good(call(app, 'POST', `${G}/stock/sword/get`, { ...root, body: { expectedStock: 10 } }));
    await good(call(app, 'POST', `${G}/stock/sword/decrease`, { ...root, idem: idem(), body: { amount: 1 } }));
    await app.pg.query(`INSERT INTO serial (game_id, serial_key, start_num, next_num, stock_key) VALUES ($1, 'sword', 1, 1, 'sword')`, [game]);
    await good(call(app, 'POST', `${G}/serial/sword/issue`, { ...root, idem: idem() }));
    await good(call(app, 'POST', `${G}/funnel/log`, { ...root, body: { kind: 'custom', funnelName: 'Shop', steps: ['Open', 'Buy'], events: [{ playerId: 1, step: 1 }, { playerId: 1, step: 2, msSincePrev: 5 }] } }));
    await good(call(app, 'POST', `${G}/events/log`, { ...root, body: { events: [{ type: 'trade', players: [{ id: 1, name: 'Ana', items: ['sword'] }, 2], data: { a: null } }] } }));
    await app.pg.query(
      `INSERT INTO image_code (game_id, code, width, height, content_hash, rgba_zstd, preview_png) SELECT $1, 'AAA' || i, 1, 1, i::text, '\\x00ff10', '\\x89' FROM generate_series(10, 34) i`,
      [game],
    );
    await app.pg.query(`INSERT INTO image_settings (game_id, max_size) VALUES ($1, 128)`, [game]);
    await app.pg.query(`INSERT INTO game_script (game_id, script_id, name, source) VALUES ($1, 's', 'S', '1')`, [game]);
    await app.pg.query(`INSERT INTO game_script_kv (game_id, key, value) VALUES ($1, 'visits', '7'), ($1, 'empty', 'null')`, [game]);
    await good(call(app, 'PATCH', `${G}/config/draft`, { ...root, body: { entries: { Speed: { type: 'number', value: 16 } } } }));
    await good(call(app, 'POST', `${G}/config/publish`, { ...root, body: { message: 'first' } }));
  }

  beforeAll(async () => {
    app = await setup();
    for (const [email, globalRoleIds] of [['owner@studio.com', ['global:super_admin']], ['op@studio.com', ['global:operator']]] as const) {
      const u = await call(app, 'POST', '/v1/users', { ...root, body: { email, name: email, password: 'long-password-1', globalRoleIds } });
      expect(u.status).toBe(200);
      const l = await panel('POST', '/auth/login', '', { username: email, password: 'long-password-1' });
      if (email.startsWith('owner')) owner = l.cookie;
      else member = l.cookie;
    }
  });
  afterAll(async () => {
    await app?.close();
  });

  let n = 0;
  let game = '';
  beforeEach(async () => {
    await seed((game = `reset-${++n}`));
  });

  it('counts what each kind would erase', async () => {
    const r = await panel('GET', `/games/${game}/reset`, owner);
    expect(r.body.data.gameName).toBe('My Game');
    const by = Object.fromEntries(r.body.data.items.map((i: any) => [i.item, i.count]));
    expect(by).toEqual({ groups: 2, rap: 2, sales: 2, stock: 1, serial: 1, funnels: 1, events: 1, images: 25, scriptData: 2, config: 1 });
  });

  it.each(ITEMS)('erases only %s, and restoring puts back exactly what was there', async (item) => {
    const before = await snapshot(game);
    const rapBefore = await rapItems(game);
    const counted = (await panel('GET', `/games/${game}/reset`, owner)).body.data.items.find((i: any) => i.item === item);

    const job = await reset(game, [item]);
    expect(job).toMatchObject({ status: 'done', items: [item], doneItems: [item], restorable: true, by: 'owner@studio.com' });
    expect(job.records[item]).toBe(counted.records);

    const after = await snapshot(game);
    for (const [owner_, tables] of Object.entries(TABLES)) {
      for (const t of tables) expect([t, after[t]]).toEqual([t, owner_ === item ? [] : before[t]]);
    }
    for (const t of KEPT) expect(after[t]).toEqual(before[t]);
    if (item === 'rap') expect(await rapItems(game)).toEqual([{ ...rapBefore[1], rap: null }]);
    else if (item === 'sales') {
      expect(await rapItems(game)).toEqual(rapBefore.map((r) => ({ ...r, sales_count: 0, volume: 0, last_price: null, last_sale_at: null })));
    } else expect(await rapItems(game)).toEqual(rapBefore);

    expect((await restore(game, job.resetId)).status).toBe('done');
    expect(await snapshot(game)).toEqual(before);
    expect(await rapItems(game)).toEqual(rapBefore);
  });

  it('erases everything at once, and other games are untouched', async () => {
    const other = await snapshot('reset-1');
    const job = await reset(game, [...ITEMS].reverse()); // order sent does not matter
    expect(job).toMatchObject({ status: 'done', doneItems: [...ITEMS] });
    const left = (await panel('GET', `/games/${game}/reset`, owner)).body.data.items;
    expect(left.every((i: any) => i.count === 0 && i.records === 0), JSON.stringify(left)).toBe(true);
    expect(await rapItems(game)).toEqual([]);
    expect(await snapshot('reset-1')).toEqual(other);
  });

  it('live servers get an empty config with a higher version', async () => {
    const G = `/v1/games/${game}/config`;
    const v1 = (await call(app, 'GET', G, root)).body.data;
    expect(v1).toMatchObject({ version: 1, entries: { Speed: 16 } });
    const job = await reset(game, ['config']);
    expect((await call(app, 'GET', G, root)).body.data).toMatchObject({ version: 2, entries: {} });
    await restore(game, job.resetId);
    const back = (await call(app, 'GET', G, root)).body.data;
    expect(back.entries).toEqual({ Speed: 16 });
    expect(back.version).toBeGreaterThan(2);
  });

  it('the game goes on after a reset: servers recreate the stock and see no cached value', async () => {
    const url = `/v1/games/${game}/stock/sword/get`;
    await call(app, 'POST', url, { ...root, body: { expectedStock: 10 } }); // warm the read cache
    await reset(game, ['stock']);
    expect((await call(app, 'POST', url, { ...root, body: { expectedStock: 500 } })).body.data).toMatchObject({ stock: 500 });
  });

  it('a restore replaces newer data, and can itself be undone', async () => {
    const first = await reset(game, ['stock']);
    await call(app, 'POST', `/v1/games/${game}/stock/newer/get`, { ...root, body: { expectedStock: 3 } });
    const back = await restore(game, first.resetId);
    const keys = async () => (await app.pg.query(`SELECT stock_key FROM stock WHERE game_id = $1`, [game])).rows.map((r) => r.stock_key);
    expect(await keys()).toEqual(['sword']);
    await restore(game, back.resetId);
    expect(await keys()).toEqual(['newer']);
  });

  it('needs the game name, a known kind and a project owner; API keys never reach it', async () => {
    const url = `/games/${game}/reset`;
    expect((await panel('POST', url, owner, { items: ['stock'], confirm: 'my game' })).status).toBe(400);
    expect((await panel('POST', url, owner, { items: [], confirm: 'My Game' })).status).toBe(400);
    expect((await panel('POST', url, owner, { items: ['keys'], confirm: 'My Game' })).status).toBe(400);
    expect((await panel('GET', url, member)).status).toBe(403);
    expect((await panel('POST', url, member, { items: ['stock'], confirm: 'My Game' })).status).toBe(403);
    expect((await call(app, 'POST', `/v1/panel${url}`, { ...root, body: { items: ['stock'], confirm: 'My Game' } })).status).toBeGreaterThanOrEqual(401);
    expect(await rows('stock', game)).toHaveLength(1);
  });

  it('one job at a time per game, and a job whose process died stops blocking', async () => {
    await app.pg.query(`INSERT INTO game_reset (game_id, kind, items, actor, actor_label, expires_at) VALUES ($1, 'reset', '{stock}', 'x', 'x', now() + interval '1 day')`, [game]);
    const busy = await panel('POST', `/games/${game}/reset`, owner, { items: ['stock'], confirm: 'My Game' });
    expect(busy.status).toBe(409);
    await app.pg.query(`UPDATE game_reset SET heartbeat_at = now() - interval '5 minutes' WHERE game_id = $1`, [game]);
    expect((await reset(game, ['stock'])).status).toBe('done');
    const h = (await panel('GET', `/games/${game}/reset/history`, owner)).body.data.items;
    expect(h.map((j: any) => j.status)).toEqual(['done', 'failed']);
  });

  it('a failure keeps the data that was not erased, and says so', async () => {
    await app.pg.query(`ALTER TABLE serial_ledger RENAME TO serial_ledger_gone`);
    let job;
    try {
      job = await reset(game, ['stock', 'serial']);
    } finally {
      await app.pg.query(`ALTER TABLE serial_ledger_gone RENAME TO serial_ledger`);
    }
    expect(job).toMatchObject({ status: 'failed', doneItems: ['stock'], restorable: true });
    expect(job.error).toContain('Serials');
    expect(await rows('serial', game)).toHaveLength(1); // rolled back whole
  });

  it('batches: more rows than one batch, and an expired backup is dropped', async () => {
    await app.pg.query(
      `INSERT INTO stock_ledger (event_id, game_id, stock_key, op, applied, new_value) SELECT 'e' || i, $1, 'sword', 'adjust', 0, 1 FROM generate_series(1, 4500) i`,
      [game],
    );
    const before = await snapshot(game);
    const job = await reset(game, ['stock']);
    expect(job.records.stock).toBe(before.stock!.length + before.stock_ledger!.length);
    await restore(game, job.resetId);
    expect((await snapshot(game)).stock_ledger).toEqual(before.stock_ledger);

    await app.pg.query(`UPDATE game_reset SET expires_at = now() - interval '1 day' WHERE reset_id = $1`, [job.resetId]);
    expect((await panel('POST', `/games/${game}/reset/${job.resetId}/restore`, owner, { confirm: 'My Game' })).status).toBe(409);
  });

  it('leaves an audit entry', async () => {
    await reset(game, ['stock', 'rap']);
    const a = await app.pg.query(`SELECT action, details FROM audit_log WHERE target_id = $1 AND action LIKE 'game.data%'`, [game]);
    expect(a.rows).toEqual([{ action: 'game.data_reset', details: { items: ['rap', 'stock'], resetId: expect.any(Number) } }]);
  });
});
