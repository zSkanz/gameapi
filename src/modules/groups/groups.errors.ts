import { AppError } from '../../core/errors/app-error';

export const GroupErrors = {
  notFound: (groupId: string) => new AppError('GROUP_NOT_FOUND', 404, 'Group not found.', { details: { groupId } }),
  nameTaken: (kind: string, name: string) =>
    new AppError('GROUP_NAME_TAKEN', 409, 'Another group of this kind already uses this name.', { details: { kind, name } }),
  alreadyInGroup: (playerId: string, kind: string) =>
    new AppError('PLAYER_ALREADY_IN_GROUP', 409, 'This player is already in a group of this kind.', { details: { playerId, kind } }),
  memberNotFound: (playerId: string) =>
    new AppError('GROUP_MEMBER_NOT_FOUND', 404, 'This player is not a member of the group.', { details: { playerId } }),
  roleNotFound: (roleId: string) => new AppError('GROUP_ROLE_NOT_FOUND', 404, 'Group role not found.', { details: { roleId } }),
  roleExists: (roleId: string) =>
    new AppError('GROUP_ROLE_EXISTS', 409, 'A role with this id or rank already exists in the group.', { details: { roleId } }),
  roleInUse: (roleId: string) =>
    new AppError('GROUP_ROLE_IN_USE', 409, 'Members still hold this role. Pass reassignTo to move them first.', { details: { roleId } }),
  protectedRole: (roleId: string) =>
    new AppError('GROUP_ROLE_PROTECTED', 409, 'The leader role and the default role cannot be deleted, and the leader role cannot be assigned directly.', {
      details: { roleId },
    }),
  full: (maxMembers: number) => new AppError('GROUP_FULL', 409, 'The group reached its member limit.', { details: { maxMembers } }),
  leaderMustTransfer: () =>
    new AppError('GROUP_LEADER_MUST_TRANSFER', 409, 'The leader cannot leave or be removed. Transfer leadership or disband the group.'),
  rankLimit: (direction: 'promote' | 'demote') =>
    new AppError('GROUP_RANK_LIMIT', 409, direction === 'promote' ? 'There is no higher role to promote to.' : 'There is no lower role to demote to.'),
  actorNotMember: (actorId: string) =>
    new AppError('GROUP_ACTOR_NOT_MEMBER', 403, 'actorId is not a member of the group.', { details: { actorId } }),
  actorForbidden: (reason: string) => new AppError('GROUP_ACTOR_FORBIDDEN', 403, reason),
  insufficient: (what: 'funds' | 'items', available: number) =>
    new AppError(what === 'funds' ? 'INSUFFICIENT_FUNDS' : 'INSUFFICIENT_ITEMS', 409, `Not enough ${what === 'funds' ? 'balance' : 'items'}.`, {
      details: { available },
    }),
  versionMismatch: (current: number) =>
    new AppError('GROUP_DATA_VERSION_MISMATCH', 409, 'The group data changed since you read it. Read it again and retry.', {
      details: { currentVersion: current },
    }),
  dataTooLarge: () => new AppError('GROUP_DATA_TOO_LARGE', 413, 'Group data is limited to 64 KB of JSON.'),
};
