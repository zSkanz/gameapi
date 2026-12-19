import type { FastifyInstance, FastifyRequest, RouteShorthandOptions } from 'fastify';
import { sortDoc } from '../../core/http/sorting';
import { z } from 'zod';
import { ok } from '../../core/http/envelope';
import { ListQuery, parseBody, parseInput } from '../../core/http/validation';
import { requireGame, requireIdempotencyKey } from '../../core/http/guards';
import type { RouteDoc } from '../../core/docs/types';
import type { GroupsRepository } from './groups.repository';
import { GroupLeaderboards, LEADERBOARD_CACHE_SECONDS } from './groups.leaderboard';
import * as S from './groups.schemas';

const P = {
  gameId: 'Game identifier (path).',
  groupId: 'Group id (UUID returned on create).',
  playerId: 'Player id, e.g. the Roblox UserId as a string.',
  roleId: 'Role id inside the group.',
  currency: 'Currency key, e.g. "coins".',
  itemKey: 'Item key, e.g. "dragon-sword".',
};
const ACTOR =
  ' Optional actorId: the player doing it. When set, the API enforces their group role (permission + rank); without it the game server acts with full power.';

const G = { gameId: P.gameId, groupId: P.groupId };

const GROUP_EXAMPLE = {
  groupId: '0b8e6f1e-2c43-4f0e-9a51-3c1f1d2b7a10',
  kind: 'guild',
  name: 'Night Raiders',
  tag: 'NR',
  leaderId: '123456',
  defaultRoleId: 'member',
  maxMembers: 50,
  memberCount: 1,
  data: { serverId: 'a1b2c3', level: 1 },
  dataVersion: 1,
  createdAt: '2026-12-18T12:00:00.000Z',
  updatedAt: '2026-12-18T12:00:00.000Z',
  roles: [
    { roleId: 'leader', name: 'Leader', rank: 255, permissions: ['*'] },
    { roleId: 'officer', name: 'Officer', rank: 100, permissions: ['invite', 'kick', 'manage_ranks'] },
    { roleId: 'member', name: 'Member', rank: 1, permissions: ['deposit'] },
  ],
  balances: { coins: 2500 },
};
const MEMBER_EXAMPLE = { playerId: '987654', roleId: 'member', roleName: 'Member', rank: 1, isLeader: false, joinedAt: '2026-12-18T12:05:00.000Z' };

const doc = (d: RouteDoc): RouteShorthandOptions['config'] => ({ docs: { group: 'Groups', ...d } });
const read = [requireGame('groups:read')];
const write = [requireGame('groups:write')];
const actorQuery = z.object({ actorId: z.string().regex(/^[A-Za-z0-9:_.\-]{1,64}$/).optional(), reassignTo: z.string().optional() });
const pid = (req: FastifyRequest) => req.principal!.id;

/** Mounted by app.ts under /v1/games/:gameId/groups. */
export function registerGroupRoutes(app: FastifyInstance, repo: GroupsRepository): void {
  // ---- leaderboards ----
  const boards = new GroupLeaderboards(app.pg, app.redis);
  const BY =
    'by: members | balance:<currency> | item:<itemKey> | data.<field> (a number in the group data, e.g. data.power or data.stats.power; groups without it are left out). ' +
    'Ties share a rank (1, 2, 2, 4). order=desc (default, biggest first) or asc.';
  const ENTRY = { rank: 1, groupId: GROUP_EXAMPLE.groupId, kind: 'guild', name: 'Night Raiders', tag: 'NR', leaderId: '123456', memberCount: 42, value: 98000 };

  app.get(
    '/leaderboard',
    {
      preHandler: read,
      config: doc({
        summary:
          `Rank groups by any number. ${BY} Query: ?by=balance:coins&kind=guild&limit=50&offset=0&search=nig ` +
          `(search filters the page by name prefix; ranks stay the overall ranks). Results may be up to ${LEADERBOARD_CACHE_SECONDS} seconds old.`,
        params: { gameId: P.gameId },
        responseExample: { by: 'balance:coins', order: 'desc', kind: 'guild', total: 120, limit: 50, offset: 0, items: [ENTRY, { ...ENTRY, rank: 2, name: 'Iron Wolves', value: 75500 }] },
      }),
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok(await boards.board(gameId, parseInput(S.LeaderboardQuery, req.query)), req.id);
    },
  );

  app.get(
    '/:groupId/rank',
    {
      preHandler: read,
      config: doc({
        summary:
          `Where one group stands on a leaderboard. ${BY} Query: ?by=data.power&kind=guild&around=2 returns the 2 groups above and below too. ` +
          'rank is null when the group is not on that board.',
        params: G,
        responseExample: { by: 'data.power', groupId: GROUP_EXAMPLE.groupId, rank: 12, value: 4400, total: 120, around: [{ ...ENTRY, rank: 11, value: 4410 }, { ...ENTRY, rank: 12, value: 4400 }] },
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await boards.rankOf(gameId, groupId, parseInput(S.RankQuery, req.query)), req.id);
    },
  );

  // ---- groups ----
  app.post(
    '/',
    {
      preHandler: [requireGame('groups:write', { autoProvision: () => true }), requireIdempotencyKey('create group')],
      config: doc({
        summary:
          'Create a group (guild, clan, party...). The leader joins with the built-in "leader" role (rank 255). Without roles, a "member" role (rank 1) is created. kind defaults to "default"; a player can be in one group per kind.',
        idempotency: true,
        params: { gameId: P.gameId },
        body: S.CreateGroupBody,
        requestExample: {
          kind: 'guild',
          name: 'Night Raiders',
          tag: 'NR',
          leaderId: '123456',
          maxMembers: 50,
          data: { serverId: 'a1b2c3', level: 1 },
          roles: [
            { roleId: 'officer', name: 'Officer', rank: 100, permissions: ['invite', 'kick', 'manage_ranks'] },
            { roleId: 'member', name: 'Member', rank: 1, permissions: ['deposit'] },
          ],
        },
        responseExample: { ...GROUP_EXAMPLE, balances: {}, replayed: false },
      }),
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok(await repo.create(gameId, parseBody(S.CreateGroupBody, req.body), req.idempotencyKey!, pid(req)), req.id);
    },
  );

  app.get(
    '/',
    {
      preHandler: read,
      config: doc({
        summary: `List groups, newest first. Query: ?kind=guild&search=nig&limit=50&offset=0 (search matches the start of the name). ${sortDoc(S.GROUP_SORTS, 'created')}`,
        params: { gameId: P.gameId },
        responseExample: { total: 1, limit: 50, offset: 0, items: [{ ...GROUP_EXAMPLE, roles: undefined, balances: undefined }] },
      }),
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.ListGroupsQuery, req.query);
      const { items, total } = await repo.list(gameId, q);
      return ok({ total, limit: q.limit, offset: q.offset, items }, req.id);
    },
  );

  app.get(
    '/players/:playerId',
    {
      preHandler: read,
      config: doc({
        summary: 'The groups a player belongs to (at most one per kind), with their role in each.',
        params: { gameId: P.gameId, playerId: P.playerId },
        responseExample: [{ groupId: GROUP_EXAMPLE.groupId, kind: 'guild', name: 'Night Raiders', tag: 'NR', ...MEMBER_EXAMPLE, playerId: undefined }],
      }),
    },
    async (req) => {
      const { gameId, playerId } = parseInput(S.PlayerParams, req.params);
      return ok(await repo.playerGroups(gameId, playerId), req.id);
    },
  );

  app.get(
    '/:groupId',
    { preHandler: read, config: doc({ summary: 'Read a group: info, custom data, roles and balances.', params: G, responseExample: GROUP_EXAMPLE }) },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.get(gameId, groupId), req.id);
    },
  );

  app.patch(
    '/:groupId',
    {
      preHandler: write,
      config: doc({
        summary: `Change name, tag, maxMembers (null = unlimited) or defaultRoleId. Needs the edit_info permission.${ACTOR}`,
        params: G,
        body: S.UpdateGroupBody,
        requestExample: { actorId: '123456', tag: 'NRX', maxMembers: 100 },
        responseExample: GROUP_EXAMPLE,
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.update(gameId, groupId, parseBody(S.UpdateGroupBody, req.body)), req.id);
    },
  );

  app.delete(
    '/:groupId',
    {
      preHandler: write,
      config: doc({
        summary: 'Disband the group (members, roles, balances and inventory are deleted). Query ?actorId= must be the leader when set.',
        params: G,
        responseExample: { groupId: GROUP_EXAMPLE.groupId, disbanded: true },
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.disband(gameId, groupId, parseInput(actorQuery, req.query).actorId), req.id);
    },
  );

  // ---- custom data ----
  for (const mode of ['replace', 'merge'] as const) {
    const handler = async (req: FastifyRequest) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.writeData(gameId, groupId, mode, parseBody(S.DataBody, req.body)), req.id);
    };
    const opts = {
      preHandler: write,
      config: doc({
        summary:
          mode === 'replace'
            ? `Replace the group's custom data (JSON object, up to 64 KB). expectedVersion makes it compare-and-set (409 on mismatch). Needs edit_data.${ACTOR}`
            : `Merge top-level keys into the group's custom data; a key set to null is removed. Same rules as PUT.${ACTOR}`,
        params: G,
        body: S.DataBody,
        requestExample: mode === 'replace' ? { data: { serverId: 'a1b2c3', level: 2 }, expectedVersion: 1 } : { data: { level: 3, motd: null } },
        responseExample: { groupId: GROUP_EXAMPLE.groupId, data: { serverId: 'a1b2c3', level: 2 }, dataVersion: 2 },
      }),
    };
    if (mode === 'replace') app.put('/:groupId/data', opts, handler);
    else app.patch('/:groupId/data', opts, handler);
  }

  // ---- members ----
  app.get(
    '/:groupId/members',
    {
      preHandler: read,
      config: doc({
        summary: 'List members, highest rank first. Query: ?roleId=officer&limit=100&offset=0.',
        params: G,
        responseExample: { total: 1, limit: 100, offset: 0, items: [MEMBER_EXAMPLE] },
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      const q = parseInput(S.MembersQuery, req.query);
      const { items, total } = await repo.members(gameId, groupId, q);
      return ok({ total, limit: q.limit, offset: q.offset, items }, req.id);
    },
  );

  app.post(
    '/:groupId/members',
    {
      preHandler: write,
      config: doc({
        summary: `Add a member (with roleId, or the group's default role). Fails if the group is full or the player is already in a group of this kind. Needs invite.${ACTOR}`,
        params: G,
        body: S.AddMemberBody,
        requestExample: { actorId: '123456', playerId: '987654' },
        responseExample: MEMBER_EXAMPLE,
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.addMember(gameId, groupId, parseBody(S.AddMemberBody, req.body)), req.id);
    },
  );

  app.delete(
    '/:groupId/members/:playerId',
    {
      preHandler: write,
      config: doc({
        summary: 'Remove a member. ?actorId equal to playerId means "leave"; another actorId needs kick and a higher rank. The leader must transfer leadership first.',
        params: { ...G, playerId: P.playerId },
        responseExample: { groupId: GROUP_EXAMPLE.groupId, playerId: '987654', removed: true },
      }),
    },
    async (req) => {
      const { gameId, groupId, playerId } = parseInput(S.MemberParams, req.params);
      return ok(await repo.removeMember(gameId, groupId, playerId, parseInput(actorQuery, req.query).actorId), req.id);
    },
  );

  app.post(
    '/:groupId/members/:playerId/role',
    {
      preHandler: write,
      config: doc({
        summary: `Set a member's role. Needs manage_ranks, and both the member and the new role must rank below the actor.${ACTOR}`,
        params: { ...G, playerId: P.playerId },
        body: S.SetRoleBody,
        requestExample: { actorId: '123456', roleId: 'officer' },
        responseExample: { ...MEMBER_EXAMPLE, roleId: 'officer', roleName: 'Officer', rank: 100, previousRoleId: 'member' },
      }),
    },
    async (req) => {
      const { gameId, groupId, playerId } = parseInput(S.MemberParams, req.params);
      const b = parseBody(S.SetRoleBody, req.body);
      return ok(await repo.changeRole(gameId, groupId, playerId, { roleId: b.roleId }, b.actorId), req.id);
    },
  );

  for (const step of ['promote', 'demote'] as const) {
    app.post(
      `/:groupId/members/:playerId/${step}`,
      {
        preHandler: write,
        config: doc({
          summary: `${step === 'promote' ? 'Promote a member to the next higher' : 'Demote a member to the next lower'} role (never to leader). 409 GROUP_RANK_LIMIT at the end of the ladder. Needs manage_ranks.${ACTOR}`,
          params: { ...G, playerId: P.playerId },
          body: S.ActorBody,
          requestExample: { actorId: '123456' },
          responseExample: { ...MEMBER_EXAMPLE, roleId: 'officer', roleName: 'Officer', rank: 100, previousRoleId: 'member' },
        }),
      },
      async (req) => {
        const { gameId, groupId, playerId } = parseInput(S.MemberParams, req.params);
        return ok(await repo.changeRole(gameId, groupId, playerId, { step }, parseBody(S.ActorBody, req.body).actorId), req.id);
      },
    );
  }

  app.post(
    '/:groupId/leader',
    {
      preHandler: write,
      config: doc({
        summary: 'Transfer leadership to another member. The old leader drops to the highest non-leader role. actorId, when set, must be the current leader.',
        params: G,
        body: S.TransferBody,
        requestExample: { actorId: '123456', playerId: '987654' },
        responseExample: { groupId: GROUP_EXAMPLE.groupId, leaderId: '987654', previousLeaderId: '123456', previousLeaderRoleId: 'officer' },
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      const b = parseBody(S.TransferBody, req.body);
      return ok(await repo.transferLeadership(gameId, groupId, b.playerId, b.actorId), req.id);
    },
  );

  // ---- roles ----
  app.get(
    '/:groupId/roles',
    { preHandler: read, config: doc({ summary: 'List the roles of a group, highest rank first.', params: G, responseExample: GROUP_EXAMPLE.roles }) },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.roles(gameId, groupId), req.id);
    },
  );

  app.post(
    '/:groupId/roles',
    {
      preHandler: write,
      config: doc({
        summary: `Create a role. rank 1..254 (255 is the leader), unique within the group. Permissions: ${S.GROUP_PERMISSIONS.join(', ')} or *. Needs manage_roles; an actor can only create roles below their rank with permissions they hold.${ACTOR}`,
        params: G,
        body: S.CreateRoleBody,
        requestExample: { roleId: 'treasurer', name: 'Treasurer', rank: 50, permissions: ['deposit', 'withdraw'] },
        responseExample: { roleId: 'treasurer', name: 'Treasurer', rank: 50, permissions: ['deposit', 'withdraw'] },
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      return ok(await repo.createRole(gameId, groupId, parseBody(S.CreateRoleBody, req.body)), req.id);
    },
  );

  app.patch(
    '/:groupId/roles/:roleId',
    {
      preHandler: write,
      config: doc({
        summary: `Rename a role, change its rank or permissions. The leader role can't be edited.${ACTOR}`,
        params: { ...G, roleId: P.roleId },
        body: S.UpdateRoleBody,
        requestExample: { permissions: ['deposit', 'withdraw', 'inventory_withdraw'] },
        responseExample: { roleId: 'treasurer', name: 'Treasurer', rank: 50, permissions: ['deposit', 'withdraw', 'inventory_withdraw'] },
      }),
    },
    async (req) => {
      const { gameId, groupId, roleId } = parseInput(S.RoleParams, req.params);
      return ok(await repo.updateRole(gameId, groupId, roleId, parseBody(S.UpdateRoleBody, req.body)), req.id);
    },
  );

  app.delete(
    '/:groupId/roles/:roleId',
    {
      preHandler: write,
      config: doc({
        summary: 'Delete a role. If members hold it, pass ?reassignTo=<roleId> to move them. The leader and default roles cannot be deleted. Optional ?actorId=.',
        params: { ...G, roleId: P.roleId },
        responseExample: { roleId: 'treasurer', deleted: true, reassigned: 2 },
      }),
    },
    async (req) => {
      const { gameId, groupId, roleId } = parseInput(S.RoleParams, req.params);
      const q = parseInput(actorQuery, req.query);
      return ok(await repo.deleteRole(gameId, groupId, roleId, { actorId: q.actorId, reassignTo: q.reassignTo || undefined }), req.id);
    },
  );

  // ---- balances & inventory ----
  app.post(
    '/:groupId/balances/:currency/adjust',
    {
      preHandler: [...write, requireIdempotencyKey('adjust balance')],
      config: doc({
        summary: `Add to (delta > 0) or take from (delta < 0) a group balance, exactly once per Idempotency-Key. Never goes below 0 (409 INSUFFICIENT_FUNDS). Needs deposit / withdraw.${ACTOR}`,
        idempotency: true,
        params: { ...G, currency: P.currency },
        body: S.AdjustBody,
        requestExample: { actorId: '987654', delta: 500 },
        responseExample: { groupId: GROUP_EXAMPLE.groupId, currency: 'coins', delta: 500, balance: 3000, replayed: false },
      }),
    },
    async (req) => {
      const { gameId, groupId, currency } = parseInput(S.CurrencyParams, req.params);
      const r = await repo.adjust('balance', gameId, groupId, currency, parseBody(S.AdjustBody, req.body), req.idempotencyKey!);
      return ok({ groupId, currency, delta: r.delta, balance: r.value, replayed: r.replayed }, req.id);
    },
  );

  app.get(
    '/:groupId/inventory',
    {
      preHandler: read,
      config: doc({
        summary: 'List the group inventory (items with quantity > 0). Query: ?limit=100&offset=0.',
        params: G,
        responseExample: { total: 1, limit: 100, offset: 0, items: [{ itemKey: 'dragon-sword', quantity: 3 }] },
      }),
    },
    async (req) => {
      const { gameId, groupId } = parseInput(S.GroupParams, req.params);
      const { limit, offset } = parseInput(ListQuery, req.query);
      const { items, total } = await repo.inventory(gameId, groupId, limit, offset);
      return ok({ total, limit, offset, items }, req.id);
    },
  );

  app.post(
    '/:groupId/inventory/:itemKey/adjust',
    {
      preHandler: [...write, requireIdempotencyKey('adjust inventory')],
      config: doc({
        summary: `Put items in (delta > 0) or take them out (delta < 0), exactly once per Idempotency-Key. 409 INSUFFICIENT_ITEMS when there are not enough. Needs inventory_deposit / inventory_withdraw.${ACTOR}`,
        idempotency: true,
        params: { ...G, itemKey: P.itemKey },
        body: S.AdjustBody,
        requestExample: { actorId: '987654', delta: -1 },
        responseExample: { groupId: GROUP_EXAMPLE.groupId, itemKey: 'dragon-sword', delta: -1, quantity: 2, replayed: false },
      }),
    },
    async (req) => {
      const { gameId, groupId, itemKey } = parseInput(S.ItemParams, req.params);
      const r = await repo.adjust('item', gameId, groupId, itemKey, parseBody(S.AdjustBody, req.body), req.idempotencyKey!);
      return ok({ groupId, itemKey, delta: r.delta, quantity: r.value, replayed: r.replayed }, req.id);
    },
  );
}
