import type { FastifyInstance } from 'fastify';
import { ok } from '../http/envelope';
import { parseBody } from '../http/validation';
import { Errors } from '../errors/app-error';
import { DUMMY_PASSWORD_HASH_PROMISE, hashPassword, newSessionToken, sha256hex, verifyPassword } from '../auth/crypto';
import { presentedToken } from '../plugins/auth';
import { withTx } from '../db/tx';
import { audit } from './audit';
import { ChangePasswordBody, LoginBody } from './schemas';
import { toUser } from './mappers';

/** People sign in with e-mail + password and get a bearer session token (gs_...). */
export function registerAuthRoutes(app: FastifyInstance): void {
  const { env } = app.config;

  app.post(
    '/v1/auth/login',
    {
      config: {
        public: true,
        docs: {
          group: 'Auth',
          summary: 'Sign in with e-mail and password. Returns a session token: send it as Authorization: Bearer <token>.',
          body: LoginBody,
          requestExample: { email: 'ana@studio.com', password: 'a-long-password' },
          responseExample: {
            token: 'gs_…',
            expiresAt: '2026-12-25T12:00:00.000Z',
            user: { userId: '7d0c…', email: 'ana@studio.com', name: 'Ana', status: 'active' },
          },
        },
      },
    },
    async (req) => {
      const { email, password } = parseBody(LoginBody, req.body);
      await app.rateLimiter.take(`login:ip:${req.ip}`, env.RATE_LIMIT_LOGIN_PER_MIN);
      await app.rateLimiter.take(`login:email:${email}`, env.RATE_LIMIT_LOGIN_PER_MIN);

      const r = await app.pg.query(`SELECT * FROM app_user WHERE lower(email) = $1`, [email]);
      const user = r.rows[0];
      // Same scrypt cost whether or not the e-mail exists (no account-existence timing oracle).
      const valid = await verifyPassword(password, user?.password_hash ?? (await DUMMY_PASSWORD_HASH_PROMISE));
      if (!user || !valid || user.status !== 'active') throw Errors.invalidCredentials();

      const token = newSessionToken();
      const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3_600_000);
      await app.pg.query(`DELETE FROM user_session WHERE user_id = $1 AND expires_at < now()`, [user.user_id]);
      await app.pg.query(
        `INSERT INTO user_session (token_hash, user_id, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4, $5)`,
        [sha256hex(token), user.user_id, expiresAt, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
      );
      return ok({ token, expiresAt: expiresAt.toISOString(), user: toUser(user) }, req.id);
    },
  );

  app.post(
    '/v1/auth/logout',
    { config: { docs: { group: 'Auth', summary: 'End the current session (the token stops working immediately).' } } },
    async (req) => {
      if (req.principal?.kind !== 'user') throw Errors.validation('Only user sessions can log out.');
      const token = presentedToken(req)!;
      await app.pg.query(`DELETE FROM user_session WHERE token_hash = $1`, [sha256hex(token)]);
      app.auth.invalidateAll();
      return ok({ loggedOut: true }, req.id);
    },
  );

  app.get(
    '/v1/me',
    {
      config: {
        docs: {
          group: 'Auth',
          summary: 'Who am I: identity, global permissions and, per project, the role and permissions.',
          responseExample: {
            kind: 'user',
            id: '7d0c…',
            label: 'ana@studio.com',
            globalPermissions: [],
            projects: [{ projectId: 'studio-x', name: 'Studio X', role: 'developer', permissions: ['stock:read', 'stock:write'] }],
          },
        },
      },
    },
    async (req) => {
      const p = req.principal!;
      let projects: { projectId: string; name: string; role: string | null; permissions: string[] }[] = [];
      if (p.kind === 'user') {
        const r = await app.pg.query(
          `SELECT m.project_id, pr.name, ro.name AS role, ro.permissions
           FROM project_member m JOIN project pr ON pr.project_id = m.project_id JOIN role ro ON ro.role_id = m.role_id
           WHERE m.user_id = $1 ORDER BY pr.name`,
          [p.id],
        );
        projects = r.rows.map((row) => ({ projectId: row.project_id, name: row.name, role: row.role, permissions: row.permissions }));
      } else if (p.kind === 'api_key') {
        const r = await app.pg.query(`SELECT name FROM project WHERE project_id = $1`, [p.homeProjectId]);
        projects = [{ projectId: p.homeProjectId!, name: r.rows[0]?.name ?? p.homeProjectId!, role: null, permissions: [...(p.projects.get(p.homeProjectId!) ?? [])] }];
      }
      return ok({ kind: p.kind, id: p.id, label: p.label, globalPermissions: [...p.global], projects }, req.id);
    },
  );

  app.post(
    '/v1/me/password',
    {
      config: {
        docs: {
          group: 'Auth',
          summary: 'Change your own password. Every other session of yours is signed out.',
          body: ChangePasswordBody,
          requestExample: { currentPassword: 'old-password-123', newPassword: 'a-new-long-password' },
        },
      },
    },
    async (req) => {
      const p = req.principal!;
      if (p.kind !== 'user') throw Errors.validation('Only people have passwords.');
      const { currentPassword, newPassword } = parseBody(ChangePasswordBody, req.body);
      await app.rateLimiter.take(`login:ip:${req.ip}`, env.RATE_LIMIT_LOGIN_PER_MIN);
      const r = await app.pg.query(`SELECT password_hash FROM app_user WHERE user_id = $1`, [p.id]);
      if (!r.rows[0] || !(await verifyPassword(currentPassword, r.rows[0].password_hash))) throw Errors.invalidCredentials();
      const hash = await hashPassword(newPassword);
      const current = sha256hex(presentedToken(req)!);
      await withTx(app.pg, async (c) => {
        await c.query(`UPDATE app_user SET password_hash = $2, updated_at = now() WHERE user_id = $1`, [p.id, hash]);
        await c.query(`DELETE FROM user_session WHERE user_id = $1 AND token_hash <> $2`, [p.id, current]);
        await audit(c, req, { action: 'user.password_change', targetType: 'user', targetId: p.id });
      });
      app.auth.invalidateAll();
      return ok({ changed: true }, req.id);
    },
  );
}
