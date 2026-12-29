import { randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { paginate, withTx } from '../../core/db/tx';
import { AppError, Errors } from '../../core/errors/app-error';
import { orderBy, type SortColumns } from '../../core/http/sorting';
import { fingerprint } from '../../core/idempotency/idempotency';
import { findDelivery, insertDelivery, type Delivery } from '../deliveries/deliveries.repository';
import type { Reward } from '../deliveries/deliveries.schemas';
import { bareCode, CODE_ALPHABET, CODE_LENGTH, type CodeSort, type CodeStatus, type CreateBatchBody, type CreateCodeBody, type ListQuery } from './codes.schemas';

export interface RedeemCode {
  codeId: string;
  /** The whole code; the routes blank it for whoever may only read. */
  code: string | null;
  /** Enough to recognize it, not to redeem it. */
  codeHint: string;
  status: CodeStatus;
  rewards: Reward[];
  reason: string | null;
  source: string | null;
  createdAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  /** The player who got it. */
  redeemedBy: string | null;
  deliveryId: string | null;
  canceledAt: string | null;
  cancelReason: string | null;
  deletedAt: string | null;
}
export interface CodeSettings {
  prefix: string;
  prefixes: string[];
  /** Characters after the prefix, hyphens aside. */
  randomLength: number;
}
export type CreatedCode = RedeemCode & { replayed: boolean };

export const CodeErrors = {
  notFound: () => new AppError('CODE_NOT_FOUND', 404, 'No such code.'),
  alreadyRedeemed: () => new AppError('CODE_ALREADY_REDEEMED', 409, 'This code was already redeemed.'),
  expired: () => new AppError('CODE_EXPIRED', 410, 'This code has expired.'),
  canceled: () => new AppError('CODE_CANCELED', 410, 'This code was canceled.'),
  tooManyAttempts: (retryAfter: number) => new AppError('CODE_TOO_MANY_ATTEMPTS', 429, 'This player typed too many wrong codes. Wait before trying again.', { retryAfter, details: { retryAfter } }),
};

const STATUS = `CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed' WHEN canceled_at IS NOT NULL THEN 'canceled' WHEN expires_at <= now() THEN 'expired' ELSE 'active' END`;
const COLS = `code_id, code, ${STATUS} AS state, rewards, reason, source, created_at, expires_at, redeemed_at, redeemed_by, delivery_id, canceled_at, cancel_reason, deleted_at`;
const COLUMNS: SortColumns<CodeSort> = {
  code: ['code', 'asc'],
  status: [STATUS, 'asc'],
  rewards: [`lower(COALESCE(rewards->0->>'name', rewards->0->>'id', rewards->0->>'type'))`, 'asc'],
  reason: ['lower(reason)', 'asc'],
  source: ['lower(source)', 'asc'],
  created: ['created_at', 'desc'],
  expires: ['expires_at', 'desc'],
  redeemedBy: ['redeemed_by', 'asc'],
  redeemed: ['redeemed_at', 'desc'],
};

type Row = Record<string, any>;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
/** NHK7M2Q9XA4TBW -> [NH, K7M2, Q9XA, 4TBW]. What comes before the random part is the prefix it was made with. */
const parts = (code: string) => [code.slice(0, -CODE_LENGTH), ...code.slice(-CODE_LENGTH).match(/.{4}/g)!].filter(Boolean);
const hint = (code: string) => [...parts(code).slice(0, -2), '****', '****'].join('-');
const toCode = (r: Row): RedeemCode => ({
  codeId: r.code_id,
  code: parts(r.code).join('-'),
  codeHint: hint(r.code),
  status: r.state,
  rewards: r.rewards,
  reason: r.reason,
  source: r.source,
  createdAt: (r.created_at as Date).toISOString(),
  expiresAt: (r.expires_at as Date).toISOString(),
  redeemedAt: iso(r.redeemed_at),
  redeemedBy: r.redeemed_by,
  deliveryId: r.delivery_id,
  canceledAt: iso(r.canceled_at),
  cancelReason: r.cancel_reason,
  deletedAt: iso(r.deleted_at),
});
const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

export class CodeRepository {
  constructor(private readonly pg: Pool) {}

  async create(gameId: string, body: CreateCodeBody, idempotencyKey: string, by: string): Promise<CreatedCode> {
    return this.insert(this.pg, gameId, body, idempotencyKey, fingerprint(gameId, 'codes', 'create', body), by);
  }

  /** Several codes with the same rewards: all of them or none, and a repeated request gets the same ones. */
  async createBatch(gameId: string, body: CreateBatchBody, idempotencyKey: string, by: string): Promise<CreatedCode[]> {
    const hash = fingerprint(gameId, 'codes', 'batch', body);
    return withTx(this.pg, async (c) => {
      const items: CreatedCode[] = [];
      // ':' cannot appear in a key a caller sends, so these never meet one of theirs.
      for (let i = 0; i < body.quantity; i++) items.push(await this.insert(c, gameId, body, `${idempotencyKey}:${i}`, hash, by));
      return items;
    });
  }

  private async insert(db: Pool | PoolClient, gameId: string, body: CreateCodeBody, idempotencyKey: string, hash: string, by: string): Promise<CreatedCode> {
    for (;;) {
      const r = await db.query(
        `INSERT INTO redeem_code (code_id, game_id, code, idempotency_key, request_hash, rewards, reason, source, created_by, expires_at)
         VALUES ($1, $2, COALESCE((SELECT prefix FROM redeem_code_settings WHERE game_id = $2), '') || $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10)) ON CONFLICT DO NOTHING RETURNING ${COLS}`,
        [randomUUID(), gameId, newCode(), idempotencyKey, hash, JSON.stringify(body.rewards), body.reason ?? null, body.source ?? null, by, body.expiresInSeconds],
      );
      if (r.rows[0]) return { ...toCode(r.rows[0]), replayed: false };
      const existing = await db.query(`SELECT request_hash, ${COLS} FROM redeem_code WHERE game_id = $1 AND idempotency_key = $2`, [gameId, idempotencyKey]);
      const row = existing.rows[0] as Row | undefined;
      if (!row) continue; // the random code was taken: draw another
      if (row.request_hash !== hash) throw Errors.idempotencyKeyReused();
      return { ...toCode(row), replayed: true };
    }
  }

  /**
   * The first player to redeem a code gets a delivery with its rewards, in the same transaction.
   * The same player again gets that same delivery, whatever became of it.
   */
  async redeem(gameId: string, code: string, playerId: string, by: string): Promise<{ codeId: string; delivery: Delivery; replayed: boolean }> {
    return withTx(this.pg, async (c) => {
      const r = await c.query(`SELECT ${COLS} FROM redeem_code WHERE game_id = $1 AND code = $2 FOR UPDATE`, [gameId, code]);
      const row = r.rows[0] as Row | undefined;
      if (!row) throw CodeErrors.notFound();
      const codeId = row.code_id as string;
      if (row.state === 'redeemed') {
        if (row.redeemed_by !== playerId) throw CodeErrors.alreadyRedeemed();
        return { codeId, delivery: (await findDelivery(c, gameId, row.delivery_id))!, replayed: true };
      }
      if (row.state === 'canceled') throw CodeErrors.canceled();
      if (row.state === 'expired') throw CodeErrors.expired();
      // ':' cannot appear in a key a caller sends, so this never meets one of theirs.
      const delivery = (await insertDelivery(c, {
        gameId, idempotencyKey: `code:${codeId}`, hash: codeId, playerId, account: undefined,
        rewards: row.rewards, reason: row.reason, source: row.source, by, expiresInSeconds: undefined,
      }))!;
      await c.query(`UPDATE redeem_code SET redeemed_by = $2, redeemed_at = now(), delivery_id = $3 WHERE code_id = $1`, [codeId, playerId, delivery.deliveryId]);
      return { codeId, delivery, replayed: false };
    });
  }

  /** prefixes: what the codes that can still matter start with, today's prefix included. Older ones stay until their codes expire. */
  async settings(gameId: string): Promise<CodeSettings> {
    const r = await this.pg.query(
      `SELECT COALESCE((SELECT prefix FROM redeem_code_settings WHERE game_id = $1), '') AS prefix,
              ARRAY(SELECT DISTINCT left(code, -${CODE_LENGTH}) FROM redeem_code WHERE game_id = $1 AND deleted_at IS NULL AND expires_at > now()) AS used`,
      [gameId],
    );
    const { prefix, used } = r.rows[0] as { prefix: string; used: string[] };
    return { prefix, prefixes: [...new Set([prefix, ...used.sort()])], randomLength: CODE_LENGTH };
  }

  async setPrefix(gameId: string, prefix: string, log: (c: PoolClient) => Promise<void>): Promise<CodeSettings> {
    await withTx(this.pg, async (c) => {
      await c.query(
        `INSERT INTO redeem_code_settings (game_id, prefix) VALUES ($1, $2) ON CONFLICT (game_id) DO UPDATE SET prefix = EXCLUDED.prefix, updated_at = now()`,
        [gameId, prefix],
      );
      await log(c);
    });
    return this.settings(gameId);
  }

  async get(gameId: string, codeId: string): Promise<RedeemCode> {
    const r = await this.pg.query(`SELECT ${COLS} FROM redeem_code WHERE game_id = $1 AND code_id = $2`, [gameId, codeId]);
    if (!r.rows[0]) throw CodeErrors.notFound();
    return toCode(r.rows[0]);
  }

  /** wholeCodes: search inside the codes. Without it only their visible start, or a search would reveal the rest. */
  async list(gameId: string, q: ListQuery, wholeCodes: boolean): Promise<{ items: RedeemCode[]; total: number }> {
    const params: unknown[] = [gameId];
    const where = ['game_id = $1', 'deleted_at IS NULL'];
    const eq = (sql: string, v: unknown) => v !== undefined && where.push(`${sql} = $${params.push(v)}`);
    eq(STATUS, q.status);
    eq('source', q.source);
    eq('redeemed_by', q.playerId);
    if (q.q) {
      const text = `lower($${params.push(q.q)})`;
      const any = [`redeemed_by = $${params.length}`, ...['reason', 'source', 'rewards::text'].map((col) => `strpos(lower(${col}), ${text}) > 0`)];
      const bare = bareCode(q.q);
      if (bare) any.push(`strpos(${wholeCodes ? 'code' : 'left(code, -8)'}, $${params.push(bare)}) > 0`);
      where.push(`(${any.join(' OR ')})`);
    }
    const from = `FROM redeem_code WHERE ${where.join(' AND ')}`;
    const n = params.length;
    const { rows, total } = await paginate<Row>(
      this.pg,
      `SELECT ${COLS}, COUNT(*) OVER() AS total ${from} ORDER BY ${orderBy(COLUMNS, q, 'created', 'created_at DESC, code_id')} LIMIT $${n + 1} OFFSET $${n + 2}`,
      `SELECT COUNT(*) ${from}`,
      params,
      q.limit,
      q.offset,
    );
    return { items: rows.map(toCode), total };
  }

  /** Canceling twice is fine. Once this answers, nobody can redeem the code. */
  async cancel(gameId: string, codeId: string, reason: string | undefined, by: string): Promise<RedeemCode> {
    const r = await this.pg.query(
      `UPDATE redeem_code SET canceled_at = now(), canceled_by = $3, cancel_reason = $4
        WHERE game_id = $1 AND code_id = $2 AND ${STATUS} = 'active' RETURNING ${COLS}`,
      [gameId, codeId, by, reason ?? null],
    );
    if (r.rows[0]) return toCode(r.rows[0]);
    const current = await this.get(gameId, codeId);
    if (current.status === 'redeemed') throw CodeErrors.alreadyRedeemed();
    if (current.status === 'expired') throw CodeErrors.expired();
    return current;
  }

  /**
   * Hides a code from the lists, and cancels it if nobody used it. The row stays: a repeated create
   * must not make a second code, and a redeemed one keeps its delivery.
   */
  async remove(gameId: string, codeId: string, by: string): Promise<RedeemCode> {
    const unused = `redeemed_at IS NULL AND canceled_at IS NULL AND expires_at > now()`;
    const r = await this.pg.query(
      `UPDATE redeem_code SET deleted_at = COALESCE(deleted_at, now()), deleted_by = COALESCE(deleted_by, $3),
              canceled_at = CASE WHEN ${unused} THEN now() ELSE canceled_at END, canceled_by = CASE WHEN ${unused} THEN $3 ELSE canceled_by END
        WHERE game_id = $1 AND code_id = $2 RETURNING ${COLS}`,
      [gameId, codeId, by],
    );
    if (!r.rows[0]) throw CodeErrors.notFound();
    return toCode(r.rows[0]);
  }
}
