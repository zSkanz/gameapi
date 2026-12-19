import { BUILTINS, type Builtin, type CustomCommand, type OptionType } from './discord.schemas';
import { localizations, t, hasKey, type MessageKey } from './discord.i18n';

/** Discord application command option types. */
const OPTION_TYPE: Record<OptionType, number> = { string: 3, integer: 4, boolean: 5, user: 6, number: 10, attachment: 11 };
const EPHEMERAL = 64;
const COLOUR = { ok: 0x5865f2, good: 0x2ecc71, warn: 0xf1c40f, bad: 0xed4245 };

/**
 * A command or option name/description. With language 'auto' the English text plus Discord
 * localizations from the catalog; with a fixed language, that language's text only.
 */
let registering = 'auto';
const named = (prefix: string) => {
  const nameKey = `${prefix}.name` as MessageKey;
  const descKey = `${prefix}.description` as MessageKey;
  if (registering !== 'auto') return { name: t('en', nameKey), description: t(registering, descKey) };
  const nl = localizations(nameKey);
  const dl = localizations(descKey);
  return {
    name: t('en', nameKey),
    ...(nl ? { name_localizations: nl } : {}),
    description: t('en', descKey),
    ...(dl ? { description_localizations: dl } : {}),
  };
};

/** Built-in commands, the same for every game. Words come from discord.i18n.ts. */
export function builtinCommand(name: Builtin, language = 'auto'): Record<string, unknown> {
  registering = language;
  try {
    return builtinShape(name);
  } finally {
    registering = 'auto';
  }
}
function builtinShape(name: Builtin): Record<string, unknown> {
  switch (name) {
    case 'image':
      return {
        ...named('cmd.image'),
        options: [
          { type: OPTION_TYPE.attachment, ...named('cmd.image.file'), required: true },
          { type: OPTION_TYPE.string, ...named('cmd.image.label'), required: false, max_length: 100 },
        ],
      };
    case 'leaderboard':
      return {
        ...named('cmd.leaderboard'),
        options: [
          { type: OPTION_TYPE.string, ...named('cmd.leaderboard.by'), required: true, max_length: 100 },
          { type: OPTION_TYPE.string, ...named('cmd.leaderboard.kind'), required: false, max_length: 32 },
          { type: OPTION_TYPE.integer, ...named('cmd.leaderboard.top'), required: false, min_value: 1, max_value: 25 },
        ],
      };
    case 'rap':
      return { ...named('cmd.rap'), options: [{ type: OPTION_TYPE.string, ...named('cmd.rap.item'), required: true, max_length: 128 }] };
  }
}

/** Option names as Discord sends them back (always the default, English, names). */
const OPT = {
  file: t('en', 'cmd.image.file.name'),
  label: t('en', 'cmd.image.label.name'),
  by: t('en', 'cmd.leaderboard.by.name'),
  kind: t('en', 'cmd.leaderboard.kind.name'),
  top: t('en', 'cmd.leaderboard.top.name'),
  item: t('en', 'cmd.rap.item.name'),
};

/** Which built-in a command name is, or null. */
export function builtinByName(name: string): Builtin | null {
  for (const b of BUILTINS) if (t('en', `cmd.${b}.name` as MessageKey) === name) return b;
  return null;
}

/** Commands live in servers only (no DMs), so role and channel rules always apply. */
const SERVER_ONLY = { contexts: [0], integration_types: [0] };

/** The full command list to register with Discord for one bot. */
export function commandPayload(builtins: Record<Builtin, boolean>, custom: CustomCommand[], language = 'auto'): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const name of BUILTINS) if (builtins[name]) out.push({ ...builtinCommand(name, language), ...SERVER_ONLY });
  for (const c of custom) {
    out.push({
      ...SERVER_ONLY,
      name: c.name,
      description: c.description,
      options: c.options.map((o) => ({ type: OPTION_TYPE[o.type], name: o.name, description: o.description, required: o.required })),
    });
  }
  return out;
}

// ---- running a command ----------------------------------------------------------------------

export interface ApiResult {
  ok: boolean;
  status: number;
  data?: any;
  error?: { code: string; message: string };
}
export type CallApi = (method: string, path: string, body?: unknown) => Promise<ApiResult>;

export interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  locale?: string;
  member?: { user?: DiscordUser; roles?: string[] };
  user?: DiscordUser;
  data?: { name: string; custom_id?: string; component_type?: number; options?: { name: string; type: number; value?: unknown }[]; resolved?: { attachments?: Record<string, any>; users?: Record<string, any> } };
}
interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string | null;
}

export const userOf = (i: Interaction): DiscordUser => i.member?.user ?? i.user ?? { id: '0' };
const opt = (i: Interaction, name: string) => i.data?.options?.find((o) => o.name === name)?.value;
const n = (v: unknown) => (typeof v === 'number' ? v.toLocaleString('en-US') : '-');
/** Neutralise markdown and mentions in values we print. */
const clean = (v: unknown, max = 100) =>
  String(v ?? '')
    .replace(/[\\`*_~|>[\]()#@<]/g, (c) => `\\${c}`)
    .replace(/[\u0000-\u001f]/g, ' ')
    .slice(0, max);

export interface Reply {
  content?: string;
  embeds?: Record<string, unknown>[];
  components?: Record<string, unknown>[];
  flags?: number;
  allowed_mentions: { parse: [] };
}
const reply = (r: Omit<Reply, 'allowed_mentions'>): Reply => ({ ...r, allowed_mentions: { parse: [] } });

/** A friendly line for an API error, in the user's language. */
function failure(i: Interaction, r: ApiResult): Reply {
  const key = `error.${r.error?.code ?? ''}`;
  const text = hasKey(key)
    ? t(i.locale, key)
    : `${clean(r.error?.message ?? t(i.locale, 'error.generic'), 300)}${r.error?.code ? ` (\`${clean(r.error.code, 64)}\`)` : ''}`;
  return reply({ embeds: [{ description: `⚠️ ${text}`, color: COLOUR.bad }] });
}

/** The "Copy code" button: Discord bots cannot write to the clipboard, so the button answers
 * (only to whoever pressed it) with the bare code, which copies cleanly with one long-press. */
export const COPY_PREFIX = 'gameapi:copy:';
export function copyAnswer(i: Interaction): Reply | null {
  const id = i.data?.custom_id ?? '';
  if (!id.startsWith(COPY_PREFIX)) return null;
  const code = id.slice(COPY_PREFIX.length).replace(/[^0-9A-Za-z]/g, '').slice(0, 16);
  return reply({ content: `${t(i.locale, 'image.copyHint')}\n${code}`, flags: EPHEMERAL });
}

export interface BuiltinOptions {
  /** Game-specific step 2 for /image, e.g. "Open Guild → Emblem → Image code". */
  imageHelp?: string | null;
}

export async function runBuiltin(name: Builtin, i: Interaction, call: CallApi, opts: BuiltinOptions = {}): Promise<Reply> {
  const L = i.locale;
  const user = userOf(i);

  if (name === 'image') {
    const attId = opt(i, OPT.file);
    const att = typeof attId === 'string' ? i.data?.resolved?.attachments?.[attId] : undefined;
    if (!att?.url) return reply({ content: t(L, 'image.attach') });
    const label = opt(i, OPT.label);
    const r = await call('POST', '/images', { url: att.url, uploaderId: `discord:${user.id}`, ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 100) } : {}) });
    if (!r.ok) return failure(i, r);
    const d = r.data;
    const pending = d.status === 'pending';
    const rejected = d.status === 'rejected';
    const code = clean(d.code, 16);
    const unix = d.expiresAt ? Math.floor(Date.parse(d.expiresAt) / 1000) : null;
    const lines: string[] = [];
    if (rejected) {
      lines.push(t(L, 'image.rejectedNote'));
    } else {
      lines.push(`**${t(L, 'image.yourCode')}**`, '```', code, '```');
      if (pending) lines.push(t(L, 'image.pendingNote'), '');
      lines.push(
        `**${t(L, 'image.howTo')}**`,
        `1. ${t(L, 'image.step1')}`,
        `2. ${opts.imageHelp ? clean(opts.imageHelp, 300).replace(/\\([>\-→])/g, '$1') : t(L, 'image.step2')}`,
        `3. ${t(L, 'image.step3')}`,
      );
    }
    if (Array.isArray(d.replaced) && d.replaced.length) {
      lines.push('', t(L, 'image.replaced', { codes: d.replaced.map((c: string) => `\`${clean(c, 10)}\``).join(', ') }));
    } else if (d.duplicate) {
      lines.push('', t(L, 'image.duplicate'));
    }
    const expires = rejected
      ? []
      : [{
          name: t(L, 'image.expires'),
          value: unix === null ? t(L, 'image.never') : pending ? t(L, 'image.expiresAfterApproval') : t(L, 'image.expiresValue', { relative: `<t:${unix}:R>`, time: `<t:${unix}:t>` }),
          inline: true,
        }];
    return reply({
      embeds: [
        {
          title: t(L, rejected ? 'image.title.rejected' : pending ? 'image.title.pending' : 'image.title.ready'),
          description: lines.join('\n'),
          color: rejected ? COLOUR.bad : pending ? COLOUR.warn : COLOUR.good,
          thumbnail: { url: att.url },
          fields: [...expires, { name: t(L, 'image.size'), value: `${d.width}×${d.height}`, inline: true }],
          footer: { text: t(L, 'image.footer', { user: (user.global_name ?? user.username ?? '').slice(0, 64) || 'Discord' }) },
        },
      ],
      ...(rejected
        ? {}
        : { components: [{ type: 1, components: [{ type: 2, style: 2, label: t(L, 'image.copy'), emoji: { name: '📋' }, custom_id: `${COPY_PREFIX}${d.code}` }] }] }),
    });
  }

  if (name === 'leaderboard') {
    const by = String(opt(i, OPT.by) ?? '').trim();
    const kind = opt(i, OPT.kind);
    const topV = opt(i, OPT.top);
    const top = typeof topV === 'number' ? topV : 10;
    const q = new URLSearchParams({ by, limit: String(top) });
    if (typeof kind === 'string' && kind.trim()) q.set('kind', kind.trim());
    const r = await call('GET', `/groups/leaderboard?${q}`);
    if (!r.ok) return failure(i, r);
    const items: any[] = r.data.items;
    const medal = (rank: number) => (rank <= 3 ? ['🥇', '🥈', '🥉'][rank - 1] : `\`#${rank}\``);
    return reply({
      embeds: [
        {
          title: `${t(L, 'leaderboard.title', { by: clean(r.data.by, 60) })}${r.data.kind ? ` · ${clean(r.data.kind, 32)}` : ''}`,
          description:
            items.length === 0
              ? t(L, 'leaderboard.empty')
              : items.map((g) => `${medal(g.rank)} **${clean(g.name, 64)}**${g.tag ? ` [${clean(g.tag, 16)}]` : ''} — ${n(g.value)}`).join('\n'),
          color: COLOUR.ok,
          footer: { text: t(L, 'leaderboard.footer', { total: r.data.total }) },
        },
      ],
    });
  }

  // rap
  const item = String(opt(i, OPT.item) ?? '').trim();
  const r = await call('GET', `/rap/${encodeURIComponent(item)}`);
  if (!r.ok) return failure(i, r);
  const d = r.data;
  if (d.rap === null) return reply({ content: t(L, 'rap.none', { item: clean(item) }) });
  return reply({
    embeds: [
      {
        title: t(L, 'rap.title', { item: clean(item, 128) }),
        footer: { text: t(L, 'rap.footer') },
        color: COLOUR.ok,
        fields: [
          { name: 'RAP', value: n(d.rap), inline: true },
          { name: t(L, 'rap.lastPrice'), value: n(d.lastPrice), inline: true },
          { name: t(L, 'rap.sales'), value: n(d.salesCount), inline: true },
        ],
        ...(d.lastSaleAt ? { timestamp: d.lastSaleAt } : {}),
      },
    ],
  });
}

/** Options of a custom command, flattened for the script: attachments and users resolved. */
export function scriptOptions(i: Interaction): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const o of i.data?.options ?? []) {
    if (o.type === OPTION_TYPE.attachment && typeof o.value === 'string') {
      const a = i.data?.resolved?.attachments?.[o.value];
      out[o.name] = a ? { url: a.url, filename: a.filename, contentType: a.content_type ?? null, size: a.size } : null;
    } else if (o.type === OPTION_TYPE.user && typeof o.value === 'string') {
      const u = i.data?.resolved?.users?.[o.value];
      out[o.name] = { id: o.value, username: u?.username ?? null, globalName: u?.global_name ?? null };
    } else {
      out[o.name] = o.value;
    }
  }
  return out;
}

/**
 * Turn what a script returned into a Discord message. A string is the message; an object may
 * carry content, embeds (max 10) and ephemeral; anything else is shown as JSON.
 */
export function scriptReply(data: unknown, ephemeral: boolean): Reply {
  const flags = ephemeral ? EPHEMERAL : undefined;
  if (typeof data === 'string') return reply({ content: data.slice(0, 2000) || '​', ...(flags ? { flags } : {}) });
  if (data && typeof data === 'object' && !Array.isArray(data) && ('content' in data || 'embeds' in data)) {
    const d = data as { content?: unknown; embeds?: unknown; ephemeral?: unknown };
    const eph = typeof d.ephemeral === 'boolean' ? d.ephemeral : ephemeral;
    const embeds = Array.isArray(d.embeds) ? (d.embeds.filter((e) => e && typeof e === 'object').slice(0, 10) as Record<string, unknown>[]) : undefined;
    return reply({
      ...(typeof d.content === 'string' ? { content: d.content.slice(0, 2000) } : {}),
      ...(embeds && embeds.length ? { embeds } : {}),
      ...(eph ? { flags: EPHEMERAL } : {}),
    });
  }
  const json = JSON.stringify(data, null, 2) ?? 'null';
  return reply({ content: `\`\`\`json\n${json.slice(0, 1980)}\n\`\`\``, ...(flags ? { flags } : {}) });
}

export const scriptFailure = (i: Interaction, r: ApiResult) => failure(i, r);
export { EPHEMERAL };
