import { z } from 'zod';
import { sortFields } from '../../core/http/sorting';
import { GAME_ID_REGEX, STOCK_KEY_REGEX, MAX_STOCK } from '../../core/constants';

/** Permissions a group role can hold. '*' = every one (the leader role). */
export const GROUP_PERMISSIONS = [
  'invite', // add members
  'kick', // remove lower-ranked members
  'manage_ranks', // promote / demote / set the role of lower-ranked members
  'manage_roles', // create, edit, delete roles below your own rank
  'edit_info', // name, tag, member limit
  'edit_data', // custom JSON data
  'deposit', // add to balances
  'withdraw', // take from balances
  'inventory_deposit',
  'inventory_withdraw',
] as const;
export type GroupPermission = (typeof GROUP_PERMISSIONS)[number];

export const LEADER_RANK = 255;
export const LEADER_ROLE_ID = 'leader';

const Key = z.string().regex(STOCK_KEY_REGEX); // ids/keys share the stock key charset
const PlayerId = z.string().regex(/^[A-Za-z0-9:_.\-]{1,64}$/, 'playerId must match ^[A-Za-z0-9:_.-]{1,64}$');
const Kind = z.string().regex(/^[a-z0-9_\-]{1,32}$/, 'kind must match ^[a-z0-9_-]{1,32}$');
const Name = z.string().trim().min(1).max(64);
const Tag = z.string().trim().min(1).max(16);
const Perm = z.union([z.enum(GROUP_PERMISSIONS), z.literal('*')]);
const Rank = z.number().int().min(1).max(LEADER_RANK - 1);
const Actor = { actorId: PlayerId.optional() };
const MaxMembers = z.number().int().min(1).max(1_000_000).nullable();
const Amount = z.number().int().min(-MAX_STOCK).max(MAX_STOCK).refine((n) => n !== 0, 'delta must not be 0');

export const JsonObject = z.record(z.string().max(128), z.unknown());

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
export const GroupParams = GameParams.extend({ groupId: z.uuid() });
export const MemberParams = GroupParams.extend({ playerId: PlayerId });
export const RoleParams = GroupParams.extend({ roleId: Key });
export const CurrencyParams = GroupParams.extend({ currency: Key });
export const ItemParams = GroupParams.extend({ itemKey: Key });
export const PlayerParams = GameParams.extend({ playerId: PlayerId });

export const RoleInput = z
  .object({ roleId: Key, name: Name, rank: Rank, permissions: z.array(Perm).max(32).default([]) })
  .strict();
export type RoleInput = z.infer<typeof RoleInput>;

export const CreateGroupBody = z
  .object({
    kind: Kind.default('default'),
    name: Name,
    tag: Tag.nullable().optional(),
    leaderId: PlayerId,
    maxMembers: MaxMembers.optional(),
    data: JsonObject.optional(),
    roles: z.array(RoleInput).min(1).max(50).optional(), // besides the built-in leader role
    defaultRoleId: Key.optional(), // role given to new members; default: the lowest rank
  })
  .strict()
  .refine((b) => !b.roles?.some((r) => r.roleId === LEADER_ROLE_ID), { message: `roleId "${LEADER_ROLE_ID}" is reserved` })
  .refine((b) => !b.roles || new Set(b.roles.map((r) => r.roleId)).size === b.roles.length, { message: 'duplicate roleId' })
  .refine((b) => !b.roles || new Set(b.roles.map((r) => r.rank)).size === b.roles.length, { message: 'duplicate rank' })
  .refine((b) => !b.defaultRoleId || (b.roles ?? [{ roleId: 'member' }]).some((r) => r.roleId === b.defaultRoleId), {
    message: 'defaultRoleId must be one of roles',
  });

export const GROUP_SORTS = ['group', 'kind', 'members', 'leader', 'created'] as const;
export const ListGroupsQuery = z.object({
  ...sortFields(GROUP_SORTS),
  kind: Kind.optional(),
  search: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const UpdateGroupBody = z
  .object({ ...Actor, name: Name.optional(), tag: Tag.nullable().optional(), maxMembers: MaxMembers.optional(), defaultRoleId: Key.optional() })
  .strict();
export const ActorBody = z.object(Actor).strict();

export const DataBody = z
  .object({ ...Actor, data: JsonObject, expectedVersion: z.number().int().min(1).optional() })
  .strict();

export const AddMemberBody = z.object({ ...Actor, playerId: PlayerId, roleId: Key.optional() }).strict();
export const SetRoleBody = z.object({ ...Actor, roleId: Key }).strict();
export const TransferBody = z.object({ ...Actor, playerId: PlayerId }).strict();

export const CreateRoleBody = RoleInput.extend(Actor).strict();
export const UpdateRoleBody = z
  .object({ ...Actor, name: Name.optional(), rank: Rank.optional(), permissions: z.array(Perm).max(32).optional() })
  .strict();
export const DeleteRoleBody = z.object({ ...Actor, reassignTo: Key.optional() }).strict();

export const AdjustBody = z.object({ ...Actor, delta: Amount }).strict();

export const MembersQuery = z.object({
  roleId: Key.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * What a leaderboard ranks by:
 *   members              member count
 *   balance:<currency>   treasury balance (groups without one count as 0)
 *   item:<itemKey>       inventory quantity (missing = 0)
 *   data.<path>          a number in the group's data, e.g. data.power or data.stats.power
 *                        (groups where it is missing or not a number are left out)
 */
export type LeaderboardMetric =
  | { type: 'members' }
  | { type: 'balance'; key: string }
  | { type: 'item'; key: string }
  | { type: 'data'; path: string[] };

const DATA_SEGMENT = /^[A-Za-z0-9_\-]{1,64}$/;

export const Metric = z
  .string()
  .trim()
  .max(300)
  .transform((s, ctx): LeaderboardMetric => {
    if (s === 'members') return { type: 'members' };
    const m = /^(balance|item):(.+)$/.exec(s);
    if (m && STOCK_KEY_REGEX.test(m[2]!)) return { type: m[1] as 'balance' | 'item', key: m[2]! };
    if (s.startsWith('data.')) {
      const path = s.slice(5).split('.');
      if (path.length >= 1 && path.length <= 5 && path.every((p) => DATA_SEGMENT.test(p))) return { type: 'data', path };
    }
    ctx.addIssue({ code: 'custom', message: 'by must be members, balance:<currency>, item:<itemKey> or data.<field>[.<field>...]' });
    return z.NEVER;
  });

export const BOARD_SORTS = ['rank', 'group', 'kind', 'members', 'leader'] as const;

export const LeaderboardQuery = z.object({
  by: Metric,
  kind: Kind.optional(),
  order: z.enum(['desc', 'asc']).default('desc'),
  /** How the rows are listed. Ranks always come from `by` and `order`, whatever the listing. */
  sort: z.enum(BOARD_SORTS).default('rank'),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
  /** Filters the page by name prefix; ranks stay the overall ranks. */
  search: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const RankQuery = z.object({
  by: Metric,
  kind: Kind.optional(),
  order: z.enum(['desc', 'asc']).default('desc'),
  /** Also return this many groups above and below (for "you are #12" widgets). */
  around: z.coerce.number().int().min(0).max(25).default(0),
});
