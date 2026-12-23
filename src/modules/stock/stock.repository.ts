import type { Pool, PoolClient } from 'pg';
import { orderBy, type SortColumns, type SortOrder } from '../../core/http/sorting';

type StockSort = 'key' | 'stock' | 'max' | 'state' | 'linked';
const STOCK_COLUMNS: SortColumns<StockSort> = {
  key: ['s.stock_key', 'asc'],
  stock: ['s.current_stock', 'desc'],
  max: ['s.max_stock', 'desc'],
  state: ['(s.deleted_at IS NOT NULL)', 'asc'],
  // How many live serials point at the key. Only evaluated when this sort is asked for.
  linked: ['(SELECT COUNT(*) FROM serial x WHERE x.game_id = s.game_id AND x.stock_key = s.stock_key AND x.deleted_at IS NULL)', 'desc'],
};
import { Errors } from '../../core/errors/app-error';
import { Coalescer } from '../../core/db/coalesce';
import { paginate, withTx } from '../../core/db/tx';
import { fingerprint } from '../../core/idempotency/idempotency';
import { stockOperations } from '../../core/metrics';
import { StockErrors } from './stock.errors';
import type { StockCache } from './stock.cache';

interface Mutation {
  eventId: string;
  op: 'decrease' | 'adjust' | 'set_max';
  requested: number;
  fp: string;
  actorId: string;
}
interface MutationResult {
  found: boolean;
  replay: boolean;
  oldValue: number;
  newValue: number;
  applied: number;
  max: number;
}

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

export interface StockListItem extends StockItem {
  /** Live serials that draw from this key; they stop issuing the moment it is deleted. */
  linkedSerials: string[];
  deletedAt: string | null;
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
  private async mutateOne(gameId: string, stockKey: string, m: Mutation): Promise<MutationResult> {
    const { eventId, op, requested, fp, actorId } = m;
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
         WHERE game_id = $1 AND stock_key = $2 AND deleted_at IS NULL FOR UPDATE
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

  /** Requests for the same key that arrive together share a transaction (see core/db/coalesce.ts). */
  private readonly mutations = new Coalescer<Mutation, MutationResult>((k, items) => {
    const [gameId, stockKey] = JSON.parse(k) as [string, string];
    if (items.length === 1) return this.mutateOne(gameId, stockKey, items[0]!).then((r) => [r]);
    return this.mutateBatch(gameId, stockKey, items);
  });

  private mutate(gameId: string, stockKey: string, eventId: string, op: Mutation['op'], requested: number, fp: string, actorId: string): Promise<MutationResult> {
    return this.mutations.submit(JSON.stringify([gameId, stockKey]), { eventId, op, requested, fp, actorId });
  }

  /**
   * Many mutations of one key in one transaction, applied in arrival order with the same rules as
   * mutateOne. The row lock is taken first, in its own statement, so the ledger read after it sees
   * every earlier mutation: that is what makes a retried Idempotency-Key replay here too.
   */
  private async mutateBatch(gameId: string, stockKey: string, items: Mutation[]): Promise<(MutationResult | Error)[]> {
    return withTx(this.pg, async (c) => {
      const s = await c.query(
        `SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL FOR UPDATE`,
        [gameId, stockKey],
      );
      if (!s.rows[0]) return items.map(() => ({ found: false, replay: false, oldValue: 0, newValue: 0, applied: 0, max: 0 }));
      const prev = await c.query(
        `SELECT event_id, applied, new_value, fingerprint FROM stock_ledger
         WHERE game_id=$1 AND stock_key=$2 AND event_id = ANY($3::text[])`,
        [gameId, stockKey, items.map((i) => i.eventId)],
      );
      const seen = new Map<string, { applied: number; newValue: number; fp: string | null }>(
        prev.rows.map((r) => [r.event_id as string, { applied: Number(r.applied), newValue: Number(r.new_value), fp: r.fingerprint as string | null }]),
      );
      let cur = Number(s.rows[0].current_stock);
      let max = Number(s.rows[0].max_stock);
      const rows: (Mutation & { applied: number; value: number })[] = [];
      const out = items.map((i): MutationResult | Error => {
        const p = seen.get(i.eventId);
        if (p) {
          if (p.fp && p.fp !== i.fp) return Errors.idempotencyKeyReused();
          return { found: true, replay: true, oldValue: p.newValue - p.applied, newValue: p.newValue, applied: p.applied, max };
        }
        const old = cur;
        if (i.op === 'decrease') cur = Math.max(0, cur - i.requested);
        else if (i.op === 'adjust') cur = Math.min(Math.max(0, cur + i.requested), max);
        else {
          cur = Math.min(cur, i.requested);
          max = i.requested;
        }
        rows.push({ ...i, applied: cur - old, value: cur });
        seen.set(i.eventId, { applied: cur - old, newValue: cur, fp: i.fp });
        return { found: true, replay: false, oldValue: old, newValue: cur, applied: cur - old, max };
      });
      if (rows.length > 0) {
        await c.query(
          `WITH ledger AS (
             INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, fingerprint, api_key_id)
             SELECT i.event_id, $1, $2, i.op, i.requested, i.applied, i.new_value, i.fp, i.actor
               FROM unnest($3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::bigint[], $8::text[], $9::text[])
                 WITH ORDINALITY AS i(event_id, op, requested, applied, new_value, fp, actor, n) ORDER BY i.n
           )
           UPDATE stock SET current_stock = $10, max_stock = $11, updated_at = now() WHERE game_id=$1 AND stock_key=$2`,
          [
            gameId,
            stockKey,
            rows.map((r) => r.eventId),
            rows.map((r) => r.op),
            rows.map((r) => r.requested),
            rows.map((r) => r.applied),
            rows.map((r) => r.value),
            rows.map((r) => r.fp),
            rows.map((r) => r.actorId),
            cur,
            max,
          ],
        );
      }
      return out;
    });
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
    const ex = await this.pg.query(
      `SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL`,
      [gameId, stockKey],
    );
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
      // A soft-deleted key is re-created in place (fresh values), like the panel's create.
      const ins = await c.query(
        `INSERT INTO stock (game_id, stock_key, current_stock, max_stock, created_by)
         VALUES ($1, $2, $3, $3, $4)
         ON CONFLICT (game_id, stock_key) DO UPDATE
           SET current_stock = EXCLUDED.current_stock, max_stock = EXCLUDED.max_stock,
               created_by = EXCLUDED.created_by, created_at = now(), updated_at = now(),
               deleted_at = NULL, deleted_by = NULL
           WHERE stock.deleted_at IS NOT NULL
         RETURNING current_stock, max_stock`,
        [gameId, stockKey, expectedStock, actorId],
      );
      if (ins.rowCount) {
        const count = await c.query(`SELECT COUNT(*) AS n FROM stock WHERE game_id=$1 AND deleted_at IS NULL`, [gameId]);
        if (Number(count.rows[0].n) > maxKeys) throw Errors.quotaExceeded(gameId, maxKeys);
        await c.query(
          `INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, api_key_id)
           VALUES ($1, $2, $3, 'create', $4, $4, $4, $5) ON CONFLICT DO NOTHING`,
          [`create:${gameId}:${stockKey}`, gameId, stockKey, expectedStock, actorId],
        );
        stockOperations.labels('get', 'created').inc();
        return { gameId, stockKey, stock: expectedStock, max: expectedStock, created: true };
      }
      const cur = await c.query(
        `SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL`,
        [gameId, stockKey],
      );
      if (cur.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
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
    const r = await this.pg.query(
      `SELECT current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL`,
      [gameId, stockKey],
    );
    if (r.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
    const v = { stock: Number(r.rows[0].current_stock), max: Number(r.rows[0].max_stock) };
    await this.cache.set(gameId, stockKey, v);
    return { gameId, stockKey, ...v };
  }

  /** Batch read: many keys in one query. `items` = found keys; `missing` = unknown keys. */
  async batchRead(gameId: string, stockKeys: string[]): Promise<{ items: StockItem[]; missing: string[] }> {
    const r = await this.pg.query(
      `SELECT stock_key, current_stock, max_stock FROM stock WHERE game_id=$1 AND stock_key = ANY($2) AND deleted_at IS NULL`,
      [gameId, stockKeys],
    );
    const found = new Map<string, StockItem>(
      r.rows.map((row) => [row.stock_key, { stockKey: row.stock_key, stock: Number(row.current_stock), max: Number(row.max_stock) }]),
    );
    const unique = [...new Set(stockKeys)];
    return { items: unique.flatMap((k) => found.get(k) ?? []), missing: unique.filter((k) => !found.has(k)) };
  }

  /**
   * Every stock key of a game, paginated. `includeDeleted` is the panel's view. linkedSerials
   * is looked up for the page only, after LIMIT, so a big game does not pay for every row.
   */
  async list(
    gameId: string,
    limit: number,
    offset: number,
    includeDeleted = false,
    sort: { sort?: StockSort; order?: SortOrder } = {},
  ): Promise<{ items: StockListItem[]; total: number }> {
    const inner = orderBy(STOCK_COLUMNS, sort, 'key', 's.stock_key');
    const outer = inner.replace(/\bs\./g, 'p.');
    const { rows, total } = await paginate(
      this.pg,
      `SELECT p.stock_key, p.current_stock, p.max_stock, p.deleted_at, p.total,
              COALESCE(ser.keys, '{}') AS linked_serials
       FROM (
         SELECT s.game_id, s.stock_key, s.current_stock, s.max_stock, s.deleted_at, COUNT(*) OVER() AS total
         FROM stock s
         WHERE s.game_id=$1 AND ($2::boolean OR s.deleted_at IS NULL)
         ORDER BY ${inner} LIMIT $3 OFFSET $4
       ) p
       LEFT JOIN LATERAL (
         SELECT array_agg(x.serial_key ORDER BY x.serial_key) AS keys
         FROM serial x
         WHERE x.game_id = p.game_id AND x.stock_key = p.stock_key AND x.deleted_at IS NULL
       ) ser ON true
       ORDER BY ${outer}`,
      `SELECT COUNT(*) FROM stock WHERE game_id=$1 AND ($2::boolean OR deleted_at IS NULL)`,
      [gameId, includeDeleted],
      limit,
      offset,
    );
    return {
      items: rows.map((row) => ({
        stockKey: row.stock_key as string,
        stock: Number(row.current_stock),
        max: Number(row.max_stock),
        linkedSerials: (row.linked_serials as string[]) ?? [],
        deletedAt: row.deleted_at ? (row.deleted_at as Date).toISOString() : null,
      })),
      total,
    };
  }

  // ================================================================ panel (control plane)

  /**
   * Create a key with exact values. Refuses a live key; re-creates over a soft-deleted one
   * (restore is still there when the old values are wanted back).
   */
  async create(
    gameId: string,
    stockKey: string,
    stock: number,
    max: number,
    eventId: string,
    actorId: string,
  ): Promise<GetResult> {
    if (stock > max) throw Errors.validation('stock cannot exceed max.');
    const result = await withTx(this.pg, async (c) => {
      const ins = await c.query(
        `INSERT INTO stock (game_id, stock_key, current_stock, max_stock, created_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (game_id, stock_key) DO UPDATE
           SET current_stock = EXCLUDED.current_stock, max_stock = EXCLUDED.max_stock,
               created_by = EXCLUDED.created_by, created_at = now(), updated_at = now(),
               deleted_at = NULL, deleted_by = NULL
           WHERE stock.deleted_at IS NOT NULL
         RETURNING current_stock`,
        [gameId, stockKey, stock, max, actorId],
      );
      if (ins.rowCount === 0) throw Errors.conflict('That stock key already exists.', { gameId, stockKey });
      await this.ledger(c, gameId, stockKey, eventId, 'create', stock, stock, stock, actorId);
      return { gameId, stockKey, stock, max, created: true };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
  }

  /** Set the current stock to an exact value, clamped to the row's own max. */
  async setStock(
    gameId: string,
    stockKey: string,
    stock: number,
    eventId: string,
    actorId: string,
  ): Promise<{ gameId: string; stockKey: string; stock: number; max: number; capped: boolean }> {
    const result = await withTx(this.pg, async (c) => {
      const upd = await c.query(
        `WITH prev AS (
           SELECT current_stock AS old_value, max_stock AS max FROM stock
           WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL FOR UPDATE
         )
         UPDATE stock s SET current_stock = LEAST($3, prev.max), updated_at = now()
         FROM prev WHERE s.game_id=$1 AND s.stock_key=$2
         RETURNING prev.old_value AS old_value, s.current_stock AS new_value, prev.max AS max`,
        [gameId, stockKey, stock],
      );
      if (upd.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
      const oldValue = Number(upd.rows[0].old_value);
      const newValue = Number(upd.rows[0].new_value);
      const max = Number(upd.rows[0].max);
      await this.ledger(c, gameId, stockKey, eventId, 'set_stock', stock, newValue - oldValue, newValue, actorId);
      return { gameId, stockKey, stock: newValue, max, capped: stock > max };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
  }

  /** Soft delete: the key stops answering, keeps its values and ledger, and can be restored. */
  async softDelete(
    gameId: string,
    stockKey: string,
    eventId: string,
    actorId: string,
  ): Promise<{ gameId: string; stockKey: string; stock: number; linkedSerials: string[] }> {
    const result = await withTx(this.pg, async (c) => {
      const upd = await c.query(
        `UPDATE stock SET deleted_at = now(), deleted_by = $3, updated_at = now()
         WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL
         RETURNING current_stock`,
        [gameId, stockKey, actorId],
      );
      if (upd.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
      const stock = Number(upd.rows[0].current_stock);
      // Reported, not blocked: a linked serial keeps its count but cannot issue until restored.
      const ser = await c.query(
        `SELECT serial_key FROM serial WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL ORDER BY serial_key`,
        [gameId, stockKey],
      );
      await this.ledger(c, gameId, stockKey, eventId, 'delete', null, 0, stock, actorId);
      return { gameId, stockKey, stock, linkedSerials: ser.rows.map((r) => r.serial_key as string) };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
  }

  /** Undo a soft delete. The row never moved, so this restores its exact values. */
  async restore(
    gameId: string,
    stockKey: string,
    eventId: string,
    actorId: string,
  ): Promise<{ gameId: string; stockKey: string; stock: number; max: number }> {
    const result = await withTx(this.pg, async (c) => {
      const upd = await c.query(
        `UPDATE stock SET deleted_at = NULL, deleted_by = NULL, updated_at = now()
         WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NOT NULL
         RETURNING current_stock, max_stock`,
        [gameId, stockKey],
      );
      if (upd.rowCount === 0) {
        const ex = await c.query(`SELECT 1 FROM stock WHERE game_id=$1 AND stock_key=$2`, [gameId, stockKey]);
        if (ex.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
        throw Errors.conflict('That stock key is not deleted.', { gameId, stockKey });
      }
      const stock = Number(upd.rows[0].current_stock);
      await this.ledger(c, gameId, stockKey, eventId, 'restore', null, 0, stock, actorId);
      return { gameId, stockKey, stock, max: Number(upd.rows[0].max_stock) };
    });
    await this.cache.invalidate(gameId, stockKey);
    return result;
  }

  /**
   * Destroy a soft-deleted key and its ledger, freeing the name. Irreversible.
   *
   * The ledger high-water mark is read inside the transaction, before the name is free: the
   * ledger is the idempotency store, and the batched drain below must not delete rows of a key
   * re-created mid-drain (a retried purchase would then apply twice). Linked serials are
   * unlinked AND deleted: a NULL stock_key means "unlimited issuer", so unlinking alone would
   * turn a capped serial into an infinite one.
   */
  async purge(
    gameId: string,
    stockKey: string,
    actorId: string,
  ): Promise<{ gameId: string; stockKey: string; ledgerRowsDeleted: number; severedSerials: string[] }> {
    const { severed, maxLedgerId } = await withTx(this.pg, async (c) => {
      const hw = await c.query(
        `SELECT COALESCE(max(id), 0) AS max_id FROM stock_ledger WHERE game_id=$1 AND stock_key=$2`,
        [gameId, stockKey],
      );
      const del = await c.query(
        `DELETE FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NOT NULL RETURNING stock_key`,
        [gameId, stockKey],
      );
      if (del.rowCount === 0) {
        const ex = await c.query(`SELECT 1 FROM stock WHERE game_id=$1 AND stock_key=$2`, [gameId, stockKey]);
        if (ex.rowCount === 0) throw StockErrors.keyNotFound(gameId, stockKey);
        throw Errors.conflict('Delete the stock key before purging it.', { gameId, stockKey });
      }
      const sev = await c.query(
        `UPDATE serial SET stock_key = NULL, deleted_at = now(), deleted_by = $3, updated_at = now()
         WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL
         RETURNING serial_key`,
        [gameId, stockKey, actorId],
      );
      await c.query(
        `UPDATE serial SET stock_key = NULL, updated_at = now()
         WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NOT NULL`,
        [gameId, stockKey],
      );
      return { severed: sev.rows.map((r) => r.serial_key as string), maxLedgerId: String(hw.rows[0].max_id) };
    });

    // Batched after commit: statement_timeout would cancel one huge DELETE on a popular key.
    let ledgerRowsDeleted = 0;
    for (;;) {
      const r = await this.pg.query(
        `DELETE FROM stock_ledger WHERE id IN (
           SELECT id FROM stock_ledger WHERE game_id=$1 AND stock_key=$2 AND id <= $3 ORDER BY id LIMIT 5000
         )`,
        [gameId, stockKey, maxLedgerId],
      );
      ledgerRowsDeleted += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < 5000) break;
    }
    await this.cache.invalidate(gameId, stockKey);
    stockOperations.labels('purge', 'ok').inc();
    return { gameId, stockKey, ledgerRowsDeleted, severedSerials: severed };
  }

  /** A panel mutation's ledger row: same table and audit trail as the game's writes. */
  private async ledger(
    c: PoolClient,
    gameId: string,
    stockKey: string,
    eventId: string,
    op: string,
    requested: number | null,
    applied: number,
    newValue: number,
    actorId: string,
  ): Promise<void> {
    await c.query(
      `INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, api_key_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (game_id, stock_key, event_id) DO NOTHING`,
      [eventId, gameId, stockKey, op, requested, applied, newValue, actorId],
    );
  }
}
