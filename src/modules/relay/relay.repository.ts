import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError, Errors } from '../../core/errors/app-error';
import { MAX_PENDING_PER_GAME, MAX_TARGETS_PER_GAME, RETENTION_HOURS } from './relay.schemas';

export type TargetKind = 'discord' | 'generic';
export type MessageStatus = 'pending' | 'sent' | 'failed';

/** A target as the panel and the API show it. Never carries the URL or the secret itself. */
export interface TargetView {
  name: string;
  kind: TargetKind;
  url: string; // masked: origin only
  enabled: boolean;
  origin: 'panel' | 'direct';
  allowMentions: boolean;
  username: string | null;
  avatarUrl: string | null;
  signed: boolean;
  pending: number;
  sentCount: number;
  failedCount: number;
  blockedUntil: string | null;
  lastStatus: number | null;
  lastError: string | null;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What the worker needs to deliver. Holds the secrets: never returned by a route. */
export interface TargetRow {
  gameId: string;
  name: string;
  kind: TargetKind;
  url: string;
  allowMentions: boolean;
  username: string | null;
  avatarUrl: string | null;
  signingSecret: string | null;
}

export interface MessageView {
  id: number;
  target: string;
  status: MessageStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  sender: string | null;
  createdAt: string;
  doneAt: string | null;
  /** The first 500 characters of what is (or was) sent. */
  preview: string;
}

const iso = (v: unknown) => (v ? (v as Date).toISOString() : null);

export function maskUrl(raw: string): string {
  try {
    return `${new URL(raw).origin}/…`;
  } catch {
    return '…';
  }
}

const TARGET_COLS = `t.name, t.kind, t.url, t.enabled, t.origin, t.allow_mentions, t.username, t.avatar_url,
  t.signing_secret IS NOT NULL AS signed, t.sent_count, t.failed_count,
  CASE WHEN t.blocked_until > now() THEN t.blocked_until END AS blocked_until, t.last_status, t.last_error,
  t.last_ok_at, t.last_attempt_at, t.created_by, t.created_at, t.updated_at,
  (SELECT COUNT(*) FROM relay_message m WHERE m.game_id = t.game_id AND m.target = t.name AND m.status = 'pending') AS pending`;

function targetView(r: Record<string, unknown>): TargetView {
  return {
    name: r.name as string,
    kind: r.kind as TargetKind,
    url: maskUrl(r.url as string),
    enabled: r.enabled as boolean,
    origin: r.origin as 'panel' | 'direct',
    allowMentions: r.allow_mentions as boolean,
    username: (r.username as string | null) ?? null,
    avatarUrl: (r.avatar_url as string | null) ?? null,
    signed: r.signed as boolean,
    pending: Number(r.pending ?? 0),
    sentCount: Number(r.sent_count),
    failedCount: Number(r.failed_count),
    blockedUntil: iso(r.blocked_until), // NULL unless it is in the future ('-infinity' = never blocked)
    lastStatus: r.last_status === null ? null : Number(r.last_status),
    lastError: (r.last_error as string | null) ?? null,
    lastOkAt: iso(r.last_ok_at),
    lastAttemptAt: iso(r.last_attempt_at),
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

function messageView(r: Record<string, unknown>): MessageView {
  return {
    id: Number(r.id),
    target: r.target as string,
    status: r.status as MessageStatus,
    attempts: Number(r.attempts),
    nextAttemptAt: r.status === 'pending' ? iso(r.next_attempt_at) : null,
    lastStatus: r.last_status === null ? null : Number(r.last_status),
    lastError: (r.last_error as string | null) ?? null,
    sender: (r.sender as string | null) ?? null,
    createdAt: iso(r.created_at)!,
    doneAt: iso(r.done_at),
    preview: (r.preview as string) ?? '',
  };
}

export const newSigningSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;

export const RelayErrors = {
  targetNotFound: (name: string) =>
    new AppError('RELAY_TARGET_NOT_FOUND', 404, `There is no relay target called "${name}". Create it in the panel (Webhook relay tab).`, { details: { target: name } }),
  targetDisabled: (name: string) =>
    new AppError('RELAY_TARGET_DISABLED', 409, `The relay target "${name}" is turned off.`, { details: { target: name } }),
  queueFull: (limit: number) =>
    new AppError('RELAY_QUEUE_FULL', 429, `This game already has ${limit} messages waiting. Send fewer, or wait for the queue to drain.`, { retryAfter: 5, details: { limit } }),
  tooManyTargets: (limit: number) =>
    new AppError('RELAY_TOO_MANY_TARGETS', 409, `A game can have at most ${limit} relay targets. Delete unused ones first.`, { details: { limit } }),
};

export class RelayRepository {
  constructor(private readonly pg: Pool) {}

  async listTargets(gameId: string): Promise<TargetView[]> {
    const r = await this.pg.query(`SELECT ${TARGET_COLS} FROM relay_target t WHERE t.game_id = $1 ORDER BY t.name`, [gameId]);
    return r.rows.map(targetView);
  }

  async getTarget(gameId: string, name: string): Promise<TargetView | null> {
    const r = await this.pg.query(`SELECT ${TARGET_COLS} FROM relay_target t WHERE t.game_id = $1 AND t.name = $2`, [gameId, name]);
    return r.rows[0] ? targetView(r.rows[0]) : null;
  }

  /** The target with its secrets, for sending. */
  async targetRow(gameId: string, name: string): Promise<(TargetRow & { enabled: boolean }) | null> {
    const r = await this.pg.query(
      `SELECT game_id, name, kind, url, enabled, allow_mentions, username, avatar_url, signing_secret FROM relay_target WHERE game_id = $1 AND name = $2`,
      [gameId, name],
    );
    return r.rows[0] ? { ...rowOf(r.rows[0]), enabled: r.rows[0].enabled as boolean } : null;
  }

  /**
   * Create or change a target. `url` is required to create one. Returns the view plus the signing
   * secret when one was just made (shown once, like an API key).
   */
  async putTarget(
    gameId: string,
    name: string,
    input: { url?: string; kind?: TargetKind; enabled?: boolean; allowMentions?: boolean; username?: string | null; avatarUrl?: string | null; rotateSecret?: boolean },
    createdBy: string,
    origin: 'panel' | 'direct' = 'panel',
  ): Promise<{ target: TargetView; created: boolean; signingSecret: string | null }> {
    const existing = await this.targetRow(gameId, name);
    if (!existing) {
      if (!input.url || !input.kind) throw Errors.validation('Give the webhook URL to create a target.');
      const count = await this.pg.query(`SELECT COUNT(*)::int AS n FROM relay_target WHERE game_id = $1`, [gameId]);
      if (count.rows[0].n >= MAX_TARGETS_PER_GAME) throw RelayErrors.tooManyTargets(MAX_TARGETS_PER_GAME);
      const secret = input.kind === 'generic' ? newSigningSecret() : null;
      const ins = await this.pg.query(
        `INSERT INTO relay_target (game_id, name, kind, url, enabled, origin, allow_mentions, username, avatar_url, signing_secret, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (game_id, name) DO NOTHING`,
        [gameId, name, input.kind, input.url, input.enabled ?? true, origin, input.allowMentions ?? false, input.username ?? null, input.avatarUrl ?? null, secret, createdBy],
      );
      // Lost a race with a concurrent create: fall through to an update of the winner's row.
      if (ins.rowCount === 1) return { target: (await this.getTarget(gameId, name))!, created: true, signingSecret: secret };
    }

    const kind = input.kind ?? existing?.kind;
    const rotate = kind === 'generic' && (input.rotateSecret === true || (input.kind === 'generic' && existing?.kind !== 'generic'));
    const secret = rotate ? newSigningSecret() : null;
    const sets: string[] = ['updated_at = now()'];
    const vals: unknown[] = [gameId, name];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (input.url !== undefined) {
      set('url', input.url);
      // A new URL is a new endpoint: forget the old one's health and rate-limit state.
      sets.push('last_status = NULL', 'last_error = NULL', `blocked_until = '-infinity'`);
    }
    if (input.kind !== undefined) set('kind', input.kind);
    if (input.kind === 'discord') sets.push('signing_secret = NULL');
    if (input.enabled !== undefined) set('enabled', input.enabled);
    if (input.allowMentions !== undefined) set('allow_mentions', input.allowMentions);
    if (input.username !== undefined) set('username', input.username);
    if (input.avatarUrl !== undefined) set('avatar_url', input.avatarUrl);
    if (secret) set('signing_secret', secret);
    await this.pg.query(`UPDATE relay_target SET ${sets.join(', ')} WHERE game_id = $1 AND name = $2`, vals);
    return { target: (await this.getTarget(gameId, name))!, created: false, signingSecret: secret };
  }

  async deleteTarget(gameId: string, name: string): Promise<boolean> {
    const r = await this.pg.query(`DELETE FROM relay_target WHERE game_id = $1 AND name = $2`, [gameId, name]);
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * Queue a message. With an idempotency key, the same key returns the message already queued
   * (a game server retrying after a timeout must not post twice).
   */
  async enqueue(
    gameId: string,
    target: string,
    body: string,
    opts: { threadId?: string; idemKey?: string; sender: string },
  ): Promise<{ id: number; replayed: boolean; pending: number }> {
    if (opts.idemKey) {
      const prior = await this.pg.query(`SELECT id FROM relay_message WHERE game_id = $1 AND idem_key = $2`, [gameId, opts.idemKey]);
      if (prior.rows[0]) return { id: Number(prior.rows[0].id), replayed: true, pending: await this.pendingCount(gameId) };
    }
    // The cap and the insert in one statement, so a burst from many servers cannot overshoot
    // it by more than the requests in flight at the same instant.
    const r = await this.pg.query(
      `INSERT INTO relay_message (game_id, target, body, thread_id, idem_key, sender)
       SELECT $1, $2, $3, $4, $5, $6
       WHERE (SELECT COUNT(*) FROM (SELECT 1 FROM relay_message WHERE game_id = $1 AND status = 'pending' LIMIT $7) q) < $7
       ON CONFLICT (game_id, idem_key) WHERE idem_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [gameId, target, body, opts.threadId ?? null, opts.idemKey ?? null, opts.sender, MAX_PENDING_PER_GAME],
    );
    if (!r.rows[0]) {
      if (opts.idemKey) {
        const prior = await this.pg.query(`SELECT id FROM relay_message WHERE game_id = $1 AND idem_key = $2`, [gameId, opts.idemKey]);
        if (prior.rows[0]) return { id: Number(prior.rows[0].id), replayed: true, pending: await this.pendingCount(gameId) };
      }
      throw RelayErrors.queueFull(MAX_PENDING_PER_GAME);
    }
    return { id: Number(r.rows[0].id), replayed: false, pending: await this.pendingCount(gameId) };
  }

  async pendingCount(gameId: string): Promise<number> {
    const r = await this.pg.query(`SELECT COUNT(*)::int AS n FROM relay_message WHERE game_id = $1 AND status = 'pending'`, [gameId]);
    return r.rows[0].n;
  }

  async listMessages(gameId: string, q: { target?: string; status?: MessageStatus; limit: number }): Promise<MessageView[]> {
    const vals: unknown[] = [gameId, q.limit];
    let where = 'game_id = $1';
    if (q.target) {
      vals.push(q.target);
      where += ` AND target = $${vals.length}`;
    }
    if (q.status) {
      vals.push(q.status);
      where += ` AND status = $${vals.length}`;
    }
    const r = await this.pg.query(
      `SELECT id, target, status, attempts, next_attempt_at, last_status, last_error, sender, created_at, done_at, left(body, 500) AS preview
       FROM relay_message WHERE ${where} ORDER BY id DESC LIMIT $2`,
      vals,
    );
    return r.rows.map(messageView);
  }

  async getMessage(gameId: string, id: number): Promise<MessageView | null> {
    const r = await this.pg.query(
      `SELECT id, target, status, attempts, next_attempt_at, last_status, last_error, sender, created_at, done_at, left(body, 500) AS preview
       FROM relay_message WHERE game_id = $1 AND id = $2`,
      [gameId, id],
    );
    return r.rows[0] ? messageView(r.rows[0]) : null;
  }

  /** Put a failed message back in the queue (fresh attempts). */
  async retry(gameId: string, id: number): Promise<MessageView | null> {
    const r = await this.pg.query(
      `UPDATE relay_message SET status = 'pending', attempts = 0, next_attempt_at = now(), done_at = NULL
       WHERE game_id = $1 AND id = $2 AND status = 'failed' RETURNING id`,
      [gameId, id],
    );
    return r.rows[0] ? this.getMessage(gameId, id) : null;
  }

  /** Drop everything still waiting for a target (or the whole game). */
  async clearPending(gameId: string, target?: string): Promise<number> {
    const r = await this.pg.query(
      `DELETE FROM relay_message WHERE game_id = $1 AND status = 'pending'${target ? ' AND target = $2' : ''}`,
      target ? [gameId, target] : [gameId],
    );
    return r.rowCount ?? 0;
  }

  /** Delivered and failed messages older than the retention window. */
  async purgeOld(): Promise<number> {
    const r = await this.pg.query(
      `DELETE FROM relay_message WHERE status <> 'pending' AND done_at < now() - make_interval(hours => $1)`,
      [RETENTION_HOURS],
    );
    return r.rowCount ?? 0;
  }
}

export function rowOf(r: Record<string, unknown>): TargetRow {
  return {
    gameId: r.game_id as string,
    name: r.name as string,
    kind: r.kind as TargetKind,
    url: r.url as string,
    allowMentions: r.allow_mentions as boolean,
    username: (r.username as string | null) ?? null,
    avatarUrl: (r.avatar_url as string | null) ?? null,
    signingSecret: (r.signing_secret as string | null) ?? null,
  };
}
