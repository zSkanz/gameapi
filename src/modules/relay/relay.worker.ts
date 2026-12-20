import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { assertSafeWebhookUrl } from '../../core/http/safe-url';
import { rowOf, type TargetRow } from './relay.repository';
import { MAX_ATTEMPTS } from './relay.schemas';

/**
 * The delivery loop.
 *
 * Every API process runs one, and they share the work through Postgres:
 *
 *  - A worker CLAIMS a target (lease_until), so one webhook is only ever sent to by one process
 *    at a time, in queue order. Discord's limits are per webhook, so that is the unit to pace.
 *  - It sends that target's waiting messages one after another, and stops as soon as Discord
 *    says to slow down: X-RateLimit-Remaining: 0 or a 429 sets blocked_until, which every
 *    worker respects. This is what keeps the API's own IP in Discord's good books, which is
 *    the whole point of relaying.
 *  - A crash mid-send leaves the lease to expire; the message is still 'pending' and is sent
 *    again (at least once, never silently lost).
 */

const TICK_MS = 500;
const LEASE_SECONDS = 30;
/** One claim sends at most this many messages, so a busy target does not starve the others. */
const BURST = 10;
const TARGETS_PER_TICK = 16;
const TIMEOUT_MS = 10_000;
const MAX_BACKOFF_SECONDS = 300;

/** Swappable for tests: the network call and the SSRF guard. */
export const relayIo = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  assertSafe: (url: string): Promise<void> => assertSafeWebhookUrl(url),
};

interface Claimed extends TargetRow {}

interface Msg {
  id: number;
  body: string;
  threadId: string | null;
  attempts: number;
}

type Outcome =
  | { kind: 'sent'; status: number; blockFor: number | null }
  | { kind: 'wait'; status: number; blockFor: number; error: string } // 429: try again later, not a failure
  | { kind: 'retry'; status: number | null; error: string } // 5xx, network, timeout
  | { kind: 'fail'; status: number | null; error: string; disable?: boolean }; // never going to work

/** Seconds from Discord's headers or body, bounded so a bad value cannot park a target for a day. */
const seconds = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 3600) : null;
};

export function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

async function send(target: Claimed, msg: Msg): Promise<Outcome> {
  let url = target.url;
  if (target.kind === 'discord' && msg.threadId) {
    const u = new URL(url);
    u.searchParams.set('thread_id', msg.threadId);
    url = u.toString();
  }
  const ts = Math.floor(Date.now() / 1000).toString();
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'GameApi-Relay/1.0' };
  if (target.kind === 'generic') {
    headers['x-gameapi-game'] = target.gameId;
    headers['x-gameapi-target'] = target.name;
    headers['x-gameapi-delivery'] = String(msg.id);
    headers['x-gameapi-timestamp'] = ts;
    if (target.signingSecret) headers['x-gameapi-signature'] = sign(target.signingSecret, ts, msg.body);
  }

  let res: Response;
  try {
    // Generic URLs are re-checked at every send, not only when saved: DNS can be re-pointed at a
    // private address afterwards. Discord targets are always https://discord.com/api/webhooks/…
    // (the routes rebuild them from the id and token), so there is nothing to re-check.
    if (target.kind !== 'discord') await relayIo.assertSafe(url);
    res = await relayIo.fetch(url, {
      method: 'POST',
      headers,
      body: msg.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual', // a redirect could walk past the SSRF guard
    });
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    if (/not reachable|must be https|not a valid URL|credentials/i.test(m)) return { kind: 'fail', status: null, error: m.slice(0, 200) };
    return { kind: 'retry', status: null, error: (err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : m).slice(0, 200) };
  }

  const status = res.status;
  const remaining = res.headers.get('x-ratelimit-remaining');
  const resetAfter = seconds(res.headers.get('x-ratelimit-reset-after'));
  const blockFor = remaining === '0' && resetAfter !== null ? resetAfter : null;

  if (status >= 200 && status < 300) {
    void res.body?.cancel().catch(() => undefined);
    return { kind: 'sent', status, blockFor };
  }
  if (status === 429) {
    let retryAfter = seconds(res.headers.get('retry-after'));
    try {
      const j = (await res.json()) as { retry_after?: unknown };
      retryAfter = seconds(j.retry_after) ?? retryAfter;
    } catch {
      /* not JSON (Cloudflare's own page) */
    }
    return { kind: 'wait', status, blockFor: Math.max(retryAfter ?? resetAfter ?? 5, 0.5), error: 'rate limited, waiting' };
  }
  void res.body?.cancel().catch(() => undefined);
  if (status >= 300 && status < 400) return { kind: 'fail', status, error: 'refused a redirect' };
  if (status >= 500 || status === 408) return { kind: 'retry', status, error: `HTTP ${status}` };
  // Discord: 401/403/404 mean the webhook was deleted or its token changed. Turn the target off:
  // sending more would only collect invalid requests, which is exactly what gets an IP banned.
  if (target.kind === 'discord' && (status === 401 || status === 403 || status === 404)) {
    return { kind: 'fail', status, error: `Webhook deleted in Discord (${status}); target turned off`, disable: true };
  }
  return { kind: 'fail', status, error: `HTTP ${status}` };
}

export class RelayWorker {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private lastPurge = 0;

  constructor(
    private readonly pg: Pool,
    private readonly log: FastifyBaseLogger,
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(TICK_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Let an in-flight tick finish its bookkeeping before the pool closes.
    for (let i = 0; i < 100 && this.running; i++) await new Promise((r) => setTimeout(r, 50));
  }

  /** Run soon (a message was just queued), instead of on the next tick. */
  nudge(): void {
    if (!this.stopped && !this.running) this.schedule(0);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.loop(), ms);
    this.timer.unref();
  }

  private async loop(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tick();
      if (Date.now() - this.lastPurge > 10 * 60_000) {
        this.lastPurge = Date.now();
        await this.pg.query(`DELETE FROM relay_message WHERE status <> 'pending' AND done_at < now() - interval '24 hours'`);
      }
    } catch (err) {
      if (!this.stopped) this.log.warn({ err }, 'relay tick failed');
    } finally {
      this.running = false;
      this.schedule(TICK_MS);
    }
  }

  /** One pass: claim the targets with something to send, drain each. Returns messages handled. */
  async tick(): Promise<number> {
    const claimed = await this.pg.query(
      `UPDATE relay_target t SET lease_until = now() + make_interval(secs => $1)
       WHERE (t.game_id, t.name) IN (
         SELECT x.game_id, x.name FROM relay_target x
         WHERE x.enabled AND x.lease_until < now() AND x.blocked_until <= now()
           AND EXISTS (SELECT 1 FROM relay_message m
                       WHERE m.game_id = x.game_id AND m.target = x.name AND m.status = 'pending' AND m.next_attempt_at <= now())
         ORDER BY x.blocked_until
         LIMIT $2
         FOR UPDATE SKIP LOCKED)
       RETURNING t.game_id, t.name, t.kind, t.url, t.allow_mentions, t.username, t.avatar_url, t.signing_secret`,
      [LEASE_SECONDS, TARGETS_PER_TICK],
    );
    const counts = await Promise.all(claimed.rows.map((r) => this.drain(rowOf(r))));
    return counts.reduce((a, b) => a + b, 0);
  }

  private async drain(target: Claimed): Promise<number> {
    let handled = 0;
    let blockFor: number | null = null;
    try {
      for (; handled < BURST && !this.stopped; ) {
        const m = await this.pg.query(
          `SELECT id, body, thread_id, attempts FROM relay_message
           WHERE game_id = $1 AND target = $2 AND status = 'pending' AND next_attempt_at <= now()
           ORDER BY id LIMIT 1`,
          [target.gameId, target.name],
        );
        if (!m.rows[0]) break;
        const msg: Msg = { id: Number(m.rows[0].id), body: m.rows[0].body, threadId: m.rows[0].thread_id, attempts: Number(m.rows[0].attempts) };
        const out = await send(target, msg);
        handled++;
        await this.record(target, msg, out);
        if (out.kind === 'sent') {
          if (out.blockFor !== null) {
            blockFor = out.blockFor;
            break;
          }
          continue;
        }
        if (out.kind === 'wait') blockFor = out.blockFor;
        // Anything but a success says "this endpoint is unhappy right now": stop this burst.
        if (out.kind !== 'fail' || out.disable) break;
      }
    } finally {
      await this.pg
        .query(
          `UPDATE relay_target SET lease_until = '-infinity',
             blocked_until = CASE WHEN $3::float8 IS NULL THEN blocked_until ELSE now() + make_interval(secs => $3::float8) END
           WHERE game_id = $1 AND name = $2`,
          [target.gameId, target.name, blockFor],
        )
        .catch((err) => this.log.warn({ err }, 'relay lease release failed'));
    }
    return handled;
  }

  private async record(target: Claimed, msg: Msg, out: Outcome): Promise<void> {
    const status = out.status ?? null;
    const error = out.kind === 'sent' ? null : out.error;
    if (out.kind === 'sent') {
      await this.pg.query(
        `UPDATE relay_message SET status = 'sent', attempts = attempts + 1, last_status = $2, last_error = NULL, done_at = now() WHERE id = $1`,
        [msg.id, status],
      );
    } else if (out.kind === 'wait') {
      await this.pg.query(`UPDATE relay_message SET last_status = $2, last_error = $3 WHERE id = $1`, [msg.id, status, error]);
    } else if (out.kind === 'retry' && msg.attempts + 1 < MAX_ATTEMPTS) {
      const delay = Math.min(2 ** (msg.attempts + 1), MAX_BACKOFF_SECONDS);
      await this.pg.query(
        `UPDATE relay_message SET attempts = attempts + 1, last_status = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
        [msg.id, status, error, delay],
      );
    } else {
      await this.pg.query(
        `UPDATE relay_message SET status = 'failed', attempts = attempts + 1, last_status = $2, last_error = $3, done_at = now() WHERE id = $1`,
        [msg.id, status, out.kind === 'retry' ? `${error} (gave up after ${MAX_ATTEMPTS} attempts)` : error],
      );
    }
    if (out.kind === 'fail' && out.disable) {
      await this.pg.query(`UPDATE relay_target SET enabled = false, updated_at = now() WHERE game_id = $1 AND name = $2`, [target.gameId, target.name]);
    }
    if (error) this.log.warn({ gameId: target.gameId, target: target.name, status, error }, 'relay delivery not accepted');
    await this.pg.query(
      `UPDATE relay_target SET last_status = $3, last_error = $4, last_attempt_at = now(),
         last_ok_at = CASE WHEN $4::text IS NULL THEN now() ELSE last_ok_at END,
         sent_count = sent_count + $5, failed_count = failed_count + $6
       WHERE game_id = $1 AND name = $2`,
      [target.gameId, target.name, status, error, out.kind === 'sent' ? 1 : 0, out.kind === 'fail' || (out.kind === 'retry' && msg.attempts + 1 >= MAX_ATTEMPTS) ? 1 : 0],
    );
  }
}
