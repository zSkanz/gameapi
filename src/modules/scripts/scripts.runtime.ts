import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSWASMModule, type QuickJSHandle } from 'quickjs-emscripten';

/**
 * The sandbox game scripts run in: QuickJS compiled to WebAssembly. A script sees only the
 * globals defined in PRELUDE below; it has no file system, no network and no Node APIs, only
 * the host functions passed in. Every run gets a fresh runtime (nothing leaks between runs or
 * games) with a memory cap, a CPU deadline (infinite loops are interrupted) and a wall-clock
 * deadline (a script stuck awaiting is abandoned).
 */

export interface LogLine {
  level: 'info' | 'warn' | 'error';
  msg: string;
  ms: number; // since the run started
}

export interface ScriptRequest {
  method: string;
  path: string; // what follows /run, always starting with "/"
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string>;
  caller: { kind: string; id: string };
  gameId: string;
  scriptId: string;
}

export interface ScriptFailure {
  status: number;
  code: string;
  message: string;
}

export type RunResult =
  | { ok: true; status: number; data: unknown; logs: LogLine[]; ms: number }
  | { ok: false; error: ScriptFailure; logs: LogLine[]; ms: number };

/** name -> async implementation. Arguments and results cross the boundary as JSON. */
export type HostFunctions = Record<string, (...args: any[]) => Promise<unknown>>;

export interface RunOptions {
  timeoutMs: number;
  memoryMb: number;
}

export class HostError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const MAX_LOG_LINES = 100;
const MAX_LOG_CHARS = 2000;
/** Runs at once in this process. More get SCRIPT_BUSY rather than queueing behind slow ones. */
export const MAX_CONCURRENT_RUNS = 32;

let quickjs: Promise<QuickJSWASMModule> | null = null;
const loadQuickJS = () => (quickjs ??= getQuickJS());

let active = 0;
export const activeRuns = () => active;

/**
 * Everything a script can use. Written in plain JS that QuickJS runs before the script.
 * __host / __log are the only bridges out; they are deleted from globalThis once captured.
 */
const PRELUDE = String.raw`
'use strict';
(() => {
  const host = globalThis.__host, logOut = globalThis.__log;
  delete globalThis.__host; delete globalThis.__log;
  const routes = [];
  const fmt = (v) => typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch (e) { return String(v); } })();
  const call = (name, ...args) => host(name, JSON.stringify(args)).then((s) => JSON.parse(s), (s) => {
    let f; try { f = JSON.parse(s); } catch (e) { f = { status: 500, code: 'HOST_ERROR', message: String(s) }; }
    const err = new Error(f.message); err.status = f.status; err.code = f.code; throw err;
  });
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', '*'];

  globalThis.route = (method, path, handler) => {
    method = String(method).toUpperCase();
    if (!METHODS.includes(method)) throw new TypeError('route: method must be GET, POST, PUT, PATCH, DELETE or *');
    if (typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('route: path must start with "/"');
    if (typeof handler !== 'function') throw new TypeError('route: handler must be a function');
    routes.push({ method, path, parts: path.split('/').filter(Boolean), handler });
  };
  /** throw fail(400, 'BAD_CODE', 'That code does not exist') -> the caller gets that error. */
  globalThis.fail = (status, code, message) => {
    const e = new Error(message || code); e.__fail = { status: status | 0, code: String(code), message: String(message || code) }; return e;
  };
  globalThis.console = {
    log: (...a) => logOut('info', a.map(fmt).join(' ')),
    info: (...a) => logOut('info', a.map(fmt).join(' ')),
    warn: (...a) => logOut('warn', a.map(fmt).join(' ')),
    error: (...a) => logOut('error', a.map(fmt).join(' ')),
  };
  /** Key/value storage shared by every script of the game. ttl in seconds. */
  globalThis.kv = Object.freeze({
    get: (key) => call('kv.get', key),
    set: (key, value, opts) => call('kv.set', key, value === undefined ? null : value, opts && opts.ttl),
    delete: (key) => call('kv.delete', key),
    incr: (key, by) => call('kv.incr', key, by === undefined ? 1 : by),
    list: (prefix, limit) => call('kv.list', prefix || '', limit || 100),
  });
  /** The game's own API (stock, groups, images, rap...), as the caller who ran the script. */
  globalThis.api = Object.freeze({
    get: (path) => call('api', 'GET', path),
    post: (path, body) => call('api', 'POST', path, body),
    put: (path, body) => call('api', 'PUT', path, body),
    patch: (path, body) => call('api', 'PATCH', path, body),
    delete: (path) => call('api', 'DELETE', path),
  });
  /** Outbound https to public hosts. Returns { status, headers, body, json }. */
  globalThis.http = Object.freeze({ fetch: (url, init) => call('fetch', url, init || {}) });

  const match = (r, method, parts) => {
    if (r.method !== '*' && r.method !== method) return null;
    const params = {};
    for (let i = 0; i < r.parts.length; i++) {
      const p = r.parts[i];
      if (p === '*') { params['*'] = parts.slice(i).join('/'); return params; }
      if (i >= parts.length) return null;
      if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
      else if (p !== parts[i]) return null;
    }
    return r.parts.length === parts.length ? params : null;
  };

  globalThis.__routes = () => JSON.stringify(routes.map((r) => ({ method: r.method, path: r.path })));
  globalThis.__dispatch = async (reqJson) => {
    const req = JSON.parse(reqJson);
    const parts = req.path.split('/').filter(Boolean);
    for (const r of routes) {
      const params = match(r, req.method, parts);
      if (!params) continue;
      req.params = params;
      const out = await r.handler(req);
      return JSON.stringify(out === undefined ? null : out);
    }
    throw globalThis.fail(404, 'SCRIPT_ROUTE_NOT_FOUND', 'This script has no route for ' + req.method + ' ' + req.path + '.');
  };
})();
`;

/** Turn whatever the script threw into a failure the caller sees. */
function toFailure(dumped: any): ScriptFailure {
  if (dumped && typeof dumped === 'object') {
    if (dumped.__fail) {
      const f = dumped.__fail;
      const status = Number.isInteger(f.status) && f.status >= 400 && f.status <= 599 ? f.status : 400;
      return { status, code: /^[A-Z0-9_]{1,64}$/.test(f.code) ? f.code : 'SCRIPT_FAILED', message: String(f.message).slice(0, 500) };
    }
    const msg = String(dumped.message ?? 'Script error');
    if (dumped.name === 'InternalError' && msg === 'interrupted') return { status: 504, code: 'SCRIPT_TIMEOUT', message: 'The script ran out of CPU time.' };
    if (dumped.name === 'InternalError' && /out of memory|stack overflow/i.test(msg)) return { status: 507, code: 'SCRIPT_MEMORY', message: `The script ran out of memory (${msg}).` };
    // An error a host call raised and the script did not catch: keep its code and status.
    if (typeof dumped.code === 'string' && typeof dumped.status === 'number') return { status: dumped.status, code: dumped.code, message: msg.slice(0, 500) };
    const where = typeof dumped.stack === 'string' ? ` ${dumped.stack.trim().split('\n')[0]?.trim() ?? ''}` : '';
    return { status: 500, code: 'SCRIPT_ERROR', message: `${dumped.name ?? 'Error'}: ${msg}${where}`.slice(0, 500) };
  }
  return { status: 500, code: 'SCRIPT_ERROR', message: String(dumped).slice(0, 500) };
}

interface Sandbox {
  routes(): { method: string; path: string }[];
  dispatch(req: ScriptRequest): Promise<unknown>;
  logs: LogLine[];
  close(): void;
}

/**
 * Build a sandbox with the prelude and the script's top level evaluated. Host calls are
 * refused while the top level runs (a script must not do I/O just by being loaded).
 */
async function open(source: string, host: HostFunctions, opts: RunOptions, started: number): Promise<Sandbox> {
  const QJS = await loadQuickJS();
  const rt = QJS.newRuntime();
  rt.setMemoryLimit(opts.memoryMb * 1024 * 1024);
  rt.setMaxStackSize(1024 * 1024);
  rt.setInterruptHandler(shouldInterruptAfterDeadline(started + opts.timeoutMs));
  const vm = rt.newContext();
  const logs: LogLine[] = [];
  let pending = 0;
  let closed = false;
  let disposed = false;
  let loading = true;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    vm.dispose();
    rt.dispose();
  };

  const log = vm.newFunction('__log', (levelH, msgH) => {
    if (logs.length >= MAX_LOG_LINES) return;
    const level = vm.getString(levelH);
    const msg = vm.getString(msgH).slice(0, MAX_LOG_CHARS);
    logs.push({ level: level === 'warn' || level === 'error' ? level : 'info', msg, ms: Date.now() - started });
    if (logs.length === MAX_LOG_LINES) logs.push({ level: 'warn', msg: `(log limit of ${MAX_LOG_LINES} lines reached)`, ms: Date.now() - started });
  });
  vm.setProp(vm.global, '__log', log);
  log.dispose();

  const hostFn = vm.newFunction('__host', (nameH, argsH) => {
    const name = vm.getString(nameH);
    const args = JSON.parse(vm.getString(argsH)) as unknown[];
    const d = vm.newPromise();
    const impl = host[name];
    const work: Promise<unknown> = loading
      ? Promise.reject(new HostError(500, 'SCRIPT_LOADING', `${name} cannot be called while the script loads; call it inside a route handler.`))
      : impl
        ? impl(...args)
        : Promise.reject(new HostError(500, 'HOST_ERROR', `Unknown host function ${name}.`));
    pending++;
    work
      .then(
        (v) => {
          if (disposed) return;
          const h = vm.newString(JSON.stringify(v === undefined ? null : v));
          d.resolve(h);
          h.dispose();
        },
        (err: unknown) => {
          if (disposed) return;
          const f: ScriptFailure =
            err instanceof HostError ? { status: err.status, code: err.code, message: err.message } : { status: 500, code: 'HOST_ERROR', message: (err as Error)?.message ?? String(err) };
          const h = vm.newString(JSON.stringify(f));
          d.reject(h);
          h.dispose();
        },
      )
      .finally(() => {
        pending--;
        if (disposed) return;
        d.dispose();
        if (!closed) {
          const r = rt.executePendingJobs();
          if (r.error) r.error.dispose();
        } else if (pending === 0) {
          dispose();
        }
      });
    return d.handle;
  });
  vm.setProp(vm.global, '__host', hostFn);
  hostFn.dispose();

  const evalOrThrow = (code: string, file: string) => {
    const r = vm.evalCode(code, file);
    if (r.error) {
      const e = vm.dump(r.error);
      r.error.dispose();
      throw toFailure(e);
    }
    r.value.dispose();
  };

  try {
    evalOrThrow(PRELUDE, 'prelude.js');
    evalOrThrow(source, 'script.js');
  } catch (f) {
    dispose();
    throw f;
  }
  loading = false;

  return {
    logs,
    routes() {
      const fn = vm.getProp(vm.global, '__routes');
      const r = vm.callFunction(fn, vm.undefined);
      fn.dispose();
      if (r.error) {
        r.error.dispose();
        return [];
      }
      const out = JSON.parse(vm.getString(r.value));
      r.value.dispose();
      return out;
    },
    async dispatch(req) {
      const fn = vm.getProp(vm.global, '__dispatch');
      const arg = vm.newString(JSON.stringify(req));
      const r = vm.callFunction(fn, vm.undefined, arg);
      fn.dispose();
      arg.dispose();
      if (r.error) {
        const e = vm.dump(r.error);
        r.error.dispose();
        throw toFailure(e);
      }
      const promise: QuickJSHandle = r.value;
      const settled = vm.resolvePromise(promise);
      promise.dispose();
      const jobs = rt.executePendingJobs();
      if (jobs.error) jobs.error.dispose();

      const remaining = Math.max(1, started + opts.timeoutMs - Date.now());
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), remaining);
      });
      const outcome = await Promise.race([settled, timeout]);
      clearTimeout(timer);
      if (outcome === 'timeout') {
        // The script is still awaiting something: abandon it. Its result handle (when the host
        // calls finish) is released with the runtime.
        settled.then(
          (res) => {
            if (disposed) return;
            if (res.error) res.error.dispose();
            else res.value.dispose();
          },
          () => undefined,
        );
        throw { status: 504, code: 'SCRIPT_TIMEOUT', message: `The script did not finish within ${opts.timeoutMs} ms.` } satisfies ScriptFailure;
      }
      if (outcome.error) {
        const e = vm.dump(outcome.error);
        outcome.error.dispose();
        throw toFailure(e);
      }
      const json = vm.getString(outcome.value);
      outcome.value.dispose();
      return JSON.parse(json);
    },
    close() {
      closed = true;
      if (pending === 0) dispose();
    },
  };
}

/** Run one request through a script. Never throws: failures come back as { ok: false }. */
export async function runScript(source: string, req: ScriptRequest, host: HostFunctions, opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  if (active >= MAX_CONCURRENT_RUNS) {
    return { ok: false, error: { status: 503, code: 'SCRIPT_BUSY', message: 'Too many scripts are running. Retry shortly.' }, logs: [], ms: 0 };
  }
  active++;
  let box: Sandbox | null = null;
  try {
    box = await open(source, host, opts, started);
    const data = await box.dispatch(req);
    return { ok: true, status: 200, data, logs: box.logs, ms: Date.now() - started };
  } catch (f) {
    const failure = isFailure(f) ? f : { status: 500, code: 'SCRIPT_ERROR', message: (f as Error)?.message ?? String(f) };
    return { ok: false, error: failure, logs: box?.logs ?? [], ms: Date.now() - started };
  } finally {
    box?.close();
    active--;
  }
}

/** Load a script without running a route: syntax check plus the routes it registers. */
export async function analyzeScript(source: string, opts: RunOptions): Promise<{ ok: true; routes: { method: string; path: string }[] } | { ok: false; error: ScriptFailure }> {
  const started = Date.now();
  try {
    const box = await open(source, {}, { ...opts, timeoutMs: Math.min(opts.timeoutMs, 1000) }, started);
    const routes = box.routes();
    box.close();
    return { ok: true, routes };
  } catch (f) {
    return { ok: false, error: isFailure(f) ? f : { status: 400, code: 'SCRIPT_ERROR', message: String(f) } };
  }
}

const isFailure = (f: unknown): f is ScriptFailure =>
  !!f && typeof f === 'object' && typeof (f as ScriptFailure).code === 'string' && typeof (f as ScriptFailure).status === 'number';
