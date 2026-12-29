import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../../src/config/env';
import { buildApp } from '../../src/app';

const CLIENT = readFileSync(
  resolve(__dirname, '..', '..', 'clients', 'roblox', 'GameApiClient.lua'),
  'utf8',
);

/**
 * The Luau client and the server are two halves of one contract that nothing else checks. A path
 * typo in the client is invisible here and a 404 in production; an endpoint with no client method
 * is a feature nobody can reach from a game.
 *
 * This boots the real app and asks it, rather than comparing two lists by hand.
 */
let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp(loadConfig());
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

/**
 * Every call the client makes, with its interpolations replaced by a placeholder. Paths are
 * relative to /v1/games/{gameId}, which _request prepends.
 */
function clientCalls(): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  // groupPath(id) is a helper for `/groups/{id}`: inline it so those calls are checked too.
  const src = CLIENT.replace(/\{groupPath\([^)]*\)\}/g, '/groups/{g}').replace(/groupPath\(([^)]*)\)/g, '`/groups/{$1}`');
  const re = /self:_request\(\s*"(GET|POST|PUT|PATCH|DELETE)",\s*(?:withCursor\()?\s*(`[^`]+`|"[^"]+")/g;
  for (const m of src.matchAll(re)) {
    let path = m[2]!.slice(1, -1);
    // Innermost {...} first, so `{csvIds({ id })}` collapses fully.
    while (/\{[^{}]*\}/.test(path)) path = path.replace(/\{[^{}]*\}/g, 'x');
    out.push({ method: m[1]!, path: `/games/x${path}` });
  }
  return out;
}

const has = (method: string, path: string): boolean =>
  clientCalls().some((c) => c.method === method && c.path.split('?')[0] === path);

describe('the Luau client and the server agree', () => {
  it('extracts the paths it builds', () => {
    // A guard on the guard: if the regex stops matching, every assertion below passes vacuously.
    expect(clientCalls().length).toBeGreaterThanOrEqual(40);
  });

  it('every path the client calls resolves to a real route', async () => {
    const missing: string[] = [];
    for (const { method, path } of clientCalls()) {
      const url = `/v1${path}`;
      const res = await app.inject({ method: method as 'GET', url });
      // No credentials, so a registered route answers 401. A 404 means the path does not exist,
      // which is exactly the typo this test is for.
      if (res.statusCode === 404) missing.push(`${method} ${url}`);
    }
    expect(missing, 'client builds a path the server does not serve').toEqual([]);
  });

  it('every game-facing endpoint has a client method', () => {
    const required: [string, string, string][] = [
      ['status', 'GET', '/games/x/status'],
      ['stock get-or-create', 'POST', '/games/x/stock/x/get'],
      ['stock decrease', 'POST', '/games/x/stock/x/decrease'],
      ['stock adjust', 'POST', '/games/x/stock/x/adjust'],
      ['stock set-max', 'POST', '/games/x/stock/x/set-max'],
      ['stock read', 'GET', '/games/x/stock/x'],
      ['stock batch read', 'POST', '/games/x/stock/batch'],
      ['stock list', 'GET', '/games/x/stock'],
      ['serial get-or-create', 'POST', '/games/x/serial/x/get'],
      ['serial issue', 'POST', '/games/x/serial/x/issue'],
      ['serial read', 'GET', '/games/x/serial/x'],
      ['serial list', 'GET', '/games/x/serial'],
      ['funnel log', 'POST', '/games/x/funnel/log'],
      ['funnel list', 'GET', '/games/x/funnel'],
      ['event log', 'POST', '/games/x/events/log'],
      ['config values', 'GET', '/games/x/config'],
      ['roblox universes', 'GET', '/games/x/roblox/universes'],
      ['roblox place universe', 'GET', '/games/x/roblox/places/x/universe'],
      ['roblox badges', 'GET', '/games/x/roblox/universes/x/badges'],
      ['roblox game passes', 'GET', '/games/x/roblox/universes/x/game-passes'],
      ['roblox users', 'GET', '/games/x/roblox/users'],
      ['roblox users by username', 'GET', '/games/x/roblox/users/by-username'],
      ['roblox user profile', 'GET', '/games/x/roblox/users/x'],
      ['roblox user groups', 'GET', '/games/x/roblox/users/x/groups'],
      ['roblox group', 'GET', '/games/x/roblox/groups/x'],
      ['group create', 'POST', '/games/x/groups'],
      ['group read', 'GET', '/games/x/groups/x'],
      ['group members', 'GET', '/games/x/groups/x/members'],
      ['group promote', 'POST', '/games/x/groups/x/members/x/promote'],
      ['group leader', 'POST', '/games/x/groups/x/leader'],
      ['group inventory', 'GET', '/games/x/groups/x/inventory'],
      ['group leaderboard', 'GET', '/games/x/groups/leaderboard'],
      ['group rank', 'GET', '/games/x/groups/x/rank'],
      ['rap sale', 'POST', '/games/x/rap/x/sales'],
      ['rap read', 'GET', '/games/x/rap/x'],
      ['rap batch', 'POST', '/games/x/rap/batch'],
      ['image load', 'GET', '/games/x/images/x'],
      ['image info', 'GET', '/games/x/images/x/info'],
      ['link code', 'POST', '/games/x/links/codes'],
      ['link confirm', 'POST', '/games/x/links/confirm'],
      ['links of a player', 'GET', '/games/x/links/players/x'],
      ['link of an account', 'GET', '/games/x/links/accounts/x/x'],
      ['unlink', 'DELETE', '/games/x/links/players/x/x'],
      ['delivery create', 'POST', '/games/x/deliveries'],
      ['delivery read', 'GET', '/games/x/deliveries/x'],
      ['delivery cancel', 'POST', '/games/x/deliveries/x/cancel'],
      ['deliveries pending', 'POST', '/games/x/deliveries/pending'],
      ['deliveries confirm', 'POST', '/games/x/deliveries/confirm'],
      ['code format', 'GET', '/games/x/codes/settings'],
      ['code redeem', 'POST', '/games/x/codes/redeem'],
    ];
    // runScript passes the method through, so the scan above cannot see it: check it directly.
    expect(CLIENT).toContain('`/scripts/{encodeKey(scriptId)}/run{route}`');
    const uncovered = required.filter(([, method, path]) => !has(method, path)).map(([name]) => name);
    expect(uncovered, 'server endpoint with no way to call it from a game').toEqual([]);
  });

  /**
   * Idempotency is the difference between a retry replaying a purchase and charging twice. The
   * server REQUIRES the header on exactly these, and the client must generate the GUID once per
   * logical action — outside the retry loop — for it to mean anything.
   */
  it('sends an idempotency key on exactly the mutations that require one', () => {
    const body = (fn: string): string => {
      const at = CLIENT.indexOf(`function GameApi.${fn}(self: GameApi`);
      expect(at, `no method ${fn}`).toBeGreaterThan(-1);
      return CLIENT.slice(at, CLIENT.indexOf('\nend', at));
    };
    for (const fn of ['decrease', 'adjust', 'setMax', 'issueSerial']) {
      expect(body(fn), `${fn} must generate an idempotency key`).toContain('GenerateGUID(false)');
      expect(body(fn), `${fn} must pass it to _request`).toContain('idempotencyKey)');
    }
    // These are naturally idempotent server-side; a header here would be one the handler ignores.
    for (const fn of ['getOrCreate', 'getOrCreateSerial', 'read', 'batchRead', 'listStock']) {
      expect(body(fn), `${fn} should NOT send an idempotency key`).not.toContain('GenerateGUID');
    }
  });

  it('generates the key ONCE, outside the retry loop', () => {
    // _request closes over idemKey and reuses it across attempts. If a wrapper generated it
    // inside the loop instead, every retry would be a new logical action and exactly-once dies.
    const req = CLIENT.slice(CLIENT.indexOf('function GameApi._request(self: GameApi'));
    expect(req.slice(0, req.indexOf('\nend'))).not.toContain('GenerateGUID');
  });
});
