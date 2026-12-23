import type { Pool } from 'pg';
import { orderBy, type SortColumns, type SortOrder } from '../../core/http/sorting';

type SerialSort = 'key' | 'next' | 'issued' | 'remaining' | 'start' | 'max' | 'stock' | 'state';
/** remaining = what is left before max, or the linked stock when that is smaller; unlimited last. */
const SERIAL_COLUMNS: SortColumns<SerialSort> = {
  key: ['s.serial_key', 'asc'],
  next: ['s.next_num', 'desc'],
  issued: ['(s.next_num - s.start_num)', 'desc'],
  remaining: [
    `CASE WHEN s.max_num IS NULL AND s.stock_key IS NULL THEN NULL
          ELSE LEAST(COALESCE(GREATEST(s.max_num - s.next_num + 1, 0)::numeric, 'Infinity'::numeric),
                     CASE WHEN s.stock_key IS NULL THEN 'Infinity'::numeric ELSE COALESCE(st.current_stock, 0)::numeric END) END`,
    'desc',
  ],
  start: ['s.start_num', 'desc'],
  max: ['s.max_num', 'desc'],
  stock: ['s.stock_key', 'asc'],
  state: ['(s.deleted_at IS NOT NULL)', 'asc'],
};
import { Errors } from '../../core/errors/app-error';
import { MAX_SERIAL } from '../../core/constants';
import { Coalescer } from '../../core/db/coalesce';
import { paginate, withTx, type Queryable } from '../../core/db/tx';
import type { StockCache } from '../stock/stock.cache';
import { SerialErrors } from './serial.errors';

export interface SerialState {
  gameId: string;
  serialKey: string;
  start: number;
  next: number; // next number to be issued
  max: number | null;
  stockKey: string | null;
  issued: number; // how many have been issued (next - start)
  remaining: number | null; // future issues still possible (null = unbounded)
  created?: boolean;
}

export interface IssueResult {
  gameId: string;
  serialKey: string;
  serial: number; // the number handed out
  remaining: number | null;
  replayed: boolean;
}

export interface SerialListItem {
  serialKey: string;
  start: number;
  next: number;
  max: number | null;
  stockKey: string | null;
  issued: number;
  remaining: number | null;
  deletedAt: string | null;
}

/** Future issues still possible, given a max cap and/or a linked stock's current value. */
function computeRemaining(max: number | null, next: number, stockCurrent: number | null): number | null {
  let r: number | null = null;
  if (max !== null) r = Math.max(0, max - next + 1);
  if (stockCurrent !== null) r = r === null ? stockCurrent : Math.min(r, stockCurrent);
  return r;
}

/** Effective linked-stock value for `remaining`. A set stock_key whose LEFT JOIN came back
 *  NULL means the linked stock row is missing -> treat as 0, so read()/list() agree with
 *  issue() (which 409s). An existing stock row always has a non-null current_stock. */
function effectiveStock(stockKey: string | null, stockCurrentRaw: unknown): number | null {
  if (stockCurrentRaw != null) return Number(stockCurrentRaw);
  return stockKey != null ? 0 : null;
}

type Exec = Queryable;

/**
 * The only layer that touches Postgres for serials. Issuing is atomic and exactly-once:
 * the serial row is locked FOR UPDATE, the ledger UNIQUE(game_id,serial_key,event_id)
 * makes a retried issue replay the same number, and a linked stock is decremented in the
 * same transaction (so "issue a number" and "consume a unit" can never diverge), with a
 * matching stock_ledger row so the stock audit trail stays complete.
 */
export class SerialRepository {
  constructor(
    private readonly pg: Pool,
    private readonly stockCache: StockCache,
  ) {}

  private async readState(exec: Exec, gameId: string, serialKey: string): Promise<SerialState | null> {
    const r = await exec.query(
      `SELECT s.start_num, s.next_num, s.max_num, s.stock_key, st.current_stock AS stock_current
       FROM serial s
       -- deleted_at in the ON clause, not the WHERE: in the WHERE it would turn this into an
       -- INNER JOIN and hide every unlinked serial. A deleted linked stock reads as 0.
       LEFT JOIN stock st ON st.game_id = s.game_id AND st.stock_key = s.stock_key AND st.deleted_at IS NULL
       WHERE s.game_id=$1 AND s.serial_key=$2 AND s.deleted_at IS NULL`,
      [gameId, serialKey],
    );
    if (r.rowCount === 0) return null;
    const row = r.rows[0];
    const start = Number(row.start_num);
    const next = Number(row.next_num);
    const max = row.max_num == null ? null : Number(row.max_num);
    const stockCurrent = effectiveStock(row.stock_key, row.stock_current);
    return {
      gameId,
      serialKey,
      start,
      next,
      max,
      stockKey: row.stock_key ?? null,
      issued: next - start,
      remaining: computeRemaining(max, next, stockCurrent),
    };
  }

  // ---------------------------------------------------------------- get-or-create
  async getOrCreate(
    gameId: string,
    serialKey: string,
    opts: { start: number; max: number | null; stockKey: string | null },
    keyId: string,
    maxKeys: number,
  ): Promise<SerialState> {
    const existing = await this.readState(this.pg, gameId, serialKey);
    if (existing) return { ...existing, created: false };

    const created = await withTx(this.pg, async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('serial-create:' || $1))`, [gameId]);
      const ins = await c.query(
        `INSERT INTO serial (game_id, serial_key, start_num, next_num, max_num, stock_key, created_by)
         VALUES ($1, $2, $3, $3, $4, $5, $6)
         ON CONFLICT (game_id, serial_key) DO UPDATE
           SET start_num = EXCLUDED.start_num, next_num = EXCLUDED.start_num, max_num = EXCLUDED.max_num,
               stock_key = EXCLUDED.stock_key, created_by = EXCLUDED.created_by,
               created_at = now(), updated_at = now(), deleted_at = NULL, deleted_by = NULL
           WHERE serial.deleted_at IS NOT NULL
         RETURNING serial_key`,
        [gameId, serialKey, opts.start, opts.max, opts.stockKey, keyId],
      );
      if ((ins.rowCount ?? 0) === 0) return false;
      const count = await c.query(`SELECT COUNT(*) AS n FROM serial WHERE game_id=$1 AND deleted_at IS NULL`, [gameId]);
      if (Number(count.rows[0].n) > maxKeys) throw Errors.quotaExceeded(gameId, maxKeys);
      return true;
    });
    const state = await this.readState(this.pg, gameId, serialKey);
    if (!state) throw SerialErrors.notFound(gameId, serialKey); // deleted between the two steps
    return { ...state, created };
  }

  // ---------------------------------------------------------------- issue
  private readonly issues = new Coalescer<{ eventId: string; keyId: string }, IssueResult>((k, items) => {
    const [gameId, serialKey] = JSON.parse(k) as [string, string];
    return this.issueBatch(gameId, serialKey, items);
  });

  issue(gameId: string, serialKey: string, eventId: string, keyId: string): Promise<IssueResult> {
    return this.issues.submit(JSON.stringify([gameId, serialKey]), { eventId, keyId });
  }

  /**
   * Requests for one issuer that arrive together share this transaction (see core/db/coalesce.ts).
   * The row lock comes first, so the ledger read after it sees every earlier issue of this key and a
   * retried Idempotency-Key gets the number it already has. Numbers go out in arrival order; when
   * the max or the linked stock runs out, only the requests past the end are refused.
   */
  private async issueBatch(gameId: string, serialKey: string, items: { eventId: string; keyId: string }[]): Promise<(IssueResult | Error)[]> {
    let touchedStock: string | null = null;
    const results = await withTx(this.pg, async (c) => {
      const s = await c.query(
        `SELECT next_num, max_num, stock_key FROM serial
         WHERE game_id=$1 AND serial_key=$2 AND deleted_at IS NULL FOR UPDATE`,
        [gameId, serialKey],
      );
      const prev = await c.query(
        `SELECT event_id, issued FROM serial_ledger WHERE game_id=$1 AND serial_key=$2 AND event_id = ANY($3::text[])`,
        [gameId, serialKey, items.map((i) => i.eventId)],
      );
      const known = new Map<string, number>(prev.rows.map((r) => [r.event_id as string, Number(r.issued)]));
      const row = s.rows[0];
      const max = row?.max_num == null ? null : Number(row.max_num);
      const stockKey = (row?.stock_key ?? null) as string | null;
      let next = row ? Number(row.next_num) : 0;

      let stock: number | null = null;
      if (stockKey) {
        const st = await c.query(
          `SELECT current_stock FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL FOR UPDATE`,
          [gameId, stockKey],
        );
        stock = st.rows[0] ? Number(st.rows[0].current_stock) : 0; // missing or deleted = nothing left
      }

      // Hard cap even for "infinite" serials so an issued number never exceeds 2^53-1,
      // where Number(bigint) would round and start handing out duplicates.
      const ceiling = max ?? MAX_SERIAL;
      const given: { eventId: string; keyId: string; serial: number; stock: number | null }[] = [];
      const out = items.map((i): IssueResult | Error => {
        const before = known.get(i.eventId);
        if (before !== undefined) {
          return { gameId, serialKey, serial: before, remaining: row ? computeRemaining(max, next, stock) : null, replayed: true };
        }
        if (!row) return SerialErrors.notFound(gameId, serialKey);
        if (next > ceiling) return SerialErrors.exhausted(gameId, serialKey, max !== null ? 'max reached' : 'serial space exhausted');
        if (stock !== null) {
          if (stock <= 0) return SerialErrors.exhausted(gameId, serialKey, 'linked stock depleted');
          stock--;
        }
        const serial = next++;
        given.push({ ...i, serial, stock });
        known.set(i.eventId, serial);
        return { gameId, serialKey, serial, remaining: computeRemaining(max, next, stock), replayed: false };
      });
      if (given.length === 0) return out;

      const keyIds = given.map((g) => g.keyId);
      await c.query(
        `WITH ledger AS (
           INSERT INTO serial_ledger (event_id, game_id, serial_key, issued, api_key_id)
           SELECT i.event_id, $1, $2, i.issued, i.key_id
             FROM unnest($3::text[], $4::bigint[], $5::text[]) AS i(event_id, issued, key_id) ORDER BY i.issued
         )
         UPDATE serial SET next_num = $6, updated_at = now() WHERE game_id=$1 AND serial_key=$2`,
        [gameId, serialKey, given.map((g) => g.eventId), given.map((g) => g.serial), keyIds, next],
      );
      if (stockKey) {
        // Keep the stock ledger complete: every unit that leaves the stock has a row.
        await c.query(
          `WITH ledger AS (
             INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, api_key_id)
             SELECT i.event_id, $1, $2, 'serial_issue', 1, -1, i.new_value, i.key_id
               FROM unnest($3::text[], $4::bigint[], $5::text[]) AS i(event_id, new_value, key_id) ORDER BY i.new_value DESC
           )
           UPDATE stock SET current_stock = $6, updated_at = now() WHERE game_id=$1 AND stock_key=$2`,
          [gameId, stockKey, given.map((g) => `serial:${serialKey}:${g.eventId}`), given.map((g) => g.stock), keyIds, stock],
        );
        touchedStock = stockKey;
      }
      return out;
    });
    if (touchedStock) await this.stockCache.invalidate(gameId, touchedStock);
    return results;
  }

  // ---------------------------------------------------------------- read state
  async read(gameId: string, serialKey: string): Promise<SerialState> {
    const state = await this.readState(this.pg, gameId, serialKey);
    if (!state) throw SerialErrors.notFound(gameId, serialKey);
    return state;
  }

  // ================================================================ panel (control plane)

  /** Edit an issuer. `start`/`next` are never editable: moving them back re-issues a number. */
  async update(
    gameId: string,
    serialKey: string,
    patch: { max?: number | null; stockKey?: string | null },
  ): Promise<SerialState> {
    return withTx(this.pg, async (c) => {
      const cur = await c.query(
        `SELECT next_num FROM serial WHERE game_id=$1 AND serial_key=$2 AND deleted_at IS NULL FOR UPDATE`,
        [gameId, serialKey],
      );
      if (cur.rowCount === 0) throw SerialErrors.notFound(gameId, serialKey);
      const next = Number(cur.rows[0].next_num);
      if (patch.max !== undefined && patch.max !== null && patch.max < next - 1) {
        throw Errors.conflict(`max cannot be below the ${next - 1} serials already issued.`, {
          gameId,
          serialKey,
          issued: next - 1,
        });
      }
      if (patch.stockKey !== undefined && patch.stockKey !== null) {
        const st = await c.query(`SELECT 1 FROM stock WHERE game_id=$1 AND stock_key=$2 AND deleted_at IS NULL`, [
          gameId,
          patch.stockKey,
        ]);
        if (st.rowCount === 0) {
          throw Errors.conflict('Cannot link to a stock key that does not exist or is deleted.', {
            gameId,
            stockKey: patch.stockKey,
          });
        }
      }
      await c.query(
        `UPDATE serial SET
           max_num   = CASE WHEN $3::boolean THEN $4::bigint ELSE max_num END,
           stock_key = CASE WHEN $5::boolean THEN $6::text ELSE stock_key END,
           updated_at = now()
         WHERE game_id=$1 AND serial_key=$2`,
        [gameId, serialKey, patch.max !== undefined, patch.max ?? null, patch.stockKey !== undefined, patch.stockKey ?? null],
      );
      const state = await this.readState(c, gameId, serialKey);
      if (!state) throw SerialErrors.notFound(gameId, serialKey);
      return state;
    });
  }

  async softDelete(gameId: string, serialKey: string, actorId: string): Promise<SerialState> {
    const upd = await this.pg.query(
      `UPDATE serial SET deleted_at = now(), deleted_by = $3, updated_at = now()
       WHERE game_id=$1 AND serial_key=$2 AND deleted_at IS NULL
       RETURNING start_num, next_num, max_num, stock_key`,
      [gameId, serialKey, actorId],
    );
    if (upd.rowCount === 0) throw SerialErrors.notFound(gameId, serialKey);
    const row = upd.rows[0];
    const start = Number(row.start_num);
    const next = Number(row.next_num);
    return {
      gameId,
      serialKey,
      start,
      next,
      max: row.max_num == null ? null : Number(row.max_num),
      stockKey: row.stock_key ?? null,
      issued: next - start,
      remaining: 0, // deleted: nothing more can be issued
    };
  }

  async restore(gameId: string, serialKey: string): Promise<SerialState> {
    return withTx(this.pg, async (c) => {
      const upd = await c.query(
        `UPDATE serial SET deleted_at = NULL, deleted_by = NULL, updated_at = now()
         WHERE game_id=$1 AND serial_key=$2 AND deleted_at IS NOT NULL RETURNING serial_key`,
        [gameId, serialKey],
      );
      if (upd.rowCount === 0) {
        const ex = await c.query(`SELECT 1 FROM serial WHERE game_id=$1 AND serial_key=$2`, [gameId, serialKey]);
        if (ex.rowCount === 0) throw SerialErrors.notFound(gameId, serialKey);
        throw Errors.conflict('That serial is not deleted.', { gameId, serialKey });
      }
      const state = await this.readState(c, gameId, serialKey);
      if (!state) throw SerialErrors.notFound(gameId, serialKey);
      return state;
    });
  }

  /**
   * Destroy a soft-deleted issuer and its ledger. Irreversible. The ledger high-water mark is
   * taken inside the transaction so the batched drain cannot delete the idempotency rows of an
   * issuer re-created mid-drain (which would let it hand out the same number twice).
   */
  async purge(gameId: string, serialKey: string): Promise<{ gameId: string; serialKey: string; ledgerRowsDeleted: number }> {
    const maxLedgerId = await withTx(this.pg, async (c) => {
      const hw = await c.query(
        `SELECT COALESCE(max(id), 0) AS max_id FROM serial_ledger WHERE game_id=$1 AND serial_key=$2`,
        [gameId, serialKey],
      );
      const del = await c.query(
        `DELETE FROM serial WHERE game_id=$1 AND serial_key=$2 AND deleted_at IS NOT NULL RETURNING serial_key`,
        [gameId, serialKey],
      );
      if (del.rowCount === 0) {
        const ex = await c.query(`SELECT 1 FROM serial WHERE game_id=$1 AND serial_key=$2`, [gameId, serialKey]);
        if (ex.rowCount === 0) throw SerialErrors.notFound(gameId, serialKey);
        throw Errors.conflict('Delete the serial before purging it.', { gameId, serialKey });
      }
      return String(hw.rows[0].max_id);
    });
    let ledgerRowsDeleted = 0;
    for (;;) {
      const r = await this.pg.query(
        `DELETE FROM serial_ledger WHERE id IN (
           SELECT id FROM serial_ledger WHERE game_id=$1 AND serial_key=$2 AND id <= $3 ORDER BY id LIMIT 5000
         )`,
        [gameId, serialKey, maxLedgerId],
      );
      ledgerRowsDeleted += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < 5000) break;
    }
    return { gameId, serialKey, ledgerRowsDeleted };
  }

  // ---------------------------------------------------------------- list
  async list(
    gameId: string,
    limit: number,
    offset: number,
    includeDeleted = false,
    sort: { sort?: SerialSort; order?: SortOrder } = {},
  ): Promise<{ items: SerialListItem[]; total: number }> {
    const { rows, total } = await paginate(
      this.pg,
      `SELECT s.serial_key, s.start_num, s.next_num, s.max_num, s.stock_key, s.deleted_at,
              st.current_stock AS stock_current, COUNT(*) OVER() AS total
       FROM serial s
       LEFT JOIN stock st ON st.game_id = s.game_id AND st.stock_key = s.stock_key AND st.deleted_at IS NULL
       WHERE s.game_id=$1 AND ($2::boolean OR s.deleted_at IS NULL)
       ORDER BY ${orderBy(SERIAL_COLUMNS, sort, 'key', 's.serial_key')} LIMIT $3 OFFSET $4`,
      `SELECT COUNT(*) FROM serial WHERE game_id=$1 AND ($2::boolean OR deleted_at IS NULL)`,
      [gameId, includeDeleted],
      limit,
      offset,
    );
    const items = rows.map((row): SerialListItem => {
      const start = Number(row.start_num);
      const next = Number(row.next_num);
      const max = row.max_num == null ? null : Number(row.max_num);
      const stockCurrent = effectiveStock(row.stock_key as string | null, row.stock_current);
      return {
        serialKey: row.serial_key as string,
        start,
        next,
        max,
        stockKey: (row.stock_key as string | null) ?? null,
        issued: next - start,
        remaining: computeRemaining(max, next, stockCurrent),
        deletedAt: row.deleted_at ? (row.deleted_at as Date).toISOString() : null,
      };
    });
    return { items, total };
  }
}
