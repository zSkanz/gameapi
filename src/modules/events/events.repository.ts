import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { audit } from '../../core/access/audit';
import { withTx } from '../../core/db/tx';
import { Errors } from '../../core/errors/app-error';
import { orderBy, type SortColumns } from '../../core/http/sorting';
import { cleanText, EventInput, MAX_EVENT_BYTES, MAX_EVENT_TYPES, type EVENT_SORTS, type EventItem, type ListEventsQuery } from './events.schemas';

export interface GameEvent {
  eventId: string;
  type: string;
  at: string;
  message: string | null;
  players: { id: string; name?: string; items: EventItem[] }[];
  items: EventItem[];
  itemCount: number;
  data: unknown;
  serverId: string | null;
}

export interface EventTypeRow {
  type: string;
  /** Stops at COUNT_CAP: read it as "or more" when capped. */
  events: number;
  capped: boolean;
  lastEventAt: string | null;
  /** 0 = forever. */
  retentionDays: number;
}

export interface LogResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; reason: string }[];
}

/** Counting stops here: an exact number is not worth reading millions of rows per page. */
const COUNT_CAP = 10_000;
/** An event may wait in a game server while the API is down, but not rewrite last month. */
const MAX_BACKDATE = '1 day';
/** One id space with MIGRATION_LOCK_ID (core/db/migrate.ts) and FUNNEL_SWEEP_LOCK_ID. */
const EVENT_SWEEP_LOCK_ID = 4_820_117;
const SWEEP_BATCH = 5_000;

const COLUMNS: SortColumns<(typeof EVENT_SORTS)[number]> = {
  when: ['occurred_at', 'desc'],
  type: ['type', 'asc'],
  player: ['player_refs[1]', 'asc'],
  item: ['item_refs[1]', 'asc'],
  units: ['item_count', 'desc'],
};

const like = (term: string) => `%${term.replace(/[\\%_]/g, '\\$&')}%`;
const words = (s: string) => cleanText(s).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
/** "#7" is that serial, not the start of #70: item_refs and search end every entry with a space. */
const itemPattern = (word: string) => like(/^#\w+$/.test(word) ? `${word} ` : word);

const itemRef = (i: EventItem): string => {
  const x = i as { item: string; name?: string; serial?: string | number };
  return `${[x.item, x.name, x.serial === undefined ? undefined : `#${x.serial}`].filter(Boolean).join(' ').toLowerCase()} `;
};

/** Everything Postgres would refuse inside a JSON value, taken out of its strings and keys. */
function cleanJson(v: unknown): unknown {
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) return v.map(cleanJson);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k), cleanJson(x)]));
  return v;
}

function toRow(e: EventInput, serverId: string | null) {
  const data = e.data === undefined || Object.keys(e.data).length === 0 ? null : e.data;
  const all = [...e.players.flatMap((p) => p.items), ...e.items];
  const playerRefs = e.players.flatMap((p) => [...('name' in p && p.name ? [p.name.toLowerCase()] : []), `#${p.id.toLowerCase()}`]);
  const itemRefs = all.map(itemRef);
  return {
    event_id: e.eventId ?? randomUUID(),
    type: e.type,
    at: e.at ?? null,
    message: e.message ?? null,
    players: e.players,
    items: e.items,
    data,
    server_id: serverId,
    item_count: all.reduce((n, i) => n + ((i as { quantity?: number }).quantity ?? 1), 0),
    player_refs: playerRefs,
    item_refs: itemRefs,
    search: [e.type, e.message ?? '', ...playerRefs, ...itemRefs, data ? JSON.stringify(data) : '', serverId ?? '', e.eventId ?? ''].join(' ').toLowerCase(),
  };
}

type Row = Record<string, any>;

export class EventRepository {
  constructor(private readonly pg: Pool) {}

  async log(gameId: string, serverId: string | undefined, raw: unknown[]): Promise<LogResult> {
    const rejected: LogResult['rejected'] = [];
    const rows = new Map<string, ReturnType<typeof toRow> & { index: number }>();
    let duplicates = 0;
    const server = serverId ? cleanText(serverId) : null;

    raw.forEach((value, index) => {
      if (Buffer.byteLength(JSON.stringify(value) ?? '') > MAX_EVENT_BYTES) {
        rejected.push({ index, reason: `The event is larger than ${MAX_EVENT_BYTES / 1024} KB.` });
        return;
      }
      const parsed = EventInput.safeParse(cleanJson(value));
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        rejected.push({ index, reason: `${issue.path.join('.') || 'event'}: ${issue.message}` });
        return;
      }
      const row = { ...toRow(parsed.data, server), index };
      if (rows.has(row.event_id)) duplicates++;
      else rows.set(row.event_id, row);
    });

    const known = await this.ensureTypes(gameId, [...new Set([...rows.values()].map((r) => r.type))]);
    const good = [...rows.values()].filter((r) => {
      if (known.has(r.type)) return true;
      rejected.push({ index: r.index, reason: `This game already has ${MAX_EVENT_TYPES} event types. Put what varies in data, not in the type.` });
      return false;
    });
    rejected.sort((a, b) => a.index - b.index);
    if (good.length === 0) return { accepted: 0, duplicates, rejected };

    const r = await this.pg.query(
      `INSERT INTO game_event (game_id, event_id, type, occurred_at, message, players, items, data, server_id, item_count, player_refs, item_refs, search)
       SELECT $1, i.event_id, i.type,
              LEAST(now(), GREATEST(COALESCE(to_timestamp(i.at), now()), now() - interval '${MAX_BACKDATE}')),
              i.message, i.players, i.items, NULLIF(i.data, 'null'::jsonb), i.server_id, i.item_count, i.player_refs, i.item_refs, i.search
         FROM jsonb_to_recordset($2::jsonb) AS i(event_id text, type text, at float8, message text, players jsonb, items jsonb, data jsonb,
              server_id text, item_count bigint, player_refs text[], item_refs text[], search text)
        ORDER BY i.event_id -- two copies of one batch must not lock each other out
       ON CONFLICT (game_id, event_id) DO NOTHING`,
      [gameId, JSON.stringify(good)],
    );
    const accepted = r.rowCount ?? 0;
    return { accepted, duplicates: duplicates + good.length - accepted, rejected };
  }

  /** Creates the types that are new, up to the limit. Returns the ones that exist. */
  private async ensureTypes(gameId: string, types: string[]): Promise<Set<string>> {
    if (types.length === 0) return new Set();
    const existing = async () =>
      new Set((await this.pg.query(`SELECT type FROM game_event_type WHERE game_id = $1 AND type = ANY ($2::text[])`, [gameId, types])).rows.map((r) => r.type as string));
    const known = await existing();
    const missing = types.filter((t) => !known.has(t)).sort();
    if (missing.length === 0) return known;
    await withTx(this.pg, async (c) => {
      // Serialized per game, so the limit holds when many servers bring new types at once.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('event-type:' || $1))`, [gameId]);
      await c.query(
        `INSERT INTO game_event_type (game_id, type)
         SELECT $1, t FROM unnest($2::text[]) t
          WHERE NOT EXISTS (SELECT 1 FROM game_event_type e WHERE e.game_id = $1 AND e.type = t)
          LIMIT GREATEST(0, $3::int - (SELECT count(*)::int FROM game_event_type WHERE game_id = $1))
         ON CONFLICT DO NOTHING`,
        [gameId, missing, MAX_EVENT_TYPES],
      );
    });
    return existing();
  }

  async list(gameId: string, q: ListEventsQuery): Promise<{ items: GameEvent[]; total: number; capped: boolean }> {
    const params: unknown[] = [gameId];
    const where = ['game_id = $1'];
    const p = (v: unknown) => `$${params.push(v)}`;
    const searched = (pattern: string) => where.push(`search LIKE ${p(pattern)}`);

    if (q.type) where.push(`type = ${p(q.type.toLowerCase())}`);
    if (q.from) where.push(`occurred_at >= ${p(q.from)}::timestamptz`);
    if (q.to) where.push(`occurred_at <= ${p(q.to)}::timestamptz`);
    // Item and player: `search` narrows through the index, the refs make sure it is in the right place.
    if (q.item) {
      const patterns = words(q.item).map(itemPattern);
      patterns.forEach(searched);
      where.push(`EXISTS (SELECT 1 FROM unnest(item_refs) r WHERE ${patterns.map((x) => `r LIKE ${p(x)}`).join(' AND ') || 'true'})`);
    }
    if (q.player) {
      const name = words(q.player).join(' ').replace(/^[@#]/, '');
      searched(like(name));
      // The whole id, or part of a name: 12 must not find every id with a 12 in it.
      where.push(`EXISTS (SELECT 1 FROM unnest(player_refs) r WHERE r = ${p(`#${name}`)} OR (r NOT LIKE '#%' AND r LIKE ${p(like(name))}))`);
    }
    if (q.q) words(q.q).map(itemPattern).forEach(searched);

    const filter = where.join(' AND ');
    const [page, count] = await Promise.all([
      this.pg.query(
        `SELECT event_id, type, occurred_at, message, players, items, item_count, data, server_id FROM game_event
          WHERE ${filter} ORDER BY ${orderBy(COLUMNS, q, 'when', 'occurred_at DESC, event_id')} LIMIT ${q.limit} OFFSET ${q.offset}`,
        params,
      ),
      this.pg.query(`SELECT count(*)::int AS n FROM (SELECT 1 FROM game_event WHERE ${filter} LIMIT ${COUNT_CAP + 1}) x`, params),
    ]).catch((err: { code?: string }) => {
      // statement_timeout: retrying the same search would only time out again.
      if (err.code === '57014') throw Errors.validation('This search covers too many events. Choose a shorter period or an event type.');
      throw err;
    });
    const n = count.rows[0].n as number;
    return { items: page.rows.map(toEvent), total: Math.min(n, COUNT_CAP), capped: n > COUNT_CAP };
  }

  async types(gameId: string): Promise<EventTypeRow[]> {
    const r = await this.pg.query(
      `SELECT t.type, t.retention_days, last.at,
              (SELECT count(*)::int FROM (SELECT 1 FROM game_event e WHERE e.game_id = t.game_id AND e.type = t.type LIMIT ${COUNT_CAP + 1}) x) AS n
         FROM game_event_type t
         LEFT JOIN LATERAL (SELECT occurred_at AS at FROM game_event e WHERE e.game_id = t.game_id AND e.type = t.type ORDER BY occurred_at DESC LIMIT 1) last ON true
        WHERE t.game_id = $1 ORDER BY t.type`,
      [gameId],
    );
    return r.rows.map((x) => ({
      type: x.type,
      events: Math.min(x.n, COUNT_CAP),
      capped: x.n > COUNT_CAP,
      lastEventAt: x.at ? (x.at as Date).toISOString() : null,
      retentionDays: x.retention_days,
    }));
  }

  async setRetention(req: FastifyRequest, type: string, retentionDays: number): Promise<void> {
    const { gameId, projectId } = req.game!;
    await withTx(this.pg, async (c) => {
      const r = await c.query(`SELECT retention_days FROM game_event_type WHERE game_id = $1 AND type = $2 FOR UPDATE`, [gameId, type]);
      if (!r.rows[0]) throw Errors.notFound('No such event type. It is created by the first event that names it.');
      const before = r.rows[0].retention_days as number;
      if (before === retentionDays) return;
      await c.query(`UPDATE game_event_type SET retention_days = $3 WHERE game_id = $1 AND type = $2`, [gameId, type, retentionDays]);
      await audit(c, req, {
        action: 'game.event_retention',
        projectId,
        targetType: 'game',
        targetId: gameId,
        details: { type, from: before, to: retentionDays },
      });
    });
  }

  /** Delete what is past its type's retention. One replica at a time; the others return at once. */
  async sweep(): Promise<number> {
    const client = await this.pg.connect(); // advisory locks belong to a session
    let held = false;
    try {
      held = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [EVENT_SWEEP_LOCK_ID])).rows[0].ok;
      if (!held) return 0;
      let total = 0;
      const types = await client.query(`SELECT game_id, type FROM game_event_type WHERE retention_days > 0`);
      for (const t of types.rows) {
        let n: number;
        do {
          // Joined with the setting every time: a retention raised mid-sweep takes effect at once.
          const r = await client.query(
            `DELETE FROM game_event WHERE ctid = ANY (ARRAY(
               SELECT e.ctid FROM game_event e JOIN game_event_type t USING (game_id, type)
                WHERE e.game_id = $1 AND e.type = $2 AND t.retention_days > 0 AND e.occurred_at < now() - make_interval(days => t.retention_days)
                LIMIT ${SWEEP_BATCH}))`,
            [t.game_id, t.type],
          );
          n = r.rowCount ?? 0;
          total += n;
        } while (n === SWEEP_BATCH);
      }
      return total;
    } finally {
      if (held) await client.query('SELECT pg_advisory_unlock($1)', [EVENT_SWEEP_LOCK_ID]).catch(() => {});
      client.release();
    }
  }
}

const toEvent = (r: Row): GameEvent => ({
  eventId: r.event_id,
  type: r.type,
  at: (r.occurred_at as Date).toISOString(),
  message: r.message,
  players: r.players,
  items: r.items,
  itemCount: Number(r.item_count),
  data: r.data,
  serverId: r.server_id,
});
