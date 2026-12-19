import type { Redis } from 'ioredis';
import type { Interaction } from './discord.commands';
import { t } from './discord.i18n';
import type { BotRuntime } from './discord.repository';

/**
 * Public bots answer anyone in the server, so before running a command we check the game's
 * rules: allowed channels and roles (per command, or "*" for all), then per-person limits
 * (cooldown between commands and a cap per minute). Returns the refusal to show, or null.
 */
export async function checkAccess(redis: Redis | undefined, gameId: string, bot: BotRuntime, name: string, i: Interaction): Promise<string | null> {
  if (!i.guild_id) return t(i.locale, 'error.guildOnly');

  const rule = bot.access[name] ?? bot.access['*'];
  if (rule) {
    if (rule.channels.length && !rule.channels.includes(i.channel_id ?? '')) {
      return t(i.locale, 'error.wrongChannel', { channels: rule.channels.map((c) => `<#${c}>`).join(', ') });
    }
    if (rule.roles.length) {
      const mine = new Set(i.member?.roles ?? []);
      if (!rule.roles.some((r) => mine.has(r))) {
        return t(i.locale, 'error.missingRole', { roles: rule.roles.map((r) => `<@&${r}>`).join(', ') });
      }
    }
  }

  const userId = i.member?.user?.id ?? i.user?.id;
  if (!redis || !userId) return null;
  try {
    const base = `discord:limit:${gameId}:${userId}`;
    if (bot.cooldownSeconds > 0) {
      const set = await redis.set(`${base}:cd`, '1', 'EX', bot.cooldownSeconds, 'NX');
      if (set === null) {
        const left = Math.max(1, await redis.ttl(`${base}:cd`));
        return t(i.locale, 'error.cooldown', { seconds: left });
      }
    }
    const minuteKey = `${base}:m:${Math.floor(Date.now() / 60_000)}`;
    const count = await redis.incr(minuteKey);
    if (count === 1) await redis.expire(minuteKey, 70);
    if (count > bot.perMinute) return t(i.locale, 'error.tooMany');
  } catch {
    // Redis down: keep answering rather than locking everyone out.
  }
  return null;
}
