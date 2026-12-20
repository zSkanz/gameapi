import { z } from 'zod';
import { GAME_ID_REGEX, IDEMPOTENCY_KEY_REGEX } from '../../core/constants';
import { AppError } from '../../core/errors/app-error';

/** A game may keep this many targets (panel ones plus those created by direct Discord sends). */
export const MAX_TARGETS_PER_GAME = 50;
/** Messages waiting per game. Past this a send gets RELAY_QUEUE_FULL (429) instead of piling up. */
export const MAX_PENDING_PER_GAME = 1_000;
/** Largest message accepted. Discord's own ceiling (2000 + 6000 characters) fits comfortably. */
export const SEND_BODY_LIMIT = 64 * 1024;
/** Attempts before a message is given up on (429s do not count: they are waits, not failures). */
export const MAX_ATTEMPTS = 6;
/** Delivered and failed messages are kept this long for the panel, then deleted. */
export const RETENTION_HOURS = 24;

/** Names a target cannot take: they are the module's own route segments. */
export const RESERVED_NAMES = new Set(['targets', 'messages', 'discord']);
export const TARGET_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
const TargetName = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .pipe(
    z
      .string()
      .regex(TARGET_NAME_REGEX, 'A target name is 1-48 lower-case letters, digits, - or _, starting with a letter or digit.')
      .refine((s) => !RESERVED_NAMES.has(s), 'That name is reserved. Pick another.'),
  );
export const TargetParams = GameParams.extend({ target: TargetName });
export const DirectParams = GameParams.extend({
  webhookId: z.string().regex(/^\d{5,25}$/, 'Not a Discord webhook id.'),
  token: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/, 'Not a Discord webhook token.'),
});
export const MessageParams = GameParams.extend({ id: z.coerce.number().int().positive() });

export const SendQuery = z.object({
  // Discord: post into a thread of a forum or text channel. Same name Discord uses.
  thread_id: z.string().regex(/^\d{5,25}$/, 'thread_id must be a Discord id.').optional(),
  threadId: z.string().regex(/^\d{5,25}$/, 'threadId must be a Discord id.').optional(),
});

export const PutTargetBody = z
  .object({
    url: z.string().min(1).max(500).optional(),
    enabled: z.boolean().optional(),
    allowMentions: z.boolean().optional(),
    username: z.string().trim().min(1).max(80).nullable().optional(),
    avatarUrl: z.string().url().max(500).nullable().optional(),
    /** generic targets: make a new signing secret (the old one stops verifying at once). */
    rotateSecret: z.boolean().optional(),
  })
  .strict();
export type PutTargetBody = z.infer<typeof PutTargetBody>;

export const MessagesQuery = z.object({
  target: TargetName.optional(),
  status: z.enum(['pending', 'sent', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const IdemKey = z.string().regex(IDEMPOTENCY_KEY_REGEX);

// ---------------------------------------------------------------- Discord payloads

const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);

/** A Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>), or null. */
export function parseDiscordWebhook(raw: string): { id: string; token: string } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !DISCORD_HOSTS.has(u.hostname)) return null;
  const m = /^\/api(?:\/v\d+)?\/webhooks\/(\d{5,25})\/([A-Za-z0-9_-]{20,128})\/?$/.exec(u.pathname);
  return m ? { id: m[1]!, token: m[2]! } : null;
}

export const discordUrl = (id: string, token: string) => `https://discord.com/api/webhooks/${id}/${token}`;

const invalid = (message: string) => new AppError('RELAY_INVALID_PAYLOAD', 400, message);
const len = (v: unknown) => (typeof v === 'string' ? Array.from(v).length : 0);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Check a Discord webhook body against Discord's limits BEFORE queueing it.
 *
 * Discord answers an oversized message with a 400 minutes later, when the game server has long
 * moved on; here the game hears about it in the response, with the reason. Files are not
 * supported (the relay forwards JSON only): link to the image in an embed instead.
 */
export function validateDiscordBody(body: unknown): Record<string, unknown> {
  if (!isObj(body)) throw invalid('A Discord message is a JSON object, such as { "content": "Hello" }.');
  const content = body.content;
  if (content !== undefined && content !== null && typeof content !== 'string') throw invalid('content must be text.');
  if (len(content) > 2000) throw invalid(`content is ${len(content)} characters; Discord allows 2000.`);
  if (body.username !== undefined && (typeof body.username !== 'string' || len(body.username) > 80)) throw invalid('username must be text of at most 80 characters.');
  if (body.avatar_url !== undefined && typeof body.avatar_url !== 'string') throw invalid('avatar_url must be text.');
  if (body.tts !== undefined && typeof body.tts !== 'boolean') throw invalid('tts must be true or false.');

  const embeds = body.embeds;
  if (embeds !== undefined && embeds !== null) {
    if (!Array.isArray(embeds) || !embeds.every(isObj)) throw invalid('embeds must be a list of objects.');
    if (embeds.length > 10) throw invalid(`There are ${embeds.length} embeds; Discord allows 10 per message.`);
    let total = 0;
    for (const [i, e] of embeds.entries()) {
      const where = `embeds[${i}]`;
      if (len(e.title) > 256) throw invalid(`${where}.title is longer than 256 characters.`);
      if (len(e.description) > 4096) throw invalid(`${where}.description is longer than 4096 characters.`);
      const fields = e.fields;
      if (fields !== undefined) {
        if (!Array.isArray(fields) || !fields.every(isObj)) throw invalid(`${where}.fields must be a list of objects.`);
        if (fields.length > 25) throw invalid(`${where} has ${fields.length} fields; Discord allows 25.`);
        for (const [j, f] of fields.entries()) {
          if (typeof f.name !== 'string' || typeof f.value !== 'string' || f.name === '' || f.value === '') {
            throw invalid(`${where}.fields[${j}] needs a non-empty name and value (text).`);
          }
          if (len(f.name) > 256) throw invalid(`${where}.fields[${j}].name is longer than 256 characters.`);
          if (len(f.value) > 1024) throw invalid(`${where}.fields[${j}].value is longer than 1024 characters.`);
          total += len(f.name) + len(f.value);
        }
      }
      const footer = isObj(e.footer) ? e.footer.text : undefined;
      const author = isObj(e.author) ? e.author.name : undefined;
      if (len(footer) > 2048) throw invalid(`${where}.footer.text is longer than 2048 characters.`);
      if (len(author) > 256) throw invalid(`${where}.author.name is longer than 256 characters.`);
      total += len(e.title) + len(e.description) + len(footer) + len(author);
    }
    if (total > 6000) throw invalid(`The embeds have ${total} characters in all; Discord allows 6000.`);
  }

  const hasContent = typeof content === 'string' && content.trim() !== '';
  const hasEmbeds = Array.isArray(embeds) && embeds.length > 0;
  if (!hasContent && !hasEmbeds && body.poll === undefined && body.components === undefined) {
    throw invalid('The message is empty: send content, embeds or a poll.');
  }
  return body;
}

/** The body as Discord will receive it: the target's defaults filled in, mentions tamed. */
export function prepareDiscordBody(
  body: Record<string, unknown>,
  target: { allowMentions: boolean; username: string | null; avatarUrl: string | null },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  if (out.username === undefined && target.username) out.username = target.username;
  if (out.avatar_url === undefined && target.avatarUrl) out.avatar_url = target.avatarUrl;
  // Off by default: a chat message relayed from a player ("@everyone free robux") must not ping
  // a whole server. The panel can allow it per target.
  if (!target.allowMentions) out.allowed_mentions = { parse: [] };
  return out;
}

/** A generic target accepts any JSON object or list. */
export function validateGenericBody(body: unknown): unknown {
  if (body === null || typeof body !== 'object') throw invalid('Send a JSON object or list.');
  return body;
}
