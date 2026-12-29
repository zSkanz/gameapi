import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { paginate, withTx, type Queryable } from '../../core/db/tx';
import { AppError, Errors } from '../../core/errors/app-error';
import { fingerprint } from '../../core/idempotency/idempotency';
import { PENDING_PER_PLAYER, type CreateDeliveryBody, type DeliveryStatus, type ListQuery, type Reward } from './deliveries.schemas';

export interface Delivery {
  deliveryId: string;
  status: DeliveryStatus;
  /** Null while the account it was sent to is not linked to a player. */
  playerId: string | null;
  account: { provider: string; externalId: string } | null;
  rewards: Reward[];
  reason: string | null;
  source: string | null;
  createdAt: string;
  expiresAt: string | null;
  deliveredAt: string | null;
  canceledAt: string | null;
  cancelReason: string | null;
}
export type ConfirmResult = 'delivered' | 'canceled' | 'expired' | 'waiting_for_link' | 'not_found';

export const DeliveryErrors = {
  notFound: () => new AppError('DELIVERY_NOT_FOUND', 404, 'No such delivery in this game.'),
  alreadyDelivered: () => new AppError('DELIVERY_ALREADY_DELIVERED', 409, 'The player already received this delivery.'),
  expired: () => new AppError('DELIVERY_EXPIRED', 409, 'This delivery has already expired.'),
};

/** The game gives the reward first and confirms after: one that expires in between still counts. */
const CONFIRM_GRACE = '10 minutes';

const LIVE = `status = 'pending' AND (expires_at IS NULL OR expires_at > now())`;
const STATUS = `CASE WHEN status = 'pending' AND expires_at <= now() THEN 'expired' ELSE status END`;
const COLS = `delivery_id, ${STATUS} AS state, player_id, provider, external_id, rewards, reason, source, created_at, expires_at, delivered_at, canceled_at, cancel_reason`;

type Row = Record<string, any>;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const toDelivery = (r: Row): Delivery => ({
  deliveryId: r.delivery_id,
  status: r.state,
  playerId: r.player_id,
  account: r.external_id === null ? null : { provider: r.provider, externalId: r.external_id },
  rewards: r.rewards,
  reason: r.reason,
  source: r.source,
  createdAt: (r.created_at as Date).toISOString(),
  expiresAt: iso(r.expires_at),
  deliveredAt: iso(r.delivered_at),
  canceledAt: iso(r.canceled_at),
  cancelReason: r.cancel_reason,
});

/**
 * Held while an account is linked and while a delivery is addressed to it. Without it, a delivery
 * created during the link would see no link, the link would see no delivery, and it would wait forever.
 */
export async function lockAccount(c: PoolClient, gameId: string, provider: string, externalId: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`account:${JSON.stringify([gameId, provider, externalId])}`]);
}

/** Gives a newly linked player what was waiting for the account. Call with the account locked. */
export async function claimWaitingDeliveries(c: PoolClient, gameId: string, provider: string, externalId: string, playerId: string): Promise<void> {
  await c.query(
    `UPDATE player_delivery SET player_id = $4 WHERE game_id = $1 AND provider = $2 AND external_id = $3 AND player_id IS NULL AND status = 'pending'`,
    [gameId, provider, externalId, playerId],
  );
}

export interface NewDelivery {
  gameId: string;
  idempotencyKey: string;
  hash: string;
  playerId: string | null;
  account: { provider: string; externalId: string } | undefined;
  rewards: Reward[];
  reason: string | null | undefined;
  source: string | null | undefined;
  by: string;
  expiresInSeconds: number | undefined;
}

/** Null when the idempotency key was already used. */
export async function insertDelivery(c: PoolClient, d: NewDelivery): Promise<Delivery | null> {
  const r = await c.query(
    `INSERT INTO player_delivery (delivery_id, game_id, idempotency_key, request_hash, player_id, provider, external_id, rewards, reason, source, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + make_interval(secs => $12))
     ON CONFLICT (game_id, idempotency_key) DO NOTHING RETURNING ${COLS}`,
    [
      randomUUID(), d.gameId, d.idempotencyKey, d.hash, d.playerId, d.account?.provider ?? null, d.account?.externalId ?? null,
      JSON.stringify(d.rewards), d.reason ?? null, d.source ?? null, d.by, d.expiresInSeconds ?? null,
    ],
  );
  return r.rows[0] ? toDelivery(r.rows[0]) : null;
}

export async function findDelivery(db: Queryable, gameId: string, deliveryId: string): Promise<Delivery | null> {
  const r = await db.query(`SELECT ${COLS} FROM player_delivery WHERE game_id = $1 AND delivery_id = $2`, [gameId, deliveryId]);
  return r.rows[0] ? toDelivery(r.rows[0]) : null;
}

export class DeliveryRepository {
  constructor(private readonly pg: Pool) {}

  async create(gameId: string, body: CreateDeliveryBody, idempotencyKey: string, by: string): Promise<Delivery & { replayed: boolean }> {
    const hash = fingerprint(gameId, 'deliveries', 'create', body);
    return withTx(this.pg, async (c) => {
      let playerId = body.playerId ?? null;
      if (body.account) {
        const { provider, externalId } = body.account;
        await lockAccount(c, gameId, provider, externalId);
        const link = await c.query(`SELECT player_id FROM account_link WHERE game_id = $1 AND provider = $2 AND external_id = $3 AND active`, [gameId, provider, externalId]);
        playerId = link.rows[0]?.player_id ?? null;
      }
      const created = await insertDelivery(c, { ...body, gameId, idempotencyKey, hash, playerId, account: body.account, reason: body.reason, source: body.source, by, expiresInSeconds: body.expiresInSeconds });
      if (created) return { ...created, replayed: false };
      const existing = await c.query(`SELECT request_hash, ${COLS} FROM player_delivery WHERE game_id = $1 AND idempotency_key = $2`, [gameId, idempotencyKey]);
      if (existing.rows[0].request_hash !== hash) throw Errors.idempotencyKeyReused();
      return { ...toDelivery(existing.rows[0]), replayed: true };
    });
  }

  async get(gameId: string, deliveryId: string): Promise<Delivery> {
    const delivery = await findDelivery(this.pg, gameId, deliveryId);
    if (!delivery) throw DeliveryErrors.notFound();
    return delivery;
  }

  async list(gameId: string, q: ListQuery): Promise<{ items: Delivery[]; total: number }> {
    const params: unknown[] = [gameId];
    const where = ['game_id = $1'];
    const eq = (sql: string, v: unknown) => v !== undefined && where.push(`${sql} $${params.push(v)}`);
    eq('player_id =', q.playerId);
    eq('provider =', q.provider);
    eq('external_id =', q.externalId);
    eq(`${STATUS} =`, q.status);
    eq('source =', q.source);
    if (q.type !== undefined) where.push(`rewards @> $${params.push(JSON.stringify([{ type: q.type }]))}::jsonb`);
    const from = `FROM player_delivery WHERE ${where.join(' AND ')}`;
    const n = params.length;
    const { rows, total } = await paginate<Row>(
      this.pg,
      `SELECT ${COLS}, COUNT(*) OVER() AS total ${from} ORDER BY created_at DESC, delivery_id LIMIT $${n + 1} OFFSET $${n + 2}`,
      `SELECT COUNT(*) ${from}`,
      params,
      q.limit,
      q.offset,
    );
    return { items: rows.map(toDelivery), total };
  }

  /** What these players have to receive, oldest first, and who has more than fits. */
  async pending(gameId: string, playerIds: string[]): Promise<{ items: Delivery[]; morePlayerIds: string[] }> {
    const r = await this.pg.query(
      `SELECT d.* FROM unnest($2::text[]) WITH ORDINALITY AS p(id, position)
        CROSS JOIN LATERAL (
          SELECT ${COLS} FROM player_delivery WHERE game_id = $1 AND player_id = p.id AND ${LIVE}
           ORDER BY created_at, delivery_id LIMIT ${PENDING_PER_PLAYER + 1}) d
        ORDER BY p.position, d.created_at, d.delivery_id`,
      [gameId, [...new Set(playerIds)]],
    );
    const seen = new Map<string, number>();
    const more: string[] = [];
    const items = r.rows.filter((row) => {
      const n = (seen.get(row.player_id) ?? 0) + 1;
      seen.set(row.player_id, n);
      if (n <= PENDING_PER_PLAYER) return true;
      more.push(row.player_id);
      return false;
    });
    return { items: items.map(toDelivery), morePlayerIds: more };
  }

  async confirm(gameId: string, deliveryIds: string[], by: string): Promise<{ deliveryId: string; result: ConfirmResult; alreadyDelivered: boolean }[]> {
    const ids = [...new Set(deliveryIds)];
    return withTx(this.pg, async (c) => {
      // Locked in one order, so two servers confirming the same ones never block each other out.
      const r = await c.query(
        `SELECT delivery_id, status, player_id, COALESCE(expires_at <= now() - interval '${CONFIRM_GRACE}', false) AS too_late
           FROM player_delivery WHERE game_id = $1 AND delivery_id = ANY ($2::uuid[]) ORDER BY delivery_id FOR UPDATE`,
        [gameId, ids],
      );
      const rows = new Map<string, Row>(r.rows.map((x) => [x.delivery_id, x]));
      const now: string[] = [];
      const out = ids.map((deliveryId) => {
        const row = rows.get(deliveryId);
        const is = (result: ConfirmResult, alreadyDelivered = false) => ({ deliveryId, result, alreadyDelivered });
        if (!row) return is('not_found');
        if (row.status === 'delivered') return is('delivered', true);
        if (row.status === 'canceled') return is('canceled');
        if (row.too_late) return is('expired');
        if (row.player_id === null) return is('waiting_for_link');
        now.push(deliveryId);
        return is('delivered');
      });
      if (now.length > 0) {
        await c.query(`UPDATE player_delivery SET status = 'delivered', delivered_at = now(), delivered_by = $3 WHERE game_id = $1 AND delivery_id = ANY ($2::uuid[])`, [gameId, now, by]);
      }
      return out;
    });
  }

  /** Canceling twice is fine. */
  async cancel(gameId: string, deliveryId: string, reason: string | undefined, by: string): Promise<Delivery> {
    const r = await this.pg.query(
      `UPDATE player_delivery SET status = 'canceled', canceled_at = now(), canceled_by = $3, cancel_reason = $4
        WHERE game_id = $1 AND delivery_id = $2 AND ${LIVE} RETURNING ${COLS}`,
      [gameId, deliveryId, by, reason ?? null],
    );
    if (r.rows[0]) return toDelivery(r.rows[0]);
    const current = await this.get(gameId, deliveryId);
    if (current.status === 'delivered') throw DeliveryErrors.alreadyDelivered();
    if (current.status === 'expired') throw DeliveryErrors.expired();
    return current;
  }
}
