import type { FastifyInstance } from 'fastify';
import type { ResourceModule } from '../../core/module';
import { DiscordRepository } from './discord.repository';
import { discordInteractionsPlugin, registerDiscordSettingsRoutes } from './discord.routes';

/**
 * Discord bots, one per game. Settings at /v1/games/:gameId/discord-bot; Discord itself calls
 * /v1/discord/interactions/:gameId (registered by app.ts with discordInteractionsPlugin).
 */
/** One repository per database pool, so a settings change clears the cache the interactions endpoint reads. */
const repos = new WeakMap<object, DiscordRepository>();
export function discordRepo(pg: FastifyInstance['pg']): DiscordRepository {
  let r = repos.get(pg);
  if (!r) repos.set(pg, (r = new DiscordRepository(pg)));
  return r;
}

export const discordModule: ResourceModule = {
  name: 'discord-bot',
  register(scope: FastifyInstance): void {
    registerDiscordSettingsRoutes(scope, discordRepo(scope.pg));
  },
};

export { discordInteractionsPlugin };
export default discordModule;
