/**
 * One error taxonomy for the whole API. Every error carries a stable string `code` and its
 * HTTP status. Core codes live here; each module defines its own codes next to its routes
 * (see modules/<name>/<name>.errors.ts), so adding a module never edits this file.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;
  /** Optional seconds hint for 429/503 responses. */
  readonly retryAfter?: number;

  constructor(
    code: string,
    statusCode: number,
    message: string,
    opts: { details?: Record<string, unknown>; retryAfter?: number; cause?: unknown } = {},
  ) {
    // `cause` keeps the underlying failure in the logs; it is never sent to the client.
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = opts.details;
    this.retryAfter = opts.retryAfter;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError || (err instanceof Error && err.name === 'AppError');
}

/** Core error factories so call sites read cleanly and messages stay consistent. */
export const Errors = {
  validation: (message = 'Request failed validation.', details?: Record<string, unknown>) =>
    new AppError('VALIDATION_ERROR', 400, message, { details }),
  idempotencyKeyRequired: (action: string) =>
    new AppError('IDEMPOTENCY_KEY_REQUIRED', 400, `${action} requires an Idempotency-Key header.`),
  idempotencyKeyReused: () =>
    new AppError('IDEMPOTENCY_KEY_REUSED', 422, 'This Idempotency-Key was already used for a different request payload.'),
  unauthenticated: () => new AppError('UNAUTHENTICATED', 401, 'Missing or invalid credentials.'),
  invalidCredentials: () => new AppError('INVALID_CREDENTIALS', 401, 'Invalid e-mail or password.'),
  forbidden: (message = 'You are not allowed to perform this action.') => new AppError('FORBIDDEN', 403, message),
  notFound: (message = 'Resource not found.') => new AppError('NOT_FOUND', 404, message),
  conflict: (message = 'The resource already exists or conflicts with another one.', details?: Record<string, unknown>) =>
    new AppError('CONFLICT', 409, message, { details }),
  rateLimited: (retryAfter: number) => new AppError('RATE_LIMITED', 429, 'Rate limit exceeded.', { retryAfter }),
  unavailable: (message = 'A backing datastore is temporarily unavailable.', retryAfter = 1, cause?: unknown) =>
    new AppError('SERVICE_UNAVAILABLE', 503, message, { retryAfter, cause }),
  internal: (message = 'Internal error.') => new AppError('INTERNAL_ERROR', 500, message),

  // ---- tenancy ----
  projectNotFound: (projectId: string) =>
    new AppError('PROJECT_NOT_FOUND', 404, 'Project not found.', { details: { projectId } }),
  projectDisabled: (projectId: string) =>
    new AppError('PROJECT_DISABLED', 403, 'This project is disabled.', { details: { projectId } }),
  gameNotFound: (gameId: string) =>
    new AppError('GAME_NOT_FOUND', 404, 'Game not found. Create it first (POST /v1/projects/:projectId/games).', {
      details: { gameId },
    }),
  gameDisabled: (gameId: string) => new AppError('GAME_DISABLED', 403, 'This game is disabled.', { details: { gameId } }),
  /** 403, not 503: retrying does not help, and clients retry a 503. */
  featureDisabled: (feature: string, reason: string | null) =>
    new AppError('FEATURE_DISABLED', 403, `${feature} is turned off for this game${reason ? `: ${reason}` : '.'}`, { details: { feature, reason } }),
  quotaExceeded: (gameId: string, limit: number) =>
    new AppError('QUOTA_EXCEEDED', 409, `This game reached its limit of ${limit} keys.`, { details: { gameId, limit } }),

  // ---- access control ----
  userNotFound: (userId: string) => new AppError('USER_NOT_FOUND', 404, 'User not found.', { details: { userId } }),
  roleNotFound: (roleId: string) => new AppError('ROLE_NOT_FOUND', 404, 'Role not found.', { details: { roleId } }),
  memberNotFound: (userId: string) =>
    new AppError('MEMBER_NOT_FOUND', 404, 'This user is not a member of the project.', { details: { userId } }),
  apiKeyNotFound: (keyId: string) => new AppError('API_KEY_NOT_FOUND', 404, 'API key not found.', { details: { keyId } }),
  lastOwner: () =>
    new AppError('LAST_OWNER', 409, 'A project must keep at least one owner. Promote another member first.'),
  roleInUse: (roleId: string) =>
    new AppError('ROLE_IN_USE', 409, 'This role is still assigned. Reassign its members first.', { details: { roleId } }),
  privilegeEscalation: (missing: string[]) =>
    new AppError('PRIVILEGE_ESCALATION', 403, 'You cannot grant permissions you do not hold yourself.', {
      details: { missing },
    }),

  // ---- panel (cookie sessions) ----
  panelSessionInvalid: () => new AppError('PANEL_SESSION_INVALID', 401, 'Your session has expired. Sign in again.'),
  /** One message for every cause: wrong user, wrong password, disabled. */
  panelLoginFailed: () => new AppError('PANEL_LOGIN_FAILED', 401, 'Incorrect e-mail or password.'),
  panelLoginThrottled: (retryAfter: number) =>
    new AppError('PANEL_LOGIN_THROTTLED', 429, 'Too many sign-in attempts. Wait a moment and try again.', { retryAfter }),
  panelPasswordChangeRequired: () =>
    new AppError('PANEL_PASSWORD_CHANGE_REQUIRED', 403, 'You must set a new password before continuing.'),

  // ---- funnel ----
  funnelNotFound: (gameId: string, funnelName: string) =>
    new AppError('FUNNEL_NOT_FOUND', 404, 'No such funnel. It is created by the first event that names it.', {
      details: { gameId, funnelName },
    }),
};
