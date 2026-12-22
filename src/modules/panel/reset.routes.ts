import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ok } from '../../core/http/envelope';
import { Errors } from '../../core/errors/app-error';
import { panelGame } from './panel.plugin';
import { ConfirmBody, GameParams, parseBody } from './panel.schemas';
import { RESET_BACKUP_DAYS, RESET_ITEMS, type GameResetService } from './reset';

const ResetBody = ConfirmBody.extend({ items: z.array(z.enum(RESET_ITEMS)).min(1, 'Pick what to erase.') });
const BackupParams = GameParams.extend({ resetId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

/** Names may hold doubled or trailing spaces that a browser never shows. */
const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

const PURGE_EVERY_MS = 3_600_000;

/**
 * Reset a game's data. Panel only, never an API key: a leaked game key must not be able to wipe
 * the game. Project owners only, like every other purge.
 */
export function registerPanelResetRoutes(app: FastifyInstance, service: GameResetService): void {
  const owner = { config: { session: true }, preHandler: [panelGame('*', 'Only a project owner can reset the data of a game.')] };

  const assertConfirmed = (typed: string, gameName: string) => {
    if (squash(typed) !== squash(gameName)) throw Errors.validation('Type the game name exactly to confirm.');
  };

  app.get('/games/:gameId/reset', owner, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    return ok({ gameName: squash(req.game!.name), backupDays: RESET_BACKUP_DAYS, items: await service.counts(gameId) }, req.id);
  });

  app.get('/games/:gameId/reset/history', owner, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    return ok({ items: await service.history(gameId) }, req.id);
  });

  app.post('/games/:gameId/reset', owner, async (req, reply) => {
    const { items, confirm } = parseBody(ResetBody, req.body);
    assertConfirmed(confirm, req.game!.name);
    reply.code(202);
    return ok(await service.startReset(req, items), req.id);
  });

  app.post('/games/:gameId/reset/:resetId/restore', owner, async (req, reply) => {
    const { resetId } = BackupParams.parse(req.params);
    const { confirm } = parseBody(ConfirmBody, req.body);
    assertConfirmed(confirm, req.game!.name);
    reply.code(202);
    return ok(await service.startRestore(req, resetId), req.id);
  });

  const timer = setInterval(() => {
    service.purgeExpired().catch((err: unknown) => app.log.error({ err }, 'reset backup purge failed'));
  }, PURGE_EVERY_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
