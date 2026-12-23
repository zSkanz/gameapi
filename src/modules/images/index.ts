import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { ImagesRepository } from './images.repository';
import { registerImagesRoutes } from './images.routes';

/** Image codes (picture -> short code -> EditableImage in game). Mounted at /v1/games/:gameId/images. */
let purger: ReturnType<typeof setInterval> | null = null;

export const imagesModule: ResourceModule = {
  name: 'images',
  register(scope: FastifyInstance): void {
    const repo = new ImagesRepository(scope.pg);
    if (!purger) {
      // Expired codes (and their pixels) go every 5 minutes; loads already refuse them before that.
      // unref: never keeps the process alive.
      purger = setInterval(() => void repo.purgeExpired().catch(() => undefined), 5 * 60 * 1000);
      purger.unref();
      scope.addHook('onClose', async () => {
        if (purger) clearInterval(purger);
        purger = null;
      });
    }
    scope.addHook('onClose', () => repo.flushLoads().catch(() => undefined));
    registerImagesRoutes(scope, repo);
  },
};

export default imagesModule;
