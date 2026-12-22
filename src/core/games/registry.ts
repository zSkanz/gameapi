import type { Pool } from 'pg';
import type { Queryable } from '../db/tx';

export interface GameInfo {
  gameId: string;
  projectId: string;
  name: string;
  status: 'active' | 'disabled';
  projectStatus: 'active' | 'disabled';
  maxKeys: number;
  /** Soft-deleted from the panel: invisible to game traffic until restored. */
  deleted: boolean;
  /** Features turned off in the panel, with the reason given (see core/games/features.ts). */
  disabledFeatures: Record<string, string | null>;
}

/**
 * Game -> project lookup used on every game-scoped request (authorization needs the project).
 * Cached in-process for GAME_CACHE_TTL_SECONDS, so a burst of requests to one game costs one
 * query per replica per TTL. Status changes reach other replicas within the TTL.
 */
export class GameRegistry {
  private readonly cache = new Map<string, { info: GameInfo | null; expires: number }>();

  constructor(
    private readonly pg: Pool,
    private readonly ttlMs: number,
  ) {}

  invalidate(gameId?: string): void {
    if (gameId) this.cache.delete(gameId);
    else this.cache.clear();
  }

  async get(gameId: string): Promise<GameInfo | null> {
    const now = Date.now();
    const hit = this.cache.get(gameId);
    if (hit && hit.expires > now) return hit.info;
    const info = await GameRegistry.load(this.pg, gameId);
    if (this.ttlMs > 0) {
      if (this.cache.size > 100_000) this.cache.clear();
      // Missing games are cached briefly too (bounded), so random ids can't hammer Postgres.
      this.cache.set(gameId, { info, expires: now + (info ? this.ttlMs : Math.min(this.ttlMs, 2_000)) });
    }
    return info;
  }

  static async load(db: Queryable, gameId: string): Promise<GameInfo | null> {
    const r = await db.query(
      `SELECT g.game_id, g.project_id, g.name, g.status, g.max_keys, g.deleted_at, p.status AS project_status,
         (SELECT jsonb_object_agg(s.feature, s.reason) FROM game_feature_switch s WHERE s.game_id = g.game_id) AS disabled_features
       FROM game g JOIN project p ON p.project_id = g.project_id
       WHERE g.game_id = $1`,
      [gameId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      gameId: row.game_id,
      projectId: row.project_id,
      name: row.name,
      status: row.status,
      projectStatus: row.project_status,
      maxKeys: Number(row.max_keys),
      deleted: row.deleted_at !== null,
      disabledFeatures: row.disabled_features ?? {},
    };
  }
}
