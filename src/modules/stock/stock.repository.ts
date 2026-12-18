import type { Pool } from 'pg';
import { Errors } from '../../core/errors/app-error';
import { paginate, withTx } from '../../core/db/tx';
import { fingerprint } from '../../core/idempotency/idempotency';
import { stockOperations } from '../../core/metrics';
import { StockErrors } from './stock.errors';
import type { StockCache } from './stock.cache';

export interface DecreaseResult {
  gameId: string;
  stockKey: string;
  requested: number;
  decremented: number;
  stock: number;
  clamped: boolean;
}

export interface AdjustResult {
  gameId: string;
  stockKey: string;
  delta: number;
  applied: number;
  stock: number;
  max: number;
  clamped: boolean; // hit the 0 floor
  capped: boolean; // hit the max ceiling
}

export interface GetResult {
  gameId: string;
  stockKey: string;
  stock: number;
  max: number;
  created: boolean;
}

export interface SetMaxResult {
  gameId: string;
  stockKey: string;
  max: number;
  stock: number;
  stockClamped: boolean;
}

export interface StockItem {
  stockKey: string;
  stock: number;
  max: number;
}

/**
 * The only layer that touches Postgres for stock. Postgres is the single source of truth:
 * every mutation is an atomic, row-locked read-modify-write in one SQL statement, so many
 * concurrent Roblox servers hitting the same stock key can never oversell. Idempotency is
 * enforced by the ledger UNIQUE(game_id, stock_key, event_id): a retried mutation replays
 * the stored result instead of applying twice.
 */
export class StockRepository {
  constructor(
    private readonly pg: Pool,
    private readonly cache: StockCache,
  ) {}

  /**
   * One mutation = ONE SQL statement (autocommit, no BEGIN/COMMIT round trips):
   *   prev   locks the stock row (FOR UPDATE) and reads its current value
   *   claim  inserts the ledger row with the computed result; ON CONFLICT on
   *          (game_id, stock_key, event_id) makes a retried Idempotency-Key a no-op
   *   upd    writes the new value only when the claim succeeded
   * Concurrent requests on the same key queue on the row lock and each re-reads the latest
   * value, so the stock can never go below 0 and a replay can never apply twice. The row
   * lock is held for a single statement, which is what lets one hot key take thousands of
   * purchases per second.
   */
  private async mutate(
    gameId: string,
    stockKey: string,
    eventId: string,
    op: 'decrease' | 'adjust' | 'set_max',
    requested: number,
    fp: string,
    actorId: string,
  ): Promise<{ found: boolean; replay: boolean; oldValue: number; newValue: number; applied: number; max: number }> {
    const next =
      op === 'decrease'
        ? 'GREATEST(0, prev.old_value - $3)'
        : op === 'adjust'
          ? 'LEAST(GREATEST(0, prev.old_value + $3), prev.max)'
          : 'LEAST(prev.old_value, $3)';
    const newMax = op === 'set_max' ? '$3' : 'prev.max';
    const r = await this.pg.query(
      `WITH prev AS (
         SELECT current_stock AS old_value, max_stock AS max FROM stock
         WHERE game_id = $1 AND stock_key = $2 FOR UPDATE
       ), calc AS (
         SELECT old_value, max, ${next}::bigint AS new_value, ${newMax}::bigint AS new_max FROM prev
       ), claim AS (
         INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, fingerprint, api_key_id)
         SELECT $4, $1, $2, $5, $3, calc.new_value - calc.old_value, calc.new_value, $6, $7 FROM calc
         ON CONFLICT (game_id, stock_key, event_id) DO NOTHING
         RETURNING applied, new_value
       ), upd AS (
         UPDATE stock s SET current_stock = calc.new_value, max_stock = calc.new_max, updated_at = now()
         FROM calc, claim
         WHERE s.game_id = $1 AND s.stock_key = $2
         RETURNING s.current_stock
       )
       SELECT calc.old_value, calc.new_value, calc.new_max, (SELECT count(*) FROM claim) AS claimed, (SELECT count(*) FROM upd) AS updated
       FROM calc`,
      [gameId, stockKey, requested, eventId, op, fp, actorId],
    );
    const row = r.rows[0];
    if (!row) return { found: false, replay: false, oldValue: 0, newValue: 0, applied: 0, max: 0 };
    if (Number(row.claimed) === 0) {
      // Replay: return what the first request stored; 422 if the payload differs.
      const prev = await this.pg.query(
        `SELECT l.applied, l.new_value, l.fingerprint, s.max_stock FROM stock_ledger l
         JOIN stock s ON s.game_id = l.game_id AND s.stock_key = l.stock_key
         WHERE l.game_id = $1 AND l.stock_key = $2 AND l.event_id = $3`,
        [gameId, stockKey, eventId],
      );
      const p = prev.rows[0];
      if (p.fingerprint && p.fingerprint !== fp) throw Errors.idempotencyKeyReused();
      return { found: true, replay: true, oldValue: Number(p.new_value) - Number(p.applied), newValue: Number(p.new_value), applied: Number(p.applied), max: Number(p.max_stock) };
    }
    const oldValue = Number(row.old_value);
    const newValue = Number(row.new_value);
    return { found: true, replay: false, oldValue, newValue, applied: newValue - oldValue, max: Number(row.new_max) };
  }

  // ---------------------------------------------------------------- decrease
  async decrease(gameId: string, stockKey: string, amount: number, eventId: string, actorId: string): Promise<DecreaseResult> {
    const fp = fingerprint(gameId, stockKey, 'decrease', { amount });
    const m = await this.mutate(gameId, stockKey, eventId, 'decrease', amount, fp, actorId);
    if (!m.found) throw StockErrors.keyNotFound(gameId, stockKey);
    const decremented = -m.applied;
    stockOperations.labels('decrease', m.replay ? 'replayed' : decremented < amount ? 'clamped' : 'ok').inc();
    if (!m.replay) await this.cache.invalidate(gameId, stockKey);
    return { gameId, stockKey, requested: amount, decremented, stock: m.newValue, clamped: decremented < amount };
  }

  // ---------------------------------------------------------------- adjust
  async adjust(gameId: string, stockKey: string, delta: number, eventId: string, actorId: string): Promise<AdjustResult> {
    const fp = fingerprint(gameId, stockKey, 'adjust', { delta });
    const m = await this.mutate(gameId, stockKey, eventId, 'adjust', delta, fp, actorId);
    if (!m.found) throw StockErrors.keyNotFound(gameId, stockKey);
    const clamped = delta < 0 && m.applied !== delta;
    const capped = delta > 0 && m.applied !== delta;
    stockOperations.labels('adjust', m.replay ? 'replayed' : clamped ? 'clamped' : capped ? 'capped' : 'ok').inc();
    if (!m.replay) await this.cache.invalidate(gameId, stockKey);
    return { gameId, stockKey, delta, applied: m.applied, stock: m.newValue, max: m.max, clamped, capped };
  }

  // ---------------------------------------------------------------- get (get-or-create)
  async get(
    gameId: string,
    stockKey: string,
    expectedStock: number | undefined,
    actorId: string,
    maxKeys: number,
  ): Promise<GetResult> {
    const cached = await this.cache.get(gameId, stockKey);
    if (cached) {
      stockOperations.labels('get', 'ok').inc();
      return { gameId, stockKey, stock: cached.stock, max: cached.max, created: false };
    }

    // Fast path: the key exists (the common case, even for get-or-create).
    const ex = await this.pg.query(`SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2`, [gameId, stockKey]);
    if (ex.rowCount) {
      const v = { stock: Number(ex.rows[0].current_stock), max: Number(ex.rows[0].max_stock) };
      await this.cache.set(gameId, stockKey, v);
      stockOperations.labels('get', 'ok').inc();
      return { gameId, stockKey, ...v, created: false };
    }
    if (expectedStock === undefined) throw StockErrors.keyNotFound(gameId, stockKey);

    const result = await withTx(this.pg, async (c) => {
      // Serialize key creation per game so the quota check is exact.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('stock-create:' || $1))`, [gameId]);
      const ins = await c.query(
        `INSERT INTO stock (game_id, stock_key, current_stock, max_stock, created_by)
         VALUES ($1, $2, $3, $3, $4)
         ON CONFLICT (game_id, stock_key) DO NOTHING
         RETURNING current_stock, max_stock`,
        [gameId, stockKey, expectedStock, actorId],
      );
      if (ins.rowCount) {
        const count = await c.query(`SELECT COUNT(*) AS n FROM stock WHERE game_id=$1`, [gameId]);
        if (Number(count.rows[0].n) > maxKeys) throw Errors.quotaExceeded(gameId, maxKeys);
        await c.query(
          `INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, api_key_id)
           VALUES ($1, $2, $3, 'create', $4, $4, $4, $5) ON CONFLICT DO NOTHING`,
          [`create:${gameId}:${stockKey}`, gameId, stockKey, expectedStock, actorId],
        );
        stockOperations.labels('get', 'created').inc();
        return { gameId, stockKey, stock: expectedStock, max: expectedStock, created: true };
      }
      const cur = await c.query(`SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2`, [gameId, stockKey]);
      stockOperations.labels('get', 'ok').inc();
      return { gameId, stockKey, stock: Number(cur.rows[0].current_stock), max: Number(cur.rows[0].max_stock), created: false };
    });
    await this.cache.set(gameId, stockKey, { stock: result.stock, max: result.max });
    return result;
  }

  // ---------------------------------------------------------------- set-max
  async setMax(gameId: string, stockKey: string, targetMax: number, eventId: string, actorId: string): Promise<SetMaxResult> {
    const fp = fingerprint(gameId, stockKey, 'set-max', { targetStockMax: targetMax });
    const m = await this.mutate(gameId, stockKey, eventId, 'set_max', targetMax, fp, actorId);
    if (!m.found) throw StockErrors.keyNotFound(gameId, stockKey);
    stockOperations.labels('set_max', m.replay ? 'replayed' : 'ok').inc();
    if (!m.replay) await this.cache.invalidate(gameId, stockKey);
    return { gameId, stockKey, max: targetMax, stock: m.newValue, stockClamped: m.applied < 0 };
  }

  // ---------------------------------------------------------------- pure read
  async read(gameId: string, stockKey: string): Promise<{ gameId: string; stockKey: string; stock: number; max: number }> {
    const cached = await this.cache.get(gameId, stockKey);
    if (cached) return { gameId, stockKey, ...cached };
    const r = await this.pg.query(`SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2`, [gameId, stockKey]);
    if (r.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
    const v = { stock: Number(r.rows[0].current_stock), max: Number(r.rows[0].max_stock) };
    await this.cache.set(gameId, stockKey, v);
    return { gameId, stockKey, ...v };
  }

  /** Batch read: many keys in one query. `items` = found keys; `missing` = unknown keys. */
  async batchRead(gameId: string, stockKeys: string[]): Promise<{ items: StockItem[]; missing: string[] }> {
    const r = await this.pg.query(
      `SELECT stock_key, current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key = ANY($2)`,
      [gameId, stockKeys],
    );
    const found = new Map<string, StockItem>(
      r.rows.map((row) => [row.stock_key, { stockKey: row.stock_key, stock: Number(row.current_stock), max: Number(row.max_stock) }]),
    );
    const unique = [...new Set(stockKeys)];
    return { items: unique.flatMap((k) => found.get(k) ?? []), missing: unique.filter((k) => !found.has(k)) };
  }

  /** Every stock key of a game, paginated. */
  async list(gameId: string, limit: number, offset: number): Promise<{ items: StockItem[]; total: number }> {
    const { rows, total } = await paginate(
      this.pg,
      `SELECT stock_key, current_stock, max_stock, COUNT(*) OVER() AS total
       FROM stock WHERE game_id=$1 ORDER BY stock_key LIMIT $2 OFFSET $3`,
      `SELECT COUNT(*) FROM stock WHERE game_id=$1`,
      [gameId],
      limit,
      offset,
    );
    return {
      items: rows.map((row) => ({ stockKey: row.stock_key as string, stock: Number(row.current_stock), max: Number(row.max_stock) })),
      total,
    };
  }
}
