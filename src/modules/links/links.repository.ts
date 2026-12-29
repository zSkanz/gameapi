import { randomInt } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTx, type Queryable } from '../../core/db/tx';
import { AppError } from '../../core/errors/app-error';
import { claimWaitingDeliveries, lockAccount } from '../deliveries/deliveries.repository';
import { CODE_ALPHABET, CODE_LENGTH, MAX_PLAYERS_PER_ACCOUNT } from './links.schemas';

export type Side = 'player' | 'account';
export interface AccountLink {
  playerId: string;
  provider: string;
  externalId: string;
  /** The one player of the account who gets what is sent to it. */
  active: boolean;
  linkedAt: string;
}
export interface LinkCode {
  code: string;
  side: Side;
  provider: string;
  expiresAt: string;
}
/** Who confirms: a player, or an account. */
export type Confirmer = { playerId: string } | { provider: string; externalId: string };

export const LinkErrors = {
  codeNotFound: () => new AppError('LINK_CODE_NOT_FOUND', 404, 'No such code. It may have been replaced by a newer one.'),
  codeExpired: () => new AppError('LINK_CODE_EXPIRED', 410, 'This code has expired. Create a new one.'),
  codeUsed: () => new AppError('LINK_CODE_USED', 409, 'This code was already used.'),
  codeWrongSide: (side: Side) =>
    new AppError('LINK_CODE_WRONG_SIDE', 409, side === 'player' ? 'A player created this code: confirm it with provider and externalId.' : 'An account created this code: confirm it with playerId.', {
      details: { side },
    }),
  playerTaken: (provider: string) =>
    new AppError('LINK_PLAYER_TAKEN', 409, `This player already has another ${provider} account linked. Unlink it first.`, { details: { provider } }),
  accountFull: (provider: string) =>
    new AppError('LINK_ACCOUNT_FULL', 409, `This ${provider} account already has ${MAX_PLAYERS_PER_ACCOUNT} players linked. Unlink one first.`, { details: { provider, limit: MAX_PLAYERS_PER_ACCOUNT } }),
  notFound: () => new AppError('LINK_NOT_FOUND', 404, 'This player is not linked to this account.'),
};

type Row = Record<string, any>;
const COLS = 'player_id, provider, external_id, active, created_at';
const toLink = (r: Row): AccountLink => ({ playerId: r.player_id, provider: r.provider, externalId: r.external_id, active: r.active, linkedAt: (r.created_at as Date).toISOString() });
const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

export class LinkRepository {
  constructor(private readonly pg: Pool) {}

  /** A new code for one side. Its unused codes for the same provider stop working. */
  async createCode(gameId: string, side: Side, provider: string, subjectId: string, seconds: number, by: string): Promise<LinkCode> {
    return withTx(this.pg, async (c) => {
      // One at a time per creator, so only the newest code is ever valid.
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`link-code:${JSON.stringify([gameId, side, provider, subjectId])}`]);
      await c.query(`DELETE FROM account_link_code WHERE game_id = $1 AND side = $2 AND provider = $3 AND subject_id = $4 AND used_by IS NULL`, [gameId, side, provider, subjectId]);
      // Old codes leave as new ones arrive. A day late, so a late confirm still hears "expired".
      await c.query(
        `DELETE FROM account_link_code WHERE (game_id, code) IN (
           SELECT game_id, code FROM account_link_code WHERE game_id = $1 AND expires_at < now() - interval '1 day' LIMIT 100 FOR UPDATE SKIP LOCKED)`,
        [gameId],
      );
      for (;;) {
        const r = await c.query(
          `INSERT INTO account_link_code (game_id, code, side, provider, subject_id, created_by, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7)) ON CONFLICT DO NOTHING RETURNING code, expires_at`,
          [gameId, newCode(), side, provider, subjectId, by, seconds],
        );
        if (r.rows[0]) return { code: r.rows[0].code, side, provider, expiresAt: (r.rows[0].expires_at as Date).toISOString() };
      }
    });
  }

  /** The other side confirms: links the two, and hands the player what was waiting for the account. */
  async confirm(gameId: string, code: string, who: Confirmer, by: string): Promise<AccountLink> {
    return withTx(this.pg, async (c) => {
      const found = await c.query(`SELECT *, expires_at <= now() AS expired FROM account_link_code WHERE game_id = $1 AND code = $2 FOR UPDATE`, [gameId, code]);
      const row = found.rows[0] as Row | undefined;
      if (!row) throw LinkErrors.codeNotFound();
      const confirmer: Side = 'playerId' in who ? 'player' : 'account';
      if (row.side === confirmer) throw LinkErrors.codeWrongSide(row.side);
      // A code made for one platform does not exist for the others.
      if ('provider' in who && who.provider !== row.provider) throw LinkErrors.codeNotFound();

      const provider = row.provider as string;
      const playerId = 'playerId' in who ? who.playerId : (row.subject_id as string);
      const externalId = 'playerId' in who ? (row.subject_id as string) : who.externalId;
      const confirmerId = 'playerId' in who ? who.playerId : who.externalId;

      if (row.used_by !== null) {
        // The same confirmation again (a retry after a timeout) gets the same answer.
        const link = row.used_by === confirmerId ? await this.byPair(c, gameId, playerId, provider) : null;
        if (link?.externalId === externalId) return link;
        throw LinkErrors.codeUsed();
      }
      if (row.expired) throw LinkErrors.codeExpired();

      await lockAccount(c, gameId, provider, externalId);
      const link = await this.link(c, gameId, provider, externalId, playerId, by);
      await c.query(`UPDATE account_link_code SET used_by = $3 WHERE game_id = $1 AND code = $2`, [gameId, code, confirmerId]);
      return link;
    });
  }

  /** Call with the account locked. The first player of an account is its active one. */
  private async link(c: PoolClient, gameId: string, provider: string, externalId: string, playerId: string, by: string): Promise<AccountLink> {
    const others = await this.byAccount(gameId, provider, externalId, c);
    const same = others.find((l) => l.playerId === playerId);
    if (same) return same;
    if (others.length >= MAX_PLAYERS_PER_ACCOUNT) throw LinkErrors.accountFull(provider);
    const first = others.length === 0;
    const r = await c.query(
      `INSERT INTO account_link (game_id, provider, external_id, player_id, created_by, active) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING ${COLS}`,
      [gameId, provider, externalId, playerId, by, first],
    );
    if (!r.rows[0]) throw LinkErrors.playerTaken(provider);
    if (first) await claimWaitingDeliveries(c, gameId, provider, externalId, playerId);
    return toLink(r.rows[0]);
  }

  private async byPair(db: Queryable, gameId: string, playerId: string, provider: string): Promise<AccountLink | null> {
    const r = await db.query(`SELECT ${COLS} FROM account_link WHERE game_id = $1 AND player_id = $2 AND provider = $3`, [gameId, playerId, provider]);
    return r.rows[0] ? toLink(r.rows[0]) : null;
  }

  /** The players of an account, oldest link first. */
  async byAccount(gameId: string, provider: string, externalId: string, db: Queryable = this.pg): Promise<AccountLink[]> {
    const r = await db.query(
      `SELECT ${COLS} FROM account_link WHERE game_id = $1 AND provider = $2 AND external_id = $3 ORDER BY created_at, player_id`,
      [gameId, provider, externalId],
    );
    return r.rows.map(toLink);
  }

  async byPlayer(gameId: string, playerId: string): Promise<AccountLink[]> {
    const r = await this.pg.query(`SELECT ${COLS} FROM account_link WHERE game_id = $1 AND player_id = $2 ORDER BY provider`, [gameId, playerId]);
    return r.rows.map(toLink);
  }

  /** From now on, deliveries to the account go to this one of its players. */
  async setActive(gameId: string, provider: string, externalId: string, playerId: string): Promise<AccountLink> {
    return withTx(this.pg, async (c) => {
      await lockAccount(c, gameId, provider, externalId);
      const link = await this.byPair(c, gameId, playerId, provider);
      if (link?.externalId !== externalId) throw LinkErrors.notFound();
      if (!link.active) {
        // Two statements: the unique index allows one active player at every moment.
        await c.query(`UPDATE account_link SET active = false WHERE game_id = $1 AND provider = $2 AND external_id = $3 AND active`, [gameId, provider, externalId]);
        await c.query(`UPDATE account_link SET active = true WHERE game_id = $1 AND player_id = $2 AND provider = $3`, [gameId, playerId, provider]);
      }
      return { ...link, active: true };
    });
  }

  /** Whatever account the player has on this provider. */
  async unlinkPlayer(gameId: string, playerId: string, provider: string): Promise<boolean> {
    const link = await this.byPair(this.pg, gameId, playerId, provider);
    return link ? this.unlink(gameId, provider, link.externalId, playerId) : false;
  }

  /** When the active player leaves, the one linked the longest takes over. */
  async unlink(gameId: string, provider: string, externalId: string, playerId: string): Promise<boolean> {
    return withTx(this.pg, async (c) => {
      await lockAccount(c, gameId, provider, externalId);
      const r = await c.query(`DELETE FROM account_link WHERE game_id = $1 AND player_id = $2 AND provider = $3 AND external_id = $4 RETURNING active`, [gameId, playerId, provider, externalId]);
      if (!r.rows[0]) return false;
      if (r.rows[0].active) {
        await c.query(
          `UPDATE account_link SET active = true WHERE game_id = $1 AND provider = $2 AND player_id = (
             SELECT player_id FROM account_link WHERE game_id = $1 AND provider = $2 AND external_id = $3 ORDER BY created_at, player_id LIMIT 1)`,
          [gameId, provider, externalId],
        );
      }
      return true;
    });
  }
}
