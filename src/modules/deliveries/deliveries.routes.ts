import type { FastifyInstance } from 'fastify';
import { actorId } from '../../core/auth/principal';
import { ok } from '../../core/http/envelope';
import { requireGame, requireIdempotencyKey } from '../../core/http/guards';
import { parseBody, parseInput } from '../../core/http/validation';
import type { DeliveryRepository } from './deliveries.repository';
import * as S from './deliveries.schemas';

const P = { gameId: 'Game identifier (path).' };
const ID = { ...P, deliveryId: 'Delivery id (path).' };
const DELIVERY = {
  deliveryId: '5b0c7a52-6f0e-4b0e-9a57-0c8f4a1d2e3b',
  status: 'pending',
  playerId: '1234567890',
  account: { provider: 'example', externalId: '240561290012' },
  rewards: [{ type: 'points', amount: 100 }],
  reason: '10 invites',
  source: 'invite-counter',
  createdAt: '2026-12-29T12:00:00.000Z',
  expiresAt: null,
  deliveredAt: null,
  canceledAt: null,
  cancelReason: null,
};

/** Mounted under /v1/games/:gameId/deliveries. */
export function registerDeliveryRoutes(app: FastifyInstance, repo: DeliveryRepository): void {
  app.post(
    '/',
    {
      preHandler: [requireGame('deliveries:create'), requireIdempotencyKey('create delivery')],
      config: {
        docs: {
          group: 'Deliveries',
          summary:
            `Leave rewards for a player: 1 to ${S.MAX_REWARDS}, each an object with a type and any other fields the game understands (${S.MAX_REWARDS_BYTES / 1024} KB in all). Send playerId, or account for someone known only on another platform: ` +
            'it goes to the active player of the account at that moment, and never changes hands. If nobody is linked yet it waits (playerId null) for the first player who links. ' +
            'expiresInSeconds is optional. The Idempotency-Key is unique in the game and never forgotten, so name what is being rewarded (invites-10-240561290012) and it can only be created once.',
          idempotency: true,
          params: P,
          body: S.CreateDeliveryBody,
          requestExample: { account: DELIVERY.account, rewards: DELIVERY.rewards, reason: DELIVERY.reason, source: DELIVERY.source },
          responseExample: { ...DELIVERY, replayed: false },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const body = parseBody(S.CreateDeliveryBody, req.body);
      return ok(await repo.create(gameId, body, req.idempotencyKey!, actorId(req.principal!)), req.id);
    },
  );

  app.get(
    '/',
    {
      preHandler: [requireGame('deliveries:read')],
      config: {
        docs: {
          group: 'Deliveries',
          summary: `List deliveries, newest first. ?playerId=, ?provider= with ?externalId=, ?status=${S.DELIVERY_STATUS.join('|')}, ?source=, ?type= (of any of its rewards), ?limit=50&offset=0.`,
          params: P,
          responseExample: { total: 1, limit: 50, offset: 0, items: [DELIVERY] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.ListQuery, req.query);
      const { items, total } = await repo.list(gameId, q);
      return ok({ total, limit: q.limit, offset: q.offset, items }, req.id);
    },
  );

  app.get(
    '/:deliveryId',
    {
      preHandler: [requireGame('deliveries:read')],
      config: { docs: { group: 'Deliveries', summary: 'One delivery and its status.', params: ID, responseExample: DELIVERY } },
    },
    async (req) => {
      const { gameId, deliveryId } = parseInput(S.DeliveryParams, req.params);
      return ok(await repo.get(gameId, deliveryId), req.id);
    },
  );

  app.post(
    '/:deliveryId/cancel',
    {
      preHandler: [requireGame('deliveries:create')],
      config: {
        docs: {
          group: 'Deliveries',
          summary: 'Cancel a pending delivery. 409 DELIVERY_ALREADY_DELIVERED or DELIVERY_EXPIRED when it is too late. A game server that had just fetched it may still have given the reward.',
          params: ID,
          body: S.CancelBody,
          requestExample: { reason: 'Invites were fake' },
          responseExample: { ...DELIVERY, status: 'canceled', canceledAt: '2026-12-29T13:00:00.000Z', cancelReason: 'Invites were fake' },
        },
      },
    },
    async (req) => {
      const { gameId, deliveryId } = parseInput(S.DeliveryParams, req.params);
      const { reason } = parseBody(S.CancelBody, req.body);
      return ok(await repo.cancel(gameId, deliveryId, reason, actorId(req.principal!)), req.id);
    },
  );

  app.post(
    '/pending',
    {
      preHandler: [requireGame('deliveries:confirm')],
      config: {
        docs: {
          group: 'Deliveries',
          summary:
            `What up to ${S.MAX_BATCH} players have to receive, oldest first, at most ${S.PENDING_PER_PLAYER} each; morePlayerIds have more, so ask again after confirming. ` +
            'Reading does not reserve anything: until it is confirmed a delivery comes back every time. Save the deliveryId together with the reward, and give nothing for one already saved.',
          params: P,
          body: S.PendingBody,
          requestExample: { playerIds: ['1234567890', '987654321'] },
          responseExample: { items: [DELIVERY], morePlayerIds: [] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok(await repo.pending(gameId, parseBody(S.PendingBody, req.body).playerIds), req.id);
    },
  );

  app.post(
    '/confirm',
    {
      preHandler: [requireGame('deliveries:confirm')],
      config: {
        docs: {
          group: 'Deliveries',
          summary:
            `Mark up to ${S.MAX_BATCH} deliveries as received, after giving them. Each has its own result: delivered (alreadyDelivered when it was before), canceled, expired, waiting_for_link or not_found. ` +
            'Safe to repeat. Accepted up to 10 minutes past the expiry.',
          params: P,
          body: S.ConfirmBody,
          requestExample: { deliveryIds: [DELIVERY.deliveryId] },
          responseExample: { items: [{ deliveryId: DELIVERY.deliveryId, result: 'delivered', alreadyDelivered: false }] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const { deliveryIds } = parseBody(S.ConfirmBody, req.body);
      return ok({ items: await repo.confirm(gameId, deliveryIds, actorId(req.principal!)) }, req.id);
    },
  );
}
