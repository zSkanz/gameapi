import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { AppConfig } from './config/env';
import { registerErrorHandler, frameworkErrors } from './core/plugins/error-handler';
import { httpHooksPlugin } from './core/plugins/http-hooks';
import { postgresPlugin } from './core/plugins/postgres';
import { redisPlugin } from './core/plugins/redis';
import { authPlugin } from './core/plugins/auth';
import { rateLimitPlugin, registerRateLimitHook } from './core/plugins/ratelimit';
import { healthPlugin } from './core/plugins/health';
import { docsPlugin } from './core/docs/docs.plugin';
import { GameRegistry } from './core/games/registry';
import { registerAuthRoutes } from './core/access/auth.routes';
import { registerUserRoutes } from './core/access/users.routes';
import { registerRoleRoutes } from './core/access/roles.routes';
import { registerProjectRoutes } from './core/access/projects.routes';
import type { ResourceModule } from './core/module';
import { stockModule } from './modules/stock';
import { serialModule } from './modules/serial';
import { groupsModule } from './modules/groups';
import { rapModule } from './modules/rap';

/** Every resource module. Add a new module here (its folder is otherwise self-contained). */
const MODULES: ResourceModule[] = [stockModule, serialModule, groupsModule, rapModule];

export async function buildApp(config: AppConfig): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      config.env.LOG_LEVEL === 'silent'
        ? false
        : { level: config.env.LOG_LEVEL, redact: ['req.headers["x-api-key"]', 'req.headers.authorization'] },
    trustProxy: config.env.TRUST_PROXY,
    bodyLimit: config.env.BODY_LIMIT_BYTES,
    genReqId: () => randomUUID(),
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 200 },
    frameworkErrors,
    // Probes are hit every few seconds by Caddy/Docker: never log them. LOG_REQUESTS=false
    // silences per-request lines under heavy traffic (errors are still logged).
    logController: new LogController({
      disableRequestLogging: (req) => !config.env.LOG_REQUESTS || req.url === '/health' || req.url === '/ready',
    }),
  });

  app.decorate('config', config);
  registerErrorHandler(app);

  // JSON bodies: an empty body with Content-Type: application/json is accepted as "no body"
  // (Roblox HttpService often sends the header on every POST).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = (body as string).trim();
    if (text.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new Error('Body is not valid JSON.') as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Cross-cutting hooks + infra. Order matters for onRequest hooks: auth, then rate limit.
  await httpHooksPlugin(app);
  await postgresPlugin(app);
  await redisPlugin(app);
  app.decorate('games', new GameRegistry(app.pg, config.env.GAME_CACHE_TTL_SECONDS * 1000));
  await rateLimitPlugin(app);
  await authPlugin(app);
  registerRateLimitHook(app);
  // docs must be registered before every route so its onRoute hook captures them
  await docsPlugin(app);
  await healthPlugin(app);

  registerAuthRoutes(app);
  registerUserRoutes(app);
  registerRoleRoutes(app);
  registerProjectRoutes(app);

  // Mount each module under /v1/games/:gameId/<name>
  for (const mod of MODULES) {
    await app.register(
      async (scope) => {
        await mod.register(scope);
      },
      { prefix: `/v1/games/:gameId/${mod.name}` },
    );
  }

  return app;
}
