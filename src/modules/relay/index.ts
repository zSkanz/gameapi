import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { RelayRepository } from './relay.repository';
import { registerRelayRoutes } from './relay.routes';
import { RelayWorker } from './relay.worker';

/**
 * Webhook relay: game servers queue messages here and the API delivers them to Discord (or any
 * https webhook) from its own address. Mounted at /v1/games/:gameId/relay, and by the panel.
 *
 * One delivery worker per process, shared by both mounts. Optional by construction: a game that
 * never creates a target never has anything to deliver.
 */
let worker: RelayWorker | null = null;

export const relayModule: ResourceModule = {
  name: 'relay',
  register(scope: FastifyInstance): void {
    if (!worker) {
      const w = new RelayWorker(scope.pg, scope.log);
      worker = w;
      w.start();
      scope.addHook('onClose', async () => {
        await w.stop();
        if (worker === w) worker = null;
      });
    }
    registerRelayRoutes(scope, new RelayRepository(scope.pg), () => worker?.nudge());
  },
};

export default relayModule;

/** The process's delivery worker (tests stop it and drive ticks by hand). */
export const relayWorker = (): RelayWorker | null => worker;
