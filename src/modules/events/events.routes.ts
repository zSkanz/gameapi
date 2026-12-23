import type { FastifyInstance } from 'fastify';
import { ok } from '../../core/http/envelope';
import { requireGame } from '../../core/http/guards';
import { sortDoc } from '../../core/http/sorting';
import { parseBody, parseInput } from '../../core/http/validation';
import type { EventRepository } from './events.repository';
import * as S from './events.schemas';

const P = { gameId: 'Game identifier (path).' };
const TRADE = {
  type: 'trade',
  eventId: '5b0c7a52-6f0e-4b0e-9a57-0c8f4a1d2e3b',
  players: [
    { id: 1234567890, name: 'Builderman', items: [{ item: 'legendary-sword', serial: 43 }] },
    { id: 987654321, name: 'Shedletsky', items: [{ item: 'golden-crown', serial: 7 }, 'shield'] },
  ],
  data: { place: 'Trading Plaza' },
};

/** Mounted under /v1/games/:gameId/events (and by the panel under /v1/panel/games/:gameId/events). */
export function registerEventRoutes(app: FastifyInstance, repo: EventRepository): void {
  app.post(
    '/log',
    {
      bodyLimit: S.LOG_BODY_LIMIT,
      preHandler: [requireGame('events:write')],
      config: {
        docs: {
          group: 'Events',
          summary:
            `Log what happened in the game, up to ${S.MAX_EVENT_BATCH} events at once: trades, rare drops, bans... Any type works and is created by its first event. ` +
            'players and items are searchable; in a trade, each player\'s items are what they gave. data is anything else, as JSON. ' +
            `An event goes up to ${S.MAX_EVENT_BYTES / 1024} KB. Send your own eventId (a GUID) so a retried batch is stored once. ` +
            'A bad event is listed in rejected and never costs the rest of the batch.',
          params: P,
          body: S.LogBodyDoc,
          requestExample: { serverId: 'job-id', events: [TRADE, { type: 'rare-drop', players: [1234567890], items: ['dragon-egg'], data: { chance: 0.001 } }] },
          responseExample: { accepted: 2, duplicates: 0, rejected: [] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const { serverId, events } = parseBody(S.LogBody, req.body);
      const result = await repo.log(gameId, serverId, events);
      return ok(result, req.id);
    },
  );

  app.get(
    '/',
    {
      preHandler: [requireGame('events:read')],
      config: {
        docs: {
          group: 'Events',
          summary:
            'Search events. ?type=, ?player= (whole id, or part of a name), ?item= (part of a key or name, on any side of a trade; "golden-crown #7" for one serial), ' +
            '?q= (any word, data included), ?from= and ?to= (ISO dates), ?limit=50&offset=0. ' +
            `${sortDoc(S.EVENT_SORTS, 'when')} total stops at 10,000 (totalCapped: true means "or more").`,
          params: P,
          responseExample: {
            total: 1, totalCapped: false, limit: 50, offset: 0,
            items: [{
              ...TRADE, message: null, at: '2026-12-23T12:00:00.000Z', items: [], itemCount: 3, serverId: 'job-id',
              players: [
                { id: '1234567890', name: 'Builderman', items: [{ item: 'legendary-sword', serial: 43 }] },
                { id: '987654321', name: 'Shedletsky', items: [{ item: 'golden-crown', serial: 7 }, { item: 'shield' }] },
              ],
            }],
          },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.ListEventsQuery, req.query);
      const { items, total, capped } = await repo.list(gameId, q);
      return ok({ total, totalCapped: capped, limit: q.limit, offset: q.offset, items }, req.id);
    },
  );

  app.get(
    '/types',
    {
      preHandler: [requireGame('events:read')],
      config: {
        docs: {
          group: 'Events',
          summary: 'The event types this game has used, how many events are stored (up to 10,000), the newest one, and how many days each is kept (0 = forever).',
          params: P,
          responseExample: { items: [{ type: 'trade', events: 1520, capped: false, lastEventAt: '2026-12-23T12:00:00.000Z', retentionDays: 90 }] },
        },
      },
    },
    async (req) => ok({ items: await repo.types(parseInput(S.GameParams, req.params).gameId) }, req.id),
  );

  app.put(
    '/types/:type',
    {
      // Not events:write: that one lives in game servers, and this can delete history.
      preHandler: [requireGame('games:manage')],
      config: {
        docs: {
          group: 'Events',
          summary: `How many days to keep the events of a type: 1 to ${S.MAX_RETENTION_DAYS}, or 0 for forever. New types start at 90. Older events are deleted within the hour, for good.`,
          params: { ...P, type: 'Event type (path).' },
          body: S.RetentionBody,
          requestExample: { retentionDays: 0 },
          responseExample: { type: 'trade', retentionDays: 0 },
        },
      },
    },
    async (req) => {
      const { type } = parseInput(S.TypeParams, req.params);
      const { retentionDays } = parseBody(S.RetentionBody, req.body);
      await repo.setRetention(req, type, retentionDays);
      return ok({ type, retentionDays }, req.id);
    },
  );
}
