/**
 * Permission catalog. A permission is `<resource>:<action>`. '*' means "every permission of
 * the scope it is granted in": in a project role, every project permission; in a global role,
 * everything (every project plus platform administration).
 */
export const PROJECT_PERMISSIONS = [
  'project:read',
  'project:update',
  'games:read',
  'games:manage',
  'members:read',
  'members:manage',
  'roles:manage',
  'keys:read',
  'keys:manage',
  'audit:read',
  'stock:read',
  'stock:write',
  'serial:read',
  'serial:write',
  'groups:read',
  'groups:write',
  'rap:read',
  'rap:write',
  'images:read',
  'images:write',
  'scripts:read',
  'scripts:write',
  'scripts:run',
  'funnel:read',
  'funnel:write',
  'events:read',
  'events:write',
  'config:read',
  'config:write',
  'relay:read',
  'relay:write',
  'relay:send',
  'links:read',
  'links:player',
  'links:account',
  'deliveries:read',
  'deliveries:create',
  'deliveries:confirm',
  'codes:read',
  'codes:create',
  'codes:redeem',
] as const;

/**
 * What a key used by game servers may hold: game data only, never administration. The panel
 * mints keys from this list; it is also the default set for a new key (minus
 * OPT_IN_KEY_PERMISSIONS).
 */
export const GAME_KEY_PERMISSIONS = [
  'stock:read',
  'stock:write',
  'serial:read',
  'serial:write',
  'groups:read',
  'groups:write',
  'rap:read',
  'rap:write',
  'images:read',
  'images:write',
  'scripts:run',
  'funnel:read',
  'funnel:write',
  'events:read',
  'events:write',
  'config:read',
  'config:write',
  'relay:send',
  'links:read',
  'links:player',
  'links:account',
  'deliveries:read',
  'deliveries:create',
  'deliveries:confirm',
  'codes:read',
  'codes:create',
  'codes:redeem',
] as const;

/**
 * Left out of a new key unless asked for: config:write changes what every live server reads, and
 * the others are for outside services, not for the key that sits in a game script.
 */
export const OPT_IN_KEY_PERMISSIONS: readonly string[] = ['config:write', 'links:account', 'deliveries:create', 'codes:create'];

/** Only meaningful in global roles (platform administration). */
export const GLOBAL_ONLY_PERMISSIONS = ['projects:create', 'users:read', 'users:manage', 'global_roles:manage'] as const;

export type ProjectPermission = (typeof PROJECT_PERMISSIONS)[number];
export type GlobalOnlyPermission = (typeof GLOBAL_ONLY_PERMISSIONS)[number];
export type Permission = ProjectPermission | GlobalOnlyPermission;

export const WILDCARD = '*';

const PROJECT_SET = new Set<string>(PROJECT_PERMISSIONS);
const GLOBAL_SET = new Set<string>([...PROJECT_PERMISSIONS, ...GLOBAL_ONLY_PERMISSIONS]);

export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  'project:read': 'See the project and its settings.',
  'project:update': 'Rename or disable the project.',
  'games:read': 'List the games of the project.',
  'games:manage': 'Create, rename, disable games and change their quotas.',
  'members:read': 'List members and roles.',
  'members:manage': 'Add, remove and change the role of members.',
  'roles:manage': 'Create, edit and delete custom roles of the project.',
  'keys:read': 'List API keys (never the secret).',
  'keys:manage': 'Create and revoke API keys.',
  'audit:read': 'Read the audit log.',
  'stock:read': 'Read stock values.',
  'stock:write': 'Create and change stock values.',
  'serial:read': 'Read serial issuers.',
  'serial:write': 'Create serial issuers and issue numbers.',
  'groups:read': 'Read groups (guilds, clans), their members, roles, data, balances and inventory.',
  'groups:write': 'Create and change groups, members, roles, data, balances and inventory.',
  'rap:read': 'Read item RAP (recent average price) and sales history.',
  'rap:write': 'Record item sales that move the RAP.',
  'images:read': 'Load image codes in game and list the stored images.',
  'images:write': 'Upload images, approve or reject them and change the image rules.',
  'scripts:read': 'See game scripts, their source, runs and storage.',
  'scripts:write': 'Create, edit, test and delete game scripts.',
  'scripts:run': 'Call the routes of game scripts (game servers, Discord bots).',
  'funnel:read': 'Read funnel analytics.',
  'funnel:write': 'Log funnel steps; rename and delete funnels.',
  'events:read': 'Search the game events (trades, drops...).',
  'events:write': 'Log game events (game servers).',
  'config:read': 'Read the published live config.',
  'config:write': 'Edit, publish and restore live configs.',
  'relay:read': 'See webhook relay targets and the messages sent through them.',
  'relay:write': 'Create, change and delete webhook relay targets; retry or drop messages.',
  'relay:send': 'Send messages to Discord or other webhooks through the relay (game servers).',
  'links:read': 'See which outside accounts are linked to which players.',
  'links:player': 'Create, confirm and remove account links on behalf of players (game servers).',
  'links:account': 'Create, confirm and remove account links on behalf of outside accounts (the service of that platform).',
  'deliveries:read': 'See deliveries and their status.',
  'deliveries:create': 'Leave rewards for players, and cancel them.',
  'deliveries:confirm': 'Fetch what players have to receive and confirm it was given (game servers).',
  'codes:read': 'See redeem codes, their status and who redeemed them (never the whole code).',
  'codes:create': 'Create redeem codes, and cancel them.',
  'codes:redeem': 'Redeem the codes players type (game servers).',
  'projects:create': 'Create new projects.',
  'users:read': 'List and see every user.',
  'users:manage': 'Create, disable and reset users.',
  'global_roles:manage': 'Create global roles and assign them to users.',
};

/** Returns the permissions that are not valid for the scope (empty = all valid). */
export function invalidPermissions(scope: 'global' | 'project', perms: readonly string[]): string[] {
  const allowed = scope === 'project' ? PROJECT_SET : GLOBAL_SET;
  return perms.filter((p) => p !== WILDCARD && !allowed.has(p));
}
