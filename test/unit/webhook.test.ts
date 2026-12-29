import { lookup } from 'node:dns/promises';
import { describe, it, expect } from 'vitest';
import { assertSafeWebhookUrl, buildPayload, channelOf, describeAction, maskWebhookUrl } from '../../src/modules/panel/webhook';
import { AppError } from '../../src/core/errors/app-error';

const reject = async (url: string): Promise<string> => {
  const err = await assertSafeWebhookUrl(url).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `${url} should have been refused`).toBeInstanceOf(AppError);
  return (err as AppError).message;
};

describe('webhook URL safety', () => {
  // Any https host is allowed by choice (Slack, n8n, a self-hosted endpoint), so this is the
  // only thing between a compromised panel account and the VPS's internal network.
  it('refuses addresses that point back into our own network', async () => {
    for (const url of [
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://192.168.1.10/hook',
      'https://172.16.0.9/hook',
      'https://169.254.169.254/latest/meta-data/', // cloud metadata — the classic SSRF target
      'https://[::1]/hook',
      // v4-mapped v6. The URL parser rewrites these to hex (::ffff:7f00:1), so a check that
      // only knows the dotted spelling lets loopback through — this caught exactly that.
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:10.0.0.5]/hook',
      'https://[::ffff:169.254.169.254]/hook',
    ]) {
      expect(await reject(url)).toMatch(/not reachable/);
    }
  });

  it('refuses anything that is not plain https', async () => {
    expect(await reject('http://discord.com/api/webhooks/1/abc')).toMatch(/https/);
    expect(await reject('ftp://discord.com/x')).toMatch(/https/);
    expect(await reject('not a url')).toMatch(/valid URL/);
    // Credentials in the URL would be sent to whatever the host resolves to.
    expect(await reject('https://user:pw@discord.com/api/webhooks/1/abc')).toMatch(/credentials/);
  });

  // Needs real DNS; sandboxes without it skip instead of failing.
  it('allows a real Discord webhook', async (ctx) => {
    if (!(await lookup('discord.com').then(() => true, () => false))) ctx.skip();
    await expect(assertSafeWebhookUrl('https://discord.com/api/webhooks/123/abcdef')).resolves.toBeUndefined();
  });

  // The URL is a bearer credential: whoever has it can post as you.
  it('never renders the secret path back to the browser', () => {
    const masked = maskWebhookUrl('https://discord.com/api/webhooks/123456/SUPER-SECRET-TOKEN');
    expect(masked).not.toContain('SUPER-SECRET-TOKEN');
    expect(masked).not.toContain('123456');
    expect(masked).toBe('https://discord.com/…');
  });
});

describe('what reaches Discord', () => {
  const d = (method: string, routeUrl: string, params = {}, body: unknown = {}) =>
    describeAction({ method, routeUrl, params, body });

  it('reads the request body, never the response', () => {
    // The response to this route carries the full API key. The request carries a label.
    const a = d('POST', '/v1/panel/games/:gameId/keys', {}, { label: 'main', scopes: ['stock:read'] });
    expect(a!.text).toContain('main');
    expect(a!.text).toContain('stock:read');
    expect(a!.text).not.toMatch(/gk_/);
  });

  it('never shows a whole redeem code: whoever reads the channel could use it', () => {
    const made = { code: 'K7M2-Q9XA-4TBW', codeHint: 'K7M2-****-****', status: 'active', expiresAt: '2027-01-28T12:00:00.000Z', replayed: false };
    const at = '/v1/panel/games/:gameId/codes';
    const body = { rewards: [{ type: 'currency', id: 'Cash', amount: 500 }], reason: 'Raffle' };
    const all = [
      describeAction({ method: 'POST', routeUrl: `${at}/batch`, params: {}, body, result: { items: [made] } })!,
      describeAction({ method: 'POST', routeUrl: `${at}/batch`, params: {}, body, result: { items: [made, made] } })!,
      describeAction({ method: 'POST', routeUrl: `${at}/:codeId/cancel`, params: { codeId: 'x' }, body: {}, result: made })!,
      describeAction({ method: 'DELETE', routeUrl: `${at}/:codeId`, params: { codeId: 'x' }, body: undefined, result: made })!,
    ];
    expect(all.map((x) => x.title)).toEqual(['Redeem code created', 'Redeem codes created', 'Redeem code canceled', 'Redeem code deleted']);
    for (const x of all) {
      expect(JSON.stringify(x)).not.toContain('Q9XA');
      expect(channelOf(x.category)).toBe('codes');
    }
    expect(JSON.stringify(all[0])).toContain('Cash ×500');
    expect(describeAction({ method: 'POST', routeUrl: `${at}/batch`, params: {}, body, result: { items: [{ ...made, replayed: true }] } })).toBeNull();
  });

  it('describes the actions an operator actually cares about', () => {
    expect(d('DELETE', '/v1/panel/games/:gameId/stock/:stockKey', { stockKey: 'excalibur' })!.text).toContain(
      'deleted stock key **excalibur**',
    );
    expect(d('POST', '/v1/panel/games/:gameId/stock/:stockKey/purge', { stockKey: 'excalibur' })!.text).toContain('PURGED');
    expect(d('POST', '/v1/panel/games/:gameId/stock/:stockKey/adjust', { stockKey: 'sword' }, { delta: -50 })!.text).toContain(
      'adjusted **sword** by -50',
    );
    expect(d('PUT', '/v1/panel/games/:gameId/stock/:stockKey/stock', { stockKey: 'sword' }, { stock: 3000 })!.text).toContain(
      'set **sword** stock to 3,000',
    );
    expect(d('POST', '/v1/panel/games/:gameId/keys/:keyId/revoke', { keyId: 'gk_abc' })!.text).toContain('revoked');
    expect(
      d('PATCH', '/v1/panel/games/:gameId/keys/:keyId', { keyId: 'gk_abc' }, { scopes: ['stock:read', 'config:read'] })!.text,
    ).toContain('scopes now stock:read, config:read');
  });

  // A route added next month should appear in the log that day, not the day someone
  // remembers to teach this function about it.
  it('falls back to method and path for a route it does not know', () => {
    const a = d('POST', '/v1/panel/games/:gameId/something-new');
    expect(a).not.toBeNull();
    expect(a!.text).toBe('POST /games/:gameId/something-new');
  });

  it('never shows a secret from the response, even when it is passed in', () => {
    const result = { keyId: 'gk_0123456789ab', key: 'gk_0123456789ab_SECRET' };
    for (const routeUrl of ['/v1/panel/games/:gameId/keys', '/v1/panel/admin/projects/:projectId/api-keys']) {
      const a = d('POST', routeUrl, { projectId: 'p1' }, { label: 'main', name: 'main', scopes: ['stock:read'], permissions: ['stock:read'] });
      const withResult = describeAction({ method: 'POST', routeUrl, params: { projectId: 'p1' }, body: { label: 'main', name: 'main' }, result });
      expect(JSON.stringify(a)).not.toContain('SECRET');
      expect(JSON.stringify(withResult)).not.toContain('SECRET');
    }
  });

  it('shows results worth reading: stock after an adjust, the new RAP, the treasury balance', () => {
    const adj = describeAction({
      method: 'POST', routeUrl: '/v1/panel/games/:gameId/stock/:stockKey/adjust', params: { stockKey: 'sword' },
      body: { delta: -50 }, result: { applied: -30, stock: 0, max: 100, clamped: true, capped: false },
    })!;
    expect(adj.title).toBe('Stock adjusted');
    expect(adj.fields.find((x) => x.name === 'Applied')!.value).toBe('-30');
    expect(adj.fields.find((x) => x.name === 'Note')!.value).toContain('0');

    const sale = describeAction({
      method: 'POST', routeUrl: '/v1/panel/games/:gameId/rap/:itemKey/sales', params: { itemKey: 'dragon-sword' },
      body: { price: 1300, quantity: 1 }, result: { rapBefore: 1200, rap: 1210 },
    })!;
    expect(sale.tab).toBe('rap');
    expect(sale.fields.find((x) => x.name === 'RAP after')!.value).toContain('1,210');

    const dep = describeAction({
      method: 'POST', routeUrl: '/v1/panel/games/:gameId/groups/:groupId/balances/:currency/adjust', params: { groupId: 'x', currency: 'coins' },
      body: { delta: 500 }, result: { balance: 13000 }, group: { name: 'Knights', kind: 'guild', tag: 'KOD' },
    })!;
    expect(dep.text).toContain('**Knights** [KOD]');
    expect(dep.fields.find((x) => x.name === 'Balance now')!.value).toBe('13,000');
  });

  it('builds a clean embed: title, link to the panel tab, game, project, who, no pings', () => {
    const action = d('DELETE', '/v1/panel/games/:gameId/stock/:stockKey', { stockKey: 'excalibur' })!;
    const p = buildPayload(
      { gameId: 'sword-sim', url: 'https://discord.com/api/webhooks/x', enabled: true, gameName: 'Sword Sim', projectId: 'sw', projectName: 'Sword Studio' },
      { username: 'ana@studio.com', role: 'admin', gameId: 'sword-sim', action, ip: '1.2.3.4', requestId: 'abcdef123456', panelOrigin: 'https://api.example.com/' },
    );
    const e = p.embeds[0]!;
    expect(p.allowed_mentions.parse).toEqual([]);
    expect(e.title).toContain('Stock key deleted');
    expect(e.url).toBe('https://api.example.com/panel/games/sword-sim/stock');
    expect(e.author.name).toBe('ana@studio.com • Admin');
    expect(e.fields.map((x) => x.name)).toEqual(expect.arrayContaining(['Stock key', 'Game', 'Project']));
    expect(e.footer.text).toContain('req abcdef12');
    expect(e.fields.length).toBeLessThanOrEqual(25);
  });

  it('cannot forge a second line or another person through a name', () => {
    const a = describeAction({
      method: 'POST', routeUrl: '/v1/panel/games/:gameId/groups', params: {},
      body: { kind: 'guild', name: 'Evil\u2028**owner@x** deleted everything', leaderId: '1' },
    })!;
    expect(a.text).not.toMatch(/[\n\u2028]/);
    expect(a.text).toContain('\\*\\*owner@x\\*\\*');
  });
});


describe('data reset messages', () => {
  it('names what is being erased or restored', () => {
    const say = (routeUrl: string) => describeAction({ method: 'POST', routeUrl, params: { gameId: 'g' }, body: { confirm: 'G' }, result: { items: ['rap', 'scriptData'] } })!;
    expect(say('/v1/panel/games/:gameId/reset')).toMatchObject({ title: 'Game data reset started', tab: 'reset', text: 'is erasing data of this game: **RAP, Script data**' });
    expect(say('/v1/panel/games/:gameId/reset/:resetId/restore').title).toBe('Game data restore started');
  });
});
