import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { GroupsRepository } from './groups.repository';
import { registerGroupRoutes } from './groups.routes';

/** Player groups (guilds, clans, parties...). Mounted at /v1/games/:gameId/groups. */
export const groupsModule: ResourceModule = {
  name: 'groups',
  register(scope: FastifyInstance): void {
    registerGroupRoutes(scope, new GroupsRepository(scope.pg));
  },
};

export default groupsModule;
