import type { FastifyInstance } from 'fastify';
import { actorId } from '../../core/auth/principal';
import { requireGame } from '../../core/http/guards';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import type { LinkRepository } from './links.repository';
import * as S from './links.schemas';

const P = { gameId: 'Game identifier (path).' };
const PLAYER = { ...P, playerId: 'Player id (path).' };
const ACCOUNT = { ...P, provider: 'Platform name, lower case (path).', externalId: 'Account id on that platform (path).' };
const LINK = { playerId: '1234567890', provider: 'example', externalId: '240561290012', active: true, linkedAt: '2026-12-29T12:00:00.000Z' };

/** Mounted under /v1/games/:gameId/links. */
export function registerLinkRoutes(app: FastifyInstance, repo: LinkRepository): void {
  app.post(
    '/codes',
    {
      preHandler: [requireGame((req) => (S.hasField(req.body, 'externalId') ? 'links:account' : 'links:player'))],
      config: {
        docs: {
          group: 'Account links',
          summary:
            'Create a one-time code to link a player to an account of another platform. Either side starts: send playerId + provider (needs links:player), or provider + externalId (needs links:account). ' +
            `The other side confirms it. Lasts expiresInSeconds (60 to ${S.MAX_CODE_SECONDS}, default ${S.DEFAULT_CODE_SECONDS}). A new code replaces the unused one of the same side and provider.`,
          params: P,
          body: S.PlayerCodeBody,
          requestExample: { playerId: '1234567890', provider: 'example' },
          responseExample: { code: 'K7M2Q9XA', side: 'player', provider: 'example', expiresAt: '2026-12-29T12:10:00.000Z' },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const by = actorId(req.principal!);
      if (S.hasField(req.body, 'externalId')) {
        const b = parseBody(S.AccountCodeBody, req.body);
        return ok(await repo.createCode(gameId, 'account', b.provider, b.externalId, b.expiresInSeconds, by), req.id);
      }
      const b = parseBody(S.PlayerCodeBody, req.body);
      return ok(await repo.createCode(gameId, 'player', b.provider, b.playerId, b.expiresInSeconds, by), req.id);
    },
  );

  app.post(
    '/confirm',
    {
      preHandler: [requireGame((req) => (S.hasField(req.body, 'playerId') ? 'links:player' : 'links:account'))],
      config: {
        docs: {
          group: 'Account links',
          summary:
            'Confirm a code from the other side: provider + externalId for a code a player created (needs links:account), or playerId for a code an account created (needs links:player). ' +
            'A player has one account per provider; an account can have several players, and the first one linked is its active player. Case, spaces and hyphens in the code do not matter. Repeating the same confirmation returns the same link.',
          params: P,
          body: S.AccountConfirmBody,
          requestExample: { code: 'K7M2Q9XA', provider: 'example', externalId: '240561290012' },
          responseExample: LINK,
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const { code, ...who } = S.hasField(req.body, 'playerId') ? parseBody(S.PlayerConfirmBody, req.body) : parseBody(S.AccountConfirmBody, req.body);
      return ok(await repo.confirm(gameId, code, who, actorId(req.principal!)), req.id);
    },
  );

  app.get(
    '/players/:playerId',
    {
      preHandler: [requireGame('links:read')],
      config: { docs: { group: 'Account links', summary: 'The accounts linked to a player, one per provider at most.', params: PLAYER, responseExample: { playerId: LINK.playerId, items: [LINK] } } },
    },
    async (req) => {
      const { gameId, playerId } = parseInput(S.PlayerParams, req.params);
      return ok({ playerId, items: await repo.byPlayer(gameId, playerId) }, req.id);
    },
  );

  app.get(
    '/accounts/:provider/:externalId',
    {
      preHandler: [requireGame('links:read')],
      config: {
        docs: {
          group: 'Account links',
          summary: `The players linked to an account (up to ${S.MAX_PLAYERS_PER_ACCOUNT}), oldest link first. activePlayerId gets the deliveries sent to the account; null when nobody is linked.`,
          params: ACCOUNT,
          responseExample: { provider: LINK.provider, externalId: LINK.externalId, activePlayerId: LINK.playerId, items: [LINK] },
        },
      },
    },
    async (req) => {
      const { gameId, provider, externalId } = parseInput(S.AccountParams, req.params);
      const items = await repo.byAccount(gameId, provider, externalId);
      return ok({ provider, externalId, activePlayerId: items.find((l) => l.active)?.playerId ?? null, items }, req.id);
    },
  );

  app.put(
    '/accounts/:provider/:externalId/active',
    {
      preHandler: [requireGame('links:account')],
      config: {
        docs: {
          group: 'Account links',
          summary: 'Choose which of the players of an account is the active one: new deliveries to the account go to them. Earlier deliveries stay where they are. 404 LINK_NOT_FOUND when the player is not linked to the account.',
          params: ACCOUNT,
          body: S.ActiveBody,
          requestExample: { playerId: LINK.playerId },
          responseExample: LINK,
        },
      },
    },
    async (req) => {
      const { gameId, provider, externalId } = parseInput(S.AccountParams, req.params);
      return ok(await repo.setActive(gameId, provider, externalId, parseBody(S.ActiveBody, req.body).playerId), req.id);
    },
  );

  app.delete(
    '/players/:playerId/:provider',
    {
      preHandler: [requireGame('links:player')],
      config: {
        docs: {
          group: 'Account links',
          summary: 'Unlink a player from their account on a provider. If they were the active player, the one linked the longest takes over. Deliveries already assigned to the player stay theirs. unlinked is false when there was no link.',
          params: { ...PLAYER, provider: ACCOUNT.provider },
          responseExample: { unlinked: true },
        },
      },
    },
    async (req) => {
      const { gameId, playerId, provider } = parseInput(S.PlayerProviderParams, req.params);
      return ok({ unlinked: await repo.unlinkPlayer(gameId, playerId, provider) }, req.id);
    },
  );

  app.delete(
    '/accounts/:provider/:externalId/players/:playerId',
    {
      preHandler: [requireGame('links:account')],
      config: {
        docs: {
          group: 'Account links',
          summary: 'Unlink one player from an account. If they were the active player, the one linked the longest takes over. unlinked is false when there was no link.',
          params: { ...ACCOUNT, playerId: PLAYER.playerId },
          responseExample: { unlinked: true },
        },
      },
    },
    async (req) => {
      const { gameId, provider, externalId, playerId } = parseInput(S.AccountPlayerParams, req.params);
      return ok({ unlinked: await repo.unlink(gameId, provider, externalId, playerId) }, req.id);
    },
  );
}
