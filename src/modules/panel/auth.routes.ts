import type { FastifyInstance } from 'fastify';
import { ok } from '../../core/http/envelope';
import { Errors } from '../../core/errors/app-error';
import { clearSessionCookie, readSessionCookie, serializeSessionCookie } from '../../core/auth/cookie';
import { equalizeLoginTiming, needsRehash } from '../../core/auth/password';
import { verifyPassword } from '../../core/auth/crypto';
import type { PanelSessions } from '../../core/auth/session';
import { can, panelRoleOf, type PanelSession, type Principal } from '../../core/auth/principal';
import type { PanelRepository } from './panel.repository';
import { AttemptThrottle, loginBuckets } from './login-throttle';
import { ChangePasswordBody, LoginBody, parseBody } from './panel.schemas';

/**
 * Sign-in, sign-out, whoami, and self-service password change.
 *
 * Every route here is `pwExempt`: they are the only routes reachable while
 * must_change_password is set, and /auth/me has to be among them or the SPA can never read
 * the flag that tells it to show the change-password screen.
 */
/** What the SPA gets back from login, /auth/me and a password change. Role is live, not cached in the cookie. */
async function sessionView(app: FastifyInstance, s: PanelSession, principal?: Principal | null) {
  const p = principal ?? (await app.auth.resolveUser(s.userId));
  return {
    userId: s.userId,
    username: s.username,
    role: p ? panelRoleOf(p) : s.role,
    mustChangePassword: s.mustChangePassword,
    canManageUsers: p ? can(p, 'users:manage') : false,
    canCreateProjects: p ? can(p, 'projects:create') : false,
    canReadUsers: p ? can(p, 'users:read') : false,
    canReadAudit: p ? can(p, 'audit:read') : false,
    canManageGlobalRoles: p ? can(p, 'global_roles:manage') : false,
  };
}

export function registerPanelAuthRoutes(
  app: FastifyInstance,
  repo: PanelRepository,
  sessions: PanelSessions,
  throttle: AttemptThrottle,
): void {
  const { env } = app.config;

  app.post(
    '/auth/login',
    { config: { session: 'anon', pwExempt: true } },
    async (req, reply) => {
      const { username, password } = parseBody(LoginBody, req.body, 'VALIDATION_ERROR');

      // Charged BEFORE the hash, and counting attempts rather than failures: a
      // check-then-record split lets N concurrent requests all read 0 and all hash.
      // Only the per-user bucket is cleared on success — clearing the IP bucket would let
      // anyone with an account reset the shared-IP budget at will and keep grinding.
      await throttle.charge(loginBuckets(req.ip, username, env.PANEL_LOGIN_MAX_PER_IP, env.PANEL_LOGIN_MAX_PER_USER));

      const user = await repo.findForAuth(username);
      if (!user || user.disabledAt) {
        // Burn an equivalent scrypt. Without it, an unknown username answers in ~1 ms and a
        // real one in ~123 ms — a user-existence oracle readable straight off the wire.
        await equalizeLoginTiming();
        throw Errors.panelLoginFailed();
      }
      if (!(await verifyPassword(password, user.passwordHash))) throw Errors.panelLoginFailed();

      await throttle.clear(`pl:u:${username.toLowerCase()}`);
      await repo.recordLogin(user.userId);
      // Older accounts may carry the legacy hash format: upgrade it while we hold the password.
      if (needsRehash(user.passwordHash)) await repo.rehash(user.userId, password).catch(() => {});
      const sess: PanelSession = {
        userId: user.userId,
        username: user.username,
        role: user.role,
        mustChangePassword: user.mustChangePassword,
      };
      const raw = await sessions.create(sess);
      reply.header('Set-Cookie', serializeSessionCookie(raw));
      return ok(await sessionView(app, sess), req.id);
    },
  );

  // 'anon': signing out of an already-dead session is a success, not a 401.
  app.post('/auth/logout', { config: { session: 'anon', pwExempt: true } }, async (req, reply) => {
    const raw = readSessionCookie(req.headers.cookie);
    if (raw) await sessions.destroy(raw);
    reply.header('Set-Cookie', clearSessionCookie());
    return ok({ signedOut: true }, req.id);
  });

  app.get('/auth/me', { config: { session: true, pwExempt: true } }, async (req) =>
    ok(await sessionView(app, req.panel!, req.principal), req.id),
  );

  app.post('/auth/password', { config: { session: true, pwExempt: true } }, async (req, reply) => {
    const s = req.panel!;
    const { currentPassword, newPassword } = parseBody(ChangePasswordBody, req.body, 'VALIDATION_ERROR');

    // Session-gated, so the login buckets never apply here — and RATE_LIMIT_KEY_PER_MIN is
    // sized for the Roblox hot path (6000/min), which against a 4-thread scrypt is no bound
    // at all. Its own bucket, keyed by user.
    await throttle.charge([{ key: `pp:u:${s.userId}`, limit: 10 }]);

    const user = await repo.findAuthById(s.userId);
    if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) throw Errors.panelLoginFailed();

    const updated = await repo.setPassword(s.userId, newPassword);

    // Revoke every session, including this one: a password change is the remediation for a
    // stolen cookie, so leaving other sessions alive would defeat the point.
    await sessions.revokeAll(s.userId);

    // Then mint a fresh one from the row the UPDATE returned — not from the row read above,
    // whose must_change_password is still true and would trap the account in a loop.
    const sess: PanelSession = {
      userId: updated.userId,
      username: updated.username,
      role: updated.role,
      mustChangePassword: updated.mustChangePassword,
    };
    const raw = await sessions.create(sess);
    reply.header('Set-Cookie', serializeSessionCookie(raw));
    return ok(await sessionView(app, sess, req.principal), req.id);
  });
}
