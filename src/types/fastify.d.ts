import 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { AppConfig } from '../config/env';
import type { PanelSession, Principal } from '../core/auth/principal';
import type { AuthService } from '../core/auth/auth-service';
import type { PanelSessions } from '../core/auth/session';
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
    /** Sliding-window meter: throws RATE_LIMITED past `limit` per minute; fails open without Redis. */
    rateLimit: (id: string, limit: number, cost?: number) => Promise<void>;
    games: GameRegistry;
    panelSessions: PanelSessions;
  }

  interface FastifyRequest {
    principal?: Principal;
    /** Set only by the panel cookie path. Its absence keeps API keys out of the panel. */
    panel?: PanelSession;
    /** Set by requireGame(): the game addressed by :gameId and its project. */
    game?: GameInfo;
    idempotencyKey?: string;
  }

  // per-route config flags
  interface FastifyContextConfig {
    /** Skips authentication entirely. */
    public?: boolean;
    /**
     * Authenticate with the panel session cookie instead of a token. 'anon' lets a missing or
     * invalid session through (login, logout); the route must then not assume req.panel.
     */
    session?: boolean | 'anon';
    /** Reachable while must_change_password is set: only the routes that can clear it. */
    pwExempt?: boolean;
    docs?: RouteDoc;
    /** Charge this route to its own bucket (high-frequency config polling). */
    rateLimitBucket?: 'config-poll';
  }
}
