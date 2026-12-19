import type { Pool } from 'pg';
import { AppError } from '../../core/errors/app-error';
import type { Access, Builtin, CustomCommand, PutBotBody } from './discord.schemas';

/** What the panel sees. The token never comes back: only whether one is stored. */
export interface BotInfo {
  applicationId: string;
  publicKey: string;
  hasToken: boolean;
  guildId: string | null;
  enabled: boolean;
  permissions: string[];
  builtins: Record<Builtin, boolean>;
  commands: CustomCommand[];
  access: Access;
  cooldownSeconds: number;
  perMinute: number;
  language: string;
  imageHelp: string | null;
  interactions: number;
  lastInteractionAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  updatedAt: string;
}

/** What answering an interaction needs. */
export interface BotRuntime {
  applicationId: string;
  publicKey: string;
  enabled: boolean;
  permissions: string[];
  builtins: Record<Builtin, boolean>;
  commands: CustomCommand[];
  access: Access;
  cooldownSeconds: number;
  perMinute: number;
  language: string;
  imageHelp: string | null;
}

type Row = Record<string, any>;
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

const toInfo = (r: Row): BotInfo => ({
  applicationId: r.application_id,
  publicKey: r.public_key,
  hasToken: r.has_token,
  guildId: r.guild_id,
  enabled: r.enabled,
  permissions: r.permissions,
  builtins: r.builtins,
  commands: r.commands,
  access: r.access,
  cooldownSeconds: r.cooldown_seconds,
  perMinute: r.per_minute,
  language: r.language,
  imageHelp: r.image_help,
  interactions: Number(r.interactions),
  lastInteractionAt: iso(r.last_interaction_at),
  lastError: r.last_error,
  lastErrorAt: iso(r.last_error_at),
  lastSyncAt: iso(r.last_sync_at),
  lastSyncError: r.last_sync_error,
  updatedAt: iso(r.updated_at)!,
});

const INFO_COLS = `application_id, public_key, (bot_token IS NOT NULL) AS has_token, guild_id, enabled, permissions, builtins, commands,
  access, cooldown_seconds, per_minute, language, image_help, interactions, last_interaction_at, last_error, last_error_at, last_sync_at, last_sync_error, updated_at`;

export const botNotFound = () => new AppError('DISCORD_BOT_NOT_FOUND', 404, 'This game has no Discord bot linked yet.');
const RUNTIME_CACHE_MS = 10_000;

export class DiscordRepository {
  private readonly runtime = new Map<string, { at: number; bot: BotRuntime | null }>();

  constructor(private readonly pg: Pool) {}

  async get(gameId: string): Promise<BotInfo | null> {
    const r = await this.pg.query(`SELECT ${INFO_COLS} FROM discord_bot WHERE game_id = $1`, [gameId]);
    return r.rows[0] ? toInfo(r.rows[0]) : null;
  }

  async getRuntime(gameId: string): Promise<BotRuntime | null> {
    const hit = this.runtime.get(gameId);
    if (hit && Date.now() - hit.at < RUNTIME_CACHE_MS) return hit.bot;
    const r = await this.pg.query(
      `SELECT application_id, public_key, enabled, permissions, builtins, commands, access, cooldown_seconds, per_minute, language, image_help
         FROM discord_bot WHERE game_id = $1`,
      [gameId],
    );
    const row = r.rows[0];
    const bot = row
      ? { applicationId: row.application_id, publicKey: row.public_key, enabled: row.enabled, permissions: row.permissions, builtins: row.builtins, commands: row.commands,
          access: row.access, cooldownSeconds: row.cooldown_seconds, perMinute: row.per_minute,
          language: row.language, imageHelp: row.image_help }
      : null;
    if (this.runtime.size > 5000) this.runtime.clear();
    this.runtime.set(gameId, { at: Date.now(), bot });
    return bot;
  }

  /** Secret: only for registering commands. */
  async token(gameId: string): Promise<{ applicationId: string; botToken: string | null; guildId: string | null } | null> {
    const r = await this.pg.query(`SELECT application_id, bot_token, guild_id FROM discord_bot WHERE game_id = $1`, [gameId]);
    return r.rows[0] ? { applicationId: r.rows[0].application_id, botToken: r.rows[0].bot_token, guildId: r.rows[0].guild_id } : null;
  }

  async put(gameId: string, b: PutBotBody, actor: string): Promise<{ bot: BotInfo; created: boolean }> {
    const keepToken = b.botToken === undefined;
    try {
      const r = await this.pg.query(
        `INSERT INTO discord_bot (game_id, application_id, public_key, bot_token, guild_id, enabled, permissions, builtins, commands, created_by,
                                  access, cooldown_seconds, per_minute, language, image_help)
         VALUES ($1, $2, lower($3), $4, $5, COALESCE($6, true),
                 COALESCE($7, '{images:read,images:write,groups:read,rap:read,scripts:run}'::text[]),
                 COALESCE($8::jsonb, '{"image": true, "leaderboard": true, "rap": true}'::jsonb), COALESCE($9::jsonb, '[]'::jsonb), $10,
                 COALESCE($13::jsonb, '{}'::jsonb), COALESCE($14, 3), COALESCE($15, 10), COALESCE($16, 'auto'), $17)
         ON CONFLICT (game_id) DO UPDATE SET
           application_id = EXCLUDED.application_id,
           public_key = EXCLUDED.public_key,
           bot_token = CASE WHEN $11 THEN discord_bot.bot_token ELSE EXCLUDED.bot_token END,
           guild_id = CASE WHEN $12 THEN discord_bot.guild_id ELSE EXCLUDED.guild_id END,
           enabled = COALESCE($6, discord_bot.enabled),
           permissions = COALESCE($7, discord_bot.permissions),
           builtins = COALESCE($8::jsonb, discord_bot.builtins),
           commands = COALESCE($9::jsonb, discord_bot.commands),
           access = COALESCE($13::jsonb, discord_bot.access),
           cooldown_seconds = COALESCE($14, discord_bot.cooldown_seconds),
           per_minute = COALESCE($15, discord_bot.per_minute),
           language = COALESCE($16, discord_bot.language),
           image_help = CASE WHEN $18 THEN discord_bot.image_help ELSE EXCLUDED.image_help END,
           updated_at = now()
         RETURNING ${INFO_COLS}, (xmax = 0) AS created`,
        [
          gameId, b.applicationId, b.publicKey, b.botToken ?? null, b.guildId ?? null, b.enabled ?? null, b.permissions ?? null,
          b.builtins ? JSON.stringify(b.builtins) : null, b.commands ? JSON.stringify(b.commands) : null, actor, keepToken, b.guildId === undefined,
          b.access ? JSON.stringify(b.access) : null, b.cooldownSeconds ?? null, b.perMinute ?? null,
          b.language ?? null, b.imageHelp || null, b.imageHelp === undefined,
        ],
      );
      this.runtime.delete(gameId);
      return { bot: toInfo(r.rows[0]), created: r.rows[0].created };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new AppError('DISCORD_APP_IN_USE', 409, 'That Discord application is already linked to another game. Create one bot per game.');
      }
      throw err;
    }
  }

  async remove(gameId: string): Promise<void> {
    const r = await this.pg.query(`DELETE FROM discord_bot WHERE game_id = $1`, [gameId]);
    this.runtime.delete(gameId);
    if (r.rowCount === 0) throw botNotFound();
  }

  async recordSync(gameId: string, error: string | null): Promise<void> {
    await this.pg.query(`UPDATE discord_bot SET last_sync_at = now(), last_sync_error = $2 WHERE game_id = $1`, [gameId, error]);
  }

  /** Fire-and-forget, like script stats. */
  recordInteraction(gameId: string, error: string | null): void {
    this.pg
      .query(
        `UPDATE discord_bot SET interactions = interactions + 1, last_interaction_at = now(),
           last_error = COALESCE($2, last_error), last_error_at = CASE WHEN $2::text IS NULL THEN last_error_at ELSE now() END
          WHERE game_id = $1`,
        [gameId, error],
      )
      .catch(() => undefined);
  }
}
