import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { audit } from '../../core/access/audit';
import { actorId, can } from '../../core/auth/principal';
import { Errors } from '../../core/errors/app-error';
import { ok } from '../../core/http/envelope';
import { requireGame, requireIdempotencyKey } from '../../core/http/guards';
import { sortDoc } from '../../core/http/sorting';
import { parseBody, parseInput } from '../../core/http/validation';
import type { CodeAttempts } from './codes.attempts';
import type { CodeRepository, RedeemCode } from './codes.repository';
import * as S from './codes.schemas';

const P = { gameId: 'Game identifier (path).' };
const ID = { ...P, codeId: 'Code id (path), from its creation. Not the code itself.' };
const REWARDS = [{ type: 'currency', id: 'Gems', amount: 50 }];
const CODE = {
  codeId: '0d5f1c1e-8a43-4b57-9a55-6a1f0f1f7c11',
  code: 'NH-K7M2-Q9XA-4TBW',
  codeHint: 'NH-K7M2-****-****',
  status: 'active',
  rewards: REWARDS,
  reason: 'Giveaway winner',
  source: 'giveaways',
  createdAt: '2026-12-29T12:00:00.000Z',
  expiresAt: '2027-01-28T12:00:00.000Z',
  redeemedAt: null,
  redeemedBy: null,
  deliveryId: null,
  canceledAt: null,
  cancelReason: null,
  deletedAt: null,
};
const DELIVERY = {
  deliveryId: '5b0c7a52-6f0e-4b0e-9a57-0c8f4a1d2e3b', status: 'pending', playerId: '1234567890', account: null, rewards: REWARDS, reason: CODE.reason, source: CODE.source,
  createdAt: '2026-12-29T12:30:00.000Z', expiresAt: null, deliveredAt: null, canceledAt: null, cancelReason: null,
};

const SETTINGS = { prefix: 'NH', prefixes: ['NH'], randomLength: S.CODE_LENGTH };

/** Whoever can create codes sees them whole. The rest could redeem one they read. */
const seesCodes = (req: FastifyRequest) => can(req.principal!, 'codes:create', req.game!.projectId);
const visible = (req: FastifyRequest, c: RedeemCode): RedeemCode => (seesCodes(req) ? c : { ...c, code: null });
const WHOLE = 'code is the whole code for whoever has codes:create; for the rest it is null and only codeHint is shown.';

/** Mounted under /v1/games/:gameId/codes. */
export function registerCodeRoutes(app: FastifyInstance, repo: CodeRepository, attempts: CodeAttempts): void {
  app.post(
    '/',
    {
      preHandler: [requireGame('codes:create'), requireIdempotencyKey('create code')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary:
            'Create a code that one player, whoever types it first, can redeem once. rewards take the same format as deliveries. expiresInSeconds is how long it can be redeemed (60 seconds to 10 years, 30 days if omitted). ' +
            'Repeat the request with the same Idempotency-Key to get the same code again.',
          idempotency: true,
          params: P,
          body: S.CreateCodeBody,
          requestExample: { rewards: REWARDS, reason: CODE.reason, source: CODE.source, expiresInSeconds: 2_592_000 },
          responseExample: { ...CODE, replayed: false },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const body = parseBody(S.CreateCodeBody, req.body);
      return ok(await repo.create(gameId, body, req.idempotencyKey!, actorId(req.principal!)), req.id);
    },
  );

  app.post(
    '/batch',
    {
      preHandler: [requireGame('codes:create'), requireIdempotencyKey('create codes')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary: `Create up to ${S.MAX_CODES_PER_BATCH} codes with the same rewards, each redeemed once. All of them are created or none.`,
          idempotency: true,
          params: P,
          body: S.CreateBatchBody,
          requestExample: { quantity: 1, rewards: REWARDS, reason: CODE.reason, source: CODE.source, expiresInSeconds: 2_592_000 },
          responseExample: { items: [{ ...CODE, replayed: false }] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const body = parseBody(S.CreateBatchBody, req.body);
      return ok({ items: await repo.createBatch(gameId, body, req.idempotencyKey!, actorId(req.principal!)) }, req.id);
    },
  );

  app.post(
    '/redeem',
    {
      preHandler: [requireGame('codes:redeem')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary:
            'Redeem the code a player typed (case, spaces and hyphens do not matter). It becomes a delivery for that player: give its rewards, save its deliveryId with them, then confirm it at deliveries/confirm. ' +
            'The same player asking again gets the same delivery; when its status is delivered, give nothing. ' +
            `${S.MAX_WRONG_ATTEMPTS} codes that do not exist in ${S.ATTEMPT_WINDOW_SECONDS / 60} minutes and the player has to wait (429 CODE_TOO_MANY_ATTEMPTS).`,
          params: P,
          body: S.RedeemBody,
          requestExample: { code: 'NH-K7M2-Q9XA-4TBW', playerId: '1234567890' },
          responseExample: { codeId: CODE.codeId, delivery: DELIVERY, replayed: false },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const { code, playerId } = parseBody(S.RedeemBody, req.body);
      return ok(await attempts.guard(gameId, playerId, () => repo.redeem(gameId, code, playerId, actorId(req.principal!))), req.id);
    },
  );

  app.get(
    '/',
    {
      preHandler: [requireGame('codes:read')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary:
            `List codes. ?status=${S.CODE_STATUS.join('|')}, ?source=, ?playerId= (who redeemed it), ?q= (part of a code, a player id, or text in the rewards, reason or source), ?limit=50&offset=0. ` +
            `${sortDoc(S.CODE_SORTS, 'created')} ${WHOLE}`,
          params: P,
          responseExample: { total: 1, limit: 50, offset: 0, items: [CODE] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.ListQuery, req.query);
      const { items, total } = await repo.list(gameId, q, seesCodes(req));
      return ok({ total, limit: q.limit, offset: q.offset, items: items.map((c) => visible(req, c)) }, req.id);
    },
  );

  app.get(
    '/settings',
    {
      preHandler: [requireGame(null)],
      config: {
        docs: {
          group: 'Redeem codes',
          summary:
            'What the codes of this game look like (codes:read or codes:redeem): one of prefixes, then randomLength characters, hyphens aside. ' +
            'Anything else a player types is not a code, no need to ask. prefix is the one new codes get; prefixes also has the older ones whose codes have not expired.',
          params: P,
          responseExample: SETTINGS,
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      if (!['codes:read', 'codes:redeem'].some((perm) => can(req.principal!, perm, req.game!.projectId))) throw Errors.forbidden();
      return ok(await repo.settings(gameId), req.id);
    },
  );

  app.put(
    '/settings',
    {
      preHandler: [requireGame('games:manage')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary: 'Change what new codes start with: 2 to 8 letters or digits, or empty for nothing. Codes already made keep theirs and still work.',
          params: P,
          body: S.SettingsBody,
          requestExample: { prefix: 'NH' },
          responseExample: SETTINGS,
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const { prefix } = parseBody(S.SettingsBody, req.body);
      const log = (c: PoolClient) => audit(c, req, { action: 'codes.prefix', projectId: req.game!.projectId, targetType: 'game', targetId: gameId, details: { prefix } });
      return ok(await repo.setPrefix(gameId, prefix, log), req.id);
    },
  );

  app.get(
    '/:codeId',
    {
      preHandler: [requireGame('codes:read')],
      config: { docs: { group: 'Redeem codes', summary: `One code: its status, and who redeemed it. Deleted ones too. ${WHOLE}`, params: ID, responseExample: CODE } },
    },
    async (req) => {
      const { gameId, codeId } = parseInput(S.CodeParams, req.params);
      return ok(visible(req, await repo.get(gameId, codeId)), req.id);
    },
  );

  app.post(
    '/:codeId/cancel',
    {
      preHandler: [requireGame('codes:create')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary: 'Cancel a code nobody redeemed. Once this succeeds it can never be redeemed. 409 CODE_ALREADY_REDEEMED or 410 CODE_EXPIRED when there is nothing to cancel.',
          params: ID,
          body: S.CancelBody,
          requestExample: { reason: 'Refunded' },
          responseExample: { ...CODE, status: 'canceled', canceledAt: '2026-12-29T13:00:00.000Z', cancelReason: 'Refunded' },
        },
      },
    },
    async (req) => {
      const { gameId, codeId } = parseInput(S.CodeParams, req.params);
      const { reason } = parseBody(S.CancelBody, req.body);
      return ok(await repo.cancel(gameId, codeId, reason, actorId(req.principal!)), req.id);
    },
  );

  app.delete(
    '/:codeId',
    {
      preHandler: [requireGame('codes:create')],
      config: {
        docs: {
          group: 'Redeem codes',
          summary: 'Delete a code: it leaves the lists, and if nobody redeemed it, it is canceled and never will be. The rewards of a redeemed one stay with the player. Deleting twice is fine.',
          params: ID,
          responseExample: { ...CODE, status: 'canceled', canceledAt: '2026-12-29T13:00:00.000Z', deletedAt: '2026-12-29T13:00:00.000Z' },
        },
      },
    },
    async (req) => {
      const { gameId, codeId } = parseInput(S.CodeParams, req.params);
      return ok(await repo.remove(gameId, codeId, actorId(req.principal!)), req.id);
    },
  );
}
