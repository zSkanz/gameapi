import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { LinkRepository } from './links.repository';
import { registerLinkRoutes } from './links.routes';

/** Players linked to their accounts on other platforms. Mounted at /v1/games/:gameId/links. */
export const linksModule: ResourceModule = {
  name: 'links',
  register(scope: FastifyInstance): void {
    registerLinkRoutes(scope, new LinkRepository(scope.pg));
  },
};

export default linksModule;
