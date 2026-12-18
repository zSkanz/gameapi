import type { Pool, PoolClient } from 'pg';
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

  /** Claim the idempotency slot. true = first time (apply); false = replay. */
  private async claim(
    c: PoolClient,
    gameId: string,
    stockKey: string,
    eventId: string,
    op: string,
    requested: number,
    fp: string,
    actorId: string,
  ): Promise<boolean> {
    const res = await c.query(
      `INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, fingerprint, api_key_id)
       VALUES ($1, $2, $3, $4, $5, 0, 0, $6, $7)
       ON CONFLICT (game_id, stock_key, event_id) DO NOTHING
       RETURNING id`,
      [eventId, gameId, stockKey, op, requested, fp, actorId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** Stored result of a prior mutation; 422 if the same key was reused with another payload. */
  private async replay(c: PoolClient, gameId: string, stockKey: string, eventId: string, fp: string) {
    const r = await c.query(
      `SELECT applied, new_value, fingerprint FROM stock_ledger WHERE game_id=$1 AND stock_key=$2 AND event_id=$3`,
      [gameId, stockKey, eventId],
    );
    const row = r.rows[0];
    if (row.fingerprint && fp && row.fingerprint !== fp) throw Errors.idempotencyKeyReused();
    return { applied: Number(row.applied), newValue: Number(row.new_value) };
  }

  private async fill(c: PoolClient, gameId: string, stockKey: string, eventId: string, applied: number, newValue: number) {
    await c.query(`UPDATE stock_ledger SET applied=$4, new_value=$5 WHERE game_id=$1 AND stock_key=$2 AND event_id=$3`, [
      gameId,
      stockKey,
      eventId,
      applied,
      newValue,
    ]);
  }

  // ---------------------------------------------------------------- decrease
  async decrease(gameId: string, stockKey: string, amount: number, eventId: string, actorId: string): Promise<DecreaseResult> {
    const fp = fingerprint(gameId, stockKey, 'decrease', { amount });
    const result = await withTx(this.pg, async (c) => {
      if (!(await this.claim(c, gameId, stockKey, eventId, 'decrease', amount, fp, actorId))) {
        const p = await this.replay(c, gameId, stockKey, eventId, fp);
        const decremented = -p.applied;
        stockOperations.labels('decrease', 'replayed').inc();
        return { gameId, stockKey, requested: amount, decremented, stock: p.newValue, clamped: decremented < amount };
      }
      const upd = await c.query(
        `WITH prev AS (
           SELECT current_stock AS old_value FROM stock WHERE game_id=$1 AND stock_key=$2 FOR UPDATE
         )
         UPDATE stock s SET current_stock = GREATEST(0, prev.old_value - $3), updated_at = now()
         FROM prev WHERE s.game_id=$1 AND s.stock_key=$2
         RETURNING prev.old_value AS old_value, s.current_stock AS new_value`,
        [gameId, stockKey, amount],
      );
      if (upd.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
      const oldValue = Number(upd.rows[0].old_value);
      const newValue = Number(upd.rows[0].new_value);
      const decremented = oldValue - newValue;
      await this.fill(c, gameId, stockKey, eventId, -decremented, newValue);
      stockOperations.labels('decrease', decremented < amount ? 'clamped' : 'ok').inc();
      return { gameId, stockKey, requested: amount, decremented, stock: newValue, clamped: decremented < amount };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
  }

  // ---------------------------------------------------------------- adjust
  async adjust(gameId: string, stockKey: string, delta: number, eventId: string, actorId: string): Promise<AdjustResult> {
    const fp = fingerprint(gameId, stockKey, 'adjust', { delta });
    const result = await withTx(this.pg, async (c) => {
      if (!(await this.claim(c, gameId, stockKey, eventId, 'adjust', delta, fp, actorId))) {
        const p = await this.replay(c, gameId, stockKey, eventId, fp);
        const cur = await c.query(`SELECT max_stock FROM stock WHERE game_id=$1 AND stock_key=$2`, [gameId, stockKey]);
        const max = Number(cur.rows[0]?.max_stock ?? 0);
        stockOperations.labels('adjust', 'replayed').inc();
        return { gameId, stockKey, delta, applied: p.applied, stock: p.newValue, max, clamped: p.applied !== delta && delta < 0, capped: p.applied !== delta && delta > 0 };
      }
      const upd = await c.query(
        `WITH prev AS (
           SELECT current_stock AS old_value, max_stock AS max FROM stock WHERE game_id=$1 AND stock_key=$2 FOR UPDATE
         )
         UPDATE stock s SET current_stock = LEAST(GREATEST(0, prev.old_value + $3), prev.max), updated_at = now()
         FROM prev WHERE s.game_id=$1 AND s.stock_key=$2
         RETURNING prev.old_value AS old_value, s.current_stock AS new_value, prev.max AS max`,
        [gameId, stockKey, delta],
      );
      if (upd.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
      const oldValue = Number(upd.rows[0].old_value);
      const newValue = Number(upd.rows[0].new_value);
      const max = Number(upd.rows[0].max);
      const applied = newValue - oldValue;
      await this.fill(c, gameId, stockKey, eventId, applied, newValue);
      const clamped = newValue === 0 && oldValue + delta < 0;
      const capped = newValue === max && oldValue + delta > max;
      stockOperations.labels('adjust', clamped ? 'clamped' : capped ? 'capped' : 'ok').inc();
      return { gameId, stockKey, delta, applied, stock: newValue, max, clamped, capped };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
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
    const result = await withTx(this.pg, async (c) => {
      if (!(await this.claim(c, gameId, stockKey, eventId, 'set_max', targetMax, fp, actorId))) {
        const p = await this.replay(c, gameId, stockKey, eventId, fp);
        stockOperations.labels('set_max', 'replayed').inc();
        return { gameId, stockKey, max: targetMax, stock: p.newValue, stockClamped: p.applied < 0 };
      }
      const upd = await c.query(
        `WITH prev AS (
           SELECT current_stock AS old_value FROM stock WHERE game_id=$1 AND stock_key=$2 FOR UPDATE
         )
         UPDATE stock s SET max_stock = $3, current_stock = LEAST(prev.old_value, $3), updated_at = now()
         FROM prev WHERE s.game_id=$1 AND s.stock_key=$2
         RETURNING prev.old_value AS old_value, s.current_stock AS new_value`,
        [gameId, stockKey, targetMax],
      );
      if (upd.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
      const oldStock = Number(upd.rows[0].old_value);
      const stock = Number(upd.rows[0].new_value);
      await this.fill(c, gameId, stockKey, eventId, stock - oldStock, stock);
      stockOperations.labels('set_max', 'ok').inc();
      return { gameId, stockKey, max: targetMax, stock, stockClamped: oldStock > targetMax };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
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
