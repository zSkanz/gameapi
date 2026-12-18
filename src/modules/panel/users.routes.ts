import type { FastifyInstance } from 'fastify';
import { ok } from '../../core/http/envelope';
import { Errors } from '../../core/errors/app-error';
import { generatePassword } from '../../core/auth/password';
import { can } from '../../core/auth/principal';
import type { PanelSessions } from '../../core/auth/session';
import type { PanelRepository } from './panel.repository';
import { panelActor, panelGlobal } from './panel.plugin';
import { CreateUserBody, UpdateUserBody, UserParams, parseBody } from './panel.schemas';

/**
 * Accounts (app_user). There is no public register: an administrator creates every account,
 * with a generated password that must be changed at first login.
 *
 * No DELETE route: disabling is the lever, matching revoked_at for keys. A disabled account
 * keeps its audit trail and its memberships.
 *
 * Making someone an owner (global super admin) needs global '*' yourself: users:manage alone
 * must not be a path to full control.
 */
export function registerPanelUsersRoutes(app: FastifyInstance, repo: PanelRepository, sessions: PanelSessions): void {
  const read = { config: { session: true as const }, preHandler: [panelGlobal('users:read', 'Your account cannot see accounts.')] };
  const manage = {
    config: { session: true as const },
    preHandler: [panelGlobal('users:manage', 'Your account cannot manage accounts.')],
  };
  const changed = async (userId: string): Promise<void> => {
    // A demotion, disable or reset must take effect now, on every replica's next lookup.
    await sessions.revokeAll(userId);
    app.auth.invalidateAll();
  };

  app.get('/users', read, async (req) => ok({ items: await repo.list() }, req.id));

  app.post('/users', manage, async (req, reply) => {
    const { username, name, role } = parseBody(CreateUserBody, req.body, 'VALIDATION_ERROR');
    if (role !== 'member' && !can(req.principal!, '*')) {
      throw Errors.forbidden('Only an owner can create owner or admin accounts.');
    }
    const password = generatePassword();
    const user = await repo.create(username, name ?? username.split('@')[0]!, password, role, panelActor(req));
    reply.code(201);
    // The only time this password exists anywhere. Not stored, not refetchable.
    return ok({ user, password }, req.id);
  });

  app.patch('/users/:userId', manage, async (req) => {
    const { userId } = UserParams.parse(req.params);
    const patch = parseBody(UpdateUserBody, req.body, 'VALIDATION_ERROR');
    if (!can(req.principal!, '*')) {
      const target = await repo.findById(userId);
      if (!target) throw Errors.notFound('Account not found.');
      if (target.role !== 'member' || (patch.role !== undefined && patch.role !== 'member')) {
        throw Errors.forbidden('Only an owner can change owner or admin accounts.');
      }
    }
    const user = await repo.update(userId, patch, panelActor(req));
    await changed(userId);
    return ok(user, req.id);
  });

  app.post('/users/:userId/password', manage, async (req) => {
    const { userId } = UserParams.parse(req.params);
    if (userId === req.panel!.userId) {
      // This route sets must_change_password; resetting yourself would land you on that wall.
      throw Errors.conflict('Use "change my password" for your own account.', { userId });
    }
    if (!can(req.principal!, '*')) {
      const target = await repo.findById(userId);
      if (!target) throw Errors.notFound('Account not found.');
      if (target.role !== 'member') throw Errors.forbidden('Only an owner can reset an owner or admin password.');
    }
    const password = generatePassword();
    const user = await repo.resetPassword(userId, password);
    await changed(userId);
    return ok({ user, password }, req.id);
  });
}
