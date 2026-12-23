import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { EventRepository } from './events.repository';
import { registerEventRoutes } from './events.routes';

const SWEEP_INTERVAL_MS = 3_600_000; // 1 hour

/** A game's event log (trades, drops, bans...). Mounted at /v1/games/:gameId/events, and by the panel. */
export const eventsModule: ResourceModule = {
  name: 'events',
  register(scope: FastifyInstance): void {
    const repo = new EventRepository(scope.pg);
    registerEventRoutes(scope, repo);

    if (scope.prefix.startsWith('/v1/panel')) return; // the second mount: one timer per process is enough
    const timer = setInterval(() => {
      repo
        .sweep()
        .then((deleted) => {
          if (deleted > 0) scope.log.info({ deleted }, 'event retention sweep');
        })
        .catch((err: unknown) => scope.log.error({ err }, 'event retention sweep failed'));
    }, SWEEP_INTERVAL_MS);
    timer.unref();
    scope.addHook('onClose', async () => clearInterval(timer));
  },
};

export default eventsModule;
