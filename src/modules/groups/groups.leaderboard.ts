import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { GroupErrors } from './groups.errors';
import type { BOARD_SORTS, LeaderboardMetric } from './groups.schemas';

type BoardSort = (typeof BOARD_SORTS)[number];

const BOARD_COLUMNS: Record<BoardSort, string> = {
  rank: 'pos',
  group: 'lower(name)',
  kind: 'kind',
  members: 'member_count',
  leader: 'leader_id',
};

export interface LeaderboardEntry {
  rank: number; // 1 = best; ties share a rank (1, 2, 2, 4)
  groupId: string;
  kind: string;
  name: string;
  tag: string | null;
  leaderId: string;
  memberCount: number;
  value: number;
}

export interface Leaderboard {
  by: string;
  order: 'desc' | 'asc';
  kind: string | null;
  total: number; // groups on the board
  limit: number;
  offset: number;
  items: LeaderboardEntry[];
}

export interface GroupRank {
  by: string;
  groupId: string;
  rank: number | null; // null = not on this board (e.g. no such number in its data)
  value: number | null;
  total: number;
  around: LeaderboardEntry[];
}

type Row = Record<string, any>;

/** How long a computed board is reused. A board is a full sort, so this is what makes it cheap. */
export const LEADERBOARD_CACHE_SECONDS = 5;

export const metricName = (m: LeaderboardMetric): string =>
  m.type === 'members' ? 'members' : m.type === 'data' ? `data.${m.path.join('.')}` : `${m.type}:${m.key}`;

/**
 * The value column and any join, for one metric. Every user value goes in as a parameter; only
 * fixed SQL is interpolated.
 */
function valueSql(m: LeaderboardMetric, params: unknown[]): { value: string; join: string; where: string } {
  switch (m.type) {
    case 'members':
      return { value: 'g.member_count::numeric', join: '', where: '' };
    case 'balance': {
      const p = params.push(m.key);
      return {
        value: 'COALESCE(b.amount, 0)::numeric',
        join: `LEFT JOIN group_balance b ON b.game_id = g.game_id AND b.group_id = g.group_id AND b.currency = $${p}`,
        where: '',
      };
    }
    case 'item': {
      const p = params.push(m.key);
      return {
        value: 'COALESCE(i.quantity, 0)::numeric',
        join: `LEFT JOIN group_item i ON i.game_id = g.game_id AND i.group_id = g.group_id AND i.item_key = $${p}`,
        where: '',
      };
    }
    case 'data': {
      const p = params.push(m.path);
      return {
        value: `(g.data #>> $${p}::text[])::numeric`,
        join: '',
        where: `AND jsonb_typeof(g.data #> $${p}::text[]) = 'number'`,
      };
    }
  }
}

const toEntry = (r: Row): LeaderboardEntry => ({
  rank: Number(r.rank),
  groupId: r.group_id,
  kind: r.kind,
  name: r.name,
  tag: r.tag,
  leaderId: r.leader_id,
  memberCount: r.member_count,
  value: Number(r.value),
});

/**
 * The ranked board as SQL: every group of the game (and kind) with a value, ranked. Ties are
 * broken by name for a stable order between pages.
 */
function rankedSql(m: LeaderboardMetric, gameId: string, kind: string | undefined, order: 'desc' | 'asc') {
  const params: unknown[] = [gameId];
  const v = valueSql(m, params);
  const kindWhere = kind ? `AND g.kind = $${params.push(kind)}` : '';
  const dir = order === 'asc' ? 'ASC' : 'DESC';
  const sql = `
    WITH board AS (
      SELECT g.group_id, g.kind, g.name, g.tag, g.leader_id, g.member_count, ${v.value} AS value
        FROM player_group g ${v.join}
       WHERE g.game_id = $1 ${kindWhere} ${v.where}
    ),
    ranked AS (
      SELECT board.*, RANK() OVER (ORDER BY value ${dir}) AS rank,
             ROW_NUMBER() OVER (ORDER BY value ${dir}, lower(name), group_id) AS pos,
             COUNT(*) OVER () AS total
        FROM board
    )`;
  return { sql, params };
}

export class GroupLeaderboards {
  constructor(
    private readonly pg: Pool,
    private readonly redis?: Redis,
  ) {}

  /** Reuse a result for a few seconds. A Redis hiccup just means computing it again. */
  private async cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (this.redis && this.redis.status === 'ready') {
      try {
        const hit = await this.redis.get(key);
        if (hit) return JSON.parse(hit) as T;
      } catch {
        // fall through
      }
    }
    const value = await compute();
    if (this.redis && this.redis.status === 'ready') {
      this.redis.set(key, JSON.stringify(value), 'EX', LEADERBOARD_CACHE_SECONDS).catch(() => undefined);
    }
    return value;
  }

  async board(
    gameId: string,
    q: { by: LeaderboardMetric; kind?: string; order: 'desc' | 'asc'; sort?: BoardSort; sortOrder?: 'asc' | 'desc'; search?: string; limit: number; offset: number },
  ): Promise<Leaderboard> {
    const by = metricName(q.by);
    const sort = q.sort ?? 'rank';
    const sortOrder = q.sortOrder ?? 'asc';
    const key = `glb:${gameId}:${q.kind ?? '*'}:${by}:${q.order}:${sort}:${sortOrder}:${q.search ?? ''}:${q.limit}:${q.offset}`;
    return this.cached(key, async () => {
      const { sql, params } = rankedSql(q.by, gameId, q.kind, q.order);
      let filter = '';
      if (q.search) {
        const p = params.push(`${q.search.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        filter = `WHERE lower(name) LIKE $${p}`;
      }
      const lp = params.push(q.limit);
      const op = params.push(q.offset);
      // total = the whole board; matched = rows after the name filter (for paging a search).
      const r = await this.pg.query(
        `${sql}
         SELECT ranked.*, COUNT(*) OVER () AS matched FROM ranked ${filter}
          ORDER BY ${BOARD_COLUMNS[sort]} ${sortOrder === 'desc' ? 'DESC' : 'ASC'}, pos LIMIT $${lp} OFFSET $${op}`,
        params,
      );
      let total = r.rows[0] ? Number(q.search ? r.rows[0].matched : r.rows[0].total) : 0;
      if (!r.rows[0] && q.offset > 0) {
        // Past the end: still report how many there are.
        const c = await this.pg.query(`${sql} SELECT count(*) FROM ranked ${filter}`, params.slice(0, params.length - 2));
        total = Number(c.rows[0].count);
      }
      return { by, order: q.order, kind: q.kind ?? null, total, limit: q.limit, offset: q.offset, items: r.rows.map(toEntry) };
    });
  }

  async rankOf(
    gameId: string,
    groupId: string,
    q: { by: LeaderboardMetric; kind?: string; order: 'desc' | 'asc'; around: number },
  ): Promise<GroupRank> {
    const by = metricName(q.by);
    const key = `glr:${gameId}:${groupId}:${q.kind ?? '*'}:${by}:${q.order}:${q.around}`;
    return this.cached(key, async () => {
      const exists = await this.pg.query(`SELECT 1 FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
      if (!exists.rows[0]) throw GroupErrors.notFound(groupId);
      const { sql, params } = rankedSql(q.by, gameId, q.kind, q.order);
      const gp = params.push(groupId);
      const ap = params.push(q.around);
      const r = await this.pg.query(
        `${sql},
         me AS (SELECT pos, total FROM ranked WHERE group_id = $${gp})
         SELECT ranked.*, (ranked.group_id = $${gp}) AS is_me FROM ranked, me
          WHERE ranked.pos BETWEEN me.pos - $${ap} AND me.pos + $${ap}
          ORDER BY ranked.pos`,
        params,
      );
      const me = r.rows.find((x) => x.is_me);
      if (!me) {
        // Not on the board (no value for this metric). Still say how big the board is.
        const c = await this.pg.query(`${sql} SELECT count(*) FROM ranked`, params.slice(0, params.length - 2));
        return { by, groupId, rank: null, value: null, total: Number(c.rows[0].count), around: [] };
      }
      return { by, groupId, rank: Number(me.rank), value: Number(me.value), total: Number(me.total), around: q.around > 0 ? r.rows.map(toEntry) : [] };
    });
  }
}
