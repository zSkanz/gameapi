import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { DeliveryRepository } from './deliveries.repository';
import { registerDeliveryRoutes } from './deliveries.routes';

/** Rewards that services leave for players and game servers hand over. Mounted at /v1/games/:gameId/deliveries. */
export const deliveriesModule: ResourceModule = {
  name: 'deliveries',
  register(scope: FastifyInstance): void {
    registerDeliveryRoutes(scope, new DeliveryRepository(scope.pg));
  },
};

export default deliveriesModule;
