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
import { panelStaticPlugin } from './core/panel/panel-static.plugin';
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
import { imagesModule } from './modules/images';
import { scriptsModule } from './modules/scripts';
import { discordModule, discordInteractionsPlugin, discordRepo } from './modules/discord';
import { funnelModule } from './modules/funnel';
import { eventsModule } from './modules/events';
import { robloxModule } from './modules/roblox';
import { configModule } from './modules/config';
import { relayModule } from './modules/relay';
import { statusModule } from './modules/status';
import { panelPlugin } from './modules/panel';

/** Every resource module. Add a new module here (its folder is otherwise self-contained). */
const MODULES: ResourceModule[] = [
  stockModule,
  serialModule,
  groupsModule,
  rapModule,
  imagesModule,
  scriptsModule,
  discordModule,
  funnelModule,
  eventsModule,
  robloxModule,
  configModule,
  relayModule,
  statusModule,
];

export async function buildApp(config: AppConfig): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      config.env.LOG_LEVEL === 'silent'
        ? false
        : {
            level: config.env.LOG_LEVEL,
            // The panel's session cookie IS a credential: never let it reach the logs.
            redact: ['req.headers["x-api-key"]', 'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-gameapi-internal"]', 'res.headers["set-cookie"]'],
          },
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

  // Cross-cutting hooks + infra. Order matters for onRequest hooks: auth, then rate limit.
  await httpHooksPlugin(app);
  await postgresPlugin(app);
  await redisPlugin(app);
  app.decorate('games', new GameRegistry(app.pg, config.env.GAME_CACHE_TTL_SECONDS * 1000));
  await rateLimitPlugin(app);
  await authPlugin(app);
  registerRateLimitHook(app);
  // BEFORE docs: the SPA's asset routes are transport, not API, and must stay out of the catalogue.
  panelStaticPlugin(app);
  // docs must be registered before every route so its onRoute hook captures them
  await docsPlugin(app);
  await healthPlugin(app);

  registerAuthRoutes(app);
  registerUserRoutes(app);
  registerRoleRoutes(app);
  registerProjectRoutes(app);

  // The admin panel's API (cookie sessions). After docs, whose onRoute hook filters it out.
  await app.register(panelPlugin, { prefix: '/v1/panel' });

  // Discord calls this one itself (signed requests, no API key): /v1/discord/interactions/:gameId
  await app.register(discordInteractionsPlugin, { prefix: '/v1/discord', repo: discordRepo(app.pg) });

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
