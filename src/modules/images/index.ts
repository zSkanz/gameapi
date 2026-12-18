import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { ImagesRepository } from './images.repository';
import { registerImagesRoutes } from './images.routes';

/** Image codes (picture -> short code -> EditableImage in game). Mounted at /v1/games/:gameId/images. */
export const imagesModule: ResourceModule = {
  name: 'images',
  register(scope: FastifyInstance): void {
    registerImagesRoutes(scope, new ImagesRepository(scope.pg));
  },
};

export default imagesModule;
