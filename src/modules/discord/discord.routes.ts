import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import { requireGame } from '../../core/http/guards';
import { actorId, type Principal } from '../../core/auth/principal';
import { AppError, Errors } from '../../core/errors/app-error';
import { GAME_ID_REGEX } from '../../core/constants';
import { grantInternal, INTERNAL_HEADER } from '../../core/auth/internal-calls';
import { botNotFound, type DiscordRepository } from './discord.repository';
import { discordCall, discordError, editOriginal, verifyInteraction } from './discord.api';
import { builtinByName, commandPayload, copyAnswer, runBuiltin, scriptFailure, scriptOptions, scriptReply, userOf, type ApiResult, type CallApi, type Interaction, type Reply } from './discord.commands';
import { answerLocale, t } from './discord.i18n';
import { checkAccess } from './discord.access';
import * as S from './discord.schemas';

const INFO = {
  applicationId: '1234567890123456789', publicKey: 'a1b2…', hasToken: true, guildId: null, enabled: true,
  permissions: ['images:read', 'images:write', 'groups:read', 'rap:read', 'scripts:run'],
  builtins: { image: true, leaderboard: true, rap: true },
  commands: [{ name: 'daily', description: 'Claim your daily reward', scriptId: 'rewards', path: '/daily', ephemeral: true, options: [] }],
  access: { '*': { roles: [], channels: ['1100000000000000001'] }, image: { roles: ['1200000000000000002'], channels: [] } },
  cooldownSeconds: 3, perMinute: 10, language: 'auto', imageHelp: 'Open Guild → Emblem → Image code',
  interactions: 1520, lastInteractionAt: '2026-12-18T12:00:00.000Z', lastError: null, lastErrorAt: null, lastSyncAt: '2026-12-18T11:00:00.000Z', lastSyncError: null,
  updatedAt: '2026-12-18T11:00:00.000Z', interactionsUrl: 'https://api.yourgame.com/v1/discord/interactions/sword-sim',
};

/** Where Discord must send this game's interactions. */
export const interactionsPath = (gameId: string) => `/v1/discord/interactions/${encodeURIComponent(gameId)}`;

/**
 * Settings, mounted at /v1/games/:gameId/discord-bot (and in the panel). Linking a bot is game
 * administration: it needs games:manage, like the webhook and Roblox settings.
 */
export function registerDiscordSettingsRoutes(app: FastifyInstance, repo: DiscordRepository): void {
  const P = { gameId: 'Game identifier (path).' };
  const withUrl = (req: FastifyRequest, gameId: string, bot: object) => ({ ...bot, interactionsUrl: `${publicOrigin(req)}${interactionsPath(gameId)}` });

  app.get(
    '/',
    {
      preHandler: [requireGame('games:manage')],
      config: { docs: { group: 'Discord bot', summary: 'The Discord bot linked to this game (never the token), and the Interactions Endpoint URL to paste in the Discord Developer Portal.', params: P, responseExample: INFO } },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const bot = await repo.get(gameId);
      return ok(bot ? withUrl(req, gameId, bot) : { linked: false, interactionsUrl: `${publicOrigin(req)}${interactionsPath(gameId)}` }, req.id);
    },
  );

  app.put(
    '/',
    {
      preHandler: [requireGame('games:manage')],
      config: {
        docs: {
          group: 'Discord bot',
          summary:
            'Link or update this game\'s Discord bot. applicationId and publicKey come from the Developer Portal (General Information); botToken (Bot -> Reset Token) is only needed to register the commands. ' +
            'Omit botToken to keep the stored one. permissions = what the bot may do in this game (a subset of the game-key permissions). ' +
            'commands = custom slash commands, each calling a game script route with POST. ' +
            'Anyone in the server can use the commands unless access limits them: access["<command>"] or access["*"] = { roles, channels } (Discord ids; empty = everyone / everywhere). ' +
            'cooldownSeconds and perMinute are anti-spam limits per Discord user. ' +
            'language: auto (each person\'s Discord language) or en, pt-BR, es-ES; register the commands again after changing it so their descriptions follow. ' +
            'imageHelp: where players type an image code in your game, shown in the /image answer.',
          params: P,
          body: S.PutBotBody,
          requestExample: { applicationId: '1234567890123456789', publicKey: '0f'.repeat(32), botToken: '<your-bot-token>', commands: INFO.commands },
          responseExample: { ...INFO, created: false },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const b = parseBody(S.PutBotBody, req.body);
      if (b.commands) {
        const names = b.commands.map((c) => c.name);
        if (new Set(names).size !== names.length) throw Errors.validation('Two custom commands have the same name.');
        const clash = names.find((n) => builtinByName(n));
        if (clash) throw Errors.validation(`"${clash}" is a built-in command. Pick another name.`);
      }
      if (b.access) {
        const custom = b.commands ?? (await repo.get(gameId))?.commands ?? [];
        const unknown = Object.keys(b.access).find((k) => k !== '*' && !builtinByName(k) && !custom.some((c) => c.name === k));
        if (unknown) throw Errors.validation(`Access rule for "${unknown}", which is not one of this bot's commands.`);
      }
      const { bot, created } = await repo.put(gameId, b, actorId(req.principal!));
      return ok({ ...withUrl(req, gameId, bot), created }, req.id);
    },
  );

  app.delete(
    '/',
    {
      preHandler: [requireGame('games:manage')],
      config: { docs: { group: 'Discord bot', summary: 'Unlink the bot. Its commands stop working here; they stay listed in Discord until you remove the application or its Interactions Endpoint URL.', params: P, responseExample: { deleted: true } } },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      await repo.remove(gameId);
      return ok({ deleted: true }, req.id);
    },
  );

  app.post(
    '/sync',
    {
      preHandler: [requireGame('games:manage')],
      config: {
        docs: {
          group: 'Discord bot',
          summary:
            'Register the bot\'s slash commands with Discord (replaces the whole list). With a guildId they appear in that server at once; without one they are global and can take up to an hour to show.',
          params: P,
          responseExample: { registered: ['image', 'leaderboard', 'rap', 'daily'], scope: 'global' },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const [secret, bot] = await Promise.all([repo.token(gameId), repo.get(gameId)]);
      if (!secret || !bot) throw botNotFound();
      if (!secret.botToken) throw new AppError('DISCORD_TOKEN_MISSING', 400, 'Save the bot token first (Developer Portal -> Bot -> Reset Token). It is only used to register commands.');
      const commands = commandPayload(bot.builtins, bot.commands, bot.language);
      const path = secret.guildId
        ? `/applications/${secret.applicationId}/guilds/${secret.guildId}/commands`
        : `/applications/${secret.applicationId}/commands`;
      const r = await discordCall('PUT', path, { botToken: secret.botToken, body: commands });
      if (!r.ok) {
        const msg = discordError(r);
        await repo.recordSync(gameId, msg);
        throw new AppError('DISCORD_SYNC_FAILED', 502, `Discord did not accept the commands: ${msg}`);
      }
      await repo.recordSync(gameId, null);
      return ok({ registered: commands.map((c) => c.name as string), scope: secret.guildId ? 'guild' : 'global' }, req.id);
    },
  );
}

/** The public origin people reach this API at (behind Caddy: X-Forwarded-* when trusted). */
function publicOrigin(req: FastifyRequest): string {
  return `${req.protocol}://${req.host}`;
}

/**
 * The endpoint Discord calls: POST /v1/discord/interactions/:gameId. Public (Discord has no API
 * key); every request must carry a valid Ed25519 signature from the game's own application.
 */
export async function discordInteractionsPlugin(app: FastifyInstance, opts: { repo: DiscordRepository }): Promise<void> {
  const { repo } = opts;

  // The signature covers the exact bytes Discord sent: keep them. Scoped to this plugin.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as FastifyRequest & { rawBody?: string }).rawBody = body as string;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch {
      done(Errors.validation('Invalid JSON.'), undefined);
    }
  });

  app.post(
    '/interactions/:gameId',
    {
      bodyLimit: 256 * 1024,
      config: {
        public: true,
        docs: {
          group: 'Discord bot',
          summary:
            'Discord\'s Interactions Endpoint for one game. Paste this URL in the Developer Portal (General Information -> Interactions Endpoint URL). Requests without a valid Discord signature get 401.',
          params: { gameId: 'Game identifier (path).' },
        },
      },
    },
    async (req, reply) => {
      const gameId = (req.params as { gameId: string }).gameId;
      if (!GAME_ID_REGEX.test(gameId)) throw Errors.notFound();
      const bot = await repo.getRuntime(gameId);
      if (!bot) throw Errors.notFound('No Discord bot is linked to this game.');

      const sig = req.headers['x-signature-ed25519'];
      const ts = req.headers['x-signature-timestamp'];
      const raw = (req as FastifyRequest & { rawBody?: string }).rawBody ?? '';
      if (typeof sig !== 'string' || typeof ts !== 'string' || !verifyInteraction(bot.publicKey, sig, ts, raw)) {
        reply.code(401);
        return { error: 'invalid request signature' };
      }
      const body = req.body as Interaction;
      if (body.application_id !== bot.applicationId) {
        reply.code(401);
        return { error: 'wrong application' };
      }

      // Answers speak the game's language, or each person's own ('auto').
      const i: Interaction = { ...body, locale: answerLocale(bot.language, body.locale) ?? 'en' };

      // Discord's raw protocol, not our envelope: { type, data }.
      if (i.type === 1) return { type: 1 }; // PING -> PONG
      if (i.type === 3) {
        // a button on one of our messages ("Copy code")
        const copy = copyAnswer(i);
        return { type: 4, data: copy ?? { content: t(i.locale, 'error.generic'), flags: 64 } };
      }
      if (i.type !== 2) return { type: 4, data: { content: t(i.locale, 'error.generic'), flags: 64 } };
      if (!bot.enabled) return { type: 4, data: { content: t(i.locale, 'error.disabled'), flags: 64 } };

      const name = i.data?.name ?? '';
      const builtin = builtinByName(name);
      const custom = builtin ? undefined : bot.commands.find((c) => c.name === name);
      if ((builtin && !bot.builtins[builtin]) || (!builtin && !custom)) {
        return { type: 4, data: { content: t(i.locale, 'error.unknownCommand'), flags: 64 } };
      }
      const refusal = await checkAccess(app.redis, gameId, bot, name, i);
      if (refusal) return { type: 4, data: { content: refusal, flags: 64, allowed_mentions: { parse: [] } } };

      // Answer "thinking…" now (Discord allows 3 s), then do the work and edit that message.
      const ephemeral = custom?.ephemeral ?? false;
      void (async () => {
        let error: string | null = null;
        let message: Reply;
        try {
          const call = await apiCaller(app, gameId, bot.permissions);
          if (builtin) {
            message = await runBuiltin(builtin, i, call.call, { imageHelp: bot.imageHelp });
          } else {
            const user = userOf(i);
            const r = await call.call('POST', `/scripts/${encodeURIComponent(custom!.scriptId)}/run${custom!.path === '/' ? '' : custom!.path}`, {
              command: name,
              options: scriptOptions(i),
              user: { id: user.id, username: user.username ?? null, globalName: user.global_name ?? null },
              guildId: i.guild_id ?? null,
              channelId: i.channel_id ?? null,
              locale: i.locale ?? null,
            });
            message = r.ok ? scriptReply(r.data, ephemeral) : scriptFailure(i, r);
          }
          call.done();
          if (message.embeds?.some((e) => (e.color as number) === 0xed4245)) error = message.embeds[0]?.description as string;
        } catch (err) {
          error = (err as Error).message;
          message = { content: t(i.locale, 'error.generic'), allowed_mentions: { parse: [] } };
        }
        const { flags: _flags, ...edit } = message; // visibility was fixed when deferring
        const sent = await editOriginal(i.application_id, i.token, edit);
        if (!sent.ok) error = `Could not answer on Discord: ${discordError(sent)}`;
        repo.recordInteraction(gameId, error);
        if (error) req.log.warn({ gameId, command: name, error }, 'discord command failed');
      })();
      return { type: 5, data: ephemeral ? { flags: 64 } : {} };
    },
  );
}

/** Call this game's API as the bot: a principal holding exactly the bot's permissions, pinned to the game. */
async function apiCaller(app: FastifyInstance, gameId: string, permissions: string[]): Promise<{ call: CallApi; done: () => void }> {
  const game = await app.games.get(gameId);
  if (!game) throw new Error('game not found');
  const principal: Principal = {
    kind: 'api_key',
    id: `discord-bot:${gameId}`,
    label: 'Discord bot',
    global: new Set(),
    projects: new Map([[game.projectId, new Set(permissions)]]),
    homeProjectId: game.projectId,
    gameId,
  };
  const grant = grantInternal(principal, gameId, 60_000);
  let n = 0;
  const call: CallApi = async (method, path, body) => {
    const res = await app.inject({
      method: method as 'GET',
      url: `/v1/games/${encodeURIComponent(gameId)}${path}`,
      headers: {
        [INTERNAL_HEADER]: grant.token,
        'idempotency-key': `discord-${grant.token.slice(0, 16)}-${++n}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    let parsed: any;
    try {
      parsed = res.json();
    } catch {
      return { ok: false, status: res.statusCode, error: { code: 'API_ERROR', message: `HTTP ${res.statusCode}` } } satisfies ApiResult;
    }
    return parsed?.ok ? { ok: true, status: res.statusCode, data: parsed.data } : { ok: false, status: res.statusCode, error: parsed?.error };
  };
  return { call, done: grant.revoke };
}
