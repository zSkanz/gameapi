import type { FastifyInstance } from 'fastify';
import { sortDoc } from '../../core/http/sorting';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import { requireGame, requireIdempotencyKey } from '../../core/http/guards';
import type { RapRepository } from './rap.repository';
import * as S from './rap.schemas';

const P = { gameId: 'Game identifier (path).', itemKey: 'Item key, e.g. "dragon-sword" (path).' };
const ITEM = { itemKey: 'dragon-sword', rap: 1180, rapExact: 1180.4, salesCount: 42, volume: 57, lastPrice: 1250, lastSaleAt: '2026-12-18T12:00:00.000Z' };

/** Mounted by app.ts under /v1/games/:gameId/rap. */
export function registerRapRoutes(app: FastifyInstance, repo: RapRepository): void {
  app.post(
    '/:itemKey/sales',
    {
      preHandler: [requireGame('rap:write', { autoProvision: () => true }), requireIdempotencyKey('record sale')],
      config: {
        docs: {
          group: 'RAP',
          summary: `Record a sale/trade of an item at a unit price. The RAP moves ${S.RAP_ALPHA * 100}% toward the price for each unit (the first sale sets it). Exactly once per Idempotency-Key.`,
          idempotency: true,
          params: P,
          body: S.SaleBody,
          requestExample: { price: 1250, quantity: 1, sellerId: '123456', buyerId: '987654' },
          responseExample: { itemKey: 'dragon-sword', price: 1250, quantity: 1, rapBefore: 1173, rap: 1180, rapExact: 1180.4, replayed: false },
        },
      },
    },
    async (req) => {
      const { gameId, itemKey } = parseInput(S.ItemParams, req.params);
      return ok(await repo.recordSale(gameId, itemKey, parseBody(S.SaleBody, req.body), req.idempotencyKey!), req.id);
    },
  );

  app.post(
    '/:itemKey/set',
    {
      preHandler: [requireGame('rap:write', { autoProvision: () => true })],
      config: {
        docs: {
          group: 'RAP',
          summary: 'Set an item RAP by hand (seed a new item or correct a value). Not counted as a sale.',
          params: P,
          body: S.SetRapBody,
          requestExample: { rap: 1000 },
          responseExample: { ...ITEM, rap: 1000, rapExact: 1000 },
        },
      },
    },
    async (req) => {
      const { gameId, itemKey } = parseInput(S.ItemParams, req.params);
      return ok(await repo.setRap(gameId, itemKey, parseBody(S.SetRapBody, req.body).rap), req.id);
    },
  );

  app.get(
    '/:itemKey',
    {
      preHandler: [requireGame('rap:read')],
      config: { docs: { group: 'RAP', summary: 'Read an item RAP. An item never sold returns rap: null and salesCount: 0.', params: P, responseExample: ITEM } },
    },
    async (req) => {
      const { gameId, itemKey } = parseInput(S.ItemParams, req.params);
      return ok(await repo.get(gameId, itemKey), req.id);
    },
  );

  app.post(
    '/batch',
    {
      preHandler: [requireGame('rap:read')],
      config: {
        docs: {
          group: 'RAP',
          summary: 'Read up to 500 items in one call (e.g. the whole catalog when a server starts). Returns a map by itemKey.',
          params: { gameId: P.gameId },
          body: S.BatchBody,
          requestExample: { itemKeys: ['dragon-sword', 'golden-crown'] },
          responseExample: { items: { 'dragon-sword': ITEM, 'golden-crown': { itemKey: 'golden-crown', rap: null, rapExact: null, salesCount: 0, volume: 0, lastPrice: null, lastSaleAt: null } } },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok({ items: await repo.batch(gameId, parseBody(S.BatchBody, req.body).itemKeys) }, req.id);
    },
  );

  app.get(
    '/',
    {
      preHandler: [requireGame('rap:read')],
      config: {
        docs: {
          group: 'RAP',
          summary: `List items. ${sortDoc(S.RAP_SORTS, 'rap')} volume = units traded, recent = last sale. Paging: ?limit=100&offset=0.`,
          params: { gameId: P.gameId },
          responseExample: { total: 1, limit: 100, offset: 0, items: [ITEM] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.ListRapQuery, req.query);
      const { items, total } = await repo.list(gameId, q, q.limit, q.offset);
      return ok({ total, limit: q.limit, offset: q.offset, items }, req.id);
    },
  );

  app.get(
    '/:itemKey/history',
    {
      preHandler: [requireGame('rap:read')],
      config: {
        docs: {
          group: 'RAP',
          summary:
            'Price history for charts: sales, volume, average/min/max price and the RAP at the end of each period. ' +
            'Query: ?days=30 (max 365) and ?interval=day (UTC days, default) or hour (up to 31 days; only hours with sales). at = start of the period.',
          params: P,
          responseExample: [{ at: '2026-12-18T00:00:00.000Z', day: '2026-12-18', sales: 5, volume: 6, averagePrice: 1210, minPrice: 1100, maxPrice: 1300, rap: 1180 }],
        },
      },
    },
    async (req) => {
      const { gameId, itemKey } = parseInput(S.ItemParams, req.params);
      const q = parseInput(S.HistoryQuery, req.query);
      return ok(await repo.history(gameId, itemKey, q.days, q.interval), req.id);
    },
  );

  app.get(
    '/:itemKey/sales',
    {
      preHandler: [requireGame('rap:read')],
      config: {
        docs: {
          group: 'RAP',
          summary: 'The most recent sales of an item, newest first. Query: ?limit=50 (max 500).',
          params: P,
          responseExample: [{ price: 1250, quantity: 1, sellerId: '123456', buyerId: '987654', rapBefore: 1173, rapAfter: 1180, at: '2026-12-18T12:00:00.000Z' }],
        },
      },
    },
    async (req) => {
      const { gameId, itemKey } = parseInput(S.ItemParams, req.params);
      return ok(await repo.sales(gameId, itemKey, parseInput(S.SalesQuery, req.query).limit), req.id);
    },
  );
}
