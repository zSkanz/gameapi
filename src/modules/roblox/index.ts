import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { registerRobloxRoutes } from './roblox.routes';
import { requireGame } from '../../core/http/guards';

/** Public Roblox data a game server cannot fetch itself. Mounted at /v1/games/:gameId/roblox. */
export const robloxModule: ResourceModule = {
  name: 'roblox',
  register(scope: FastifyInstance): void {
    // Public data: any access to the game's project is enough (no permission of its own).
    scope.addHook('preHandler', requireGame(null));
    registerRobloxRoutes(scope);
  },
};

export default robloxModule;
