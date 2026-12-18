import type { Pool } from 'pg';
import { AppError } from '../../core/errors/app-error';

export interface ScriptSummary {
  scriptId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  timeoutMs: number;
  memoryMb: number;
  routes: { method: string; path: string }[];
  version: number;
  runs: number;
  errors: number;
  avgMs: number | null;
  lastRunAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Script extends ScriptSummary {
  source: string;
}

type Row = Record<string, any>;
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

const SUMMARY_COLS = `script_id, name, description, enabled, timeout_ms, memory_mb, routes, version, runs, errors, total_ms,
  last_run_at, last_error, last_error_at, updated_by, created_at, updated_at`;

const toSummary = (r: Row): ScriptSummary => ({
  scriptId: r.script_id,
  name: r.name,
  description: r.description,
  enabled: r.enabled,
  timeoutMs: r.timeout_ms,
  memoryMb: r.memory_mb,
  routes: r.routes,
  version: r.version,
  runs: Number(r.runs),
  errors: Number(r.errors),
  avgMs: Number(r.runs) > 0 ? Math.round(Number(r.total_ms) / Number(r.runs)) : null,
  lastRunAt: iso(r.last_run_at),
  lastError: r.last_error,
  lastErrorAt: iso(r.last_error_at),
  updatedBy: r.updated_by,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
});

export const scriptNotFound = (scriptId: string) => new AppError('SCRIPT_NOT_FOUND', 404, 'No script with that id.', { details: { scriptId } });

/** What a run needs, cached for a few seconds so a busy endpoint does not read the source every call. */
export interface RunnableScript {
  source: string;
  enabled: boolean;
  timeoutMs: number;
  memoryMb: number;
  version: number;
}

const RUNNABLE_CACHE_MS = 3000;

export class ScriptsRepository {
  private readonly runnable = new Map<string, { at: number; script: RunnableScript | null }>();

  constructor(private readonly pg: Pool) {}

  async list(gameId: string): Promise<ScriptSummary[]> {
    const r = await this.pg.query(`SELECT ${SUMMARY_COLS} FROM game_script WHERE game_id = $1 ORDER BY script_id`, [gameId]);
    return r.rows.map(toSummary);
  }

  async get(gameId: string, scriptId: string): Promise<Script> {
    const r = await this.pg.query(`SELECT ${SUMMARY_COLS}, source FROM game_script WHERE game_id = $1 AND script_id = $2`, [gameId, scriptId]);
    if (!r.rows[0]) throw scriptNotFound(scriptId);
    return { ...toSummary(r.rows[0]), source: r.rows[0].source };
  }

  async getRunnable(gameId: string, scriptId: string): Promise<RunnableScript | null> {
    const key = `${gameId}\u0000${scriptId}`;
    const hit = this.runnable.get(key);
    if (hit && Date.now() - hit.at < RUNNABLE_CACHE_MS) return hit.script;
    const r = await this.pg.query(
      `SELECT source, enabled, timeout_ms, memory_mb, version FROM game_script WHERE game_id = $1 AND script_id = $2`,
      [gameId, scriptId],
    );
    const row = r.rows[0];
    const script = row ? { source: row.source, enabled: row.enabled, timeoutMs: row.timeout_ms, memoryMb: row.memory_mb, version: row.version } : null;
    if (this.runnable.size > 1000) this.runnable.clear();
    this.runnable.set(key, { at: Date.now(), script });
    return script;
  }

  private forget(gameId: string, scriptId: string) {
    this.runnable.delete(`${gameId}\u0000${scriptId}`);
  }

  async put(
    gameId: string,
    scriptId: string,
    b: { name: string; description?: string | null; source: string; enabled?: boolean; timeoutMs?: number; memoryMb?: number; expectedVersion?: number },
    routes: { method: string; path: string }[],
    actor: string,
  ): Promise<{ script: Script; created: boolean }> {
    const r = await this.pg.query(
      `INSERT INTO game_script (game_id, script_id, name, description, source, enabled, timeout_ms, memory_mb, routes, updated_by)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, true), COALESCE($7, 3000), COALESCE($8, 32), $9, $10)
       ON CONFLICT (game_id, script_id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         source = EXCLUDED.source,
         enabled = COALESCE($6, game_script.enabled),
         timeout_ms = COALESCE($7, game_script.timeout_ms),
         memory_mb = COALESCE($8, game_script.memory_mb),
         routes = EXCLUDED.routes,
         updated_by = EXCLUDED.updated_by,
         version = game_script.version + 1,
         updated_at = now()
       WHERE $11::int IS NULL OR game_script.version = $11::int
       RETURNING ${SUMMARY_COLS}, source, (xmax = 0) AS created`,
      [gameId, scriptId, b.name, b.description ?? null, b.source, b.enabled ?? null, b.timeoutMs ?? null, b.memoryMb ?? null, JSON.stringify(routes), actor, b.expectedVersion ?? null],
    );
    this.forget(gameId, scriptId);
    if (!r.rows[0]) {
      throw new AppError('SCRIPT_VERSION_CONFLICT', 409, 'Someone saved this script after you opened it. Reload it and apply your change again.', {
        details: { scriptId, expectedVersion: b.expectedVersion },
      });
    }
    return { script: { ...toSummary(r.rows[0]), source: r.rows[0].source }, created: r.rows[0].created };
  }

  async patch(gameId: string, scriptId: string, b: { enabled?: boolean; name?: string; timeoutMs?: number; memoryMb?: number }, actor: string): Promise<ScriptSummary> {
    const r = await this.pg.query(
      `UPDATE game_script SET enabled = COALESCE($3, enabled), name = COALESCE($4, name), timeout_ms = COALESCE($5, timeout_ms),
         memory_mb = COALESCE($6, memory_mb), updated_by = $7, updated_at = now()
        WHERE game_id = $1 AND script_id = $2 RETURNING ${SUMMARY_COLS}`,
      [gameId, scriptId, b.enabled ?? null, b.name ?? null, b.timeoutMs ?? null, b.memoryMb ?? null, actor],
    );
    this.forget(gameId, scriptId);
    if (!r.rows[0]) throw scriptNotFound(scriptId);
    return toSummary(r.rows[0]);
  }

  async remove(gameId: string, scriptId: string): Promise<void> {
    const r = await this.pg.query(`DELETE FROM game_script WHERE game_id = $1 AND script_id = $2`, [gameId, scriptId]);
    this.forget(gameId, scriptId);
    if (r.rowCount === 0) throw scriptNotFound(scriptId);
  }

  /** Fire-and-forget: run stats must never slow down or fail the run itself. */
  recordRun(gameId: string, scriptId: string, ms: number, error: string | null): void {
    this.pg
      .query(
        `UPDATE game_script SET runs = runs + 1, total_ms = total_ms + $3, last_run_at = now(),
           errors = errors + CASE WHEN $4::text IS NULL THEN 0 ELSE 1 END,
           last_error = COALESCE($4, last_error), last_error_at = CASE WHEN $4::text IS NULL THEN last_error_at ELSE now() END
          WHERE game_id = $1 AND script_id = $2`,
        [gameId, scriptId, ms, error],
      )
      .catch(() => undefined);
  }

  // ---- key/value storage ----

  async kvGet(gameId: string, key: string): Promise<unknown> {
    const r = await this.pg.query(
      `SELECT value FROM game_script_kv WHERE game_id = $1 AND key = $2 AND (expires_at IS NULL OR expires_at > now())`,
      [gameId, key],
    );
    return r.rows[0] ? r.rows[0].value : null;
  }

  async kvSet(gameId: string, key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    await this.pg.query(
      `INSERT INTO game_script_kv (game_id, key, value, expires_at) VALUES ($1, $2, $3::jsonb, CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(secs => $4::int) END)
       ON CONFLICT (game_id, key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at, updated_at = now()`,
      [gameId, key, JSON.stringify(value), ttlSeconds ?? null],
    );
  }

  async kvDelete(gameId: string, key: string): Promise<boolean> {
    const r = await this.pg.query(`DELETE FROM game_script_kv WHERE game_id = $1 AND key = $2`, [gameId, key]);
    return (r.rowCount ?? 0) > 0;
  }

  /** Atomic counter. A missing, expired or non-number value starts from 0. */
  async kvIncr(gameId: string, key: string, by: number): Promise<number> {
    const r = await this.pg.query(
      `INSERT INTO game_script_kv (game_id, key, value) VALUES ($1, $2, to_jsonb($3::numeric))
       ON CONFLICT (game_id, key) DO UPDATE SET
         value = to_jsonb(CASE WHEN jsonb_typeof(game_script_kv.value) = 'number'
                                AND (game_script_kv.expires_at IS NULL OR game_script_kv.expires_at > now())
                               THEN (game_script_kv.value #>> '{}')::numeric ELSE 0 END + $3::numeric),
         expires_at = CASE WHEN game_script_kv.expires_at IS NOT NULL AND game_script_kv.expires_at <= now() THEN NULL ELSE game_script_kv.expires_at END,
         updated_at = now()
       RETURNING value`,
      [gameId, key, by],
    );
    return Number(r.rows[0].value);
  }

  async kvList(gameId: string, prefix: string, limit: number): Promise<{ key: string; value: unknown; expiresAt: string | null; updatedAt: string }[]> {
    const r = await this.pg.query(
      `SELECT key, value, expires_at, updated_at FROM game_script_kv
        WHERE game_id = $1 AND key LIKE $2 AND (expires_at IS NULL OR expires_at > now())
        ORDER BY key LIMIT $3`,
      [gameId, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, limit],
    );
    return r.rows.map((x) => ({ key: x.key, value: x.value, expiresAt: iso(x.expires_at), updatedAt: iso(x.updated_at)! }));
  }

  /** Housekeeping: expired keys are invisible already; this frees their rows. */
  async kvPurgeExpired(): Promise<number> {
    const r = await this.pg.query(`DELETE FROM game_script_kv WHERE expires_at IS NOT NULL AND expires_at < now() - interval '1 hour'`);
    return r.rowCount ?? 0;
  }
}
