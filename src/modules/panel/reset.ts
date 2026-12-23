import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit } from '../../core/access/audit';
import { actorId } from '../../core/auth/principal';
import { withTx, type Queryable } from '../../core/db/tx';
import { Errors } from '../../core/errors/app-error';
import type { ConfigRepository } from '../config/config.repository';
import type { StockCache } from '../stock/stock.cache';

/**
 * Erase a game's data by kind (an official launch, a new season), keeping a backup that can be
 * put back. Keys, scripts, webhooks, bots, members and settings are never touched.
 *
 * How one kind is erased:
 *   1. head  - one transaction that locks the game row (no new parent rows can appear) and the
 *              kind's own rows, then moves them to the backup. Readers see all of it or none.
 *   2. drain - the big append-only tables (ledgers, sales, events), in batches of their own, up
 *              to a mark taken in the head. What servers write afterwards is new data and stays.
 * Every delete writes its backup in the SAME statement. Batches exist because statement_timeout
 * is 5 s.
 */
export const RESET_ITEMS = ['groups', 'rap', 'sales', 'stock', 'serial', 'funnels', 'events', 'images', 'scriptData', 'config'] as const;
export type ResetItem = (typeof RESET_ITEMS)[number];

export const RESET_LABEL: Record<ResetItem, string> = {
  groups: 'Groups',
  rap: 'RAP',
  sales: 'Sales',
  stock: 'Stock',
  serial: 'Serials',
  funnels: 'Funnels',
  events: 'Events',
  images: 'Images',
  scriptData: 'Script data',
  config: 'Config',
};

export const RESET_BACKUP_DAYS = 30;

const BATCH = 2_000;
/** Counting stops here: an exact number is not worth a slow page on a huge game. */
const COUNT_CAP = 1_000_000;
const HEARTBEAT_MS = 10_000;
/** A running job whose heartbeat is older than this belonged to a process that died. */
const STALE = '2 minutes';

interface Drain {
  table: string;
  /** Column compared with the mark taken in the head: an id, or a time. */
  mark: { column: string; kind: 'id' | 'time' };
  batch?: number;
}

interface ItemSpec {
  /** Rows locked before anything is erased, so their children cannot change meanwhile. */
  lock?: string;
  /** Erased in the head, children before parents. Restored in the opposite order. */
  head: readonly string[];
  drains: readonly Drain[];
  /** SQL counting what a person would call one of these; $1 = game id. */
  count: string;
}

const id = (table: string): Drain => ({ table, mark: { column: 'id', kind: 'id' } });
const time = (table: string, column: string, batch?: number): Drain => ({ table, mark: { column, kind: 'time' }, ...(batch ? { batch } : {}) });

const SPECS: Record<ResetItem, ItemSpec> = {
  groups: {
    lock: 'player_group',
    head: ['group_member', 'group_role', 'group_balance', 'group_item', 'player_group', 'group_event'],
    drains: [],
    count: `SELECT 1 FROM player_group WHERE game_id = $1`,
  },
  // rap and sales share rap_item, so their head is written by hand (see wipeHead).
  rap: { lock: 'rap_item', head: [], drains: [], count: `SELECT 1 FROM rap_item WHERE game_id = $1 AND rap IS NOT NULL` },
  sales: { lock: 'rap_item', head: ['rap_daily'], drains: [id('rap_sale')], count: `SELECT 1 FROM rap_sale WHERE game_id = $1` },
  stock: { lock: 'stock', head: ['stock'], drains: [id('stock_ledger')], count: `SELECT 1 FROM stock WHERE game_id = $1 AND deleted_at IS NULL` },
  serial: { lock: 'serial', head: ['serial'], drains: [id('serial_ledger')], count: `SELECT 1 FROM serial WHERE game_id = $1 AND deleted_at IS NULL` },
  funnels: {
    lock: 'funnel',
    head: ['funnel_step', 'funnel'],
    drains: [time('funnel_event', 'occurred_at'), time('funnel_run', 'started_at')],
    count: `SELECT 1 FROM funnel WHERE game_id = $1 AND deleted_at IS NULL`,
  },
  // The types stay: how long each is kept is a setting.
  events: { head: [], drains: [time('game_event', 'occurred_at')], count: `SELECT 1 FROM game_event WHERE game_id = $1` },
  // Pictures are heavy: small batches, each committed on its own.
  images: { head: ['image_upload_day'], drains: [time('image_code', 'created_at', 10)], count: `SELECT 1 FROM image_code WHERE game_id = $1` },
  scriptData: { head: ['game_script_kv'], drains: [], count: `SELECT 1 FROM game_script_kv WHERE game_id = $1` },
  config: {
    lock: 'game_config',
    head: ['game_config_revision'],
    drains: [],
    count: `SELECT jsonb_object_keys(published || COALESCE(draft, '{}'::jsonb)) FROM game_config WHERE game_id = $1`,
  },
};

/** Everything a kind erases, for the "records" number. */
const recordQueries = (item: ResetItem): string[] => {
  const spec = SPECS[item];
  const tables = [...spec.head, ...spec.drains.map((d) => d.table)].map((t) => `SELECT 1 FROM ${t} WHERE game_id = $1`);
  if (item === 'rap') tables.push(spec.count);
  if (item === 'sales') tables.push(`SELECT 1 FROM rap_item WHERE game_id = $1 AND sales_count > 0`);
  if (item === 'config') tables.push(`SELECT 1 FROM game_config WHERE game_id = $1 AND (published <> '{}'::jsonb OR draft IS NOT NULL)`);
  return tables;
};

export interface ItemCount {
  item: ResetItem;
  /** Groups, stock keys, sales... what a person calls one of these. */
  count: number;
  /** Every row that would be erased, children and history included. */
  records: number;
  /** The numbers stopped at the cap: read them as "or more". */
  capped: boolean;
}

export interface ResetJob {
  resetId: number;
  kind: 'reset' | 'restore';
  sourceId: number | null;
  items: ResetItem[];
  doneItems: ResetItem[];
  records: Partial<Record<ResetItem, number>>;
  status: 'running' | 'done' | 'failed';
  error: string | null;
  by: string;
  startedAt: string;
  finishedAt: string | null;
  expiresAt: string;
  /** The backup is still there and has something in it. */
  restorable: boolean;
}

type Row = Record<string, any>;

const JOB_COLS = `reset_id, kind, source_id, items, done_items, records, status, error, actor_label, started_at, finished_at, expires_at, expires_at > now() AS alive`;

const toJob = (r: Row): ResetJob => ({
  resetId: Number(r.reset_id),
  kind: r.kind,
  sourceId: r.source_id === null ? null : Number(r.source_id),
  items: r.items,
  doneItems: r.done_items,
  records: r.records,
  status: r.status,
  error: r.error,
  by: r.actor_label,
  startedAt: (r.started_at as Date).toISOString(),
  finishedAt: r.finished_at ? (r.finished_at as Date).toISOString() : null,
  expiresAt: (r.expires_at as Date).toISOString(),
  restorable: r.status !== 'running' && r.alive === true && Object.values(r.records as Record<string, number>).some((n) => n > 0),
});

export class GameResetService {
  constructor(
    private readonly pg: Pool,
    private readonly log: FastifyBaseLogger,
    private readonly stockCache: StockCache,
    private readonly config: ConfigRepository,
  ) {}

  async counts(gameId: string): Promise<ItemCount[]> {
    const capped = (sql: string) => `(SELECT count(*) FROM (${sql} LIMIT ${COUNT_CAP}) x)`;
    const out: ItemCount[] = [];
    for (const item of RESET_ITEMS) {
      const parts = recordQueries(item);
      const r = await this.pg.query(`SELECT ${[SPECS[item].count, ...parts].map((q, i) => `${capped(q)} AS c${i}`).join(', ')}`, [gameId]);
      const [count = 0, ...rest] = Object.values(r.rows[0] as Row).map(Number);
      out.push({ item, count, records: rest.reduce((a, b) => a + b, 0), capped: [count, ...rest].some((n) => n >= COUNT_CAP) });
    }
    return out;
  }

  async history(gameId: string): Promise<ResetJob[]> {
    await this.failStale(gameId);
    const r = await this.pg.query(`SELECT ${JOB_COLS} FROM game_reset WHERE game_id = $1 ORDER BY reset_id DESC LIMIT 50`, [gameId]);
    return r.rows.map(toJob);
  }

  /** Start erasing `items`. Returns at once; the work goes on in the background. */
  async startReset(req: FastifyRequest, items: readonly ResetItem[]): Promise<ResetJob> {
    // Always in the catalog's order: rap before sales is what makes the pair erase whole items.
    const ordered = RESET_ITEMS.filter((i) => items.includes(i));
    const job = await this.create(req, 'reset', ordered, null);
    void this.run(req.game!.gameId, job);
    return job;
  }

  /**
   * Put a backup back. What is there now is replaced, and first goes to a backup of its own, so
   * a restore can be undone too.
   */
  async startRestore(req: FastifyRequest, resetId: number): Promise<ResetJob> {
    const { gameId } = req.game!;
    await this.failStale(gameId);
    const r = await this.pg.query(`SELECT ${JOB_COLS} FROM game_reset WHERE game_id = $1 AND reset_id = $2`, [gameId, resetId]);
    if (!r.rows[0]) throw Errors.notFound('No such backup in this game.');
    const source = toJob(r.rows[0]);
    if (!source.restorable) throw Errors.conflict('That backup is empty, expired, or still being written.', { resetId });
    const items = RESET_ITEMS.filter((i) => (source.records[i] ?? 0) > 0);
    const job = await this.create(req, 'restore', items, resetId);
    void this.run(gameId, job);
    return job;
  }

  /** Drop expired backups. The history line stays. Batched, like every big delete here. */
  async purgeExpired(): Promise<number> {
    let total = 0;
    for (;;) {
      const r = await this.pg.query(
        `DELETE FROM game_reset_row WHERE id IN (
           SELECT w.id FROM game_reset_row w JOIN game_reset g USING (reset_id)
            WHERE g.expires_at < now() AND g.status <> 'running' LIMIT ${BATCH})`,
      );
      total += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < BATCH) return total;
    }
  }

  // ---------------------------------------------------------------- jobs

  private async failStale(gameId: string): Promise<void> {
    await this.pg.query(
      `UPDATE game_reset SET status = 'failed', finished_at = now(), error = 'Interrupted: the API restarted before it finished.'
        WHERE game_id = $1 AND status = 'running' AND heartbeat_at < now() - interval '${STALE}'`,
      [gameId],
    );
  }

  private async create(req: FastifyRequest, kind: 'reset' | 'restore', items: ResetItem[], sourceId: number | null): Promise<ResetJob> {
    const { gameId, projectId } = req.game!;
    const p = req.principal!;
    await this.failStale(gameId);
    return withTx(this.pg, async (c) => {
      const r = await c.query(
        `INSERT INTO game_reset (game_id, kind, source_id, items, actor, actor_label, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))
         ON CONFLICT (game_id) WHERE status = 'running' DO NOTHING
         RETURNING ${JOB_COLS}`,
        [gameId, kind, sourceId, items, actorId(p), p.label, RESET_BACKUP_DAYS],
      );
      if (!r.rows[0]) throw Errors.conflict('A reset or restore of this game is already running.', { gameId });
      // The source must outlive the restore that reads it.
      if (sourceId !== null) {
        await c.query(`UPDATE game_reset SET expires_at = GREATEST(expires_at, now() + interval '1 day') WHERE reset_id = $1`, [sourceId]);
      }
      const job = toJob(r.rows[0]);
      await audit(c, req, {
        action: kind === 'reset' ? 'game.data_reset' : 'game.data_restored',
        projectId,
        targetType: 'game',
        targetId: gameId,
        details: { items, resetId: job.resetId, ...(sourceId === null ? {} : { sourceId }) },
      });
      return job;
    });
  }

  private async run(gameId: string, job: ResetJob): Promise<void> {
    const beat = setInterval(() => {
      this.pg.query(`UPDATE game_reset SET heartbeat_at = now() WHERE reset_id = $1`, [job.resetId]).catch(() => undefined);
    }, HEARTBEAT_MS);
    beat.unref();
    let item: ResetItem | undefined;
    try {
      for (item of job.items) {
        await this.runItem(gameId, job, item);
        await this.pg.query(`UPDATE game_reset SET done_items = array_append(done_items, $2) WHERE reset_id = $1`, [job.resetId, item]);
      }
      await this.pg.query(`UPDATE game_reset SET status = 'done', finished_at = now() WHERE reset_id = $1`, [job.resetId]);
      this.log.info({ gameId, resetId: job.resetId, kind: job.kind, items: job.items }, 'game data job finished');
    } catch (err) {
      this.log.error({ err, gameId, resetId: job.resetId, item }, 'game data job failed');
      const label = item ? RESET_LABEL[item] : 'the start';
      await this.pg
        .query(`UPDATE game_reset SET status = 'failed', finished_at = now(), error = $2 WHERE reset_id = $1`, [
          job.resetId,
          `Stopped at ${label}. What was erased before that is in this backup; run it again to finish.`,
        ])
        .catch(() => undefined); // the stale check marks it later
    } finally {
      clearInterval(beat);
    }
  }

  private async runItem(gameId: string, job: ResetJob, item: ResetItem): Promise<void> {
    const spec = SPECS[item];
    const box = new Backup(job.resetId, item, gameId);
    const stockKeys = item === 'stock' ? await this.stockKeys(gameId) : [];

    const marks = await withTx(this.pg, async (c) => {
      // Inserting a row that references the game needs a share lock on it, so this holds back
      // new groups, stock keys, sales of new items... until the head commits.
      await c.query(`SELECT 1 FROM game WHERE game_id = $1 FOR UPDATE`, [gameId]);
      if (spec.lock) await c.query(`SELECT 1 FROM ${spec.lock} WHERE game_id = $1 FOR UPDATE`, [gameId]);
      const taken: string[] = [];
      for (const d of spec.drains) {
        const r = await c.query(d.mark.kind === 'id' ? `SELECT COALESCE(max(id), 0)::text AS m FROM ${d.table}` : `SELECT clock_timestamp()::text AS m`);
        taken.push(r.rows[0].m as string);
      }
      await this.wipeHead(c, box, item);
      if (job.sourceId !== null) await this.restoreHead(c, box, item, job.sourceId, job.by);
      await box.save(c);
      return taken;
    });

    // Caches of what the head changed. Other replicas catch up within their few-second TTLs.
    if (item === 'config') this.config.forget(gameId);
    if (item === 'stock') {
      const keys = new Set([...stockKeys, ...(await this.stockKeys(gameId))]);
      for (const key of keys) await this.stockCache.invalidate(gameId, key);
    }

    for (const [i, d] of spec.drains.entries()) {
      const cast = d.mark.kind === 'id' ? 'bigint' : 'timestamptz';
      let n: number;
      do {
        n = await box.move(this.pg, d.table, `AND ${d.mark.column} <= $4::${cast}`, [marks[i]!], d.batch);
        if (n > 0) await box.save(this.pg);
      } while (n > 0);
      if (job.sourceId !== null) await box.putBack(this.pg, d.table, job.sourceId, d.batch);
    }
  }

  private async stockKeys(gameId: string): Promise<string[]> {
    const r = await this.pg.query(`SELECT stock_key FROM stock WHERE game_id = $1`, [gameId]);
    return r.rows.map((x) => x.stock_key as string);
  }

  // ---------------------------------------------------------------- per kind

  private async wipeHead(c: PoolClient, box: Backup, item: ResetItem): Promise<void> {
    for (const table of SPECS[item].head) while ((await box.move(c, table)) > 0);

    // rap_item holds both the RAP and the sales counters. Each kind clears its own half, and the
    // row goes once nothing is left in it.
    if (item === 'rap') {
      await box.copy(c, 'rap_item', 'rap IS NOT NULL');
      await c.query(`DELETE FROM rap_item WHERE game_id = $1 AND sales_count = 0`, [box.gameId]);
      await c.query(`UPDATE rap_item SET rap = NULL, updated_at = now() WHERE game_id = $1 AND rap IS NOT NULL`, [box.gameId]);
    }
    if (item === 'sales') {
      await box.copy(c, 'rap_item', 'sales_count > 0');
      await c.query(`DELETE FROM rap_item WHERE game_id = $1 AND rap IS NULL`, [box.gameId]);
      await c.query(
        `UPDATE rap_item SET sales_count = 0, volume = 0, last_price = NULL, last_sale_at = NULL, updated_at = now() WHERE game_id = $1 AND sales_count > 0`,
        [box.gameId],
      );
    }
    // An empty NEW version, never version 0: live servers only take a version above the one they hold.
    if (item === 'config') {
      const n = await box.copy(c, 'game_config', `published <> '{}'::jsonb OR draft IS NOT NULL`);
      if (n > 0) {
        await c.query(
          `UPDATE game_config SET version = version + 1, published = '{}'::jsonb, published_at = now(), published_by = 'Data reset',
                  draft = NULL, draft_revision = draft_revision + 1, draft_updated_at = now(), draft_updated_by = 'Data reset'
            WHERE game_id = $1`,
          [box.gameId],
        );
      }
    }
  }

  private async restoreHead(c: PoolClient, box: Backup, item: ResetItem, sourceId: number, by: string): Promise<void> {
    for (const table of [...SPECS[item].head].reverse()) await box.putBack(c, table, sourceId);

    const from = (table: string) =>
      `FROM game_reset_row w, jsonb_populate_record(NULL::${table}, w.data) r WHERE w.reset_id = $1 AND w.item = '${item}' AND w.tbl = '${table}'`;
    if (item === 'rap') {
      await c.query(
        `INSERT INTO rap_item (game_id, item_key, rap, created_at) SELECT r.game_id, r.item_key, r.rap, r.created_at ${from('rap_item')}
         ON CONFLICT (game_id, item_key) DO UPDATE SET rap = EXCLUDED.rap, updated_at = now()`,
        [sourceId],
      );
    }
    if (item === 'sales') {
      await c.query(
        `INSERT INTO rap_item (game_id, item_key, sales_count, volume, last_price, last_sale_at, created_at)
         SELECT r.game_id, r.item_key, r.sales_count, r.volume, r.last_price, r.last_sale_at, r.created_at ${from('rap_item')}
         ON CONFLICT (game_id, item_key) DO UPDATE SET sales_count = EXCLUDED.sales_count, volume = EXCLUDED.volume,
           last_price = EXCLUDED.last_price, last_sale_at = EXCLUDED.last_sale_at, updated_at = now()`,
        [sourceId],
      );
    }
    // The row itself is never deleted by a reset, so it is there to update. Version goes up again.
    if (item === 'config') {
      await c.query(
        `UPDATE game_config g SET version = g.version + 1, published = s.published, published_at = now(), published_by = $2,
                draft = s.draft, draft_revision = g.draft_revision + 1, draft_updated_at = now(), draft_updated_by = $2
           FROM (SELECT r.* ${from('game_config')}) s WHERE g.game_id = s.game_id`,
        [sourceId, by],
      );
    }
  }
}

/** Moves rows of one kind between their tables and game_reset_row. */
class Backup {
  private records = 0;

  constructor(
    private readonly resetId: number,
    private readonly item: ResetItem,
    readonly gameId: string,
  ) {}

  /** Move one batch into the backup. 0 = nothing left. `extra` params start at $4. */
  async move(db: Queryable, table: string, extra = '', params: unknown[] = [], batch = BATCH): Promise<number> {
    const r = await db.query(
      `WITH gone AS (
         DELETE FROM ${table} WHERE ctid = ANY (ARRAY(SELECT ctid FROM ${table} WHERE game_id = $1 ${extra} LIMIT ${batch})) RETURNING *
       )
       INSERT INTO game_reset_row (reset_id, item, tbl, data) SELECT $2, $3, '${table}', to_jsonb(gone) FROM gone`,
      [this.gameId, this.resetId, this.item, ...params],
    );
    this.records += r.rowCount ?? 0;
    return r.rowCount ?? 0;
  }

  /** Back up rows that are about to be changed rather than deleted. */
  async copy(db: Queryable, table: string, where: string): Promise<number> {
    const r = await db.query(
      `INSERT INTO game_reset_row (reset_id, item, tbl, data)
       SELECT $2, $3, '${table}', to_jsonb(t) FROM ${table} t WHERE game_id = $1 AND (${where})`,
      [this.gameId, this.resetId, this.item],
    );
    this.records += r.rowCount ?? 0;
    return r.rowCount ?? 0;
  }

  /** Insert a table's rows back from another reset's backup, in the order they were taken. */
  async putBack(db: Queryable, table: string, sourceId: number, batch = BATCH): Promise<void> {
    // Only columns both sides have: one added by a later migration takes its default.
    const cols = await db.query(
      `SELECT a.attname, a.attnotnull AND a.atttypid = 'jsonb'::regtype AS json_null FROM pg_attribute a
        WHERE a.attrelid = '${table}'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND (SELECT data ? a.attname FROM game_reset_row WHERE reset_id = $1 AND item = $2 AND tbl = '${table}' ORDER BY id LIMIT 1)
        ORDER BY a.attnum`,
      [sourceId, this.item],
    );
    if (cols.rows.length === 0) return;
    const names = cols.rows.map((c) => `"${c.attname}"`).join(', ');
    // A stored JSON null reads back as SQL NULL, which a NOT NULL column refuses.
    const values = cols.rows.map((c) => (c.json_null ? `COALESCE(r."${c.attname}", 'null'::jsonb)` : `r."${c.attname}"`)).join(', ');
    let after = '0';
    for (;;) {
      const r = await db.query(
        `WITH src AS (
           SELECT id, data FROM game_reset_row WHERE reset_id = $1 AND item = $2 AND tbl = '${table}' AND id > $3 ORDER BY id LIMIT ${batch}
         ), ins AS (
           INSERT INTO ${table} (${names}) OVERRIDING SYSTEM VALUE
           SELECT ${values} FROM src, jsonb_populate_record(NULL::${table}, src.data) r ON CONFLICT DO NOTHING
         )
         SELECT max(id)::text AS last FROM src`,
        [sourceId, this.item, after],
      );
      if (r.rows[0].last === null) return;
      after = r.rows[0].last as string;
    }
  }

  async save(db: Queryable): Promise<void> {
    await db.query(`UPDATE game_reset SET records = records || jsonb_build_object($2::text, $3::bigint), heartbeat_at = now() WHERE reset_id = $1`, [
      this.resetId,
      this.item,
      this.records,
    ]);
  }
}
