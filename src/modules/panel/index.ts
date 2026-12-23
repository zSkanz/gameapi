import type { FastifyInstance } from 'fastify';
import { FunnelRepository } from '../funnel/funnel.repository';
import { StockRepository } from '../stock/stock.repository';
import { StockCache } from '../stock/stock.cache';
import { SerialRepository } from '../serial/serial.repository';
import { AttemptThrottle } from './login-throttle';
import { registerPanelAuthRoutes } from './auth.routes';
import { registerPanelGamesRoutes } from './games.routes';
import { registerPanelKeysRoutes } from './keys.routes';
import { registerPanelGate } from './panel.plugin';
import { registerPanelSerialRoutes } from './serial.routes';
import { registerPanelStockRoutes } from './stock.routes';
import { registerPanelUsersRoutes } from './users.routes';
import { registerPanelFunnelRoutes } from './funnel.routes';
import { registerPanelRobloxRoutes } from './roblox.routes';
import { registerPanelConfigRoutes } from './config.routes';
import { ConfigRepository } from '../config/config.repository';
import { registerPanelWebhookRoutes, registerWebhookNotifier } from './webhook.routes';
import { registerPanelResetRoutes } from './reset.routes';
import { GameResetService } from './reset';
import { PanelRepository } from './panel.repository';
import { registerProjectRoutes } from '../../core/access/projects.routes';
import { registerRoleRoutes } from '../../core/access/roles.routes';
import { registerUserRoutes } from '../../core/access/users.routes';
import { groupsModule } from '../groups';
import { rapModule } from '../rap';
import { imagesModule } from '../images';
import { scriptsModule } from '../scripts';
import { discordModule } from '../discord';
import { relayModule } from '../relay';
import { statusModule } from '../status';
import { eventsModule } from '../events';
import type { RouteOptions } from 'fastify';

/**
 * Turns an API route into a panel route: cookie session instead of a bearer token, and out of
 * the public docs. The handlers, guards and audit trail are the API's own, so the panel can
 * never drift from what the API allows.
 */
const sessionOnly = (opts: RouteOptions): void => {
  const { docs: _docs, ...rest } = (opts.config ?? {}) as Record<string, unknown>;
  opts.config = { ...rest, session: true } as RouteOptions['config'];
};

/**
 * The admin panel's API, mounted at /v1/panel.
 *
 * Not a ResourceModule: that interface mounts under /v1/games/:gameId/<name>, and the panel is
 * not a per-game resource — it is the control plane over all of them.
 *
 * The stock and serial repositories are the SAME classes the game-facing modules use. Reusing
 * them is what keeps the atomic write invariants and the ledger in one place instead of two.
 */
export async function panelPlugin(scope: FastifyInstance): Promise<void> {
  const { config, pg, redis } = scope;
  const panelRepo = new PanelRepository(pg);
  const { env } = config;
  const stockCache = new StockCache(redis, env.REDIS_KEY_PREFIX, env.READ_CACHE_TTL_SECONDS);
  const stockRepo = new StockRepository(pg, stockCache);
  const serialRepo = new SerialRepository(pg, stockCache);
  const funnelRepo = new FunnelRepository(pg);
  const throttle = new AttemptThrottle(redis, env.REDIS_KEY_PREFIX, env.PANEL_LOGIN_WINDOW_SECONDS);

  registerPanelGate(scope);
  // One notifier for the whole scope: every panel mutation is logged by construction, so a new
  // route cannot forget to. It reads req.panel, which is what makes this "people, not games".
  registerWebhookNotifier(scope);

  registerPanelAuthRoutes(scope, panelRepo, scope.panelSessions, throttle);
  registerPanelUsersRoutes(scope, panelRepo, scope.panelSessions);
  registerPanelGamesRoutes(scope);
  registerPanelKeysRoutes(scope);
  registerPanelStockRoutes(scope, stockRepo);
  registerPanelSerialRoutes(scope, serialRepo);
  registerPanelWebhookRoutes(scope);
  registerPanelRobloxRoutes(scope);
  registerPanelFunnelRoutes(scope, funnelRepo);
  const configRepo = new ConfigRepository(pg);
  registerPanelConfigRoutes(scope, configRepo);
  registerPanelResetRoutes(scope, new GameResetService(pg, scope.log, stockCache, configRepo));

  // Projects, members, roles, project API keys, audit log and global roles: the API's access
  // routes, mounted at /v1/panel/admin/*.
  await scope.register(async (admin) => {
    admin.addHook('onRoute', sessionOnly);
    registerProjectRoutes(admin, '/admin');
    registerRoleRoutes(admin, '/admin');
    registerUserRoutes(admin, '/admin');
  });

  // Groups, RAP and images: the game-facing modules, mounted at /v1/panel/games/:gameId/{groups,rap,images,scripts,discord-bot,relay,status,events}.
  for (const mod of [groupsModule, rapModule, imagesModule, scriptsModule, discordModule, relayModule, statusModule, eventsModule]) {
    await scope.register(
      async (m) => {
        m.addHook('onRoute', sessionOnly);
        await mod.register(m);
      },
      { prefix: `/games/:gameId/${mod.name}` },
    );
  }
}
