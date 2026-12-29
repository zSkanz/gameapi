/**
 * The one door to /v1/panel. Every screen goes through here, which is what makes the
 * session-expiry bounce and the must-change-password trap impossible to forget at a call site.
 */

const BASE = '/v1/panel';

/**
 * Account type, derived from global roles on the server:
 * owner = full access everywhere, admin = a global role (runs every game), member = only the
 * projects they were added to, with the role they hold in each.
 */
export type Role = 'owner' | 'admin' | 'member';

export interface Session {
  userId: string;
  /** The e-mail the account signs in with. */
  username: string;
  role: Role;
  mustChangePassword: boolean;
  /** Only on /auth/me. */
  canManageUsers?: boolean;
  canCreateProjects?: boolean;
  canReadUsers?: boolean;
  canReadAudit?: boolean;
  canManageGlobalRoles?: boolean;
}

/** What the signed-in person may do in a game's project. Computed by the server. */
export interface GameCapabilities {
  manage: boolean;
  keys: boolean;
  keysManage: boolean;
  members: boolean;
  membersManage: boolean;
  purge: boolean;
  stock: boolean;
  stockWrite: boolean;
  serial: boolean;
  serialWrite: boolean;
  funnel: boolean;
  funnelWrite: boolean;
  events: boolean;
  config: boolean;
  configWrite: boolean;
  groups: boolean;
  groupsWrite: boolean;
  rap: boolean;
  rapWrite: boolean;
  images: boolean;
  imagesWrite: boolean;
  codes: boolean;
  codesWrite: boolean;
  scripts: boolean;
  scriptsWrite: boolean;
  relay: boolean;
  relayWrite: boolean;
  projectUpdate: boolean;
  roles: boolean;
  audit: boolean;
}

export type ResetItem = 'groups' | 'rap' | 'sales' | 'stock' | 'serial' | 'funnels' | 'events' | 'images' | 'scriptData' | 'config';

export interface ResetInfo {
  gameName: string;
  backupDays: number;
  /** count: what a person calls one of these. records: every row erased. capped: "or more". */
  items: { item: ResetItem; count: number; records: number; capped: boolean }[];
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
  restorable: boolean;
}

export interface Project {
  projectId: string;
  name: string;
  status: string;
  createdAt: string;
  counts: { games: number; members: number; apiKeys: number };
  canCreateGames: boolean;
  can: GameCapabilities;
}

export interface Meta {
  requestId: string;
  timestamp: string;
}

type Envelope<T> =
  | { ok: true; data: T; meta: Meta }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> }; meta: Meta };

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;
  /** Seconds. Only ever present on 429/503. */
  readonly retryAfter: number | undefined;

  constructor(
    code: string,
    message: string,
    status: number,
    details?: Record<string, unknown>,
    retryAfter?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

/** Pull `linkedSerials` etc. off an error without every call site casting `unknown`. */
export function detailList(err: unknown, key: string): string[] {
  if (!(err instanceof ApiError)) return [];
  const v = err.details?.[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function isApiError(err: unknown, ...codes: string[]): err is ApiError {
  return err instanceof ApiError && (codes.length === 0 || codes.includes(err.code));
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Something went wrong.';
}

// ---- centralized session handling ----
// Set once, by AuthProvider. Kept as module state rather than threaded through every call so a
// 401 can never be handled "everywhere except that one screen".
let onSessionInvalid: (() => void) | null = null;
let onPasswordChangeRequired: (() => void) | null = null;

export function setSessionHandlers(handlers: {
  sessionInvalid: () => void;
  passwordChangeRequired: () => void;
}): void {
  onSessionInvalid = handlers.sessionInvalid;
  onPasswordChangeRequired = handlers.passwordChangeRequired;
}

interface RequestOptions {
  body?: unknown;
  /**
   * Minted when a dialog OPENS, never per click — see newIdempotencyKey(). Reusing it is the
   * entire point: /adjust takes a signed delta, so a double-submit without it double-applies.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
  query?: Record<string, string | number | boolean | undefined>;
}

function withQuery(path: string, query: RequestOptions['query']): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;

  let res: Response;
  try {
    res = await fetch(BASE + withQuery(path, opts.query), {
      method,
      headers,
      // The __Host- session cookie is the credential and the SPA is served from the same
      // origin as the API, so this is all the auth there is.
      credentials: 'same-origin',
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('NETWORK_ERROR', 'Could not reach the server. Check your connection.', 0);
  }

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    /* a proxy error page, or 204 — handled below */
  }

  const env = payload as Envelope<T> | null;
  if (res.ok && env && env.ok === true) return env.data;

  const failed = env && env.ok === false ? env.error : null;
  const code = failed?.code ?? 'INTERNAL_ERROR';
  const message = failed?.message ?? `Request failed (${res.status}).`;

  // AppError.retryAfter never reaches the body: the fail() envelope serializes only
  // {code,message,details}, and the error handler puts the value in a header. Read it there,
  // and let details win if a future route ever does include it.
  const detailRetry = failed?.details?.['retryAfter'];
  const header = Number(res.headers.get('retry-after'));
  const retryAfter =
    typeof detailRetry === 'number' ? detailRetry : Number.isFinite(header) && header > 0 ? header : undefined;

  const error = new ApiError(code, message, res.status, failed?.details, retryAfter);

  // The bounce, in exactly one place. Gated on the CODE and not on status 401, because
  // PANEL_LOGIN_FAILED is also a 401 and bouncing the login page to the login page would
  // wipe the "Incorrect username or password" the user needs to read.
  if (code === 'PANEL_SESSION_INVALID') onSessionInvalid?.();
  if (code === 'PANEL_PASSWORD_CHANGE_REQUIRED') onPasswordChangeRequired?.();

  throw error;
}

/** One per dialog-open. crypto.randomUUID needs a secure context; /panel is always HTTPS. */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

// ---- auth ----
export const api = {
  login: (username: string, password: string) =>
    request<Session>('POST', '/auth/login', { body: { username, password } }),
  logout: () => request<{ signedOut: true }>('POST', '/auth/logout'),
  me: (signal?: AbortSignal) => request<Session>('GET', '/auth/me', signal ? { signal } : {}),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<Session>('POST', '/auth/password', { body: { currentPassword, newPassword } }),

  // ---- users (owner) ----
  listUsers: (signal?: AbortSignal) => request<{ items: User[] }>('GET', '/users', signal ? { signal } : {}),
  createUser: (username: string, role: Role, name?: string) =>
    request<{ user: User; password: string }>('POST', '/users', { body: { username, role, ...(name ? { name } : {}) } }),
  updateUser: (userId: string, patch: { role?: Role; disabled?: boolean }) =>
    request<User>('PATCH', `/users/${encodeURIComponent(userId)}`, { body: patch }),
  resetUserPassword: (userId: string) =>
    request<{ password: string }>('POST', `/users/${encodeURIComponent(userId)}/password`),

  // ---- games ----
  listGames: (query: ListQuery & { includeDeleted?: boolean; projectId?: string }, signal?: AbortSignal) =>
    request<Paged<Game>>('GET', '/games', { query, ...(signal ? { signal } : {}) }),
  getGame: (gameId: string, signal?: AbortSignal) =>
    request<Game>('GET', game(gameId), { ...(signal ? { signal } : {}) }),
  createGame: (body: { gameId: string; name: string; maxKeys: number; projectId?: string }) =>
    request<Game>('POST', '/games', { body }),
  listProjects: (signal?: AbortSignal) =>
    request<{ items: Project[]; canCreateProject: boolean }>('GET', '/projects', { ...(signal ? { signal } : {}) }),
  deleteGame: (gameId: string) =>
    request<{ gameId: string; deletedAt: string; keysDisabled: number; effectiveWithinSeconds: number }>(
      'DELETE',
      game(gameId),
    ),
  restoreGame: (gameId: string) =>
    request<{ gameId: string; restored: boolean; effectiveWithinSeconds: number }>('POST', `${game(gameId)}/restore`),

  // ---- api keys ----
  listKeys: (gameId: string, query: { includeRevoked?: boolean; limit: number; offset: number; sort?: string; order?: 'asc' | 'desc' }, signal?: AbortSignal) =>
    request<Paged<ApiKey>>('GET', `${game(gameId)}/keys`, { query, ...(signal ? { signal } : {}) }),
  createKey: (gameId: string, body: { label: string; scopes: Scope[] }) =>
    request<{ key: ApiKey; fullKey: string }>('POST', `${game(gameId)}/keys`, { body }),
  updateKey: (gameId: string, keyId: string, body: { label?: string; scopes?: Scope[] }) =>
    request<ApiKey>('PATCH', `${game(gameId)}/keys/${encodeURIComponent(keyId)}`, { body }),
  revokeKey: (gameId: string, keyId: string) =>
    request<{ keyId: string; label: string; revokedAt: string; effectiveWithinSeconds: number }>('POST', `${game(gameId)}/keys/${encodeURIComponent(keyId)}/revoke`),

  // ---- reset data (project owner) ----
  resetInfo: (gameId: string, signal?: AbortSignal) => request<ResetInfo>('GET', `${game(gameId)}/reset`, sig(signal)),
  resetHistory: (gameId: string, signal?: AbortSignal) => request<{ items: ResetJob[] }>('GET', `${game(gameId)}/reset/history`, sig(signal)),
  resetData: (gameId: string, items: ResetItem[], confirm: string) => request<ResetJob>('POST', `${game(gameId)}/reset`, { body: { items, confirm } }),
  restoreReset: (gameId: string, resetId: number, confirm: string) => request<ResetJob>('POST', `${game(gameId)}/reset/${resetId}/restore`, { body: { confirm } }),

  // ---- status ----
  gameStatus: (gameId: string, signal?: AbortSignal) => request<GameStatus>('GET', `${game(gameId)}/status`, sig(signal)),
  setFeature: (gameId: string, feature: GameFeature, body: { enabled: boolean; reason?: string | null }) =>
    request<{ feature: GameFeature; enabled: boolean }>('PUT', `${game(gameId)}/status/${feature}`, { body }),

  // ---- events ----
  listEvents: (gameId: string, query: EventQuery, signal?: AbortSignal) =>
    request<Paged<GameEvent> & { totalCapped: boolean }>('GET', `${game(gameId)}/events`, { query, ...sig(signal) }),
  eventTypes: (gameId: string, signal?: AbortSignal) => request<{ items: EventTypeRow[] }>('GET', `${game(gameId)}/events/types`, sig(signal)),
  setEventRetention: (gameId: string, type: string, retentionDays: number) =>
    request<{ type: string; retentionDays: number }>('PUT', `${game(gameId)}/events/types/${encodeURIComponent(type)}`, { body: { retentionDays } }),

  // ---- webhook relay ----
  relayTargets: (gameId: string, signal?: AbortSignal) => request<{ items: RelayTarget[] }>('GET', `${game(gameId)}/relay/targets`, sig(signal)),
  putRelayTarget: (gameId: string, name: string, body: RelayTargetInput) =>
    request<{ target: RelayTarget; created: boolean; signingSecret: string | null }>('PUT', `${game(gameId)}/relay/targets/${encodeURIComponent(name)}`, { body }),
  deleteRelayTarget: (gameId: string, name: string) => request<{ removed: boolean }>('DELETE', `${game(gameId)}/relay/targets/${encodeURIComponent(name)}`),
  testRelayTarget: (gameId: string, name: string) => request<{ id: number }>('POST', `${game(gameId)}/relay/targets/${encodeURIComponent(name)}/test`),
  clearRelayPending: (gameId: string, name: string) =>
    request<{ dropped: number }>('DELETE', `${game(gameId)}/relay/targets/${encodeURIComponent(name)}/pending`),
  relayMessages: (gameId: string, query: { target?: string; status?: RelayStatus; limit?: number }, signal?: AbortSignal) =>
    request<{ items: RelayMessage[] }>('GET', `${game(gameId)}/relay/messages`, { query, ...sig(signal) }),
  retryRelayMessage: (gameId: string, id: number) => request<RelayMessage>('POST', `${game(gameId)}/relay/messages/${id}/retry`),

  // ---- discord webhook ----
  getWebhook: (gameId: string, signal?: AbortSignal) =>
    request<{ gameId: string; webhook: Webhook | null; routes: WebhookRoute[]; channels: WebhookChannelInfo[] }>('GET', `${game(gameId)}/webhook`, {
      ...(signal ? { signal } : {}),
    }),
  setWebhook: (gameId: string, body: { url: string; enabled: boolean }) =>
    request<{ gameId: string; webhook: Webhook }>('PUT', `${game(gameId)}/webhook`, { body }),
  removeWebhook: (gameId: string) => request<{ removed: boolean }>('DELETE', `${game(gameId)}/webhook`),
  setWebhookRoute: (gameId: string, channel: string, body: { url?: string; muted?: boolean }) =>
    request<{ route: WebhookRoute }>('PUT', `${game(gameId)}/webhook/routes/${encodeURIComponent(channel)}`, { body }),
  removeWebhookRoute: (gameId: string, channel: string) =>
    request<{ removed: boolean }>('DELETE', `${game(gameId)}/webhook/routes/${encodeURIComponent(channel)}`),
  testWebhookRoute: (gameId: string, channel: string) =>
    request<{ delivered: boolean; target: 'own' | 'main' }>('POST', `${game(gameId)}/webhook/routes/${encodeURIComponent(channel)}/test`),
  testWebhook: (gameId: string) =>
    request<{ delivered: boolean; webhook: Webhook | null }>('POST', `${game(gameId)}/webhook/test`),

  // ---- roblox open cloud ----
  getRoblox: (gameId: string, signal?: AbortSignal) =>
    request<{ gameId: string; roblox: RobloxLink | null }>('GET', `${game(gameId)}/roblox`, {
      ...(signal ? { signal } : {}),
    }),
  /** apiKey omitted = link for stats only, or keep the key already stored. */
  setRoblox: (gameId: string, body: { universeId: string; apiKey?: string }) =>
    request<{ gameId: string; roblox: RobloxLink }>('PUT', `${game(gameId)}/roblox`, { body }),
  removeRoblox: (gameId: string) => request<{ removed: boolean }>('DELETE', `${game(gameId)}/roblox`),
  getRobloxOverview: (gameId: string, signal?: AbortSignal) =>
    request<RobloxOverview>('GET', `${game(gameId)}/roblox/overview`, { ...(signal ? { signal } : {}) }),

  // ---- live configs ----
  getConfigState: (gameId: string, signal?: AbortSignal) =>
    request<ConfigState>('GET', `${game(gameId)}/config/state`, { ...(signal ? { signal } : {}) }),
  /** Each key: the entry to set, or null to remove it. Unlisted keys are untouched. */
  patchConfigDraft: (gameId: string, entries: Record<string, ConfigEntryInput | null>, draftRevision: number) =>
    request<ConfigState>('PATCH', `${game(gameId)}/config/draft`, { body: { entries, draftRevision } }),
  discardConfigDraft: (gameId: string, draftRevision: number) =>
    request<ConfigState>('DELETE', `${game(gameId)}/config/draft`, { query: { draftRevision } }),
  publishConfig: (gameId: string, message: string, draftRevision: number) =>
    request<{ version: number; state: ConfigState }>('POST', `${game(gameId)}/config/publish`, {
      body: { message: message || undefined, draftRevision },
    }),
  listConfigRevisions: (gameId: string, query: { limit: number; offset: number }, signal?: AbortSignal) =>
    request<Paged<ConfigRevision>>('GET', `${game(gameId)}/config/revisions`, { query, ...(signal ? { signal } : {}) }),
  getConfigRevision: (gameId: string, version: number, signal?: AbortSignal) =>
    request<ConfigRevisionDetail>('GET', `${game(gameId)}/config/revisions/${version}`, { ...(signal ? { signal } : {}) }),
  restoreConfigRevision: (gameId: string, version: number, draftRevision: number) =>
    request<ConfigState>('POST', `${game(gameId)}/config/revisions/${version}/restore`, { body: { draftRevision } }),

  // ---- roblox lookup (any user, group or experience) ----
  lookupRobloxUser: (q: string, signal?: AbortSignal) =>
    request<RobloxUserLookup>('GET', '/roblox/users/lookup', { query: { q }, ...(signal ? { signal } : {}) }),
  getRobloxGroup: (groupId: string, signal?: AbortSignal) =>
    request<RobloxGroup>('GET', `/roblox/groups/${encodeURIComponent(groupId)}`, { ...(signal ? { signal } : {}) }),
  lookupRobloxExperience: (q: string, signal?: AbortSignal) =>
    request<RobloxExperienceLookup>('GET', '/roblox/experiences/lookup', { query: { q }, ...(signal ? { signal } : {}) }),
  publishToRoblox: (gameId: string, body: { topic: string; message: string }) =>
    request<{ topic: string; delivered: boolean; api: string | null }>('POST', `${game(gameId)}/roblox/publish`, {
      body,
    }),

  // ---- stock ----
  listStock: (gameId: string, query: ListQuery & { includeDeleted?: boolean }, signal?: AbortSignal) =>
    request<Paged<StockRow>>('GET', `${game(gameId)}/stock`, { query, ...(signal ? { signal } : {}) }),
  createStock: (gameId: string, body: { stockKey: string; stock: number; max: number }, idempotencyKey: string) =>
    request<StockRow>('POST', `${game(gameId)}/stock`, { body, idempotencyKey }),
  setStock: (gameId: string, stockKey: string, stock: number, idempotencyKey: string) =>
    request<StockRow>('PUT', `${stock_(gameId, stockKey)}/stock`, { body: { stock }, idempotencyKey }),
  setMax: (gameId: string, stockKey: string, max: number, idempotencyKey: string) =>
    request<StockRow>('PUT', `${stock_(gameId, stockKey)}/max`, { body: { max }, idempotencyKey }),
  adjustStock: (gameId: string, stockKey: string, delta: number, idempotencyKey: string) =>
    request<StockRow>('POST', `${stock_(gameId, stockKey)}/adjust`, { body: { delta }, idempotencyKey }),
  decreaseStock: (gameId: string, stockKey: string, amount: number, idempotencyKey: string) =>
    request<StockRow>('POST', `${stock_(gameId, stockKey)}/decrease`, { body: { amount }, idempotencyKey }),
  deleteStock: (gameId: string, stockKey: string, idempotencyKey: string) =>
    request<{ deletedAt: string; linkedSerials: string[] }>('DELETE', stock_(gameId, stockKey), { idempotencyKey }),
  restoreStock: (gameId: string, stockKey: string, idempotencyKey: string) =>
    request<StockRow>('POST', `${stock_(gameId, stockKey)}/restore`, { idempotencyKey }),
  purgeStock: (gameId: string, stockKey: string, confirm: string) =>
    request<{ ledgerRowsDeleted: number; severedSerials: string[] }>('POST', `${stock_(gameId, stockKey)}/purge`, {
      body: { confirm },
    }),

  // ---- serial ----
  listSerial: (gameId: string, query: ListQuery & { includeDeleted?: boolean }, signal?: AbortSignal) =>
    request<Paged<SerialRow>>('GET', `${game(gameId)}/serial`, { query, ...(signal ? { signal } : {}) }),
  createSerial: (
    gameId: string,
    body: { serialKey: string; start: number; max?: number | null; stockKey?: string | null },
    idempotencyKey: string,
  ) => request<SerialRow>('POST', `${game(gameId)}/serial`, { body, idempotencyKey }),
  updateSerial: (
    gameId: string,
    serialKey: string,
    body: { max?: number | null; stockKey?: string | null },
    idempotencyKey: string,
  ) => request<SerialRow>('PATCH', serial_(gameId, serialKey), { body, idempotencyKey }),
  issueSerial: (gameId: string, serialKey: string, idempotencyKey: string) =>
    request<{ serial: number; remaining: number | null; replayed: boolean }>(`POST`, `${serial_(gameId, serialKey)}/issue`, {
      idempotencyKey,
    }),
  deleteSerial: (gameId: string, serialKey: string, idempotencyKey: string) =>
    request<{ deletedAt: string }>('DELETE', serial_(gameId, serialKey), { idempotencyKey }),
  restoreSerial: (gameId: string, serialKey: string, idempotencyKey: string) =>
    request<SerialRow>('POST', `${serial_(gameId, serialKey)}/restore`, { idempotencyKey }),
  purgeSerial: (gameId: string, serialKey: string, confirm: string) =>
    request<{ severedSerials?: string[] }>('POST', `${serial_(gameId, serialKey)}/purge`, { body: { confirm } }),

  // ---- funnels ----
  // No Idempotency-Key on any of these: they are reads, or state-setting writes (deleted_at
  // := now/NULL, or a hard delete) where a replay lands on the same state by construction.
  listFunnels: (gameId: string, query: { includeDeleted?: boolean }, signal?: AbortSignal) =>
    request<{ gameId: string; items: FunnelRow[] }>('GET', `${game(gameId)}/funnels`, {
      query,
      ...(signal ? { signal } : {}),
    }),
  getFunnel: (gameId: string, funnelName: string, query: FunnelQuery, signal?: AbortSignal) =>
    request<FunnelReport>('GET', funnel_(gameId, funnelName), { query, ...(signal ? { signal } : {}) }),
  updateFunnel: (gameId: string, funnelName: string, body: { displayName: string | null }) =>
    request<FunnelRow>('PATCH', funnel_(gameId, funnelName), { body }),
  deleteFunnel: (gameId: string, funnelName: string) =>
    request<{ deletedAt: string }>('DELETE', funnel_(gameId, funnelName)),
  restoreFunnel: (gameId: string, funnelName: string) =>
    request<FunnelRow>('POST', `${funnel_(gameId, funnelName)}/restore`),
  purgeFunnel: (gameId: string, funnelName: string, confirm: string) =>
    request<{ eventsDeleted: number; runsDeleted: number }>('POST', `${funnel_(gameId, funnelName)}/purge`, {
      body: { confirm },
    }),

  // ---- administration: projects, members, roles, project keys, audit, global roles ----
  createProject: (body: { projectId: string; name: string }) => request<ProjectInfo>('POST', '/admin/projects', { body }),
  getProject: (projectId: string, signal?: AbortSignal) =>
    request<ProjectInfo & { counts: Project['counts'] }>('GET', proj(projectId), sig(signal)),
  updateProject: (projectId: string, body: { name?: string; status?: 'active' | 'disabled' }) =>
    request<ProjectInfo>('PATCH', proj(projectId), { body }),
  listMembers: (projectId: string, query: { limit: number; offset: number; sort?: string; order?: 'asc' | 'desc' }, signal?: AbortSignal) =>
    request<Paged<Member>>('GET', `${proj(projectId)}/members`, { query, ...sig(signal) }),
  addMember: (projectId: string, body: { email: string; roleId: string }) =>
    request<unknown>('POST', `${proj(projectId)}/members`, { body }),
  setMemberRole: (projectId: string, userId: string, roleId: string) =>
    request<unknown>('PATCH', `${proj(projectId)}/members/${encodeURIComponent(userId)}`, { body: { roleId } }),
  removeMember: (projectId: string, userId: string) =>
    request<unknown>('DELETE', `${proj(projectId)}/members/${encodeURIComponent(userId)}`),
  listProjectRoles: (projectId: string, signal?: AbortSignal) =>
    request<{ items: AccessRole[] }>('GET', `${proj(projectId)}/roles`, sig(signal)),
  createProjectRole: (projectId: string, body: { name: string; description?: string; permissions: string[] }) =>
    request<AccessRole>('POST', `${proj(projectId)}/roles`, { body }),
  updateProjectRole: (projectId: string, roleId: string, body: { name?: string; description?: string; permissions?: string[] }) =>
    request<AccessRole>('PATCH', `${proj(projectId)}/roles/${encodeURIComponent(roleId)}`, { body }),
  deleteProjectRole: (projectId: string, roleId: string) =>
    request<unknown>('DELETE', `${proj(projectId)}/roles/${encodeURIComponent(roleId)}`),
  permissions: (signal?: AbortSignal) => request<PermissionCatalog>('GET', '/admin/permissions', sig(signal)),
  listProjectKeys: (projectId: string, signal?: AbortSignal) =>
    request<{ items: ProjectKey[] }>('GET', `${proj(projectId)}/api-keys`, sig(signal)),
  createProjectKey: (projectId: string, body: { name: string; permissions: string[] }) =>
    request<ProjectKey & { key: string }>('POST', `${proj(projectId)}/api-keys`, { body }),
  revokeProjectKey: (projectId: string, keyId: string) =>
    request<ProjectKey>('DELETE', `${proj(projectId)}/api-keys/${encodeURIComponent(keyId)}`),
  projectAudit: (projectId: string, query: AuditQuery, signal?: AbortSignal) =>
    request<Paged<AuditEntry>>('GET', `${proj(projectId)}/audit`, { query, ...sig(signal) }),
  globalAudit: (query: AuditQuery, signal?: AbortSignal) =>
    request<Paged<AuditEntry>>('GET', '/admin/audit', { query, ...sig(signal) }),
  listGlobalRoles: (signal?: AbortSignal) => request<{ items: AccessRole[] }>('GET', '/admin/roles', sig(signal)),
  getUserAccess: (userId: string, signal?: AbortSignal) =>
    request<UserAccess>('GET', `/admin/users/${encodeURIComponent(userId)}`, sig(signal)),
  setGlobalRoles: (userId: string, roleIds: string[]) =>
    request<unknown>('PUT', `/admin/users/${encodeURIComponent(userId)}/global-roles`, { body: { roleIds } }),

  // ---- groups (guilds, clans) ----
  listGroups: (gameId: string, query: { kind?: string; search?: string; limit: number; offset: number; sort?: string; order?: 'asc' | 'desc' }, signal?: AbortSignal) =>
    request<Paged<Group>>('GET', `${game(gameId)}/groups`, { query, ...sig(signal) }),
  groupLeaderboard: (
    gameId: string,
    query: { by: string; kind?: string; search?: string; order?: 'desc' | 'asc'; sort?: string; sortOrder?: 'asc' | 'desc'; limit: number; offset: number },
    signal?: AbortSignal,
  ) => request<GroupLeaderboard>('GET', `${game(gameId)}/groups/leaderboard`, { query, ...sig(signal) }),
  getGroup: (gameId: string, groupId: string, signal?: AbortSignal) =>
    request<GroupDetail>('GET', grp(gameId, groupId), sig(signal)),
  createGroup: (gameId: string, body: { kind: string; name: string; tag?: string | null; leaderId: string; maxMembers?: number | null }, idempotencyKey: string) =>
    request<GroupDetail>('POST', `${game(gameId)}/groups`, { body, idempotencyKey }),
  updateGroup: (gameId: string, groupId: string, body: { name?: string; tag?: string | null; maxMembers?: number | null }) =>
    request<unknown>('PATCH', grp(gameId, groupId), { body }),
  disbandGroup: (gameId: string, groupId: string) => request<unknown>('DELETE', grp(gameId, groupId)),
  listGroupMembers: (gameId: string, groupId: string, query: { limit: number; offset: number }, signal?: AbortSignal) =>
    request<Paged<GroupMember>>('GET', `${grp(gameId, groupId)}/members`, { query, ...sig(signal) }),
  addGroupMember: (gameId: string, groupId: string, body: { playerId: string; roleId?: string }) =>
    request<unknown>('POST', `${grp(gameId, groupId)}/members`, { body }),
  removeGroupMember: (gameId: string, groupId: string, playerId: string) =>
    request<unknown>('DELETE', `${grp(gameId, groupId)}/members/${encodeURIComponent(playerId)}`),
  setGroupMemberRole: (gameId: string, groupId: string, playerId: string, roleId: string) =>
    request<unknown>('POST', `${grp(gameId, groupId)}/members/${encodeURIComponent(playerId)}/role`, { body: { roleId } }),
  transferGroupLeader: (gameId: string, groupId: string, playerId: string) =>
    request<unknown>('POST', `${grp(gameId, groupId)}/leader`, { body: { playerId } }),
  groupInventory: (gameId: string, groupId: string, query: { limit: number; offset: number }, signal?: AbortSignal) =>
    request<{ items: { itemKey: string; quantity: number }[]; total: number }>('GET', `${grp(gameId, groupId)}/inventory`, { query, ...sig(signal) }),
  adjustGroupBalance: (gameId: string, groupId: string, currency: string, delta: number, idempotencyKey: string) =>
    request<unknown>('POST', `${grp(gameId, groupId)}/balances/${encodeURIComponent(currency)}/adjust`, { body: { delta }, idempotencyKey }),
  adjustGroupItem: (gameId: string, groupId: string, itemKey: string, delta: number, idempotencyKey: string) =>
    request<unknown>('POST', `${grp(gameId, groupId)}/inventory/${encodeURIComponent(itemKey)}/adjust`, { body: { delta }, idempotencyKey }),

  // ---- RAP (recent average price) ----
  listRap: (gameId: string, query: { sort: RapSort; order: 'asc' | 'desc'; limit: number; offset: number }, signal?: AbortSignal) =>
    request<Paged<RapItem>>('GET', `${game(gameId)}/rap`, { query, ...sig(signal) }),
  rapHistory: (gameId: string, itemKey: string, days: number, interval: 'day' | 'hour', signal?: AbortSignal) =>
    request<RapDay[]>('GET', `${rap_(gameId, itemKey)}/history`, { query: { days, interval }, ...sig(signal) }),
  rapSales: (gameId: string, itemKey: string, limit: number, signal?: AbortSignal) =>
    request<RapSale[]>('GET', `${rap_(gameId, itemKey)}/sales`, { query: { limit }, ...sig(signal) }),
  recordRapSale: (gameId: string, itemKey: string, body: { price: number; quantity: number }, idempotencyKey: string) =>
    request<unknown>('POST', `${rap_(gameId, itemKey)}/sales`, { body, idempotencyKey }),
  setRap: (gameId: string, itemKey: string, rap: number) =>
    request<RapItem>('POST', `${rap_(gameId, itemKey)}/set`, { body: { rap } }),

  listImages: (gameId: string, query: { status?: ImageStatus; limit: number; offset: number }, signal?: AbortSignal) =>
    request<Paged<ImageInfo> & { pending: number }>('GET', `${game(gameId)}/images`, { query, ...sig(signal) }),
  uploadImage: (gameId: string, body: { data?: string; url?: string; label?: string }) =>
    request<ImageInfo & { duplicate: boolean }>('POST', `${game(gameId)}/images`, { body }),
  updateImage: (gameId: string, code: string, body: { status?: ImageStatus; label?: string | null }) =>
    request<ImageInfo>('PATCH', `${img_(gameId, code)}`, { body }),
  deleteImage: (gameId: string, code: string) => request<{ deleted: true }>('DELETE', img_(gameId, code)),
  listCodes: (gameId: string, query: { status?: CodeStatus; q?: string; sort: CodeSort; order: 'asc' | 'desc'; limit: number; offset: number }, signal?: AbortSignal) =>
    request<Paged<RedeemCode>>('GET', `${game(gameId)}/codes`, { query, ...sig(signal) }),
  createCodes: (gameId: string, body: { quantity: number; rewards: Reward[]; reason?: string; source: string; expiresInSeconds: number }, idempotencyKey: string) =>
    request<{ items: RedeemCode[] }>('POST', `${game(gameId)}/codes/batch`, { body, idempotencyKey }),
  codeSettings: (gameId: string, signal?: AbortSignal) => request<CodeSettings>('GET', `${game(gameId)}/codes/settings`, sig(signal)),
  putCodeSettings: (gameId: string, body: { prefix: string }) => request<CodeSettings>('PUT', `${game(gameId)}/codes/settings`, { body }),
  cancelCode: (gameId: string, codeId: string) => request<RedeemCode>('POST', `${game(gameId)}/codes/${encodeURIComponent(codeId)}/cancel`, { body: {} }),
  deleteCode: (gameId: string, codeId: string) => request<RedeemCode>('DELETE', `${game(gameId)}/codes/${encodeURIComponent(codeId)}`),
  imageSettings: (gameId: string, signal?: AbortSignal) => request<ImageSettings>('GET', `${game(gameId)}/images/settings`, sig(signal)),
  putImageSettings: (gameId: string, body: Partial<ImageSettings>) => request<ImageSettings>('PUT', `${game(gameId)}/images/settings`, { body }),
};

export const scriptsApi = {
  list: (gameId: string, signal?: AbortSignal) => request<ScriptSummary[]>('GET', `${game(gameId)}/scripts`, sig(signal)),
  get: (gameId: string, scriptId: string, signal?: AbortSignal) => request<Script>('GET', scr_(gameId, scriptId), sig(signal)),
  put: (gameId: string, scriptId: string, body: { name: string; description?: string | null; source: string; enabled?: boolean; timeoutMs?: number; memoryMb?: number; expectedVersion?: number }) =>
    request<Script & { created: boolean }>('PUT', scr_(gameId, scriptId), { body }),
  patch: (gameId: string, scriptId: string, body: { enabled?: boolean; name?: string; timeoutMs?: number; memoryMb?: number }) =>
    request<ScriptSummary>('PATCH', scr_(gameId, scriptId), { body }),
  remove: (gameId: string, scriptId: string) => request<{ deleted: true }>('DELETE', scr_(gameId, scriptId)),
  test: (gameId: string, scriptId: string, body: { source?: string; method: string; path: string; body?: unknown; timeoutMs?: number; memoryMb?: number }) =>
    request<ScriptTestResult>('POST', `${scr_(gameId, scriptId)}/test`, { body }),
  runs: (gameId: string, scriptId: string, signal?: AbortSignal) => request<ScriptRun[]>('GET', `${scr_(gameId, scriptId)}/runs`, sig(signal)),
  kv: (gameId: string, prefix: string, signal?: AbortSignal) =>
    request<{ key: string; value: unknown; expiresAt: string | null; updatedAt: string }[]>('GET', `${game(gameId)}/scripts/kv`, { query: { prefix, limit: 200 }, ...sig(signal) }),
  kvDelete: (gameId: string, key: string) => request<{ deleted: boolean }>('DELETE', `${game(gameId)}/scripts/kv`, { query: { key } }),
};
const scr_ = (gameId: string, scriptId: string) => `/games/${encodeURIComponent(gameId)}/scripts/${encodeURIComponent(scriptId)}`;

export interface ScriptSummary {
  scriptId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  timeoutMs: number;
  memoryMb: number;
  routes: { method: string; path: string }[];
  version: number;
  runs: number;
  errors: number;
  avgMs: number | null;
  lastRunAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Script extends ScriptSummary {
  source: string;
}
export interface ScriptLog {
  level: 'info' | 'warn' | 'error';
  msg: string;
  ms: number;
}
export interface ScriptTestResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: { status: number; code: string; message: string };
  logs: ScriptLog[];
  ms: number;
}
export interface ScriptRun {
  at: string;
  method: string;
  path: string;
  ok: boolean;
  ms: number;
  caller: string;
  error: string | null;
  logs: ScriptLog[];
}

/** The PNG of a stored image, for <img src>. The session cookie authenticates it. */
export const imagePreviewUrl = (gameId: string, code: string) => `${BASE}${img_(gameId, code)}/preview.png`;
const img_ = (gameId: string, code: string) => `/games/${encodeURIComponent(gameId)}/images/${encodeURIComponent(code)}`;

export interface GroupLeaderboard {
  by: string;
  order: 'desc' | 'asc';
  kind: string | null;
  total: number;
  limit: number;
  offset: number;
  items: { rank: number; groupId: string; kind: string; name: string; tag: string | null; leaderId: string; memberCount: number; value: number }[];
}

export type CodeStatus = 'active' | 'redeemed' | 'canceled' | 'expired';
export type CodeSort = 'code' | 'status' | 'rewards' | 'reason' | 'source' | 'created' | 'expires' | 'redeemedBy' | 'redeemed';
/** A type, and any other fields the game understands. */
export type Reward = { type: string } & Record<string, unknown>;
export interface CodeSettings {
  /** What new codes start with; empty = nothing. */
  prefix: string;
  /** Also the older ones whose codes have not expired. */
  prefixes: string[];
  randomLength: number;
}
export interface RedeemCode {
  codeId: string;
  /** null for people who may only read: codeHint is what they get. */
  code: string | null;
  codeHint: string;
  status: CodeStatus;
  rewards: Reward[];
  reason: string | null;
  source: string | null;
  createdAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedBy: string | null;
  deliveryId: string | null;
  canceledAt: string | null;
  cancelReason: string | null;
}

export type ImageStatus = 'pending' | 'approved' | 'rejected';
export interface ImageInfo {
  code: string;
  status: ImageStatus;
  width: number;
  height: number;
  bytes: number;
  uploaderId: string | null;
  label: string | null;
  source: string | null;
  loads: number;
  lastLoadAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  expiresAt: string | null;
}
export type RapSort = 'item' | 'rap' | 'lastPrice' | 'sales' | 'volume' | 'recent';
export interface ImageSettings {
  requireApproval: boolean;
  maxSize: number;
  maxImages: number;
  perUploaderPerDay: number;
  ttlSeconds: number;
  keepLatest: boolean;
}

const sig = (signal?: AbortSignal) => (signal ? { signal } : {});
const proj = (projectId: string) => `/admin/projects/${encodeURIComponent(projectId)}`;
const grp = (gameId: string, groupId: string) => `/games/${encodeURIComponent(gameId)}/groups/${encodeURIComponent(groupId)}`;
const rap_ = (gameId: string, itemKey: string) => `/games/${encodeURIComponent(gameId)}/rap/${encodeURIComponent(itemKey)}`;

// gameId/stockKey charsets permit ':' and '.', which are legal in a path segment but must not
// be able to smuggle a '/' or a '?'.
const game = (gameId: string) => `/games/${encodeURIComponent(gameId)}`;
const stock_ = (gameId: string, stockKey: string) => `${game(gameId)}/stock/${encodeURIComponent(stockKey)}`;
const serial_ = (gameId: string, serialKey: string) => `${game(gameId)}/serial/${encodeURIComponent(serialKey)}`;
const funnel_ = (gameId: string, funnelName: string) => `${game(gameId)}/funnels/${encodeURIComponent(funnelName)}`;

// ---- shapes ----
// A type alias, not an interface, on purpose: only aliases get an implicit index signature, so
// only these satisfy the Record<string, …> that withQuery() takes.
export type AuditQuery = { limit: number; offset: number; action?: string; sort?: string; order?: 'asc' | 'desc' };
export type ListQuery = {
  q?: string;
  limit: number;
  offset: number;
  /** Column to sort by (see each list) and direction. */
  sort?: string;
  order?: 'asc' | 'desc';
};

export interface Paged<T> {
  total: number;
  limit?: number;
  offset?: number;
  items: T[];
}

export interface User {
  userId: string;
  username: string;
  name: string;
  role: Role;
  disabledAt: string | null;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface Game {
  gameId: string;
  name: string;
  projectId: string;
  projectName: string;
  can: GameCapabilities;
  status: string;
  maxKeys: number;
  createdAt: string;
  /** Set = the game is deleted: its API keys stop authenticating, nothing is destroyed. */
  deletedAt: string | null;
  stockKeys: number;
  serialKeys: number;
  activeKeys: number;
  funnels: number;
  /** Every config key live or in the draft (a staged removal still counts) — the rows the Config tab lists. */
  configs: number;
}

export type Scope =
  | 'stock:read'
  | 'stock:write'
  | 'serial:read'
  | 'serial:write'
  | 'groups:read'
  | 'groups:write'
  | 'rap:read'
  | 'rap:write'
  | 'images:read'
  | 'images:write'
  | 'scripts:run'
  | 'funnel:read'
  | 'funnel:write'
  | 'events:read'
  | 'events:write'
  | 'config:read'
  | 'config:write'
  | 'relay:send'
  | 'links:read'
  | 'links:player'
  | 'links:account'
  | 'deliveries:read'
  | 'deliveries:create'
  | 'deliveries:confirm'
  | 'codes:read'
  | 'codes:create'
  | 'codes:redeem';

/** Roblox's own documented caps — ours must match or we send requests that cannot succeed. */
export const ROBLOX_TOPIC_MAX = 80;
export const ROBLOX_MESSAGE_MAX = 1024;

export interface RobloxLink {
  universeId: string;
  /** false = linked for stats only; sending messages needs an Open Cloud key. */
  hasApiKey: boolean;
  /** The Open Cloud API key is never sent back — it can publish to a real experience. */
  lastStatus: number | null;
  lastError: string | null;
  /** Which Open Cloud version actually worked: v2 is documented-but-beta, v1 is the fallback. */
  lastApi: string | null;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  createdBy: string | null;
  updatedAt: string;
}

/** Mirrors src/modules/roblox — what the panel shows about the linked experience. */
export interface UniverseInfo {
  universeId: number;
  rootPlaceId: number;
  name: string;
  description: string;
  creator: { id: number; name: string; type: 'User' | 'Group'; hasVerifiedBadge: boolean };
  playing: number;
  visits: number;
  favorites: number;
  upVotes: number;
  downVotes: number;
  likeRatio: number | null;
  maxPlayers: number;
  genre: string | null;
  createdAt: string;
  updatedAt: string;
  iconUrl: string | null;
  url: string;
  fetchedAt: string;
}

export interface BadgeInfo {
  badgeId: number;
  name: string;
  description: string;
  enabled: boolean;
  iconUrl: string | null;
  awardedCount: number;
  pastDayAwardedCount: number;
  winRatePercentage: number;
  createdAt: string;
  updatedAt: string;
}

export interface GamePassInfo {
  gamePassId: number;
  productId: number;
  name: string;
  description: string;
  price: number | null;
  isForSale: boolean;
  iconUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RobloxPage<T> {
  universeId: number;
  items: T[];
  nextCursor: string | null;
  fetchedAt: string;
}

/** Mirrors src/modules/config — live configs a game reads at runtime. */
export type ConfigType = 'string' | 'number' | 'boolean' | 'json';

export interface ConfigEntryInput {
  type: ConfigType;
  value: unknown;
  description?: string;
}

export interface ConfigEntry {
  type: ConfigType;
  value: unknown;
  description: string;
  updatedAt?: string;
}

export interface ConfigChange {
  before: { type: ConfigType; value: unknown } | null;
  after: { type: ConfigType; value: unknown } | null;
  descriptionOnly?: boolean;
}

export interface ConfigState {
  /** 0 = nothing published yet. */
  version: number;
  publishedAt: string | null;
  publishedBy: string | null;
  published: Record<string, ConfigEntry>;
  /** The full pending state, or null when nothing is staged. */
  draft: Record<string, ConfigEntry> | null;
  /** Sent back on every write; a stale one is a 409 instead of overwriting someone else's edit. */
  draftRevision: number;
  draftUpdatedAt: string | null;
  draftUpdatedBy: string | null;
  changes: Record<string, ConfigChange>;
}

export interface ConfigRevision {
  version: number;
  publishedAt: string;
  publishedBy: string | null;
  message: string | null;
  /** Names only — the values can be megabytes; fetch the version for its before/after. */
  changedKeys: string[];
}

export interface ConfigRevisionDetail extends Omit<ConfigRevision, 'changedKeys'> {
  changes: Record<string, ConfigChange>;
}

export interface RobloxUserProfile {
  userId: number;
  username: string;
  displayName: string;
  hasVerifiedBadge: boolean;
  avatarUrl: string | null;
  profileUrl: string;
  description: string;
  createdAt: string;
  isBanned: boolean;
  friends: number | null;
  followers: number | null;
  following: number | null;
  fetchedAt: string;
}

export interface RobloxUserGroup {
  groupId: number;
  name: string;
  memberCount: number;
  hasVerifiedBadge: boolean;
  role: { roleId: number; name: string; rank: number };
}

export interface RobloxUserLookup {
  profile: RobloxUserProfile | null;
  groups: RobloxUserGroup[] | null;
  errors: Partial<Record<'profile' | 'groups', string>>;
}

export interface RobloxGroup {
  groupId: number;
  name: string;
  description: string;
  owner: { userId: number; username: string; displayName: string } | null;
  memberCount: number;
  shout: { body: string; posterUserId: number | null; posterUsername: string | null; updatedAt: string } | null;
  publicEntryAllowed: boolean;
  hasVerifiedBadge: boolean;
  iconUrl: string | null;
  url: string;
  roles: { roleId: number; name: string; rank: number; memberCount: number }[] | null;
  fetchedAt: string;
}

/** An experience's stats + first page of badges and passes — what both the game tab and lookup show. */
export interface RobloxExperience {
  universeId: number | null;
  universe: UniverseInfo | null;
  badges: RobloxPage<BadgeInfo> | null;
  gamePasses: RobloxPage<GamePassInfo> | null;
  errors: Partial<Record<'universe' | 'badges' | 'gamePasses', string>>;
}

export interface RobloxExperienceLookup extends RobloxExperience {
  query: string;
  /** A bare number is tried as a universe ID first, then as a place ID. */
  resolvedFrom: 'universe' | 'place';
}

export interface RobloxOverview {
  gameId: string;
  /** null = the game is not linked to a universe yet. */
  universeId: number | null;
  universe: UniverseInfo | null;
  badges: RobloxPage<BadgeInfo> | null;
  gamePasses: RobloxPage<GamePassInfo> | null;
  /** Per section, when Roblox failed for that one. */
  errors: Partial<Record<'universe' | 'badges' | 'gamePasses', string>>;
}

export interface Webhook {
  /** Masked to its origin — the server never sends the real URL back, it is a bearer secret. */
  url: string;
  enabled: boolean;
  lastStatus: number | null;
  lastError: string | null;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  createdBy: string | null;
  updatedAt: string;
}

export const ALL_SCOPES: Scope[] = [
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
];

export interface ApiKey {
  keyId: string;
  label: string;
  scopes: Scope[];
  /** 'game' = minted here, works only for this game; 'project' = works for every game of the project. */
  appliesTo: 'game' | 'project';
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdBy: string | null;
}

export interface StockRow {
  stockKey: string;
  stock: number;
  max: number;
  linkedSerials: string[];
  deletedAt: string | null;
}

export interface SerialRow {
  serialKey: string;
  start: number;
  next: number;
  max: number | null;
  stockKey: string | null;
  issued: number;
  remaining: number | null;
  deletedAt: string | null;
}

// ---- events ----
export type EventSort = 'when' | 'type' | 'player' | 'item' | 'units';
export type EventQuery = {
  type?: string;
  player?: string;
  item?: string;
  q?: string;
  /** ISO dates. */
  from?: string;
  to?: string;
  sort: EventSort;
  order: 'asc' | 'desc';
  limit: number;
  offset: number;
};
export interface EventItem {
  item: string;
  name?: string;
  serial?: number | string;
  quantity?: number;
  /** Whatever else the game sent about it. */
  [extra: string]: unknown;
}
export interface GameEvent {
  eventId: string;
  type: string;
  at: string;
  message: string | null;
  /** In a trade, a player's items are what they gave. */
  players: { id: string; name?: string; items: EventItem[] }[];
  items: EventItem[];
  itemCount: number;
  data: unknown;
  serverId: string | null;
}
export interface EventTypeRow {
  type: string;
  events: number;
  /** The count stopped at its limit: "or more". */
  capped: boolean;
  lastEventAt: string | null;
  /** 0 = forever. */
  retentionDays: number;
}

// ---- funnels ----
export type FunnelRange = '1h' | '1d' | '7d' | '30d';

/** Roblox's two funnel flavours: one unnamed onboarding funnel per game, plus named customs. */
export type FunnelKind = 'onboarding' | 'custom';

// A type alias for the same reason ListQuery is one — withQuery() takes a Record, and only
// aliases get the implicit index signature that satisfies it. An interface here fails to compile.
export type ChartInterval = 'auto' | 'hour' | 'day';
export type FunnelQuery = {
  range: FunnelRange;
  /** IANA zone. Day buckets are cut in the viewer's timezone, server-side. */
  tz: string;
  /** Chart points: auto (by range), one per hour or one per day. */
  interval?: ChartInterval;
  cf1?: string;
  cf2?: string;
  cf3?: string;
  /** Only this platform, ignoring case. */
  platform?: string;
  subplatform?: string;
  /** Only the runs that never said which platform (or subplatform). */
  noPlatform?: boolean;
  noSubplatform?: boolean;
};

export interface FunnelRow {
  funnelName: string;
  kind: FunnelKind;
  displayName: string | null;
  stepCount: number;
  lastEventAt: string | null;
  deletedAt: string | null;
}

export interface FunnelStep {
  step: number;
  name: string | null;
  players: number;
  /** 0..1, against step 1. Not a percentage — the UI formats it. */
  completionRate: number;
  /** null on step 1: there is no previous step to churn from. */
  churnRate: number | null;
  /** null on step 1, and wherever no server ever reported a gap. */
  avgMs: number | null;
  samples: number;
}

export interface FunnelBucket {
  at: string;
  entrants: number;
  completed: number;
  /** The cohort has not finished yet, so completed/entrants reads artificially low. */
  partial: boolean;
}

export interface FunnelPlatform {
  /** The game's own text. null = the run never said. */
  platform: string | null;
  entrants: number;
  completed: number;
  /** 0..1. */
  completionRate: number;
  /** Empty when no run of this platform named one. */
  subplatforms: { subplatform: string | null; entrants: number; completed: number; completionRate: number }[];
}

export interface FunnelReport {
  funnelName: string;
  kind: FunnelKind;
  displayName: string | null;
  stepCount: number;
  entrants: number;
  completed: number;
  /** 0..1. */
  completionRate: number;
  steps: FunnelStep[];
  buckets: FunnelBucket[];
  /** Every platform in the range, not narrowed by the platform filter. */
  platforms: FunnelPlatform[];
  platformsTruncated: boolean;
  lastEventAt: string | null;
  /** Optional: the report is about a range, not about row state, so the server may omit it.
   *  Undefined is read as "not deleted" and only decides which owner actions are offered. */
  deletedAt?: string | null;
}

// ---- administration ----
export interface ProjectInfo {
  projectId: string;
  name: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface Member {
  userId: string;
  email: string;
  name: string | null;
  status: string;
  roleId: string;
  roleName: string;
  joinedAt: string;
}

export interface AccessRole {
  roleId: string;
  scope: 'project' | 'global';
  projectId: string | null;
  name: string;
  description: string | null;
  permissions: string[];
  isSystem: boolean;
}

export interface PermissionCatalog {
  project: { permission: string; description: string }[];
  globalOnly: { permission: string; description: string }[];
  wildcard: string;
}

export interface ProjectKey {
  keyId: string;
  projectId: string;
  name: string;
  permissions: string[];
  createdBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: { kind: string; id: string; label: string | null };
  action: string;
  projectId: string | null;
  target: { type: string; id: string | null } | null;
  details: Record<string, unknown> | null;
  requestId: string | null;
}

export interface UserAccess {
  userId: string;
  email: string;
  name: string | null;
  status: string;
  globalRoles: AccessRole[];
  memberships: { projectId: string; projectName: string; roleId: string; roleName: string }[];
}

// ---- groups ----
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

export interface GroupRole {
  roleId: string;
  name: string;
  rank: number;
  permissions: string[];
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

// ---- RAP ----
export interface RapItem {
  itemKey: string;
  rap: number | null;
  rapExact: number | null;
  salesCount: number;
  volume: number;
  lastPrice: number | null;
  lastSaleAt: string | null;
}

export interface RapDay {
  /** Start of the period (hour or UTC day). */
  at: string;
  day: string;
  sales: number;
  volume: number;
  averagePrice: number;
  minPrice: number;
  maxPrice: number;
  rap: number | null;
}

export interface RapSale {
  price: number;
  quantity: number;
  sellerId: string | null;
  buyerId: string | null;
  rapBefore: number | null;
  rapAfter: number;
  at: string;
}

export interface WebhookChannelInfo {
  channel: string;
  label: string;
  description: string;
}

export interface WebhookRoute {
  channel: string;
  mode: 'own' | 'muted';
  url: string | null;
  lastStatus: number | null;
  lastError: string | null;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  updatedAt: string;
}

export type GameFeature = 'stock' | 'serial' | 'groups' | 'rap' | 'images' | 'scripts' | 'funnel' | 'events' | 'config' | 'roblox' | 'relay' | 'links' | 'deliveries' | 'codes';
/** on: working. off: turned off by a person. down: failing on its own. */
export type FeatureState = 'on' | 'off' | 'down';
export interface GameStatus {
  status: 'ok' | 'partial' | 'down';
  features: Record<GameFeature, { state: FeatureState; reason: string | null; disabledBy: string | null; disabledAt: string | null }>;
  checkedAt: string;
}

export type RelayStatus = 'pending' | 'sent' | 'failed';
export interface RelayTarget {
  name: string;
  kind: 'discord' | 'generic';
  /** Host only: the URL is a credential and never comes back. */
  url: string;
  enabled: boolean;
  origin: 'panel' | 'direct';
  allowMentions: boolean;
  username: string | null;
  avatarUrl: string | null;
  signed: boolean;
  pending: number;
  sentCount: number;
  failedCount: number;
  blockedUntil: string | null;
  lastStatus: number | null;
  lastError: string | null;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface RelayTargetInput {
  url?: string;
  enabled?: boolean;
  allowMentions?: boolean;
  username?: string | null;
  avatarUrl?: string | null;
  rotateSecret?: boolean;
}
export interface RelayMessage {
  id: number;
  target: string;
  status: RelayStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  sender: string | null;
  createdAt: string;
  doneAt: string | null;
  preview: string;
}
