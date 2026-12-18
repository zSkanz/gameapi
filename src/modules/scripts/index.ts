import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { ScriptsRepository } from './scripts.repository';
import { registerScriptsRoutes } from './scripts.routes';

/**
 * Game scripts: custom endpoints written in the panel, run in a sandbox. Mounted at
 * /v1/games/:gameId/scripts. One repository per process so its short source cache is shared.
 */
let shared: ScriptsRepository | null = null;

export const scriptsModule: ResourceModule = {
  name: 'scripts',
  register(scope: FastifyInstance): void {
    if (!shared) {
      shared = new ScriptsRepository(scope.pg);
      // Free expired kv rows now and then. unref: never keeps the process alive.
      const t = setInterval(() => void shared?.kvPurgeExpired().catch(() => undefined), 15 * 60 * 1000);
      t.unref();
      scope.addHook('onClose', async () => {
        clearInterval(t);
        shared = null;
      });
    }
    registerScriptsRoutes(scope, shared);
  },
};

export default scriptsModule;
