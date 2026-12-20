import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import { requireGame } from '../../core/http/guards';
import { actorId } from '../../core/auth/principal';
import { Errors } from '../../core/errors/app-error';
import { assertSafeWebhookUrl } from '../../core/http/safe-url';
import { RelayErrors, type RelayRepository, type TargetKind } from './relay.repository';
import * as S from './relay.schemas';

const P = {
  gameId: 'Game identifier (path).',
  target: 'Relay target name, as created in the panel (path).',
};
const TARGET = {
  name: 'logs', kind: 'discord', url: 'https://discord.com/…', enabled: true, origin: 'panel', allowMentions: false, username: 'Sword Sim', avatarUrl: null,
  signed: false, pending: 0, sentCount: 1520, failedCount: 2, blockedUntil: null, lastStatus: 204, lastError: null,
  lastOkAt: '2026-12-20T03:00:00.000Z', lastAttemptAt: '2026-12-20T03:00:00.000Z', createdBy: 'user:7f9c…', createdAt: '2026-12-19T12:00:00.000Z', updatedAt: '2026-12-19T12:00:00.000Z',
};
const SEND_EXAMPLE = {
  content: 'Player **Builderman** bought the Dragon Sword',
  embeds: [{ title: 'Purchase', color: 15844367, fields: [{ name: 'Price', value: '1,250', inline: true }] }],
};

/** The Idempotency-Key header is optional here: with it, a retried send is queued once. */
function idemKey(req: FastifyRequest): string | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !S.IdemKey.safeParse(raw).success) throw Errors.validation('Idempotency-Key must match ^[A-Za-z0-9_-]{8,128}$.');
  return raw;
}

/** discord for a Discord webhook URL, generic for any other https URL. */
async function classify(url: string): Promise<{ kind: TargetKind; url: string }> {
  const d = S.parseDiscordWebhook(url);
  if (d) {
    // Keep a thread_id the person pasted with the URL: every message then goes to that thread.
    const thread = new URL(url).searchParams.get('thread_id');
    const clean = S.discordUrl(d.id, d.token);
    return { kind: 'discord', url: thread && /^\d{5,25}$/.test(thread) ? `${clean}?thread_id=${thread}` : clean };
  }
  await assertSafeWebhookUrl(url);
  return { kind: 'generic', url };
}

/** Mounted under /v1/games/:gameId/relay (and by the panel under /v1/panel/games/:gameId/relay). */
export function registerRelayRoutes(app: FastifyInstance, repo: RelayRepository, nudge: () => void): void {
  async function queue(req: FastifyRequest, gameId: string, name: string, raw: unknown) {
    const target = await repo.targetRow(gameId, name);
    if (!target) throw RelayErrors.targetNotFound(name);
    if (!target.enabled) throw RelayErrors.targetDisabled(name);
    const q = parseInput(S.SendQuery, req.query);
    const body =
      target.kind === 'discord'
        ? JSON.stringify(S.prepareDiscordBody(S.validateDiscordBody(raw), target))
        : JSON.stringify(S.validateGenericBody(raw));
    const r = await repo.enqueue(gameId, name, body, {
      threadId: target.kind === 'discord' ? (q.thread_id ?? q.threadId) : undefined,
      idemKey: idemKey(req),
      sender: actorId(req.principal!),
    });
    nudge();
    return { queued: true, id: r.id, target: name, replayed: r.replayed, pending: r.pending };
  }

  // ---------------------------------------------------------------- sending (game servers)

  app.post(
    '/:target',
    {
      bodyLimit: S.SEND_BODY_LIMIT,
      preHandler: [requireGame('relay:send')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary:
            'Queue a message for a relay target (a Discord or other webhook saved in the panel) and return at once. The API delivers it from its own address, ' +
            'one message at a time per webhook and following Discord\'s rate limits, retrying on errors. For a Discord target the body is a normal Discord webhook body ' +
            '(content, embeds, username, avatar_url…), checked against Discord\'s limits here; mentions are off unless the target allows them. ' +
            'For any other target the JSON is forwarded as is, signed with X-GameApi-Signature. Optional Idempotency-Key: a retried send is queued once. ' +
            'Optional ?thread_id= posts into a Discord thread.',
          params: { gameId: P.gameId, target: P.target },
          requestExample: SEND_EXAMPLE,
          responseExample: { queued: true, id: 48121, target: 'logs', replayed: false, pending: 1 },
        },
      },
    },
    async (req) => {
      const { gameId, target } = parseInput(S.TargetParams, req.params);
      return ok(await queue(req, gameId, target, req.body), req.id);
    },
  );

  app.post(
    '/discord/:webhookId/:token',
    {
      bodyLimit: S.SEND_BODY_LIMIT,
      preHandler: [requireGame('relay:send')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary:
            'Drop-in for a Discord webhook URL: take https://discord.com/api/webhooks/<id>/<token>, keep the id and token, and send the same body here instead. ' +
            'Nothing to set up in the panel: the target (named discord-<id>) is created on the first message and shown in the panel, where it can be turned off. ' +
            'Same queue, limits and pacing as POST /relay/:target.',
          params: { gameId: P.gameId, webhookId: 'The Discord webhook id (path).', token: 'The Discord webhook token (path).' },
          requestExample: { content: 'Server started' },
          responseExample: { queued: true, id: 48122, target: 'discord-1189234567890123456', replayed: false, pending: 1 },
        },
      },
    },
    async (req) => {
      const { gameId, webhookId, token } = parseInput(S.DirectParams, req.params);
      const name = `discord-${webhookId}`;
      const url = S.discordUrl(webhookId, token);
      const existing = await repo.targetRow(gameId, name);
      if (!existing) {
        await repo.putTarget(gameId, name, { url, kind: 'discord' }, actorId(req.principal!), 'direct');
      } else if (existing.url !== url && !existing.url.startsWith(`${url}?`)) {
        // Same webhook, new token (it was reset in Discord): follow it, and send again.
        await repo.putTarget(gameId, name, { url, kind: 'discord' }, actorId(req.principal!), 'direct');
      }
      return ok(await queue(req, gameId, name, req.body), req.id);
    },
  );

  // ---------------------------------------------------------------- targets (panel)

  app.get(
    '/targets',
    {
      preHandler: [requireGame('relay:read')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: 'The relay targets of this game, with delivery health and how many messages wait for each. The webhook URL is never returned (only its host).',
          params: { gameId: P.gameId },
          responseExample: { items: [TARGET] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok({ items: await repo.listTargets(gameId) }, req.id);
    },
  );

  app.put(
    '/targets/:target',
    {
      preHandler: [requireGame('relay:write')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary:
            'Create or change a relay target. A Discord webhook URL makes a Discord target; any other https URL makes a generic one, which gets a signing secret ' +
            '(returned once, in signingSecret: verify X-GameApi-Signature = sha256=HMAC_SHA256(secret, "<X-GameApi-Timestamp>.<body>")). Only the fields sent change.',
          params: { gameId: P.gameId, target: P.target },
          body: S.PutTargetBody,
          requestExample: { url: 'https://discord.com/api/webhooks/1189234567890123456/AbCdEf…', username: 'Sword Sim' },
          responseExample: { target: TARGET, created: true, signingSecret: null },
        },
      },
    },
    async (req) => {
      const { gameId, target } = parseInput(S.TargetParams, req.params);
      const b = parseBody(S.PutTargetBody, req.body);
      const cls = b.url !== undefined ? await classify(b.url) : null;
      if (b.avatarUrl) await assertSafeWebhookUrl(b.avatarUrl).catch(() => {
        throw Errors.validation('avatarUrl must be a public https URL.');
      });
      const r = await repo.putTarget(
        gameId,
        target,
        { ...b, url: cls?.url, kind: cls?.kind },
        actorId(req.principal!),
      );
      return ok(r, req.id);
    },
  );

  app.delete(
    '/targets/:target',
    {
      preHandler: [requireGame('relay:write')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: 'Delete a relay target and every message queued or kept for it. Sends to it then answer RELAY_TARGET_NOT_FOUND.',
          params: { gameId: P.gameId, target: P.target },
          responseExample: { target: 'logs', removed: true },
        },
      },
    },
    async (req) => {
      const { gameId, target } = parseInput(S.TargetParams, req.params);
      if (!(await repo.deleteTarget(gameId, target))) throw RelayErrors.targetNotFound(target);
      return ok({ target, removed: true }, req.id);
    },
  );

  app.post(
    '/targets/:target/test',
    {
      preHandler: [requireGame('relay:write')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: 'Queue a test message for the target. See how it went in GET /relay/messages a moment later.',
          params: { gameId: P.gameId, target: P.target },
          responseExample: { queued: true, id: 48123, target: 'logs', replayed: false, pending: 1 },
        },
      },
    },
    async (req) => {
      const { gameId, target } = parseInput(S.TargetParams, req.params);
      const t = await repo.targetRow(gameId, target);
      if (!t) throw RelayErrors.targetNotFound(target);
      const body =
        t.kind === 'discord'
          ? { embeds: [{ title: '🔔 Webhook relay test', description: `Messages your game sends to **${target}** arrive here.`, color: 0x5865f2, footer: { text: `GameApi · ${gameId}` } }] }
          : { test: true, gameId, target, message: 'Webhook relay test', sentAt: new Date().toISOString() };
      return ok(await queue(req, gameId, target, body), req.id);
    },
  );

  app.delete(
    '/targets/:target/pending',
    {
      preHandler: [requireGame('relay:write')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: 'Drop every message still waiting for this target (a flood you do not want delivered).',
          params: { gameId: P.gameId, target: P.target },
          responseExample: { target: 'logs', dropped: 120 },
        },
      },
    },
    async (req) => {
      const { gameId, target } = parseInput(S.TargetParams, req.params);
      return ok({ target, dropped: await repo.clearPending(gameId, target) }, req.id);
    },
  );

  // ---------------------------------------------------------------- messages

  app.get(
    '/messages',
    {
      preHandler: [requireGame('relay:read')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: `Recent messages, newest first: waiting, delivered or failed, with the reason. Delivered and failed messages are kept ${S.RETENTION_HOURS} hours.`,
          params: { gameId: P.gameId },
          exampleQuery: '?status=failed&limit=50',
          responseExample: {
            items: [{ id: 48121, target: 'logs', status: 'sent', attempts: 1, nextAttemptAt: null, lastStatus: 204, lastError: null, sender: 'key:9a1b…', createdAt: '2026-12-20T03:00:00.000Z', doneAt: '2026-12-20T03:00:00.300Z', preview: '{"content":"Player…' }],
          },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok({ items: await repo.listMessages(gameId, parseInput(S.MessagesQuery, req.query)) }, req.id);
    },
  );

  app.get(
    '/messages/:id',
    {
      preHandler: [requireGame('relay:send')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: 'One message and how its delivery went (status pending, sent or failed). Lets a game server check the id POST /relay/:target returned.',
          params: { gameId: P.gameId, id: 'Message id (path).' },
          responseExample: { id: 48121, target: 'logs', status: 'sent', attempts: 1, nextAttemptAt: null, lastStatus: 204, lastError: null, sender: 'key:9a1b…', createdAt: '2026-12-20T03:00:00.000Z', doneAt: '2026-12-20T03:00:00.300Z', preview: '{"content":"Player…' },
        },
      },
    },
    async (req) => {
      const { gameId, id } = parseInput(S.MessageParams, req.params);
      const m = await repo.getMessage(gameId, id);
      if (!m) throw Errors.notFound('No such message (delivered and failed ones are kept 24 hours).');
      return ok(m, req.id);
    },
  );

  app.post(
    '/messages/:id/retry',
    {
      preHandler: [requireGame('relay:write')],
      config: {
        docs: {
          group: 'Webhook relay',
          summary: 'Send a failed message again (its attempts start over).',
          params: { gameId: P.gameId, id: 'Message id (path).' },
          responseExample: { id: 48121, target: 'logs', status: 'pending', attempts: 0, nextAttemptAt: '2026-12-20T03:05:00.000Z', lastStatus: 400, lastError: 'HTTP 400', sender: 'key:9a1b…', createdAt: '2026-12-20T03:00:00.000Z', doneAt: null, preview: '{"content":"Player…' },
        },
      },
    },
    async (req) => {
      const { gameId, id } = parseInput(S.MessageParams, req.params);
      const m = await repo.retry(gameId, id);
      if (!m) throw Errors.notFound('Only a failed message can be sent again.');
      nudge();
      return ok(m, req.id);
    },
  );
}
