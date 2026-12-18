import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { StockCache } from '../stock/stock.cache';
import { SerialRepository } from './serial.repository';
import { registerSerialRoutes } from './serial.routes';

/** Serial-number issuer module. Mounted at /v1/games/:gameId/serial. */
export const serialModule: ResourceModule = {
  name: 'serial',
  register(scope: FastifyInstance): void {
    const { env } = scope.config;
    // A stock-linked issue decrements stock, so it must invalidate the stock read cache too.
    const stockCache = new StockCache(scope.redis, env.REDIS_KEY_PREFIX, env.READ_CACHE_TTL_SECONDS);
    registerSerialRoutes(scope, new SerialRepository(scope.pg, stockCache));
  },
};

export default serialModule;
