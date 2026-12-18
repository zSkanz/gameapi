import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { RapRepository } from './rap.repository';
import { registerRapRoutes } from './rap.routes';

/** Item RAP (recent average price). Mounted at /v1/games/:gameId/rap. */
export const rapModule: ResourceModule = {
  name: 'rap',
  register(scope: FastifyInstance): void {
    registerRapRoutes(scope, new RapRepository(scope.pg));
  },
};

export default rapModule;
