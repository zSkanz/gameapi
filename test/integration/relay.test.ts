import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { call, DB_URL, ROOT_KEY, setup } from './helpers';
import { relayWorker } from '../../src/modules/relay';
import { RelayWorker, relayIo, sign } from '../../src/modules/relay/relay.worker';

const HOOK = 'https://discord.com/api/webhooks/1189234567890123456/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

interface Sent {
  url: string;
  body: any;
  headers: Record<string, string>;
}

describe.skipIf(!DB_URL)('webhook relay (real Postgres + Redis, fake Discord)', () => {
  let app: FastifyInstance;
  let worker: RelayWorker;
  const R = '/v1/games/relay-g/relay';
  const t = { token: ROOT_KEY };
  let sent: Sent[] = [];
  let replies: (() => Response)[] = [];

  beforeAll(async () => {
    app = await setup();
    // Drive deliveries by hand: no background ticks racing the assertions.
    await relayWorker()?.stop();
    worker = new RelayWorker(app.pg, app.log);
    relayIo.assertSafe = async () => undefined;
    relayIo.fetch = async (url, init) => {
      sent.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
      const next = replies.shift();
      return next ? next() : new Response(null, { status: 204 });
    };
    await call(app, 'POST', '/v1/games/relay-g/stock/x/get', { ...t, body: { expectedStock: 1 } }); // creates the game
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => {
    sent = [];
    replies = [];
  });

  it('queues a Discord message, delivers it from the API with mentions off and the target defaults', async () => {
    const put = await call(app, 'PUT', `${R}/targets/logs`, { ...t, body: { url: HOOK, username: 'Sword Sim' } });
    expect(put.status).toBe(200);
    expect(put.body.data).toMatchObject({ created: true, signingSecret: null, target: { name: 'logs', kind: 'discord', url: 'https://discord.com/…', enabled: true } });
    expect(JSON.stringify(put.body)).not.toContain('AbCdEf'); // the token never comes back

    const s = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: '@everyone bought the sword' } });
    expect(s.status).toBe(200);
    expect(s.body.data).toMatchObject({ queued: true, target: 'logs', replayed: false, pending: 1 });

    expect(await worker.tick()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(HOOK);
    expect(sent[0]!.body).toEqual({ content: '@everyone bought the sword', username: 'Sword Sim', allowed_mentions: { parse: [] } });

    const m = await call(app, 'GET', `${R}/messages/${s.body.data.id}`, t);
    expect(m.body.data).toMatchObject({ status: 'sent', attempts: 1, lastStatus: 204 });
    const list = await call(app, 'GET', `${R}/targets`, t);
    expect(list.body.data.items[0]).toMatchObject({ name: 'logs', sentCount: 1, pending: 0, lastStatus: 204 });
  });

  it('rejects what Discord would reject, with the reason, before queueing', async () => {
    const long = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'x'.repeat(2001) } });
    expect(long.status).toBe(400);
    expect(long.body.error.code).toBe('RELAY_INVALID_PAYLOAD');
    expect(long.body.error.message).toContain('2000');
    const empty = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: '  ' } });
    expect(empty.body.error.code).toBe('RELAY_INVALID_PAYLOAD');
    const embeds = await call(app, 'POST', `${R}/logs`, { ...t, body: { embeds: Array.from({ length: 11 }, () => ({ title: 'a' })) } });
    expect(embeds.body.error.message).toContain('10');
    const missing = await call(app, 'POST', `${R}/nope`, { ...t, body: { content: 'hi' } });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('RELAY_TARGET_NOT_FOUND');
  });

  it('an Idempotency-Key queues a retried send once', async () => {
    const a = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'once' }, idem: 'relay-once-0001' });
    const b = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'once' }, idem: 'relay-once-0001' });
    expect(b.body.data).toMatchObject({ id: a.body.data.id, replayed: true });
    await worker.tick();
    expect(sent).toHaveLength(1);
  });

  it('waits out a 429 and Discord\'s rate-limit headers instead of hammering', async () => {
    await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'one' } });
    await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'two' } });
    replies = [() => new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.3, global: false }), { status: 429, headers: { 'content-type': 'application/json' } })];
    expect(await worker.tick()).toBe(1); // stopped at the 429
    expect(await worker.tick()).toBe(0); // blocked: nobody sends before retry_after
    const tgt = await call(app, 'GET', `${R}/targets`, t);
    expect(tgt.body.data.items[0].blockedUntil).not.toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    // Remaining 0 after the first: the second waits for the reset.
    replies = [() => new Response(null, { status: 204, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.3' } })];
    expect(await worker.tick()).toBe(1);
    expect(await worker.tick()).toBe(0);
    await new Promise((r) => setTimeout(r, 600));
    expect(await worker.tick()).toBe(1);
    expect(sent.map((s) => s.body.content)).toEqual(['one', 'one', 'two']);
    const failed = await call(app, 'GET', `${R}/messages?status=failed`, t);
    expect(failed.body.data.items).toHaveLength(0);
  });

  it('retries server errors with backoff, and a deleted Discord webhook turns the target off', async () => {
    const s = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'flaky' } });
    replies = [() => new Response('bad gateway', { status: 502 })];
    await worker.tick();
    let m = await call(app, 'GET', `${R}/messages/${s.body.data.id}`, t);
    expect(m.body.data).toMatchObject({ status: 'pending', attempts: 1, lastStatus: 502 });
    await app.pg.query(`UPDATE relay_message SET next_attempt_at = now() WHERE id = $1`, [s.body.data.id]);
    replies = [() => new Response(JSON.stringify({ message: 'Unknown Webhook', code: 10015 }), { status: 404 })];
    await worker.tick();
    m = await call(app, 'GET', `${R}/messages/${s.body.data.id}`, t);
    expect(m.body.data).toMatchObject({ status: 'failed', lastStatus: 404 });
    const tgt = await call(app, 'GET', `${R}/targets`, t);
    expect(tgt.body.data.items[0]).toMatchObject({ enabled: false });
    const off = await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'x' } });
    expect(off.body.error.code).toBe('RELAY_TARGET_DISABLED');

    // Fixed in Discord, turned back on in the panel, failed message sent again.
    await call(app, 'PUT', `${R}/targets/logs`, { ...t, body: { enabled: true } });
    const retry = await call(app, 'POST', `${R}/messages/${s.body.data.id}/retry`, t);
    expect(retry.body.data).toMatchObject({ status: 'pending', attempts: 0 });
    await worker.tick();
    expect(sent.at(-1)!.body.content).toBe('flaky');
  });

  it('works as a drop-in for a Discord webhook URL, with no setup', async () => {
    const s = await call(app, 'POST', `${R}/discord/1189234567890123999/TokenTokenTokenTokenTokenToken?thread_id=1300000000000000001`, { ...t, body: { content: 'direct' } });
    expect(s.status).toBe(200);
    expect(s.body.data.target).toBe('discord-1189234567890123999');
    await worker.tick();
    expect(sent[0]!.url).toBe('https://discord.com/api/webhooks/1189234567890123999/TokenTokenTokenTokenTokenToken?thread_id=1300000000000000001');
    const list = await call(app, 'GET', `${R}/targets`, t);
    expect(list.body.data.items.find((x: any) => x.name === 'discord-1189234567890123999')).toMatchObject({ origin: 'direct', kind: 'discord' });
  });

  it('forwards any JSON to a generic webhook, signed', async () => {
    await app.pg.query(
      `INSERT INTO relay_target (game_id, name, kind, url, signing_secret) VALUES ('relay-g', 'n8n', 'generic', 'https://hooks.example.com/in', 'whsec_test')`,
    );
    const s = await call(app, 'POST', `${R}/n8n`, { ...t, body: { event: 'purchase', items: [1, 2] } });
    expect(s.status).toBe(200);
    await worker.tick();
    const got = sent.find((x) => x.url === 'https://hooks.example.com/in')!;
    expect(got.body).toEqual({ event: 'purchase', items: [1, 2] });
    const ts = got.headers['x-gameapi-timestamp']!;
    expect(got.headers['x-gameapi-signature']).toBe(sign('whsec_test', ts, JSON.stringify({ event: 'purchase', items: [1, 2] })));
    expect(got.headers['x-gameapi-target']).toBe('n8n');
  });

  it('needs relay:send, and a key never sees the URL', async () => {
    const k = await call(app, 'POST', '/v1/projects/relay-g/api-keys', { ...t, body: { name: 'servers', permissions: ['stock:read'] } });
    const key = k.body.data.key as string;
    const no = await call(app, 'POST', `${R}/logs`, { token: key, body: { content: 'hi' } });
    expect(no.status).toBe(403);
    const k2 = await call(app, 'POST', '/v1/projects/relay-g/api-keys', { ...t, body: { name: 'relay', permissions: ['relay:send'] } });
    const yes = await call(app, 'POST', `${R}/logs`, { token: k2.body.data.key, body: { content: 'hi' } });
    expect(yes.status).toBe(200);
    const targets = await call(app, 'GET', `${R}/targets`, { token: k2.body.data.key });
    expect(targets.status).toBe(403); // relay:read is not a key permission by default
    expect((await call(app, 'PUT', `${R}/targets/messages`, { ...t, body: { url: HOOK } })).status).toBe(400); // reserved name
  });

  it('drops the waiting queue on request, and deleting a target removes its messages', async () => {
    await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'a' } });
    await call(app, 'POST', `${R}/logs`, { ...t, body: { content: 'b' } });
    const d = await call(app, 'DELETE', `${R}/targets/logs/pending`, t);
    expect(d.body.data.dropped).toBeGreaterThanOrEqual(2);
    const del = await call(app, 'DELETE', `${R}/targets/logs`, t);
    expect(del.body.data.removed).toBe(true);
    const left = await app.pg.query(`SELECT COUNT(*)::int AS n FROM relay_message WHERE game_id = 'relay-g' AND target = 'logs'`);
    expect(left.rows[0].n).toBe(0);
  });
});
