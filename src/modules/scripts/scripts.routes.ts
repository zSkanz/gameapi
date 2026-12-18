import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import { requireGame } from '../../core/http/guards';
import { actorId } from '../../core/auth/principal';
import { AppError, Errors } from '../../core/errors/app-error';
import { assertPublicHttpsUrl } from '../../core/http/safe-url';
import { grantInternal, INTERNAL_HEADER } from '../../core/auth/internal-calls';
import type { ScriptsRepository } from './scripts.repository';
import { analyzeScript, HostError, runScript, type HostFunctions, type LogLine, type RunResult, type ScriptRequest } from './scripts.runtime';
import * as S from './scripts.schemas';

const P = { gameId: 'Game identifier (path).', scriptId: 'Script id, e.g. "image-codes" (path).' };

/** Per-run budgets for what a script may do. */
const LIMITS = { api: 50, fetch: 10, kv: 500, fetchBytes: 1024 * 1024, fetchTimeoutMs: 5000 };
/** Request headers a script may see. Credentials never reach it. */
const HIDDEN_HEADERS = new Set(['authorization', 'x-api-key', 'cookie', INTERNAL_HEADER, 'host', 'connection', 'content-length']);
const RECENT_RUNS = 25;

export const RESERVED_SCRIPT_IDS = new Set(['kv']);

const SUMMARY = {
  scriptId: 'image-codes', name: 'Image codes from Discord', description: 'The Discord bot posts a picture; players get a code.', enabled: true,
  timeoutMs: 3000, memoryMb: 32, routes: [{ method: 'POST', path: '/discord' }], version: 3, runs: 1520, errors: 4, avgMs: 41,
  lastRunAt: '2026-12-18T12:00:00.000Z', lastError: null, lastErrorAt: null, updatedBy: 'user:7d1c…', createdAt: '2026-12-18T10:00:00.000Z', updatedAt: '2026-12-18T11:00:00.000Z',
};
export const EXAMPLE_SOURCE = `// POST /v1/games/<game>/scripts/image-codes/run/discord   { "url": "...", "discordUserId": "123" }
route('POST', '/discord', async (req) => {
  const { url, discordUserId } = req.body || {};
  if (!url || !discordUserId) throw fail(400, 'MISSING_FIELDS', 'Send url and discordUserId.');
  const image = await api.post('/images', { url, uploaderId: 'discord:' + discordUserId });
  const total = await kv.incr('uploads:' + discordUserId);
  console.log('image', image.code, 'for', discordUserId, '(upload #' + total + ')');
  return { code: image.code, status: image.status, uploads: total };
});`;

interface RunRecord {
  at: string;
  method: string;
  path: string;
  ok: boolean;
  ms: number;
  caller: string;
  error: string | null;
  logs: LogLine[];
}

/** Mounted by app.ts under /v1/games/:gameId/scripts (and by the panel under /v1/panel/games/:gameId/scripts). */
export function registerScriptsRoutes(app: FastifyInstance, repo: ScriptsRepository): void {
  const prefix = app.config.env.REDIS_KEY_PREFIX;
  const runsKey = (gameId: string, scriptId: string) => `${prefix}script-runs:${gameId}:${scriptId}`;

  /** Recent runs live in Redis (a capped list): debugging data, not worth a Postgres write each. */
  const remember = (gameId: string, scriptId: string, rec: RunRecord) => {
    if (app.redis.status !== 'ready') return;
    const key = runsKey(gameId, scriptId);
    app.redis
      .multi()
      .lpush(key, JSON.stringify(rec))
      .ltrim(key, 0, RECENT_RUNS - 1)
      .expire(key, 7 * 24 * 3600)
      .exec()
      .catch(() => undefined);
  };

  /** What a script can reach, bound to this request's caller and game. */
  function hostFor(req: FastifyRequest, gameId: string, timeoutMs: number): { host: HostFunctions; done: () => void } {
    const runId = randomUUID();
    let grant: ReturnType<typeof grantInternal> | null = null;
    const used = { api: 0, fetch: 0, kv: 0 };
    const budget = (what: keyof typeof used) => {
      if (++used[what] > LIMITS[what]) throw new HostError(429, 'SCRIPT_LIMIT', `A run may make at most ${LIMITS[what]} ${what} calls.`);
    };
    const key = (k: unknown): string => {
      if (typeof k !== 'string' || !S.KV_KEY_REGEX.test(k)) throw new HostError(400, 'BAD_KV_KEY', 'kv keys are 1-200 characters: letters, digits and : _ . - /');
      return k;
    };

    const host: HostFunctions = {
      'kv.get': async (k) => (budget('kv'), repo.kvGet(gameId, key(k))),
      'kv.set': async (k, value, ttl) => {
        budget('kv');
        const t = ttl === undefined || ttl === null ? undefined : Number(ttl);
        if (t !== undefined && !(Number.isInteger(t) && t > 0 && t <= 365 * 86400)) throw new HostError(400, 'BAD_TTL', 'ttl is a whole number of seconds, at most a year.');
        if (JSON.stringify(value).length > 65536) throw new HostError(413, 'KV_VALUE_TOO_LARGE', 'A kv value is at most 64 KB of JSON.');
        await repo.kvSet(gameId, key(k), value, t);
        return true;
      },
      'kv.delete': async (k) => (budget('kv'), repo.kvDelete(gameId, key(k))),
      'kv.incr': async (k, by) => {
        budget('kv');
        if (typeof by !== 'number' || !Number.isFinite(by)) throw new HostError(400, 'BAD_INCR', 'incr takes a number.');
        return repo.kvIncr(gameId, key(k), by);
      },
      'kv.list': async (p, limit) => {
        budget('kv');
        if (typeof p !== 'string' || p.length > 200) throw new HostError(400, 'BAD_KV_KEY', 'prefix is a string of at most 200 characters.');
        return repo.kvList(gameId, p, Math.min(Math.max(Number(limit) || 100, 1), 500));
      },

      api: async (method, path, body) => {
        budget('api');
        if (typeof path !== 'string' || !path.startsWith('/') || path.includes('..') || /^\/scripts(\/|$|\?)/.test(path)) {
          throw new HostError(400, 'BAD_API_PATH', 'api paths start with "/" and are relative to the game, e.g. "/images" or "/groups/leaderboard?by=members". Scripts cannot call scripts.');
        }
        grant ??= grantInternal(req.principal!, gameId, timeoutMs + 5000);
        const res = await app.inject({
          method: method as 'GET',
          url: `/v1/games/${encodeURIComponent(gameId)}${path}`,
          headers: {
            [INTERNAL_HEADER]: grant.token,
            'idempotency-key': `script-${runId}-${used.api}`,
            ...(body === undefined || body === null ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined || body === null ? {} : { payload: JSON.stringify(body) }),
        });
        let parsed: any;
        try {
          parsed = res.json();
        } catch {
          throw new HostError(res.statusCode, 'API_ERROR', `The API answered ${res.statusCode} without JSON.`);
        }
        if (parsed?.ok) return parsed.data;
        throw new HostError(res.statusCode, parsed?.error?.code ?? 'API_ERROR', parsed?.error?.message ?? `The API answered ${res.statusCode}.`);
      },

      fetch: async (url, init) => {
        budget('fetch');
        if (typeof url !== 'string') throw new HostError(400, 'BAD_URL', 'fetch takes a URL string.');
        const i = (init ?? {}) as { method?: string; headers?: Record<string, string>; body?: unknown };
        try {
          await assertPublicHttpsUrl(url);
        } catch (e) {
          throw new HostError(400, 'BAD_URL', (e as Error).message);
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(i.headers ?? {})) if (typeof v === 'string') headers[k] = v;
        let payload: string | undefined;
        if (i.body !== undefined && i.body !== null) {
          payload = typeof i.body === 'string' ? i.body : JSON.stringify(i.body);
          if (typeof i.body !== 'string' && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
        }
        let res: Response;
        try {
          res = await fetch(url, { method: (i.method ?? 'GET').toUpperCase(), headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(LIMITS.fetchTimeoutMs) });
        } catch (e) {
          throw new HostError(502, 'FETCH_FAILED', (e as Error).name === 'TimeoutError' ? 'The request timed out.' : 'The connection failed.');
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > LIMITS.fetchBytes) throw new HostError(413, 'FETCH_TOO_LARGE', 'The response is larger than 1 MB.');
        const text = buf.toString('utf8');
        const type = res.headers.get('content-type') ?? '';
        let json: unknown = null;
        if (type.includes('json')) {
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
        }
        return { status: res.status, headers: { 'content-type': type, location: res.headers.get('location') }, body: text, json };
      },
    };
    return { host, done: () => grant?.revoke() };
  }

  const scriptRequest = (req: FastifyRequest, gameId: string, scriptId: string, method: string, path: string, query: Record<string, string>, body: unknown): ScriptRequest => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !HIDDEN_HEADERS.has(k)) headers[k] = v;
    const p = req.principal!;
    return { method, path: path.startsWith('/') ? path : `/${path}`, query, body: body ?? null, headers, caller: { kind: p.kind, id: actorId(p) }, gameId, scriptId };
  };

  async function execute(req: FastifyRequest, gameId: string, scriptId: string, source: string, limits: { timeoutMs: number; memoryMb: number }, sreq: ScriptRequest): Promise<RunResult> {
    const { host, done } = hostFor(req, gameId, limits.timeoutMs);
    try {
      return await runScript(source, sreq, host, limits);
    } finally {
      done();
    }
  }

  // ---- running a script (game servers, Discord bots, anything with a key) ----

  const run = async (req: FastifyRequest) => {
    const { gameId, scriptId, '*': rest } = parseInput(S.RunParams, req.params);
    const script = await repo.getRunnable(gameId, scriptId);
    if (!script) throw new AppError('SCRIPT_NOT_FOUND', 404, 'No script with that id.', { details: { scriptId } });
    if (!script.enabled) throw new AppError('SCRIPT_DISABLED', 403, 'This script is turned off.', { details: { scriptId } });
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries((req.query ?? {}) as Record<string, unknown>)) if (typeof v === 'string') query[k] = v;
    const sreq = scriptRequest(req, gameId, scriptId, req.method, `/${rest ?? ''}`, query, req.body);
    const r = await execute(req, gameId, scriptId, script.source, script, sreq);
    const errorLine = r.ok ? null : `${r.error.code}: ${r.error.message}`;
    repo.recordRun(gameId, scriptId, r.ms, errorLine);
    remember(gameId, scriptId, { at: new Date().toISOString(), method: sreq.method, path: sreq.path, ok: r.ok, ms: r.ms, caller: sreq.caller.id, error: errorLine, logs: r.logs });
    if (!r.ok) throw new AppError(r.error.code, r.error.status, r.error.message, { details: { scriptId } });
    return ok(r.data, req.id);
  };
  const runDoc = (method: string) => ({
    docs: {
      group: 'Scripts',
      summary:
        `${method} a route of a game script. Everything after /run is the path the script sees, e.g. ${method} /scripts/image-codes/run/discord. ` +
        'The script answers with any JSON (data) or an error it chose (fail(status, code, message)). SCRIPT_TIMEOUT (504) and SCRIPT_MEMORY (507) mean it hit its limits.',
      params: { ...P, '*': 'The script route, e.g. "discord" or "players/123".' },
      responseExample: { code: 'K7M2Q', status: 'approved', uploads: 3 },
    },
  });
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    app.route({ method: m, url: '/:scriptId/run', preHandler: [requireGame('scripts:run')], config: m === 'POST' ? runDoc(m) : {}, handler: run });
    app.route({ method: m, url: '/:scriptId/run/*', preHandler: [requireGame('scripts:run')], config: m === 'GET' || m === 'POST' ? runDoc(m) : {}, handler: run });
  }

  // ---- managing scripts ----

  app.get(
    '/',
    {
      preHandler: [requireGame('scripts:read')],
      config: { docs: { group: 'Scripts', summary: 'List the game\'s scripts with their routes and run stats (no source).', params: { gameId: P.gameId }, responseExample: [SUMMARY] } },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok(await repo.list(gameId), req.id);
    },
  );

  app.get(
    '/kv',
    {
      preHandler: [requireGame('scripts:read')],
      config: { docs: { group: 'Scripts', summary: 'Browse the game\'s script storage (kv). Query: ?prefix=uploads:&limit=100.', params: { gameId: P.gameId }, responseExample: [{ key: 'uploads:123', value: 3, expiresAt: null, updatedAt: '2026-12-18T12:00:00.000Z' }] } },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.KvListQuery, req.query);
      return ok(await repo.kvList(gameId, q.prefix, q.limit), req.id);
    },
  );

  app.delete(
    '/kv',
    {
      preHandler: [requireGame('scripts:write')],
      config: { docs: { group: 'Scripts', summary: 'Delete one storage key. Query: ?key=uploads:123.', params: { gameId: P.gameId }, responseExample: { deleted: true } } },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const k = (req.query as { key?: unknown }).key;
      if (typeof k !== 'string' || !S.KV_KEY_REGEX.test(k)) throw Errors.validation('key is required.');
      return ok({ deleted: await repo.kvDelete(gameId, k) }, req.id);
    },
  );

  app.get(
    '/:scriptId',
    {
      preHandler: [requireGame('scripts:read')],
      config: { docs: { group: 'Scripts', summary: 'One script with its source.', params: P, responseExample: { ...SUMMARY, source: EXAMPLE_SOURCE } } },
    },
    async (req) => {
      const { gameId, scriptId } = parseInput(S.ScriptParams, req.params);
      return ok(await repo.get(gameId, scriptId), req.id);
    },
  );

  app.put(
    '/:scriptId',
    {
      preHandler: [requireGame('scripts:write')],
      config: {
        docs: {
          group: 'Scripts',
          summary:
            'Create or replace a script. The source is checked first (syntax, and that it loads without errors); its routes are listed in the answer. ' +
            'Send expectedVersion to refuse overwriting someone else\'s save. Scripts see: route(method, path, handler), fail(status, code, message), ' +
            'kv.get/set/delete/incr/list, api.get/post/put/patch/delete (this game\'s API, as the caller), http.fetch (public https) and console.log.',
          params: P,
          body: S.PutScriptBody,
          requestExample: { name: 'Image codes from Discord', source: EXAMPLE_SOURCE, timeoutMs: 3000 },
          responseExample: { ...SUMMARY, source: EXAMPLE_SOURCE, created: false },
        },
      },
    },
    async (req) => {
      const { gameId, scriptId } = parseInput(S.ScriptParams, req.params);
      if (RESERVED_SCRIPT_IDS.has(scriptId)) throw Errors.validation(`"${scriptId}" is reserved. Pick another id.`);
      const b = parseBody(S.PutScriptBody, req.body);
      const check = await analyzeScript(b.source, { timeoutMs: b.timeoutMs ?? 3000, memoryMb: b.memoryMb ?? 32 });
      if (!check.ok) throw new AppError('SCRIPT_INVALID', 400, check.error.message, { details: { code: check.error.code } });
      if (check.routes.length === 0) throw new AppError('SCRIPT_INVALID', 400, 'The script registers no routes. Add at least one route(method, path, handler).');
      const { script, created } = await repo.put(gameId, scriptId, b, check.routes, actorId(req.principal!));
      return ok({ ...script, created }, req.id);
    },
  );

  app.patch(
    '/:scriptId',
    {
      preHandler: [requireGame('scripts:write')],
      config: { docs: { group: 'Scripts', summary: 'Turn a script on or off, rename it or change its limits, without touching the source.', params: P, body: S.PatchScriptBody, requestExample: { enabled: false }, responseExample: { ...SUMMARY, enabled: false } } },
    },
    async (req) => {
      const { gameId, scriptId } = parseInput(S.ScriptParams, req.params);
      return ok(await repo.patch(gameId, scriptId, parseBody(S.PatchScriptBody, req.body), actorId(req.principal!)), req.id);
    },
  );

  app.delete(
    '/:scriptId',
    {
      preHandler: [requireGame('scripts:write')],
      config: { docs: { group: 'Scripts', summary: 'Delete a script. Its routes stop answering at once; the game\'s kv storage is kept.', params: P, responseExample: { deleted: true } } },
    },
    async (req) => {
      const { gameId, scriptId } = parseInput(S.ScriptParams, req.params);
      await repo.remove(gameId, scriptId);
      return ok({ deleted: true }, req.id);
    },
  );

  app.post(
    '/:scriptId/test',
    {
      preHandler: [requireGame('scripts:write')],
      config: {
        docs: {
          group: 'Scripts',
          summary:
            'Run the saved script, or a draft (source), on a request you describe, as you. Always answers 200 with { ok, status, data | error, logs, ms }, so the panel can show what happened. ' +
            'Calls it makes are real (kv writes, api calls).',
          params: P,
          body: S.TestRunBody,
          requestExample: { method: 'POST', path: '/discord', body: { url: 'https://cdn.discordapp.com/attachments/1/2/flag.png', discordUserId: '123' } },
          responseExample: { ok: true, status: 200, data: { code: 'K7M2Q', status: 'approved', uploads: 1 }, logs: [{ level: 'info', msg: 'image K7M2Q for 123 (upload #1)', ms: 38 }], ms: 41 },
        },
      },
    },
    async (req) => {
      const { gameId, scriptId } = parseInput(S.ScriptParams, req.params);
      const b = parseBody(S.TestRunBody, req.body);
      let source = b.source;
      let limits = { timeoutMs: b.timeoutMs ?? 3000, memoryMb: b.memoryMb ?? 32 };
      if (!source) {
        const saved = await repo.get(gameId, scriptId);
        source = saved.source;
        limits = { timeoutMs: b.timeoutMs ?? saved.timeoutMs, memoryMb: b.memoryMb ?? saved.memoryMb };
      }
      const sreq = scriptRequest(req, gameId, scriptId, b.method, b.path, b.query ?? {}, b.body);
      const r = await execute(req, gameId, scriptId, source, limits, sreq);
      return ok(r.ok ? { ok: true, status: r.status, data: r.data, logs: r.logs, ms: r.ms } : { ok: false, status: r.error.status, error: r.error, logs: r.logs, ms: r.ms }, req.id);
    },
  );

  app.get(
    '/:scriptId/runs',
    {
      preHandler: [requireGame('scripts:read')],
      config: { docs: { group: 'Scripts', summary: `The last ${RECENT_RUNS} runs of a script, newest first, with their logs (kept 7 days).`, params: P, responseExample: [{ at: '2026-12-18T12:00:00.000Z', method: 'POST', path: '/discord', ok: true, ms: 41, caller: 'gk_8f…', error: null, logs: [] }] } },
    },
    async (req) => {
      const { gameId, scriptId } = parseInput(S.ScriptParams, req.params);
      let items: RunRecord[] = [];
      try {
        items = (await app.redis.lrange(runsKey(gameId, scriptId), 0, RECENT_RUNS - 1)).map((s) => JSON.parse(s));
      } catch {
        items = [];
      }
      return ok(items, req.id);
    },
  );
}
