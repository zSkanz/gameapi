import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { FeatureProbes } from './status.probes';
import { StatusRepository } from './status.repository';
import { registerStatusRoutes } from './status.routes';

/**
 * What works right now, and the switches to turn a feature off by hand. Mounted at
 * /v1/games/:gameId/status, and by the panel. The switches are enforced in requireGame().
 */
export const statusModule: ResourceModule = {
  name: 'status',
  register(scope: FastifyInstance): void {
    registerStatusRoutes(scope, new StatusRepository(scope.pg), new FeatureProbes(scope.pg, scope.log));
  },
};

export default statusModule;
