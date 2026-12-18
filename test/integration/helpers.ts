import type { FastifyInstance, InjectOptions } from 'fastify';
import { Pool } from 'pg';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { runMigrations } from '../../src/core/db/migrate';

/** Integration tests run only when TEST_DATABASE_URL (and optionally TEST_REDIS_URL) is set. */
export const DB_URL = process.env.TEST_DATABASE_URL;
export const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';
export const ROOT_KEY = 'root_test_key_0123456789abcdefghijklmnop';

export function testConfig(overrides: Partial<AppConfig['env']> = {}): AppConfig {
  return {
    env: {
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: 0,
      LOG_LEVEL: 'silent',
      LOG_REQUESTS: false,
      TRUST_PROXY: false,
      SHUTDOWN_TIMEOUT_MS: 1000,
      BODY_LIMIT_BYTES: 16_384,
      METRICS_ENABLED: true,
      REDIS_URL,
      REDIS_KEY_PREFIX: `gapi:test:${process.pid}:`,
      DATABASE_URL: DB_URL ?? '',
      PG_POOL_MAX: 20,
      AUTO_PROVISION_GAMES: true,
      READ_CACHE_TTL_SECONDS: 30,
      CLUSTER_WORKERS: 1,
      RATE_LIMIT_KEY_PER_MIN: 1_000_000,
      RATE_LIMIT_GAME_PER_MIN: 1_000_000,
      RATE_LIMIT_AUTH_FAIL_PER_MIN: 1_000_000,
      RATE_LIMIT_LOGIN_PER_MIN: 1_000_000,
      SESSION_TTL_HOURS: 1,
      AUTH_CACHE_TTL_SECONDS: 0,
      GAME_CACHE_TTL_SECONDS: 0,
      FUNNEL_RETENTION_DAYS: 0,
      PANEL_ORIGIN: undefined,
      PANEL_SESSION_IDLE_MINUTES: 60,
      PANEL_SESSION_ABSOLUTE_HOURS: 24,
      PANEL_LOGIN_MAX_PER_IP: 1_000,
      PANEL_LOGIN_MAX_PER_USER: 1_000,
      PANEL_LOGIN_WINDOW_SECONDS: 900,
      ...overrides,
    },
    apiKeys: [ROOT_KEY],
    redisPassword: undefined,
    pgPassword: undefined,
  };
}

/** Fresh schema + migrated database + app. */
export async function setup(overrides: Partial<AppConfig['env']> = {}): Promise<FastifyInstance> {
  const pool = new Pool({ connectionString: DB_URL });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.end();
  const app = await buildApp(testConfig(overrides));
  await app.ready();
  if (app.redis.status !== 'ready') await new Promise((resolve) => app.redis.once('ready', resolve));
  await app.redis.flushdb();
  return app;
}

export interface Res<T = any> {
  status: number;
  body: { ok: boolean; data: T; error: { code: string; message: string; details?: any } };
  headers: Record<string, unknown>;
}

/** Small request helper: call(app, 'POST', url, { token, body, idem }). */
export async function call<T = any>(
  app: FastifyInstance,
  method: InjectOptions['method'],
  url: string,
  opts: { token?: string; body?: unknown; idem?: string; headers?: Record<string, string> } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.idem) headers['idempotency-key'] = opts.idem;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const r = await app.inject({ method, url, headers, payload: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  let body: Res['body'];
  try {
    body = JSON.parse(r.body);
  } catch {
    body = r.body as never;
  }
  return { status: r.statusCode, body, headers: r.headers as Record<string, unknown> };
}

let counter = 0;
export const idem = (): string => `test-${Date.now()}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
