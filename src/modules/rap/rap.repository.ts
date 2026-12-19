import type { Pool } from 'pg';
import { orderBy, type SortColumns, type SortOrder } from '../../core/http/sorting';
import type { RAP_SORTS } from './rap.schemas';
import { Errors } from '../../core/errors/app-error';
import { paginate } from '../../core/db/tx';
import { fingerprint } from '../../core/idempotency/idempotency';
import { RAP_ALPHA } from './rap.schemas';

export interface RapItem {
  itemKey: string;
  rap: number | null; // rounded, like the value shown in game
  rapExact: number | null;
  salesCount: number;
  volume: number;
  lastPrice: number | null;
  lastSaleAt: string | null;
}

export interface SaleResult {
  itemKey: string;
  price: number;
  quantity: number;
  rapBefore: number | null;
  rap: number;
  rapExact: number;
  replayed: boolean;
}

type Row = Record<string, any>;

const round = (v: number | null): number | null => (v === null ? null : Math.round(v));

const RAP_COLUMNS: SortColumns<(typeof RAP_SORTS)[number]> = {
  item: ['item_key', 'asc'],
  rap: ['rap', 'desc'],
  lastPrice: ['last_price', 'desc'],
  sales: ['sales_count', 'desc'],
  volume: ['volume', 'desc'],
  recent: ['last_sale_at', 'desc'],
};

const ITEM_COLS = 'item_key, rap, sales_count, volume, last_price, last_sale_at';

const toItem = (r: Row): RapItem => ({
  itemKey: r.item_key,
  rap: round(r.rap),
  rapExact: r.rap,
  salesCount: Number(r.sales_count),
  volume: Number(r.volume),
  lastPrice: r.last_price === null ? null : Number(r.last_price),
  lastSaleAt: r.last_sale_at ? new Date(r.last_sale_at).toISOString() : null,
});

const empty = (itemKey: string): RapItem => ({ itemKey, rap: null, rapExact: null, salesCount: 0, volume: 0, lastPrice: null, lastSaleAt: null });

/**
 * RAP repository. A sale is ONE SQL statement (like stock): lock the item row, compute the
 * new RAP, insert the sale (ON CONFLICT on the Idempotency-Key = replay), update the item and
 * the day's aggregate. The row lock lasts one statement, so a popular item can take
 * thousands of sales per second and every sale is applied exactly once, in order.
 */
export class RapRepository {
  constructor(private readonly pg: Pool) {}

  async recordSale(
    gameId: string,
    itemKey: string,
    b: { price: number; quantity: number; sellerId?: string; buyerId?: string },
    eventId: string,
  ): Promise<SaleResult> {
    const fp = fingerprint(gameId, itemKey, 'rap_sale', b);
    const sql = `
      WITH prev AS (
        SELECT rap FROM rap_item WHERE game_id = $1 AND item_key = $2 FOR UPDATE
      ), calc AS (
        SELECT rap AS old_rap,
               CASE WHEN rap IS NULL THEN $3::float8 ELSE $3::float8 + (rap - $3::float8) * power(1 - $9::float8, $4::int) END AS new_rap
          FROM prev
      ), claim AS (
        INSERT INTO rap_sale (game_id, item_key, event_id, price, quantity, seller_id, buyer_id, rap_before, rap_after, fingerprint)
        SELECT $1, $2, $5, $3, $4, $6, $7, calc.old_rap, calc.new_rap, $8 FROM calc
        ON CONFLICT (game_id, item_key, event_id) DO NOTHING
        RETURNING rap_after
      ), upd AS (
        UPDATE rap_item i SET rap = calc.new_rap, sales_count = i.sales_count + 1, volume = i.volume + $4,
               last_price = $3, last_sale_at = now(), updated_at = now()
          FROM calc, claim WHERE i.game_id = $1 AND i.item_key = $2
        RETURNING 1
      ), day AS (
        INSERT INTO rap_daily AS d (game_id, item_key, day, sales, volume, turnover, min_price, max_price, rap_close)
        SELECT $1, $2, (now() AT TIME ZONE 'UTC')::date, 1, $4, $3::bigint * $4, $3, $3, claim.rap_after FROM claim
        ON CONFLICT (game_id, item_key, day) DO UPDATE SET
          sales = d.sales + 1, volume = d.volume + EXCLUDED.volume, turnover = d.turnover + EXCLUDED.turnover,
          min_price = LEAST(d.min_price, EXCLUDED.min_price), max_price = GREATEST(d.max_price, EXCLUDED.max_price),
          rap_close = EXCLUDED.rap_close
        RETURNING 1
      )
      SELECT calc.old_rap, calc.new_rap, (SELECT count(*) FROM claim) AS claimed, (SELECT count(*) FROM upd) AS u, (SELECT count(*) FROM day) AS d
        FROM calc`;
    const params = [gameId, itemKey, b.price, b.quantity, eventId, b.sellerId ?? null, b.buyerId ?? null, fp, RAP_ALPHA];

    let r = await this.pg.query(sql, params);
    if (!r.rows[0]) {
      // First sale of this item: create the row, then run the same statement.
      await this.pg.query(`INSERT INTO rap_item (game_id, item_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [gameId, itemKey]);
      r = await this.pg.query(sql, params);
    }
    const row = r.rows[0];
    if (Number(row.claimed) === 0) {
      const prev = await this.pg.query(`SELECT rap_before, rap_after, fingerprint FROM rap_sale WHERE game_id = $1 AND item_key = $2 AND event_id = $3`, [
        gameId,
        itemKey,
        eventId,
      ]);
      if (prev.rows[0]?.fingerprint !== fp) throw Errors.idempotencyKeyReused();
      return { itemKey, price: b.price, quantity: b.quantity, rapBefore: round(prev.rows[0].rap_before), rap: Math.round(prev.rows[0].rap_after), rapExact: prev.rows[0].rap_after, replayed: true };
    }
    return { itemKey, price: b.price, quantity: b.quantity, rapBefore: round(row.old_rap), rap: Math.round(row.new_rap), rapExact: row.new_rap, replayed: false };
  }

  /** Manually set (seed or correct) an item's RAP. Does not count as a sale. */
  async setRap(gameId: string, itemKey: string, rap: number): Promise<RapItem> {
    const r = await this.pg.query(
      `INSERT INTO rap_item (game_id, item_key, rap) VALUES ($1, $2, $3)
       ON CONFLICT (game_id, item_key) DO UPDATE SET rap = EXCLUDED.rap, updated_at = now()
       RETURNING ${ITEM_COLS}`,
      [gameId, itemKey, rap],
    );
    return toItem(r.rows[0]);
  }

  /** An item never sold reads as rap: null, salesCount: 0 (not an error). */
  async get(gameId: string, itemKey: string): Promise<RapItem> {
    const r = await this.pg.query(`SELECT ${ITEM_COLS} FROM rap_item WHERE game_id = $1 AND item_key = $2`, [gameId, itemKey]);
    return r.rows[0] ? toItem(r.rows[0]) : empty(itemKey);
  }

  /** Many items in one indexed query (e.g. load a whole catalog on server start). */
  async batch(gameId: string, itemKeys: string[]): Promise<Record<string, RapItem>> {
    const keys = [...new Set(itemKeys)];
    const r = await this.pg.query(`SELECT ${ITEM_COLS} FROM rap_item WHERE game_id = $1 AND item_key = ANY($2::text[])`, [gameId, keys]);
    const out: Record<string, RapItem> = {};
    for (const k of keys) out[k] = empty(k);
    for (const row of r.rows) out[row.item_key] = toItem(row);
    return out;
  }

  async list(
    gameId: string,
    q: { sort?: (typeof RAP_SORTS)[number]; order?: SortOrder },
    limit: number,
    offset: number,
  ): Promise<{ items: RapItem[]; total: number }> {
    const order = orderBy(RAP_COLUMNS, q, 'rap', 'item_key');
    const { rows, total } = await paginate(
      this.pg,
      `SELECT ${ITEM_COLS}, COUNT(*) OVER() AS total FROM rap_item WHERE game_id = $1 ORDER BY ${order} LIMIT $2 OFFSET $3`,
      `SELECT count(*) FROM rap_item WHERE game_id = $1`,
      [gameId],
      limit,
      offset,
    );
    return { items: rows.map(toItem), total };
  }

  async history(gameId: string, itemKey: string, days: number, interval: 'day' | 'hour' = 'day') {
    if (interval === 'hour') {
      // Straight from the sales: one row per hour that had any, RAP = after its last sale.
      const h = await this.pg.query(
        `SELECT date_trunc('hour', created_at) AS at, count(*)::int AS sales, sum(quantity)::bigint AS volume,
                sum(price * quantity)::bigint AS turnover, min(price) AS min_price, max(price) AS max_price,
                (array_agg(rap_after ORDER BY created_at DESC, id DESC))[1] AS rap_close
           FROM rap_sale
          WHERE game_id = $1 AND item_key = $2 AND created_at > now() - make_interval(days => $3::int)
          GROUP BY 1 ORDER BY 1`,
        [gameId, itemKey, days],
      );
      return h.rows.map((x) => {
        const at = (x.at as Date).toISOString();
        return {
          at,
          day: at.slice(0, 10),
          sales: x.sales,
          volume: Number(x.volume),
          averagePrice: Math.round(Number(x.turnover) / Number(x.volume)),
          minPrice: Number(x.min_price),
          maxPrice: Number(x.max_price),
          rap: Math.round(x.rap_close),
        };
      });
    }
    const r = await this.pg.query(
      `SELECT day::text AS day, sales, volume, turnover, min_price, max_price, rap_close FROM rap_daily
        WHERE game_id = $1 AND item_key = $2 AND day > (now() AT TIME ZONE 'UTC')::date - $3::int
        ORDER BY day`,
      [gameId, itemKey, days],
    );
    return r.rows.map((x) => ({
      at: `${String(x.day)}T00:00:00.000Z`,
      day: String(x.day),
      sales: x.sales,
      volume: Number(x.volume),
      averagePrice: Math.round(Number(x.turnover) / Number(x.volume)),
      minPrice: Number(x.min_price),
      maxPrice: Number(x.max_price),
      rap: Math.round(x.rap_close),
    }));
  }

  async sales(gameId: string, itemKey: string, limit: number) {
    const r = await this.pg.query(
      `SELECT price, quantity, seller_id, buyer_id, rap_before, rap_after, created_at FROM rap_sale
        WHERE game_id = $1 AND item_key = $2 ORDER BY created_at DESC, id DESC LIMIT $3`,
      [gameId, itemKey, limit],
    );
    return r.rows.map((x) => ({
      price: Number(x.price),
      quantity: x.quantity,
      sellerId: x.seller_id,
      buyerId: x.buyer_id,
      rapBefore: round(x.rap_before),
      rapAfter: Math.round(x.rap_after),
      at: new Date(x.created_at).toISOString(),
    }));
  }
}
