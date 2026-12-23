import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { GAME_ID_REGEX } from '../../core/constants';
import { GAME_FEATURES } from '../../core/games/features';
import { requireGame } from '../../core/http/guards';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import type { FeatureProbes } from './status.probes';
import type { StatusRepository } from './status.repository';

const SwitchParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX), feature: z.enum(GAME_FEATURES) });
const SwitchBody = z.strictObject({
  enabled: z.boolean(),
  reason: z.string().trim().max(200).nullish(),
});

/** on: working. off: a person turned it off in the panel. down: it is failing on its own. */
export type FeatureState = 'on' | 'off' | 'down';

const EXAMPLE = {
  status: 'partial',
  features: {
    stock: { state: 'on', reason: null },
    serial: { state: 'on', reason: null },
    groups: { state: 'on', reason: null },
    rap: { state: 'off', reason: 'Fixing prices' },
    images: { state: 'on', reason: null },
    scripts: { state: 'on', reason: null },
    funnel: { state: 'on', reason: null },
    events: { state: 'on', reason: null },
    config: { state: 'on', reason: null },
    roblox: { state: 'down', reason: 'Not responding.' },
    relay: { state: 'on', reason: null },
  },
  checkedAt: '2026-12-22T06:30:00.000Z',
};

/** Mounted under /v1/games/:gameId/status (and by the panel under /v1/panel/games/:gameId/status). */
export function registerStatusRoutes(app: FastifyInstance, repo: StatusRepository, probes: FeatureProbes): void {
  app.get(
    '/',
    {
      // Any key of the game may ask: a server has to know what works whatever its scopes are.
      preHandler: [requireGame(null)],
      config: {
        rateLimitBucket: 'config-poll',
        docs: {
          group: 'Status',
          summary:
            'What works right now, feature by feature: on, off (turned off in the panel) or down (failing). status is ok, partial or down. ' +
            'Meant to be read when a game server starts and then every minute. No answer, or an error, means nothing works: the Roblox package (watchStatus) treats it that way.',
          params: { gameId: 'Game identifier (path).' },
          responseExample: EXAMPLE,
        },
      },
    },
    async (req) => {
      const [switches, down] = await Promise.all([repo.switches(req.game!.gameId), probes.down()]);
      const features = Object.fromEntries(
        GAME_FEATURES.map((feature) => {
          const off = switches.get(feature);
          const state: FeatureState = off ? 'off' : down.has(feature) ? 'down' : 'on';
          return [
            feature,
            {
              state,
              reason: off ? off.reason : state === 'down' ? 'Not responding.' : null,
              // Who did it is a person's e-mail: for the panel, never for a game key.
              ...(req.panel ? { disabledBy: off?.disabledBy ?? null, disabledAt: off?.disabledAt ?? null } : {}),
            },
          ];
        }),
      );
      const on = Object.values(features).filter((f) => f.state === 'on').length;
      return ok(
        {
          status: on === GAME_FEATURES.length ? 'ok' : on === 0 ? 'down' : 'partial',
          features,
          checkedAt: new Date().toISOString(),
        },
        req.id,
      );
    },
  );

  app.put(
    '/:feature',
    {
      preHandler: [requireGame('games:manage')],
      config: {
        docs: {
          group: 'Status',
          summary:
            'Turn a feature off or on for the game servers. While off, its routes answer 403 FEATURE_DISABLED and GET /status reports it as off, with the reason. ' +
            'Its data is kept and the panel can still change it.',
          params: { gameId: 'Game identifier (path).', feature: `One of ${GAME_FEATURES.join(', ')} (path).` },
          body: SwitchBody,
          requestExample: { enabled: false, reason: 'Fixing prices' },
          responseExample: { feature: 'rap', enabled: false, reason: 'Fixing prices', effectiveWithinSeconds: 5 },
        },
      },
    },
    async (req) => {
      const { gameId, feature } = parseInput(SwitchParams, req.params);
      const { enabled, reason } = parseBody(SwitchBody, req.body);
      const why = enabled ? null : reason || null;
      await repo.set(req, feature, enabled, why);
      app.games.invalidate(gameId);
      return ok({ feature, enabled, reason: why, effectiveWithinSeconds: app.config.env.GAME_CACHE_TTL_SECONDS }, req.id);
    },
  );
}
