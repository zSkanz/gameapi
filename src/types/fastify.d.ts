import 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { AppConfig } from '../config/env';
import type { Principal } from '../core/auth/principal';
import type { AuthService } from '../core/auth/auth-service';
import type { RateLimiter } from '../core/plugins/ratelimit';
import type { GameRegistry, GameInfo } from '../core/games/registry';
import type { RouteDoc } from '../core/docs/types';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    redis: Redis;
    pg: Pool;
    auth: AuthService;
    rateLimiter: RateLimiter;
    games: GameRegistry;
  }

  interface FastifyRequest {
    principal?: Principal;
    /** Set by requireGame(): the game addressed by :gameId and its project. */
    game?: GameInfo;
    idempotencyKey?: string;
  }

  // per-route config flags
  interface FastifyContextConfig {
    public?: boolean;
    docs?: RouteDoc;
  }
}
