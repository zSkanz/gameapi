import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { StockCache } from './stock.cache';
import { StockRepository } from './stock.repository';
import { registerStockRoutes } from './stock.routes';

/** The stock module. Routes call the repository directly (no passthrough service layer). */
export const stockModule: ResourceModule = {
  name: 'stock',
  register(scope: FastifyInstance): void {
    const { env } = scope.config;
    const cache = new StockCache(scope.redis, env.REDIS_KEY_PREFIX, env.READ_CACHE_TTL_SECONDS);
    registerStockRoutes(scope, new StockRepository(scope.pg, cache));
  },
};

export default stockModule;
