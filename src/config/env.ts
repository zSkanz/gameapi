import { readFileSync } from 'node:fs';
import { z } from 'zod';
import * as dotenv from 'dotenv';

dotenv.config();

/**
 * Resolve a secret: if `${name}_FILE` is set, read the file (docker secret); otherwise
 * fall back to the plain `${name}` env var. File wins so production never puts the
 * secret in the environment table.
 */
function readSecret(name: string): string | undefined {
  const fileVar = process.env[`${name}_FILE`];
  if (fileVar) {
    try {
      return readFileSync(fileVar, 'utf8').trim();
    } catch (err) {
      throw new Error(`Failed to read ${name}_FILE at ${fileVar}: ${(err as Error).message}`);
    }
  }
  const v = process.env[name];
  return v === '' ? undefined : v;
}

const LOCAL_PROXIES = 'loopback,uniquelocal';

/**
 * TRUST_PROXY -> fastify's trustProxy: WHICH peer addresses may set X-Forwarded-For. Never a hop
 * count or `true` (fastify >= 5.12.1 ignores numeric trustProxy, GHSA-3m5p-2c4r-xxw2). The old
 * spellings (true, 1, any count) map to the addresses Caddy connects from. 0/false = trust nobody.
 */
export function trustProxyFrom(raw: string): string | false {
  const v = raw.trim();
  if (v === '' || v === '0' || v === 'false' || v === 'no') return false;
  if (v === 'true' || v === 'yes' || /^\d+$/.test(v)) return LOCAL_PROXIES;
  return v;
}

const boolish = z
  .string()
  .transform((v) => v === 'true' || v === '1' || v === 'yes')
  .pipe(z.boolean());

/** Root API keys must be long enough to be unguessable when running in production. */
export const MIN_ROOT_KEY_LENGTH = 32;

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Log one line per request. Turn off under very high traffic (errors are still logged). */
  LOG_REQUESTS: boolish.default(true),
  TRUST_PROXY: z.string().default('1').transform(trustProxyFrom),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(16_384),
  METRICS_ENABLED: boolish.default(true),

  REDIS_URL: z.string().url().default('redis://localhost:6379/0'),
  REDIS_KEY_PREFIX: z.string().default('gapi:v1:'),

  DATABASE_URL: z.string().default('postgres://gameapi:gameapi@localhost:5432/gameapi'),
  PG_POOL_MAX: z.coerce.number().int().positive().default(10),

  AUTO_PROVISION_GAMES: boolish.default(true),
  READ_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(3), // 0 disables the read cache
  CLUSTER_WORKERS: z.coerce.number().int().min(1).default(1), // >1 forks N workers per process

  RATE_LIMIT_KEY_PER_MIN: z.coerce.number().int().positive().default(6_000),
  RATE_LIMIT_GAME_PER_MIN: z.coerce.number().int().positive().default(12_000),
  /** Failed authentications per client IP per minute before answering 429. */
  RATE_LIMIT_AUTH_FAIL_PER_MIN: z.coerce.number().int().positive().default(30),
  /** Login attempts per IP and per e-mail per minute. */
  RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().positive().default(10),

  /** How long a user session token lives. */
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24 * 7),
  /** In-process cache of resolved credentials (seconds). Revocations take effect within this window. 0 disables. */
  AUTH_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(30),
  /** In-process cache of game/project status (seconds). 0 disables. */
  GAME_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(5),

  /** Days of raw funnel events to keep (0 = forever). */
  FUNNEL_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),

  // ---- admin panel ----
  /** Public origin of the panel (scheme://host[:port]); mutations must come from it. Required in production. */
  PANEL_ORIGIN: z
    .string()
    .url()
    .transform((v) => new URL(v).origin)
    .optional(),
  PANEL_SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(480),
  PANEL_SESSION_ABSOLUTE_HOURS: z.coerce.number().int().positive().default(168),
  PANEL_LOGIN_MAX_PER_IP: z.coerce.number().int().positive().default(20),
  /** Above per-IP on purpose: one host must hit its own bucket before it can lock an account. */
  PANEL_LOGIN_MAX_PER_USER: z.coerce.number().int().positive().default(50),
  PANEL_LOGIN_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production') {
    if (!env.PANEL_ORIGIN) {
      ctx.addIssue({ code: 'custom', path: ['PANEL_ORIGIN'], message: 'is required in production' });
    } else if (!env.PANEL_ORIGIN.startsWith('https://')) {
      ctx.addIssue({ code: 'custom', path: ['PANEL_ORIGIN'], message: 'must be https in production (the session cookie is Secure)' });
    }
  }
});

export interface AppConfig {
  env: z.infer<typeof EnvSchema>;
  /** Root (global, full-access) keys from API_KEYS_FILE or API_KEYS. May be empty when users/DB keys are used. */
  apiKeys: string[];
  redisPassword: string | undefined;
  pgPassword: string | undefined;
}

let cached: AppConfig | undefined;

/** Parse + validate configuration once, fail-fast at boot on any problem. */
export function loadConfig(): AppConfig {
  if (cached) return cached;

  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }

  const apiKeys = (readSecret('API_KEYS') ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0);

  if (parsed.data.NODE_ENV === 'production') {
    const weak = apiKeys.filter((k) => k.length < MIN_ROOT_KEY_LENGTH || /change_me/i.test(k));
    if (weak.length > 0) {
      throw new Error(
        `API_KEYS contains ${weak.length} weak key(s): root keys must be at least ${MIN_ROOT_KEY_LENGTH} characters and not the example value.`,
      );
    }
  }

  cached = {
    env: parsed.data,
    apiKeys,
    redisPassword: readSecret('REDIS_PASSWORD'),
    pgPassword: readSecret('PGPASSWORD'),
  };
  return cached;
}

/** Test helper: forget the cached config so a new environment can be loaded. */
export function resetConfigCache(): void {
  cached = undefined;
}
