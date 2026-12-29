/**
 * What a game server can find on, off or down, one per game-facing module. The name is the
 * module's URL segment (/v1/games/:gameId/<feature>), which is how the guard matches a request
 * to its switch.
 */
export const GAME_FEATURES = ['stock', 'serial', 'groups', 'rap', 'images', 'scripts', 'funnel', 'events', 'config', 'roblox', 'relay', 'links', 'deliveries', 'codes'] as const;
export type GameFeature = (typeof GAME_FEATURES)[number];

const NAMES = new Set<string>(GAME_FEATURES);
const GAME_ROUTE = /^\/v1\/games\/:gameId\/([a-z]+)(?:\/|$)/;

/**
 * The feature a route belongs to, from its pattern. Null for everything a switch must not block:
 * the panel (/v1/panel/...), where people still manage the data of a feature they turned off,
 * and the status route itself.
 */
export function featureOfRoute(routeUrl: string | undefined): GameFeature | null {
  const name = routeUrl ? GAME_ROUTE.exec(routeUrl)?.[1] : undefined;
  return name !== undefined && NAMES.has(name) ? (name as GameFeature) : null;
}
