import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { call, DB_URL, idem, ROOT_KEY, setup } from './helpers';
import { discordApi } from '../../src/modules/discord/discord.api';

const APP_ID = '1234567890123456789';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_HEX = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');

describe.skipIf(!DB_URL)('discord bots (real Postgres + Redis, Discord mocked)', () => {
  let app: FastifyInstance;
  const B = '/v1/games/gd/discord-bot';
  const t = { token: ROOT_KEY };
  const realFetch = globalThis.fetch;
  const discordCalls: { method: string; url: string; body: any }[] = [];
  let png: Buffer;

  beforeAll(async () => {
    app = await setup();
    discordApi.base = 'https://discord.test/api/v10';
    png = await sharp({ create: { width: 64, height: 32, channels: 4, background: '#3366ff' } }).png().toBuffer();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('https://discord.test/')) {
        discordCalls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(init.body) : null });
        if (url.includes('/commands')) return new Response(JSON.stringify(JSON.parse(init.body)), { status: 200, headers: { 'content-type': 'application/json' } });
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://1.1.1.1/flag.png') return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      return realFetch(input, init);
    });
    // game + data for the commands
    await call(app, 'POST', '/v1/games/gd/rap/dragon-sword/sales', { ...t, body: { price: 1250 }, idem: idem() });
    const g = await call(app, 'POST', '/v1/games/gd/groups', { ...t, body: { kind: 'guild', name: 'Night Raiders', tag: 'NR', leaderId: 'L1', data: { power: 900 } }, idem: idem() });
    expect(g.status).toBe(200);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
  });

  const signed = (body: object, opts: { badSig?: boolean; ts?: number } = {}) => {
    const raw = JSON.stringify(body);
    const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
    let sig = sign(null, Buffer.from(ts + raw), privateKey).toString('hex');
    if (opts.badSig) sig = sig.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'));
    return app.inject({
      method: 'POST',
      url: '/v1/discord/interactions/gd',
      headers: { 'content-type': 'application/json', 'x-signature-ed25519': sig, 'x-signature-timestamp': ts },
      payload: raw,
    });
  };
  const command = (name: string, options: object[] = [], extra: object = {}) => ({
    id: '1', application_id: APP_ID, type: 2, token: `tok-${name}-${Math.random()}`, guild_id: '999999999999999999', channel_id: '888888888888888888',
    locale: 'en-US', member: { user: { id: '555555555555555555', username: 'player', global_name: 'Player' } }, data: { name, options, ...extra },
  });
  const waitForEdit = async (token: string) => {
    for (let i = 0; i < 100; i++) {
      const hit = discordCalls.find((c) => c.method === 'PATCH' && c.url.includes(`/${token}/messages/@original`));
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no edit');
  };

  it('links a bot (token never returned) and registers its commands', async () => {
    expect((await call(app, 'GET', B, t)).body.data).toMatchObject({ linked: false });
    const put = await call(app, 'PUT', B, {
      ...t,
      body: {
        applicationId: APP_ID, publicKey: PUBLIC_HEX, botToken: 'x'.repeat(24) + '.' + 'y'.repeat(6) + '.' + 'z'.repeat(38), cooldownSeconds: 0, perMinute: 120,
        commands: [{ name: 'hello', description: 'Say hello', scriptId: 'bot', path: '/hello', ephemeral: true, options: [{ name: 'who', description: 'Who', type: 'user', required: true }] }],
      },
    });
    expect(put.status).toBe(200);
    expect(put.body.data).toMatchObject({ applicationId: APP_ID, hasToken: true, enabled: true, created: true });
    expect(put.body.data.botToken).toBeUndefined();
    expect(put.body.data.interactionsUrl).toMatch(/\/v1\/discord\/interactions\/gd$/);

    const clash = await call(app, 'PUT', B, { ...t, body: { applicationId: APP_ID, publicKey: PUBLIC_HEX, commands: [{ name: 'rap', description: 'x', scriptId: 'bot' }] } });
    expect(clash.status).toBe(400);

    const sync = await call(app, 'POST', `${B}/sync`, t);
    expect(sync.body.data).toEqual({ registered: ['image', 'leaderboard', 'rap', 'hello'], scope: 'global' });
    const reg = discordCalls.find((c) => c.method === 'PUT')!;
    expect(reg.url).toBe(`https://discord.test/api/v10/applications/${APP_ID}/commands`);
    expect(reg.body.find((c: any) => c.name === 'hello').options[0]).toMatchObject({ type: 6, name: 'who', required: true });
    expect(reg.body.every((c: any) => c.contexts?.[0] === 0)).toBe(true); // server only, no DMs
    expect((await call(app, 'GET', B, t)).body.data.lastSyncAt).toBeTruthy();
  });

  it('answers PING and refuses bad or stale signatures', async () => {
    const ping = await signed({ id: '1', application_id: APP_ID, type: 1, token: 'x' });
    expect(ping.statusCode).toBe(200);
    expect(ping.json()).toEqual({ type: 1 });
    expect((await signed({ id: '1', application_id: APP_ID, type: 1, token: 'x' }, { badSig: true })).statusCode).toBe(401);
    expect((await signed({ id: '1', application_id: APP_ID, type: 1, token: 'x' }, { ts: Math.floor(Date.now() / 1000) - 3600 })).statusCode).toBe(401);
    expect((await signed({ id: '1', application_id: '9999999999999999999', type: 1, token: 'x' })).statusCode).toBe(401);
    const unsigned = await app.inject({ method: 'POST', url: '/v1/discord/interactions/gd', headers: { 'content-type': 'application/json' }, payload: '{"type":1}' });
    expect(unsigned.statusCode).toBe(401);
  });

  it('/image turns an attachment into a code', async () => {
    const cmd = command('image', [{ name: 'file', type: 11, value: 'att1' }, { name: 'label', type: 3, value: 'Flag' }], {
      resolved: { attachments: { att1: { id: 'att1', url: 'https://1.1.1.1/flag.png', filename: 'flag.png', content_type: 'image/png', size: png.length } } },
    });
    const res = await signed(cmd);
    expect(res.json()).toEqual({ type: 5, data: {} });
    const edit = await waitForEdit(cmd.token);
    expect(edit.url).toBe(`https://discord.test/api/v10/webhooks/${APP_ID}/${cmd.token}/messages/@original`);
    const embed = edit.body.embeds[0];
    expect(embed.title).toBe('🖼️ Your image code is ready');
    const code = /```\n([A-Z0-9]{5})\n```/.exec(embed.description)![1]!;
    expect(embed.description).toContain('**How to use it**');
    expect(embed.description).toContain('2. Find where the game asks for an image code.');
    expect(edit.body.allowed_mentions).toEqual({ parse: [] });
    expect(embed.fields.find((f: any) => f.name === '⏰ Expires').value).toMatch(/^<t:\d+:R> \(<t:\d+:t>\)$/);
    expect(embed.footer.text).toBe('Sent by Player');
    const button = edit.body.components[0].components[0];
    expect(button).toMatchObject({ type: 2, label: 'Copy code', custom_id: `gameapi:copy:${code}` });

    // the button answers only the presser, with the bare code
    const press = await signed({ id: '2', application_id: APP_ID, type: 3, token: 'b', guild_id: '999999999999999999', locale: 'en-US', data: { custom_id: button.custom_id, component_type: 2 } });
    expect(press.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(press.json().data.content.split('\n')[1]).toBe(code);

    // a fixed language and the game's own instructions
    await call(app, 'PUT', B, { ...t, body: { applicationId: APP_ID, publicKey: PUBLIC_HEX, language: 'pt-BR', imageHelp: 'Open Guild > Emblem > Image code' } });
    const pt = command('image', [{ name: 'file', type: 11, value: 'att1' }], {
      resolved: { attachments: { att1: { id: 'att1', url: 'https://1.1.1.1/flag.png', filename: 'flag.png', content_type: 'image/png', size: png.length } } },
    });
    await signed(pt);
    const e2 = (await waitForEdit(pt.token)).body.embeds[0];
    expect(e2.title).toBe('🖼️ Seu código de imagem está pronto');
    expect(e2.description).toContain('2. Open Guild > Emblem > Image code');
    const reg = await call(app, 'POST', `${B}/sync`, t);
    expect(reg.status).toBe(200);
    const sent = discordCalls.filter((c) => c.method === 'PUT').at(-1)!.body;
    expect(sent.find((c: any) => c.name === 'image')).toMatchObject({ name: 'image', description: 'Transforme uma imagem em um código para usar no jogo' });
    expect(sent.find((c: any) => c.name === 'image').description_localizations).toBeUndefined();
    await call(app, 'PUT', B, { ...t, body: { applicationId: APP_ID, publicKey: PUBLIC_HEX, language: 'auto', imageHelp: null } });
    expect((await call(app, 'GET', B, t)).body.data).toMatchObject({ language: 'auto', imageHelp: null });

    const info = await call(app, 'GET', `/v1/games/gd/images/${code}/info`, t);
    expect(info.body.data).toMatchObject({ uploaderId: 'discord:555555555555555555', label: 'Flag', width: 64, height: 32 });
  });

  it('/leaderboard and /rap read game data', async () => {
    const lb = command('leaderboard', [{ name: 'by', type: 3, value: 'data.power' }]);
    await signed(lb);
    const e1 = (await waitForEdit(lb.token)).body.embeds[0];
    expect(e1.title).toBe('🏆 Leaderboard: data.power');
    expect(e1.description).toContain('🥇 **Night Raiders** [NR] — 900');

    const rap = command('rap', [{ name: 'item', type: 3, value: 'dragon-sword' }]);
    await signed(rap);
    const e2 = (await waitForEdit(rap.token)).body.embeds[0];
    expect(e2.fields[0]).toEqual({ name: 'RAP', value: '1,250', inline: true });

    const bad = command('leaderboard', [{ name: 'by', type: 3, value: 'nonsense' }]);
    await signed(bad);
    expect((await waitForEdit(bad.token)).body.embeds[0].description).toMatch(/^⚠️ by must be/);
  });

  it('custom commands call game scripts and only with the bot permissions', async () => {
    const src = `route('POST', '/hello', async (req) => ({ content: 'Hello ' + req.body.options.who.username + ' from ' + req.body.user.id, ephemeral: true }));
route('POST', '/stock', async () => api.post('/stock/x/get', { expectedStock: 1 }));`;
    expect((await call(app, 'PUT', '/v1/games/gd/scripts/bot', { ...t, body: { name: 'Bot', source: src } })).status).toBe(200);
    const hello = command('hello', [{ name: 'who', type: 6, value: '42' }], { resolved: { users: { '42': { id: '42', username: 'friend' } } } });
    const res = await signed(hello);
    expect(res.json()).toEqual({ type: 5, data: { flags: 64 } });
    const edit = await waitForEdit(hello.token);
    expect(edit.body.content).toBe('Hello friend from 555555555555555555');
    expect(edit.body.flags).toBeUndefined();

    // not a built-in or custom command
    expect((await signed(command('nope'))).json()).toMatchObject({ type: 4, data: { flags: 64 } });

    // the bot has no stock permission: the script's api call is refused as the bot
    await call(app, 'PUT', B, {
      ...t,
      body: { applicationId: APP_ID, publicKey: PUBLIC_HEX, commands: [{ name: 'stock', description: 'Stock', scriptId: 'bot', path: '/stock' }] },
    });
    const st = command('stock');
    await signed(st);
    expect((await waitForEdit(st.token)).body.embeds[0].description).toMatch(/not allowed/);
  });

  it('limits commands by channel and role, and per person (cooldown, per minute)', async () => {
    const base = { applicationId: APP_ID, publicKey: PUBLIC_HEX };
    const bad = await call(app, 'PUT', B, { ...t, body: { ...base, access: { ghost: { roles: [], channels: [] } } } });
    expect(bad.status).toBe(400);
    const ok = await call(app, 'PUT', B, {
      ...t,
      body: { ...base, access: { '*': { channels: ['888888888888888888'] }, rap: { roles: ['777777777777777777'] } } },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.access).toEqual({ '*': { roles: [], channels: ['888888888888888888'] }, rap: { roles: ['777777777777777777'], channels: [] } });

    const lb = (extra: object = {}) => ({ ...command('leaderboard', [{ name: 'by', type: 3, value: 'members' }]), ...extra });
    const wrong = await signed(lb({ channel_id: '111111111111111111' }));
    expect(wrong.json()).toMatchObject({ type: 4, data: { flags: 64, content: 'This command works only in <#888888888888888888>.' } });
    expect((await signed(lb())).json()).toEqual({ type: 5, data: {} });
    expect((await signed(lb({ guild_id: undefined }))).json().data.content).toBe('Use this command in the server.');

    // rap has its own rule: a role, any channel
    const rap = (roles: string[]) => ({ ...command('rap', [{ name: 'item', type: 3, value: 'dragon-sword' }]), channel_id: '222222222222222222', member: { user: { id: '444444444444444444' }, roles } });
    expect((await signed(rap([]))).json().data.content).toMatch(/You need one of these roles.*<@&777777777777777777>/);
    expect((await signed(rap(['777777777777777777']))).json()).toEqual({ type: 5, data: {} });

    // anti-spam per person
    await call(app, 'PUT', B, { ...t, body: { ...base, access: {}, cooldownSeconds: 30, perMinute: 2 } });
    const as = (id: string) => ({ ...command('rap', [{ name: 'item', type: 3, value: 'dragon-sword' }]), member: { user: { id } } });
    expect((await signed(as('333333333333333333'))).json().type).toBe(5);
    expect((await signed(as('333333333333333333'))).json().data.content).toMatch(/^Slow down! You can use another command in \d+s\.$/);
    expect((await signed(as('333333333333333334'))).json().type).toBe(5); // someone else is not affected
    await call(app, 'PUT', B, { ...t, body: { ...base, cooldownSeconds: 0, perMinute: 2 } });
    expect((await signed(as('333333333333333335'))).json().type).toBe(5);
    expect((await signed(as('333333333333333335'))).json().type).toBe(5);
    expect((await signed(as('333333333333333335'))).json().data.content).toMatch(/too fast/);
  });

  it('can be turned off and unlinked', async () => {
    const off = await call(app, 'PUT', B, { ...t, body: { applicationId: APP_ID, publicKey: PUBLIC_HEX, enabled: false } });
    expect(off.body.data).toMatchObject({ enabled: false, hasToken: true });
    expect((await call(app, 'DELETE', B, t)).body.data).toEqual({ deleted: true });
    expect((await call(app, 'GET', B, t)).body.data).toMatchObject({ linked: false });
  });
});
