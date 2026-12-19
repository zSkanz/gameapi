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
  async issue(gameId: string, serialKey: string, eventId: string, keyId: string): Promise<IssueResult> {
    let touchedStock: string | null = null;
    const result = await withTx(this.pg, async (c) => {
      // 1) idempotency claim (rolled back if the issue can't be fulfilled)
      const claim = await c.query(
        `INSERT INTO serial_ledger (event_id, game_id, serial_key, issued, api_key_id)
         VALUES ($1, $2, $3, 0, $4)
         ON CONFLICT (game_id, serial_key, event_id) DO NOTHING
         RETURNING id`,
        [eventId, gameId, serialKey, keyId],
      );
      if ((claim.rowCount ?? 0) === 0) {
        const prev = await c.query(
          `SELECT issued FROM serial_ledger WHERE game_id=$1 AND serial_key=$2 AND event_id=$3`,
          [gameId, serialKey, eventId],
        );
        const issued = Number(prev.rows[0].issued);
        const state = await this.readState(c, gameId, serialKey);
        return { gameId, serialKey, serial: issued, remaining: state ? state.remaining : null, replayed: true };
      }

      // 2) lock the serial and check the caps
      const s = await c.query(
        `SELECT next_num, max_num, stock_key FROM serial
         WHERE game_id=$1 AND serial_key=$2 AND deleted_at IS NULL FOR UPDATE`,
        [gameId, serialKey],
      );
      if (s.rowCount === 0) throw SerialErrors.notFound(gameId, serialKey);
      const next = Number(s.rows[0].next_num);
      const max = s.rows[0].max_num == null ? null : Number(s.rows[0].max_num);
      const stockKey = (s.rows[0].stock_key ?? null) as string | null;

      // Hard cap even for "infinite" serials so an issued number never exceeds 2^53-1,
      // where Number(bigint) would round and start handing out duplicates.
      const ceiling = max !== null ? max : MAX_SERIAL;
      if (next > ceiling) {
        throw SerialErrors.exhausted(gameId, serialKey, max !== null ? 'max reached' : 'serial space exhausted');
      }

      // 3) if linked to a stock, decrement it atomically (0 or missing -> exhausted)
      let stockAfter: number | null = null;
      if (stockKey) {
        const u = await c.query(
          `UPDATE stock SET current_stock = current_stock - 1, updated_at = now()
           WHERE game_id=$1 AND stock_key=$2 AND current_stock > 0 AND deleted_at IS NULL
           RETURNING current_stock`,
          [gameId, stockKey],
        );
        if (u.rowCount === 0) throw SerialErrors.exhausted(gameId, serialKey, 'linked stock depleted');
        stockAfter = Number(u.rows[0].current_stock);
        // Keep the stock ledger complete: every unit that leaves the stock has a row.
        await c.query(
          `INSERT INTO stock_ledger (event_id, game_id, stock_key, op, requested, applied, new_value, api_key_id)
           VALUES ($1, $2, $3, 'serial_issue', 1, -1, $4, $5)`,
          [`serial:${serialKey}:${eventId}`, gameId, stockKey, stockAfter, keyId],
        );
        touchedStock = stockKey;
      }

      // 4) issue the number, advance the counter, fill the ledger
      const issued = next;
      await c.query(`UPDATE serial SET next_num = next_num + 1, updated_at = now() WHERE game_id=$1 AND serial_key=$2`, [gameId, serialKey]);
      await c.query(`UPDATE serial_ledger SET issued=$4 WHERE game_id=$1 AND serial_key=$2 AND event_id=$3`, [gameId, serialKey, eventId, issued]);

      return { gameId, serialKey, serial: issued, remaining: computeRemaining(max, issued + 1, stockAfter), replayed: false };
    });
    if (touchedStock) await this.stockCache.invalidate(gameId, touchedStock);
    return result;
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
