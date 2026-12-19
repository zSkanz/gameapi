import type { Pool, PoolClient } from 'pg';
import { orderBy, type SortColumns, type SortOrder } from '../../core/http/sorting';
import type { GROUP_SORTS } from './groups.schemas';

const GROUP_COLUMNS: SortColumns<(typeof GROUP_SORTS)[number]> = {
  group: ['lower(g.name)', 'asc'],
  kind: ['g.kind', 'asc'],
  members: ['g.member_count', 'desc'],
  leader: ['g.leader_id', 'asc'],
  created: ['g.created_at', 'desc'],
};
import { Errors, type AppError } from '../../core/errors/app-error';
import { paginate, withTx, type Queryable } from '../../core/db/tx';
import { fingerprint } from '../../core/idempotency/idempotency';
import { GroupErrors } from './groups.errors';
import { LEADER_RANK, LEADER_ROLE_ID, type RoleInput } from './groups.schemas';

export interface GroupRole {
  roleId: string;
  name: string;
  rank: number;
  permissions: string[];
}

export interface Group {
  groupId: string;
  kind: string;
  name: string;
  tag: string | null;
  leaderId: string;
  defaultRoleId: string;
  maxMembers: number | null;
  memberCount: number;
  data: Record<string, unknown>;
  dataVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface GroupDetail extends Group {
  roles: GroupRole[];
  balances: Record<string, number>;
}

export interface GroupMember {
  playerId: string;
  roleId: string;
  roleName: string;
  rank: number;
  isLeader: boolean;
  joinedAt: string;
}

/** Who is acting inside the group. null = the game server itself (full power). */
interface Actor {
  playerId: string;
  rank: number;
  permissions: string[];
  isLeader: boolean;
}

type Row = Record<string, any>;

const MAX_DATA_BYTES = 65_536;

const GROUP_COLS = `g.group_id, g.kind, g.name, g.tag, g.leader_id, g.default_role_id, g.max_members, g.member_count,
  g.data, g.data_version, g.created_at, g.updated_at`;

const toGroup = (r: Row): Group => ({
  groupId: r.group_id,
  kind: r.kind,
  name: r.name,
  tag: r.tag,
  leaderId: r.leader_id,
  defaultRoleId: r.default_role_id,
  maxMembers: r.max_members,
  memberCount: r.member_count,
  data: r.data,
  dataVersion: r.data_version,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

const toRole = (r: Row): GroupRole => ({ roleId: r.role_id, name: r.name, rank: r.rank, permissions: r.permissions });

const toMember = (r: Row, leaderId: string): GroupMember => ({
  playerId: r.player_id,
  roleId: r.role_id,
  roleName: r.role_name,
  rank: r.rank,
  isLeader: r.player_id === leaderId,
  joinedAt: new Date(r.joined_at).toISOString(),
});

/** Map unique/check violations to domain errors; anything else is rethrown unchanged. */
function mapPgError(err: unknown, map: Record<string, () => AppError>): never {
  const e = err as { code?: string; constraint?: string };
  if ((e.code === '23505' || e.code === '23514' || e.code === '23503') && e.constraint && map[e.constraint]) throw map[e.constraint]!();
  if (e.code === '23514' && e.constraint?.startsWith('player_group_data_check')) throw GroupErrors.dataTooLarge();
  throw err;
}

function assertDataSize(data: unknown): void {
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) throw GroupErrors.dataTooLarge();
}

// ---- actor rules ---------------------------------------------------------------------------

function allow(actor: Actor | null, perm: string): void {
  if (!actor || actor.isLeader || actor.permissions.includes('*') || actor.permissions.includes(perm)) return;
  throw GroupErrors.actorForbidden(`Your group role is missing the "${perm}" permission.`);
}

/** The actor may only act on members/roles ranked strictly below its own rank. */
function outranks(actor: Actor | null, rank: number): void {
  if (!actor || actor.isLeader) return;
  if (rank >= actor.rank) throw GroupErrors.actorForbidden('You can only act on members and roles ranked below you.');
}

/** A role the actor creates or edits can't carry permissions the actor lacks. */
function grantable(actor: Actor | null, perms: readonly string[]): void {
  if (!actor || actor.isLeader || actor.permissions.includes('*')) return;
  const missing = perms.filter((p) => p === '*' || !actor.permissions.includes(p));
  if (missing.length) throw GroupErrors.actorForbidden(`You cannot grant permissions you do not hold: ${missing.join(', ')}.`);
}

function requireLeader(actor: Actor | null, what: string): void {
  if (actor && !actor.isLeader) throw GroupErrors.actorForbidden(`Only the leader can ${what}.`);
}

/**
 * Groups repository. Every membership/role change runs in a short transaction that locks the
 * group row, so concurrent joins, kicks and promotions on one group are serialized (member
 * limits, the single-leader rule and rank checks can't race). Different groups never block
 * each other. Balances and inventory lock only their own row, and are exactly-once with an
 * Idempotency-Key.
 */
export class GroupsRepository {
  constructor(private readonly pg: Pool) {}

  // ---- helpers ----------------------------------------------------------------------------

  private async lockGroup(c: PoolClient, gameId: string, groupId: string): Promise<Group> {
    const r = await c.query(`SELECT ${GROUP_COLS} FROM player_group g WHERE g.game_id = $1 AND g.group_id = $2 FOR UPDATE`, [gameId, groupId]);
    if (!r.rows[0]) throw GroupErrors.notFound(groupId);
    return toGroup(r.rows[0]);
  }

  private async member(db: Queryable, gameId: string, groupId: string, playerId: string): Promise<Row | null> {
    const r = await db.query(
      `SELECT m.player_id, m.role_id, r.name AS role_name, r.rank, r.permissions, m.joined_at
         FROM group_member m JOIN group_role r USING (game_id, group_id, role_id)
        WHERE m.game_id = $1 AND m.group_id = $2 AND m.player_id = $3`,
      [gameId, groupId, playerId],
    );
    return r.rows[0] ?? null;
  }

  private async actor(db: Queryable, gameId: string, group: Pick<Group, 'groupId' | 'leaderId'>, actorId?: string): Promise<Actor | null> {
    if (!actorId) return null;
    const m = await this.member(db, gameId, group.groupId, actorId);
    if (!m) throw GroupErrors.actorNotMember(actorId);
    return { playerId: actorId, rank: m.rank, permissions: m.permissions, isLeader: actorId === group.leaderId };
  }

  private async role(db: Queryable, gameId: string, groupId: string, roleId: string): Promise<GroupRole> {
    const r = await db.query(`SELECT role_id, name, rank, permissions FROM group_role WHERE game_id = $1 AND group_id = $2 AND role_id = $3`, [
      gameId,
      groupId,
      roleId,
    ]);
    if (!r.rows[0]) throw GroupErrors.roleNotFound(roleId);
    return toRole(r.rows[0]);
  }

  /** Claim an Idempotency-Key inside the caller's transaction; replay the stored response. */
  private async once<T extends object>(c: PoolClient, gameId: string, eventId: string, fp: string, fn: () => Promise<T>): Promise<T & { replayed: boolean }> {
    const claim = await c.query(`INSERT INTO group_event (game_id, event_id, fingerprint) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1`, [
      gameId,
      eventId,
      fp,
    ]);
    if (claim.rowCount === 0) {
      const prev = await c.query(`SELECT fingerprint, response FROM group_event WHERE game_id = $1 AND event_id = $2`, [gameId, eventId]);
      if (prev.rows[0]?.fingerprint !== fp) throw Errors.idempotencyKeyReused();
      return { ...(prev.rows[0].response as T), replayed: true };
    }
    const result = await fn();
    await c.query(`UPDATE group_event SET response = $3 WHERE game_id = $1 AND event_id = $2`, [gameId, eventId, JSON.stringify(result)]);
    return { ...result, replayed: false };
  }

  // ---- groups -----------------------------------------------------------------------------

  async create(
    gameId: string,
    input: {
      kind: string;
      name: string;
      tag?: string | null;
      leaderId: string;
      maxMembers?: number | null;
      data?: Record<string, unknown>;
      roles?: RoleInput[];
      defaultRoleId?: string;
    },
    eventId: string,
    createdBy: string,
  ): Promise<GroupDetail & { replayed: boolean }> {
    const data = input.data ?? {};
    assertDataSize(data);
    const custom = input.roles ?? [{ roleId: 'member', name: 'Member', rank: 1, permissions: [] }];
    const roles: GroupRole[] = [{ roleId: LEADER_ROLE_ID, name: 'Leader', rank: LEADER_RANK, permissions: ['*'] }, ...custom].sort(
      (a, b) => b.rank - a.rank,
    );
    const defaultRoleId = input.defaultRoleId ?? custom.reduce((lo, r) => (r.rank < lo.rank ? r : lo)).roleId;
    const fp = fingerprint(gameId, 'group', 'create', input);

    try {
      return await withTx(this.pg, (c) =>
        this.once(c, gameId, eventId, fp, async () => {
          // One statement: group + roles + the leader's membership (FKs are checked at its end).
          const r = await c.query(
            `WITH g AS (
               INSERT INTO player_group (game_id, kind, name, tag, leader_id, default_role_id, max_members, member_count, data, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9)
               RETURNING *
             ), r AS (
               INSERT INTO group_role (game_id, group_id, role_id, name, rank, permissions)
               SELECT g.game_id, g.group_id, x.role_id, x.name, x.rank, ARRAY(SELECT jsonb_array_elements_text(x.permissions))
                 FROM g, jsonb_to_recordset($10::jsonb) AS x(role_id text, name text, rank int, permissions jsonb)
             ), m AS (
               INSERT INTO group_member (game_id, group_id, kind, player_id, role_id)
               SELECT g.game_id, g.group_id, g.kind, g.leader_id, '${LEADER_ROLE_ID}' FROM g
             )
             SELECT ${GROUP_COLS} FROM g`,
            [
              gameId,
              input.kind,
              input.name,
              input.tag ?? null,
              input.leaderId,
              defaultRoleId,
              input.maxMembers ?? null,
              JSON.stringify(data),
              createdBy,
              JSON.stringify(roles.map((x) => ({ role_id: x.roleId, name: x.name, rank: x.rank, permissions: x.permissions }))),
            ],
          );
          return { ...toGroup(r.rows[0]), roles, balances: {} };
        }),
      );
    } catch (err) {
      mapPgError(err, {
        player_group_name_uidx: () => GroupErrors.nameTaken(input.kind, input.name),
        group_member_kind_uidx: () => GroupErrors.alreadyInGroup(input.leaderId, input.kind),
      });
    }
  }

  /** Group + roles + balances in one round trip. */
  async get(gameId: string, groupId: string): Promise<GroupDetail> {
    const r = await this.pg.query(
      `SELECT ${GROUP_COLS},
         (SELECT coalesce(json_agg(json_build_object('roleId', role_id, 'name', name, 'rank', rank, 'permissions', permissions) ORDER BY rank DESC), '[]')
            FROM group_role x WHERE x.game_id = g.game_id AND x.group_id = g.group_id) AS roles,
         (SELECT coalesce(json_object_agg(currency, amount), '{}')
            FROM group_balance b WHERE b.game_id = g.game_id AND b.group_id = g.group_id) AS balances
       FROM player_group g WHERE g.game_id = $1 AND g.group_id = $2`,
      [gameId, groupId],
    );
    if (!r.rows[0]) throw GroupErrors.notFound(groupId);
    return { ...toGroup(r.rows[0]), roles: r.rows[0].roles, balances: r.rows[0].balances };
  }

  async list(
    gameId: string,
    q: { kind?: string; search?: string; limit: number; offset: number; sort?: (typeof GROUP_SORTS)[number]; order?: SortOrder },
  ): Promise<{ items: Group[]; total: number }> {
    const where = ['g.game_id = $1'];
    const params: unknown[] = [gameId];
    if (q.kind) {
      params.push(q.kind);
      where.push(`g.kind = $${params.length}`);
    }
    if (q.search) {
      params.push(`${q.search.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      where.push(`lower(g.name) LIKE $${params.length}`);
    }
    const w = where.join(' AND ');
    const n = params.length;
    const { rows, total } = await paginate(
      this.pg,
      `SELECT ${GROUP_COLS}, COUNT(*) OVER() AS total FROM player_group g WHERE ${w}
        ORDER BY ${orderBy(GROUP_COLUMNS, q, 'created', 'g.group_id')} LIMIT $${n + 1} OFFSET $${n + 2}`,
      `SELECT count(*) FROM player_group g WHERE ${w}`,
      params,
      q.limit,
      q.offset,
    );
    return { items: rows.map(toGroup), total };
  }

  async update(
    gameId: string,
    groupId: string,
    b: { actorId?: string; name?: string; tag?: string | null; maxMembers?: number | null; defaultRoleId?: string },
  ): Promise<GroupDetail> {
    try {
      await withTx(this.pg, async (c) => {
        const g = await this.lockGroup(c, gameId, groupId);
        const actor = await this.actor(c, gameId, g, b.actorId);
        allow(actor, 'edit_info');
        if (b.defaultRoleId !== undefined) {
          const role = await this.role(c, gameId, groupId, b.defaultRoleId);
          if (role.rank === LEADER_RANK) throw GroupErrors.protectedRole(role.roleId);
        }
        await c.query(
          `UPDATE player_group SET
             name = COALESCE($3, name),
             tag = CASE WHEN $4::boolean THEN $5 ELSE tag END,
             max_members = CASE WHEN $6::boolean THEN $7 ELSE max_members END,
             default_role_id = COALESCE($8, default_role_id),
             updated_at = now()
           WHERE game_id = $1 AND group_id = $2`,
          [gameId, groupId, b.name ?? null, b.tag !== undefined, b.tag ?? null, b.maxMembers !== undefined, b.maxMembers ?? null, b.defaultRoleId ?? null],
        );
      });
    } catch (err) {
      mapPgError(err, { player_group_name_uidx: () => GroupErrors.nameTaken('', b.name ?? '') });
    }
    return this.get(gameId, groupId);
  }

  async disband(gameId: string, groupId: string, actorId?: string): Promise<{ groupId: string; disbanded: true }> {
    await withTx(this.pg, async (c) => {
      const g = await this.lockGroup(c, gameId, groupId);
      requireLeader(await this.actor(c, gameId, g, actorId), 'disband the group');
      await c.query(`DELETE FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
    });
    return { groupId, disbanded: true };
  }

  /**
   * Write custom data in one statement. replace: the object becomes `data`. merge: top-level
   * keys are set; a key set to null is removed. expectedVersion makes it a compare-and-set.
   */
  async writeData(
    gameId: string,
    groupId: string,
    mode: 'replace' | 'merge',
    b: { actorId?: string; data: Record<string, unknown>; expectedVersion?: number },
  ): Promise<{ groupId: string; data: Record<string, unknown>; dataVersion: number }> {
    assertDataSize(b.data);
    if (b.actorId) {
      const g = await this.pg.query(`SELECT leader_id FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
      if (!g.rows[0]) throw GroupErrors.notFound(groupId);
      allow(await this.actor(this.pg, gameId, { groupId, leaderId: g.rows[0].leader_id }, b.actorId), 'edit_data');
    }
    const removed = mode === 'merge' ? Object.keys(b.data).filter((k) => b.data[k] === null) : [];
    const set = mode === 'replace' ? '$3::jsonb' : '(data || $3::jsonb) - $5::text[]';
    let r;
    try {
      r = await this.pg.query(
        `UPDATE player_group SET data = ${set}, data_version = data_version + 1, updated_at = now()
          WHERE game_id = $1 AND group_id = $2 AND ($4::int IS NULL OR data_version = $4)
          RETURNING data, data_version`,
        [gameId, groupId, JSON.stringify(b.data), b.expectedVersion ?? null, ...(mode === 'merge' ? [removed] : [])],
      );
    } catch (err) {
      mapPgError(err, {});
    }
    if (!r.rows[0]) {
      const cur = await this.pg.query(`SELECT data_version FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
      if (!cur.rows[0]) throw GroupErrors.notFound(groupId);
      throw GroupErrors.versionMismatch(cur.rows[0].data_version);
    }
    return { groupId, data: r.rows[0].data, dataVersion: r.rows[0].data_version };
  }

  // ---- members ----------------------------------------------------------------------------

  async members(gameId: string, groupId: string, q: { roleId?: string; limit: number; offset: number }): Promise<{ items: GroupMember[]; total: number }> {
    const g = await this.pg.query(`SELECT leader_id FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
    if (!g.rows[0]) throw GroupErrors.notFound(groupId);
    const params: unknown[] = [gameId, groupId];
    let extra = '';
    if (q.roleId) {
      params.push(q.roleId);
      extra = ` AND m.role_id = $3`;
    }
    const n = params.length;
    const { rows, total } = await paginate(
      this.pg,
      `SELECT m.player_id, m.role_id, r.name AS role_name, r.rank, m.joined_at, COUNT(*) OVER() AS total
         FROM group_member m JOIN group_role r USING (game_id, group_id, role_id)
        WHERE m.game_id = $1 AND m.group_id = $2${extra}
        ORDER BY r.rank DESC, m.joined_at, m.player_id LIMIT $${n + 1} OFFSET $${n + 2}`,
      `SELECT count(*) FROM group_member m WHERE m.game_id = $1 AND m.group_id = $2${extra}`,
      params,
      q.limit,
      q.offset,
    );
    return { items: rows.map((r) => toMember(r, g.rows[0].leader_id)), total };
  }

  async addMember(gameId: string, groupId: string, b: { actorId?: string; playerId: string; roleId?: string }): Promise<GroupMember> {
    try {
      return await withTx(this.pg, async (c) => {
        const g = await this.lockGroup(c, gameId, groupId);
        const actor = await this.actor(c, gameId, g, b.actorId);
        allow(actor, 'invite');
        const role = await this.role(c, gameId, groupId, b.roleId ?? g.defaultRoleId);
        if (role.rank === LEADER_RANK) throw GroupErrors.protectedRole(role.roleId);
        outranks(actor, role.rank);
        if (g.maxMembers !== null && g.memberCount >= g.maxMembers) {
          if (await this.member(c, gameId, groupId, b.playerId)) throw GroupErrors.alreadyInGroup(b.playerId, g.kind);
          throw GroupErrors.full(g.maxMembers);
        }
        const r = await c.query(
          `WITH m AS (
             INSERT INTO group_member (game_id, group_id, kind, player_id, role_id) VALUES ($1, $2, $3, $4, $5) RETURNING joined_at
           ), u AS (
             UPDATE player_group SET member_count = member_count + 1, updated_at = now() WHERE game_id = $1 AND group_id = $2
           )
           SELECT joined_at FROM m`,
          [gameId, groupId, g.kind, b.playerId, role.roleId],
        );
        return { playerId: b.playerId, roleId: role.roleId, roleName: role.name, rank: role.rank, isLeader: false, joinedAt: new Date(r.rows[0].joined_at).toISOString() };
      });
    } catch (err) {
      mapPgError(err, {
        group_member_pkey: () => GroupErrors.alreadyInGroup(b.playerId, ''),
        group_member_kind_uidx: () => GroupErrors.alreadyInGroup(b.playerId, ''),
      });
    }
  }

  /** Kick (actor removes someone ranked below) or leave (actorId === playerId). */
  async removeMember(gameId: string, groupId: string, playerId: string, actorId?: string): Promise<{ groupId: string; playerId: string; removed: true }> {
    await withTx(this.pg, async (c) => {
      const g = await this.lockGroup(c, gameId, groupId);
      const target = await this.member(c, gameId, groupId, playerId);
      if (!target) throw GroupErrors.memberNotFound(playerId);
      if (playerId === g.leaderId) throw GroupErrors.leaderMustTransfer();
      if (actorId !== playerId) {
        const actor = await this.actor(c, gameId, g, actorId);
        allow(actor, 'kick');
        outranks(actor, target.rank);
      }
      await c.query(
        `WITH d AS (DELETE FROM group_member WHERE game_id = $1 AND group_id = $2 AND player_id = $3 RETURNING 1)
         UPDATE player_group SET member_count = member_count - (SELECT count(*) FROM d), updated_at = now()
          WHERE game_id = $1 AND group_id = $2`,
        [gameId, groupId, playerId],
      );
    });
    return { groupId, playerId, removed: true };
  }

  /** Set a member's role: explicit roleId, or the next rank up/down. */
  async changeRole(
    gameId: string,
    groupId: string,
    playerId: string,
    to: { roleId: string } | { step: 'promote' | 'demote' },
    actorId?: string,
  ): Promise<GroupMember & { previousRoleId: string }> {
    return withTx(this.pg, async (c) => {
      const g = await this.lockGroup(c, gameId, groupId);
      const target = await this.member(c, gameId, groupId, playerId);
      if (!target) throw GroupErrors.memberNotFound(playerId);
      if (playerId === g.leaderId) throw GroupErrors.leaderMustTransfer();
      const actor = await this.actor(c, gameId, g, actorId);
      allow(actor, 'manage_ranks');
      outranks(actor, target.rank);

      let role: GroupRole;
      if ('roleId' in to) {
        role = await this.role(c, gameId, groupId, to.roleId);
      } else {
        const up = to.step === 'promote';
        const r = await c.query(
          `SELECT role_id, name, rank, permissions FROM group_role
            WHERE game_id = $1 AND group_id = $2 AND rank ${up ? '>' : '<'} $3 AND rank < ${LEADER_RANK}
            ORDER BY rank ${up ? 'ASC' : 'DESC'} LIMIT 1`,
          [gameId, groupId, target.rank],
        );
        if (!r.rows[0]) throw GroupErrors.rankLimit(to.step);
        role = toRole(r.rows[0]);
      }
      if (role.rank === LEADER_RANK) throw GroupErrors.protectedRole(role.roleId);
      outranks(actor, role.rank);
      await c.query(`UPDATE group_member SET role_id = $4 WHERE game_id = $1 AND group_id = $2 AND player_id = $3`, [gameId, groupId, playerId, role.roleId]);
      return {
        playerId,
        roleId: role.roleId,
        roleName: role.name,
        rank: role.rank,
        isLeader: false,
        joinedAt: new Date(target.joined_at).toISOString(),
        previousRoleId: target.role_id,
      };
    });
  }

  /** Make another member the leader. The old leader drops to the highest non-leader role. */
  async transferLeadership(
    gameId: string,
    groupId: string,
    playerId: string,
    actorId?: string,
  ): Promise<{ groupId: string; leaderId: string; previousLeaderId: string; previousLeaderRoleId: string | null }> {
    return withTx(this.pg, async (c) => {
      const g = await this.lockGroup(c, gameId, groupId);
      requireLeader(await this.actor(c, gameId, g, actorId), 'transfer leadership');
      if (playerId === g.leaderId) return { groupId, leaderId: playerId, previousLeaderId: playerId, previousLeaderRoleId: null };
      if (!(await this.member(c, gameId, groupId, playerId))) throw GroupErrors.memberNotFound(playerId);
      const next = await c.query(
        `SELECT role_id FROM group_role WHERE game_id = $1 AND group_id = $2 AND rank < ${LEADER_RANK} ORDER BY rank DESC LIMIT 1`,
        [gameId, groupId],
      );
      const demoteTo: string = next.rows[0].role_id;
      await c.query(
        `WITH a AS (UPDATE group_member SET role_id = $5 WHERE game_id = $1 AND group_id = $2 AND player_id = $3),
              b AS (UPDATE group_member SET role_id = '${LEADER_ROLE_ID}' WHERE game_id = $1 AND group_id = $2 AND player_id = $4)
         UPDATE player_group SET leader_id = $4, updated_at = now() WHERE game_id = $1 AND group_id = $2`,
        [gameId, groupId, g.leaderId, playerId, demoteTo],
      );
      return { groupId, leaderId: playerId, previousLeaderId: g.leaderId, previousLeaderRoleId: demoteTo };
    });
  }

  /** Every group a player belongs to in this game (one per kind). */
  async playerGroups(gameId: string, playerId: string): Promise<Array<Pick<Group, 'groupId' | 'kind' | 'name' | 'tag'> & Omit<GroupMember, 'playerId'>>> {
    const r = await this.pg.query(
      `SELECT g.group_id, g.kind, g.name, g.tag, g.leader_id, m.player_id, m.role_id, r.name AS role_name, r.rank, m.joined_at
         FROM group_member m
         JOIN player_group g ON g.game_id = m.game_id AND g.group_id = m.group_id
         JOIN group_role r ON r.game_id = m.game_id AND r.group_id = m.group_id AND r.role_id = m.role_id
        WHERE m.game_id = $1 AND m.player_id = $2
        ORDER BY g.kind`,
      [gameId, playerId],
    );
    return r.rows.map((x) => {
      const { playerId: _p, ...m } = toMember(x, x.leader_id);
      return { groupId: x.group_id, kind: x.kind, name: x.name, tag: x.tag, ...m };
    });
  }

  // ---- roles ------------------------------------------------------------------------------

  async roles(gameId: string, groupId: string): Promise<GroupRole[]> {
    return (await this.get(gameId, groupId)).roles;
  }

  async createRole(gameId: string, groupId: string, b: RoleInput & { actorId?: string }): Promise<GroupRole> {
    try {
      return await withTx(this.pg, async (c) => {
        const g = await this.lockGroup(c, gameId, groupId);
        const actor = await this.actor(c, gameId, g, b.actorId);
        allow(actor, 'manage_roles');
        outranks(actor, b.rank);
        grantable(actor, b.permissions);
        await c.query(`INSERT INTO group_role (game_id, group_id, role_id, name, rank, permissions) VALUES ($1, $2, $3, $4, $5, $6)`, [
          gameId,
          groupId,
          b.roleId,
          b.name,
          b.rank,
          b.permissions,
        ]);
        return { roleId: b.roleId, name: b.name, rank: b.rank, permissions: b.permissions };
      });
    } catch (err) {
      mapPgError(err, {
        group_role_pkey: () => GroupErrors.roleExists(b.roleId),
        group_role_game_id_group_id_rank_key: () => GroupErrors.roleExists(b.roleId),
      });
    }
  }

  async updateRole(
    gameId: string,
    groupId: string,
    roleId: string,
    b: { actorId?: string; name?: string; rank?: number; permissions?: string[] },
  ): Promise<GroupRole> {
    try {
      return await withTx(this.pg, async (c) => {
        const g = await this.lockGroup(c, gameId, groupId);
        const role = await this.role(c, gameId, groupId, roleId);
        if (role.rank === LEADER_RANK) throw GroupErrors.protectedRole(roleId);
        const actor = await this.actor(c, gameId, g, b.actorId);
        allow(actor, 'manage_roles');
        outranks(actor, role.rank);
        if (b.rank !== undefined) outranks(actor, b.rank);
        if (b.permissions) grantable(actor, b.permissions);
        const r = await c.query(
          `UPDATE group_role SET name = COALESCE($4, name), rank = COALESCE($5, rank), permissions = COALESCE($6, permissions)
            WHERE game_id = $1 AND group_id = $2 AND role_id = $3 RETURNING role_id, name, rank, permissions`,
          [gameId, groupId, roleId, b.name ?? null, b.rank ?? null, b.permissions ?? null],
        );
        return toRole(r.rows[0]);
      });
    } catch (err) {
      mapPgError(err, { group_role_game_id_group_id_rank_key: () => GroupErrors.roleExists(roleId) });
    }
  }

  async deleteRole(gameId: string, groupId: string, roleId: string, b: { actorId?: string; reassignTo?: string }): Promise<{ roleId: string; deleted: true; reassigned: number }> {
    return withTx(this.pg, async (c) => {
      const g = await this.lockGroup(c, gameId, groupId);
      const role = await this.role(c, gameId, groupId, roleId);
      if (role.rank === LEADER_RANK || roleId === g.defaultRoleId) throw GroupErrors.protectedRole(roleId);
      const actor = await this.actor(c, gameId, g, b.actorId);
      allow(actor, 'manage_roles');
      outranks(actor, role.rank);
      let reassigned = 0;
      if (b.reassignTo) {
        const to = await this.role(c, gameId, groupId, b.reassignTo);
        if (to.rank === LEADER_RANK || to.roleId === roleId) throw GroupErrors.protectedRole(to.roleId);
        outranks(actor, to.rank);
        const u = await c.query(`UPDATE group_member SET role_id = $4 WHERE game_id = $1 AND group_id = $2 AND role_id = $3`, [gameId, groupId, roleId, to.roleId]);
        reassigned = u.rowCount ?? 0;
      } else {
        const n = await c.query(`SELECT 1 FROM group_member WHERE game_id = $1 AND group_id = $2 AND role_id = $3 LIMIT 1`, [gameId, groupId, roleId]);
        if (n.rows[0]) throw GroupErrors.roleInUse(roleId);
      }
      await c.query(`DELETE FROM group_role WHERE game_id = $1 AND group_id = $2 AND role_id = $3`, [gameId, groupId, roleId]);
      return { roleId, deleted: true, reassigned };
    });
  }

  // ---- balances & inventory ---------------------------------------------------------------

  /**
   * Add to / take from a counter row (balance or item quantity), exactly once per
   * Idempotency-Key. Only that row is locked, so a busy group bank never blocks membership.
   */
  async adjust(
    kind: 'balance' | 'item',
    gameId: string,
    groupId: string,
    key: string,
    b: { actorId?: string; delta: number },
    eventId: string,
  ): Promise<{ groupId: string; key: string; delta: number; value: number; replayed: boolean }> {
    const t = kind === 'balance' ? { table: 'group_balance', col: 'currency', val: 'amount' } : { table: 'group_item', col: 'item_key', val: 'quantity' };
    const perm = kind === 'balance' ? (b.delta > 0 ? 'deposit' : 'withdraw') : b.delta > 0 ? 'inventory_deposit' : 'inventory_withdraw';
    const fp = fingerprint(gameId, `${groupId}/${kind}/${key}`, 'adjust', b);
    const touch = kind === 'item' ? ', updated_at = now()' : '';
    try {
      return await withTx(this.pg, (c) =>
        this.once(c, gameId, eventId, fp, async () => {
          if (b.actorId) {
            const g = await c.query(`SELECT leader_id FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
            if (!g.rows[0]) throw GroupErrors.notFound(groupId);
            allow(await this.actor(c, gameId, { groupId, leaderId: g.rows[0].leader_id }, b.actorId), perm);
          }
          const r =
            b.delta > 0
              ? await c.query(
                  `INSERT INTO ${t.table} AS x (game_id, group_id, ${t.col}, ${t.val}) VALUES ($1, $2, $3, $4)
                   ON CONFLICT (game_id, group_id, ${t.col}) DO UPDATE SET ${t.val} = x.${t.val} + EXCLUDED.${t.val}${touch}
                   RETURNING ${t.val} AS v`,
                  [gameId, groupId, key, b.delta],
                )
              : await c.query(
                  `UPDATE ${t.table} SET ${t.val} = ${t.val} + $4${touch}
                    WHERE game_id = $1 AND group_id = $2 AND ${t.col} = $3 AND ${t.val} >= -$4::bigint
                    RETURNING ${t.val} AS v`,
                  [gameId, groupId, key, b.delta],
                );
          if (!r.rows[0]) {
            const cur = await c.query(
              `SELECT (SELECT ${t.val} FROM ${t.table} WHERE game_id = $1 AND group_id = $2 AND ${t.col} = $3) AS v,
                      EXISTS (SELECT 1 FROM player_group WHERE game_id = $1 AND group_id = $2) AS exists`,
              [gameId, groupId, key],
            );
            if (!cur.rows[0].exists) throw GroupErrors.notFound(groupId);
            throw GroupErrors.insufficient(kind === 'balance' ? 'funds' : 'items', Number(cur.rows[0].v ?? 0));
          }
          return { groupId, key, delta: b.delta, value: Number(r.rows[0].v) };
        }),
      );
    } catch (err) {
      mapPgError(err, { [`${t.table}_game_id_group_id_fkey`]: () => GroupErrors.notFound(groupId) });
    }
  }

  async inventory(gameId: string, groupId: string, limit: number, offset: number): Promise<{ items: { itemKey: string; quantity: number }[]; total: number }> {
    const { rows, total } = await paginate(
      this.pg,
      `SELECT item_key, quantity, COUNT(*) OVER() AS total FROM group_item
        WHERE game_id = $1 AND group_id = $2 AND quantity > 0 ORDER BY item_key LIMIT $3 OFFSET $4`,
      `SELECT count(*) FROM group_item WHERE game_id = $1 AND group_id = $2 AND quantity > 0`,
      [gameId, groupId],
      limit,
      offset,
    );
    if (total === 0) {
      const g = await this.pg.query(`SELECT 1 FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, groupId]);
      if (!g.rows[0]) throw GroupErrors.notFound(groupId);
    }
    return { items: rows.map((r) => ({ itemKey: String(r.item_key), quantity: Number(r.quantity) })), total };
  }
}
