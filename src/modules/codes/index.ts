import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { CodeAttempts } from './codes.attempts';
import { CodeRepository } from './codes.repository';
import { registerCodeRoutes } from './codes.routes';

/** One-time redeem codes, paid out as deliveries. Mounted at /v1/games/:gameId/codes. */
export const codesModule: ResourceModule = {
  name: 'codes',
  register(scope: FastifyInstance): void {
    registerCodeRoutes(scope, new CodeRepository(scope.pg), new CodeAttempts(scope.redis, scope.config.env.REDIS_KEY_PREFIX, scope.log));
  },
};

export default codesModule;
