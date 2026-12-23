import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app';
import { CONFIG_LIMITS, SYNC_MAX_BEHIND } from '../../src/modules/config/config.repository';
import { call, DB_URL, ROOT_KEY, setup, testConfig } from './helpers';

type Values = Record<string, unknown>;
interface Page {
  version: number;
  changed: boolean;
  since: number;
  entries: Values;
  removed: string[];
  keyCount: number;
  cursor: string | null;
}

/**
 * How a game server catches up with a publish: only the keys that changed, in parts when they are
 * large, and always one exact version — through publishes, resets and replicas that disagree.
 */
describe.skipIf(!DB_URL)('config sync', () => {
  let app: FastifyInstance;
  /** A second API process on the same database, with its own memory. */
  let other: FastifyInstance;
  const root = { token: ROOT_KEY };
  const G = (game: string) => `/v1/games/${game}/config`;

  beforeAll(async () => {
    app = await setup();
    other = await buildApp(testConfig());
    await other.ready();
  });
  afterAll(async () => {
    await other?.close();
    await app?.close();
  });

  const newGame = async (game: string) => {
    await app.pg.query(`INSERT INTO project (project_id, name) VALUES ($1, $1)`, [game]);
    await app.pg.query(`INSERT INTO game (game_id, name, project_id) VALUES ($1, $1, $1)`, [game]);
  };
  const entry = (value: unknown) =>
    value === null ? null : { type: typeof value === 'object' ? 'json' : typeof value, value };
  const publish = async (game: string, values: Values, on = app): Promise<number> => {
    const entries = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, entry(v)]));
    const d = await call(on, 'PATCH', `${G(game)}/draft`, { ...root, body: { entries } });
    expect(d.status, JSON.stringify(d.body).slice(0, 300)).toBe(200);
    const p = await call(on, 'POST', `${G(game)}/publish`, { ...root, body: {} });
    expect(p.status, JSON.stringify(p.body).slice(0, 300)).toBe(200);
    return p.body.data.version;
  };
  const get = (game: string, query: string, on = app) => call<Page>(on, 'GET', `${G(game)}?${query}`, root);
  const poll = async (game: string, known: number, on = app): Promise<Page> => {
    const r = await get(game, `delta=1&knownVersion=${known}`, on);
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    return r.body.data;
  };
  /** Follow the cursors, alternating processes the way a load balancer does. */
  const rest = async (game: string, first: Page): Promise<{ entries: Values; removed: string[]; parts: number }> => {
    const entries = { ...first.entries };
    const removed = [...first.removed];
    let parts = 1;
    for (let cursor = first.cursor; cursor; parts++) {
      const r = await get(game, `cursor=${encodeURIComponent(cursor)}`, parts % 2 ? other : app);
      expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
      const page = r.body.data;
      expect([page.version, page.since, page.keyCount]).toEqual([first.version, first.since, first.keyCount]);
      for (const key of Object.keys(page.entries)) expect(entries).not.toHaveProperty([key]);
      Object.assign(entries, page.entries);
      removed.push(...page.removed);
      cursor = page.cursor;
    }
    return { entries, removed, parts };
  };
  const whole = async (game: string): Promise<Values> => (await call(app, 'GET', G(game), root)).body.data.entries;
  const big = (tag: string, n = 200_000) => tag.repeat(Math.ceil(n / tag.length));

  it('sends only what changed, and removals, even across several versions', async () => {
    const game = 'sync-delta';
    await newGame(game);
    expect(await poll(game, 0)).toEqual({ version: 0, changed: false });
    await publish(game, { a: 1, b: 'two', c: { x: 1 }, d: true });
    const first = await poll(game, 0);
    expect(first).toMatchObject({ version: 1, since: 0, entries: { a: 1, b: 'two', c: { x: 1 }, d: true }, removed: [], keyCount: 4, cursor: null });
    expect(await poll(game, 1)).toEqual({ version: 1, changed: false });

    await publish(game, { a: 2, b: null });
    await publish(game, { b: 'back', d: null, e: 5 });
    expect(await poll(game, 2)).toMatchObject({ version: 3, since: 2, entries: { b: 'back', e: 5 }, removed: ['d'], keyCount: 4, cursor: null });
    expect(await poll(game, 1)).toMatchObject({ version: 3, since: 1, entries: { a: 2, b: 'back', e: 5 }, removed: ['d'], keyCount: 4 });
    // Ahead of this process (another one published): nothing to send, and never an older config.
    expect(await poll(game, 99)).toEqual({ version: 3, changed: false });
  });

  it('a client from before this still gets the whole config, in one answer', async () => {
    const game = 'sync-old-client';
    await newGame(game);
    await publish(game, { x: big('x', 400_000), y: big('y', 400_000), z: big('z', 400_000) });
    await publish(game, { small: 1 });
    const r = await get(game, 'knownVersion=1');
    expect(Object.keys(r.body.data).sort()).toEqual(['changed', 'entries', 'publishedAt', 'version']);
    expect(Object.keys(r.body.data.entries).sort()).toEqual(['small', 'x', 'y', 'z']);
    expect((await get(game, 'knownVersion=2')).body.data).toEqual({ version: 2, changed: false });
  });

  it('a description edit moves the version without sending the value', async () => {
    const game = 'sync-description';
    await newGame(game);
    await publish(game, { a: 1 });
    await call(app, 'PATCH', `${G(game)}/draft`, { ...root, body: { entries: { a: { type: 'number', value: 1, description: 'new' } } } });
    await call(app, 'POST', `${G(game)}/publish`, { ...root, body: {} });
    expect(await poll(game, 1)).toMatchObject({ version: 2, since: 1, entries: {}, removed: [], keyCount: 1, cursor: null });
  });

  it('downloads a large config in parts, finishing the version it started when others are published meanwhile', async () => {
    const game = 'sync-parts';
    await newGame(game);
    const values: Values = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, big(`v1-${i} "é" `)]));
    values.huge = big('h', CONFIG_LIMITS.maxStringLength); // alone in its part
    await publish(game, values);
    expect((await poll(game, 0, other)).version).toBe(1); // both processes hold version 1
    const first = await poll(game, 0);
    expect(first.cursor).not.toBeNull();

    await publish(game, { k0: 'changed', k11: null, zz: 1 });
    const got = await rest(game, first);
    expect(got.parts).toBeGreaterThan(5);
    expect(got.entries).toEqual(values);
    expect(await poll(game, 1)).toMatchObject({ version: 2, since: 1, entries: { k0: 'changed', zz: 1 }, removed: ['k11'] });
  });

  it('a large change comes in parts too, on the same base', async () => {
    const game = 'sync-delta-parts';
    await newGame(game);
    const before: Values = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, big('a')]));
    await publish(game, { ...before, keep: 1 });
    await publish(game, { ...Object.fromEntries(Object.keys(before).map((k) => [k, big('b')])), k3: null });
    const first = await poll(game, 1);
    expect(first).toMatchObject({ version: 2, since: 1 });
    expect(first.cursor).not.toBeNull();
    const got = await rest(game, first);
    expect(got.removed).toEqual(['k3']);
    const merged: Values = { ...before, keep: 1, ...got.entries };
    for (const k of got.removed) delete merged[k];
    expect(merged).toEqual(await whole(game));
    expect(Object.keys(merged)).toHaveLength(first.keyCount);
  });

  it('a part can land on a process that has not seen the version yet', async () => {
    const game = 'sync-replicas';
    await newGame(game);
    await publish(game, { a: 1 });
    expect((await poll(game, 0, other)).version).toBe(1); // now cached there
    await publish(game, { a: big('a', 400_000), b: big('b', 400_000) });
    const first = await poll(game, 1);
    expect(first.cursor).not.toBeNull();
    const next = await get(game, `cursor=${encodeURIComponent(first.cursor!)}`, other);
    expect(next.status).toBe(200);
    expect(next.body.data).toMatchObject({ version: 2, since: 1, cursor: null });
  });

  it('a data reset sends the whole (empty) config, and ends a download instead of mixing it', async () => {
    const game = 'sync-reset';
    await newGame(game);
    await publish(game, { a: 1, b: 2 });
    await publish(game, { a: big('a', 400_000), b: big('b', 400_000) });
    const first = await poll(game, 1);
    expect(first.cursor).not.toBeNull();
    // What reset.ts does: the history goes and the version moves without a revision row.
    await app.pg.query(`DELETE FROM game_config_revision WHERE game_id = $1`, [game]);
    await app.pg.query(`UPDATE game_config SET version = version + 1, published = '{}'::jsonb, draft = NULL WHERE game_id = $1`, [game]);
    await new Promise((r) => setTimeout(r, 3_100)); // past the values cache

    const cut = await get(game, `cursor=${encodeURIComponent(first.cursor!)}`);
    expect([cut.status, cut.body.error.code]).toEqual([410, 'CONFIG_VERSION_GONE']);
    expect(await poll(game, 2)).toMatchObject({ version: 3, since: 0, entries: {}, removed: [], keyCount: 0, cursor: null });
    // The gap stays a gap after the next publish; a server past it goes back to small updates.
    await publish(game, { c: 3 });
    expect(await poll(game, 2)).toMatchObject({ version: 4, since: 0, entries: { c: 3 } });
    expect(await poll(game, 3)).toMatchObject({ version: 4, since: 3, entries: { c: 3 } });
  });

  it('a server far behind takes the whole config', async () => {
    const game = 'sync-behind';
    await newGame(game);
    await publish(game, { keep: 'k' });
    for (let i = 0; i <= SYNC_MAX_BEHIND; i++) await publish(game, { n: i });
    expect(await poll(game, 1)).toMatchObject({ since: 0, entries: { keep: 'k', n: SYNC_MAX_BEHIND } });
    expect(await poll(game, 2)).toMatchObject({ since: 2, entries: { n: SYNC_MAX_BEHIND } });
    // Old enough to have dropped out of reach, a future version, and nonsense.
    expect((await get(game, 'cursor=3.0.a')).status).toBe(410);
    expect((await get(game, 'cursor=999999.0.a')).status).toBe(410);
    for (const bad of ['x', '3.3.a', '2.3.a', '1.0.', '1.0.%00', '1.0.__proto__', '-1.0.a']) {
      expect((await get(game, `cursor=${bad}`)).status, bad).toBe(400);
    }
  });

  it('answers many servers at once with the same thing', async () => {
    const game = 'sync-crowd';
    await newGame(game);
    await publish(game, { a: 1, b: 1 });
    await publish(game, { a: 2 });
    const all = await Promise.all(Array.from({ length: 100 }, (_, i) => poll(game, 1, i % 2 ? app : other)));
    for (const p of all) expect(p).toMatchObject({ version: 2, since: 1, entries: { a: 2 }, removed: [], keyCount: 2 });
  });

  it('refuses a config past the total size', async () => {
    const game = 'sync-limit';
    await newGame(game);
    const entries = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, { type: 'string', value: 'x'.repeat(480_000) }]));
    const over = await call(app, 'PATCH', `${G(game)}/draft`, { ...root, body: { entries } });
    expect([over.status, over.body.error.code]).not.toEqual([200, undefined]);
    delete entries.k10;
    expect((await call(app, 'PATCH', `${G(game)}/draft`, { ...root, body: { entries } })).status).toBe(200);
  });
});
