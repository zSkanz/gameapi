import { RESET_BACKUP_DAYS, RESET_LABEL, type ResetItem } from './reset';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { Errors } from '../../core/errors/app-error';

/**
 * Discord webhook notifications for panel actions.
 *
 * Deliberately only panel actions: the discriminator is `req.panel`, which only the cookie
 * branch of the auth hook sets. A Roblox server decrementing stock 6000 times a minute is not
 * a log entry — the ledger already has it, and Discord would rate-limit us into the ground.
 *
 * This is a NOTIFICATION, not an audit trail. Delivery is fire-and-forget: it never blocks or
 * fails the action it describes, so a missing message means nothing was recorded, not that
 * nothing happened. stock_ledger remains the record.
 */

const DELIVERY_TIMEOUT_MS = 3_000;

// URL safety lives in core so the image module can fetch uploads with the same guard.
export { assertSafeWebhookUrl } from '../../core/http/safe-url';
import { assertSafeWebhookUrl } from '../../core/http/safe-url';

/** Never render the secret back to the browser — the URL IS the credential. */
export function maskWebhookUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}/…`;
  } catch {
    return '…';
  }
}

// ---------------------------------------------------------------- describing an action

interface ActionContext {
  method: string;
  /** The route pattern, e.g. /v1/panel/games/:gameId/stock/:stockKey/adjust */
  routeUrl: string;
  params: Record<string, string | undefined>;
  body: unknown;
  /**
   * The response's `data`, for the few routes whose result is worth showing (the stock after an
   * adjust, the serial number handed out, the new RAP). Read ONLY by the branches that name the
   * fields they want: /keys, /api-keys and /users responses carry secrets, and no generic code
   * path here ever looks at this.
   */
  result?: unknown;
  /** The group named by :groupId, looked up before describing (its name, kind and tag). */
  group?: { name: string; kind: string; tag: string | null } | null;
}

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface Described {
  emoji: string;
  /** Short headline, e.g. "Stock adjusted". */
  title: string;
  /** One sentence after the person's name: "adjusted **sword** by -50". */
  text: string;
  colour: number;
  /** Section of the panel it belongs to, shown in the footer: Stock, Groups, Access… */
  category: string;
  /** Details shown as embed fields. Every value already went through line(). */
  fields: EmbedField[];
  /** Game tab to link to (stock, serial, keys, groups, rap…), or null. */
  tab: string | null;
}

/**
 * The Discord channels a game can split its log into. Each action belongs to exactly one; a
 * channel with no route of its own goes to the main webhook.
 */
export const WEBHOOK_CHANNELS = [
  { channel: 'stock', label: 'Stock', description: 'Stock keys: create, set, adjust, delete, purge.' },
  { channel: 'serial', label: 'Serials', description: 'Serial issuers and numbers handed out by hand.' },
  { channel: 'groups', label: 'Groups', description: 'Guilds and clans: members, roles, treasury, inventory.' },
  { channel: 'rap', label: 'RAP', description: 'Recorded sales and manual RAP corrections.' },
  { channel: 'images', label: 'Images', description: 'Image codes created, approved, rejected or deleted.' },
  { channel: 'codes', label: 'Redeem codes', description: 'Redeem codes created, canceled or deleted in the panel.' },
  { channel: 'scripts', label: 'Scripts', description: 'Game scripts created, edited, turned on or off, or deleted.' },
  { channel: 'keys', label: 'API keys', description: 'Game and project keys created, edited or revoked.' },
  { channel: 'access', label: 'People and roles', description: 'People added or removed, role changes, project settings.' },
  { channel: 'config', label: 'Live config', description: 'Config versions published or staged.' },
  { channel: 'funnels', label: 'Funnels', description: 'Funnels renamed, deleted or purged.' },
  { channel: 'roblox', label: 'Roblox', description: 'Roblox connection and messages sent to live servers.' },
  { channel: 'game', label: 'Game and webhook', description: 'The game itself, this webhook, and anything else.' },
] as const;
export type WebhookChannel = (typeof WEBHOOK_CHANNELS)[number]['channel'];
export const WEBHOOK_CHANNEL_IDS = WEBHOOK_CHANNELS.map((c) => c.channel) as [WebhookChannel, ...WebhookChannel[]];

const CHANNEL_OF: Record<string, WebhookChannel> = {
  Stock: 'stock', Serials: 'serial', Groups: 'groups', RAP: 'rap', Images: 'images', 'Redeem codes': 'codes', Scripts: 'scripts', 'Discord bot': 'config', 'API keys': 'keys', Access: 'access', Project: 'access',
  Config: 'config', Funnels: 'funnels', Roblox: 'roblox', 'Webhook relay': 'game', Status: 'game', Events: 'game',
};
export const channelOf = (category: string): WebhookChannel => CHANNEL_OF[category] ?? 'game';

export const COLOUR = {
  create: 0x2ecc71,
  edit: 0x5865f2,
  economy: 0xf1c40f,
  people: 0x9b59b6,
  danger: 0xed4245,
  destroy: 0x992d22,
  info: 0x99aab5,
};

/**
 * Neutralise Discord markdown in a value we interpolate.
 *
 * Every name below lands inside `**...**`, so a funnel called "**x**" or containing a backtick
 * closes our formatting early and reformats the rest of the line. Cheap to escape, and the
 * alternative — restricting what a game may call its own funnel — is worse.
 */
const md = (v: string): string => v.replace(/([\\*_~`|>[\]()])/g, '\\$1');
const n = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : '?');
const signed = (v: unknown): string => (typeof v === 'number' ? `${v > 0 ? '+' : ''}${n(v)}` : '?');

/**
 * Sanitise ANY value interpolated into a message — the single gate every user-derived string
 * passes through.
 *
 * Strips every control byte, the Unicode line/paragraph separators and the bidi/invisible format
 * controls Discord acts on (U+202A-202E, U+2066-2069, RLM/LRM, ZWSP, BOM — but NOT ZWJ/ZWNJ, which
 * join legitimate emoji), collapses runs to one space, caps length, THEN md-escapes — so a value
 * can never forge a second line or another operator's name, whatever its upstream validation.
 */
export const line = (v: unknown, max = 300): string => {
  const s = typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
  const collapsed = s.replace(/[\x00-\x20\x7F\u0085\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]+/g, ' ').trim();
  // Slice by CODE POINTS, not UTF-16 units: a plain slice can cut a surrogate pair and leave a
  // lone surrogate, which Discord 400s and a fire-and-forget delivery then silently drops.
  return md(Array.from(collapsed).slice(0, max).join(''));
};

/** A value shown as inline code. Backticks are removed rather than escaped (escapes don't work in code spans). */
const code = (v: unknown): string => {
  const s = line(v, 120).replace(/\\/g, '').replace(/`/g, '');
  return s ? `\`${s}\`` : '—';
};

const list = (v: unknown, max = 20): string => {
  if (!Array.isArray(v) || v.length === 0) return '—';
  const items = v.filter((x): x is string => typeof x === 'string').slice(0, max).map(code);
  return items.join(' ') + (v.length > max ? ` +${v.length - max}` : '');
};

const f = (name: string, value: string, inline = true): EmbedField => ({ name, value: value || '—', inline });

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

type Partial_ = Omit<Described, 'fields' | 'tab'> & { fields?: EmbedField[]; tab?: string | null };
const D = (d: Partial_): Described => ({ fields: [], tab: null, ...d });

/**
 * Turn a request into a message worth reading.
 *
 * Reads the REQUEST body. The response (`result`) is read only by branches that pick named,
 * non-secret fields from it. The auth routes are excluded upstream, because their request body
 * holds the password.
 *
 * Unknown routes fall back to the method and path rather than being dropped: a new route
 * should show up in the log the day it ships, even if nobody taught this function about it.
 */
export function describeAction(ctx: ActionContext): Described | null {
  const b = obj(ctx.body);
  const res = obj(ctx.result);
  const key = line(ctx.params.stockKey ?? ctx.params.serialKey ?? '');
  const funnel = line(ctx.params.funnelName ?? '?');
  const r = ctx.routeUrl;
  const m = ctx.method;

  // ---- stock ----
  if (r.endsWith('/stock') && m === 'POST') {
    return D({
      emoji: '📦', title: 'Stock key created', category: 'Stock', tab: 'stock', colour: COLOUR.create,
      text: `created stock key **${line(b.stockKey) || '?'}**`,
      fields: [f('Stock key', code(b.stockKey)), f('Stock', n(b.stock)), f('Max', n(b.max))],
    });
  }
  if (r.endsWith('/stock/:stockKey/stock') && m === 'PUT') {
    return D({
      emoji: '✏️', title: 'Stock set', category: 'Stock', tab: 'stock', colour: COLOUR.edit,
      text: `set **${key}** stock to ${n(b.stock)}`,
      fields: [f('Stock key', code(ctx.params.stockKey)), f('New stock', n(b.stock)), f('Max', n(res.max))],
    });
  }
  if (r.endsWith('/stock/:stockKey/max') && m === 'PUT') {
    return D({
      emoji: '✏️', title: 'Max stock changed', category: 'Stock', tab: 'stock', colour: COLOUR.edit,
      text: `set **${key}** max to ${n(b.max)}`,
      fields: [
        f('Stock key', code(ctx.params.stockKey)), f('New max', n(b.max)), f('Stock now', n(res.stock)),
        ...(res.stockClamped === true ? [f('Note', 'Stock was above the new max and was lowered to it.', false)] : []),
      ],
    });
  }
  if (r.endsWith('/stock/:stockKey/adjust')) {
    const d = typeof b.delta === 'number' ? b.delta : 0;
    const limit = res.clamped === true ? 'Stopped at 0.' : res.capped === true ? 'Stopped at the max.' : '';
    return D({
      emoji: d < 0 ? '📉' : '📈', title: 'Stock adjusted', category: 'Stock', tab: 'stock', colour: COLOUR.edit,
      text: `adjusted **${key}** by ${signed(b.delta)}`,
      fields: [
        f('Stock key', code(ctx.params.stockKey)), f('Requested', signed(b.delta)), f('Applied', signed(res.applied)),
        f('Stock now', typeof res.stock === 'number' ? `${n(res.stock)} / ${n(res.max)}` : '?'),
        ...(limit ? [f('Note', limit, false)] : []),
      ],
    });
  }
  if (r.endsWith('/stock/:stockKey/decrease')) {
    return D({
      emoji: '📉', title: 'Stock decreased', category: 'Stock', tab: 'stock', colour: COLOUR.edit,
      text: `decreased **${key}** by ${n(b.amount)}`,
      fields: [f('Stock key', code(ctx.params.stockKey)), f('Requested', n(b.amount)), f('Taken', n(res.decremented)), f('Stock now', n(res.stock))],
    });
  }
  if (r.endsWith('/stock/:stockKey') && m === 'DELETE') {
    return D({
      emoji: '🗑️', title: 'Stock key deleted', category: 'Stock', tab: 'stock', colour: COLOUR.danger,
      text: `deleted stock key **${key}**`,
      fields: [f('Stock key', code(ctx.params.stockKey)), f('Effect', 'Game servers can no longer read or buy it. It can be restored.', false)],
    });
  }
  if (r.endsWith('/stock/:stockKey/restore')) {
    return D({ emoji: '♻️', title: 'Stock key restored', category: 'Stock', tab: 'stock', colour: COLOUR.create, text: `restored stock key **${key}**`, fields: [f('Stock key', code(ctx.params.stockKey))] });
  }
  if (r.endsWith('/stock/:stockKey/purge')) {
    return D({
      emoji: '☠️', title: 'Stock key PURGED', category: 'Stock', tab: 'stock', colour: COLOUR.destroy,
      text: `**PURGED** stock key **${key}** — the key and its whole history are gone`,
      fields: [f('Stock key', code(ctx.params.stockKey)), f('History rows deleted', n(res.ledgerRowsDeleted)), f('Effect', 'Permanent. This cannot be undone.', false)],
    });
  }

  // ---- serial ----
  if (r.endsWith('/serial') && m === 'POST') {
    return D({
      emoji: '🔢', title: 'Serial created', category: 'Serials', tab: 'serial', colour: COLOUR.create,
      text: `created serial **${line(b.serialKey) || '?'}** starting at ${n(b.start)}`,
      fields: [f('Serial', code(b.serialKey)), f('Starts at', n(b.start)), ...(b.stockKey ? [f('Linked stock', code(b.stockKey))] : [])],
    });
  }
  if (r.endsWith('/serial/:serialKey') && m === 'PATCH') {
    const changed = Object.keys(b).filter((k) => k !== 'actorId').map(code).join(' ');
    return D({ emoji: '✏️', title: 'Serial edited', category: 'Serials', tab: 'serial', colour: COLOUR.edit, text: `edited serial **${key}**`, fields: [f('Serial', code(ctx.params.serialKey)), f('Changed', changed)] });
  }
  if (r.endsWith('/serial/:serialKey/issue')) {
    return D({
      emoji: '🎫', title: 'Serial number issued by hand', category: 'Serials', tab: 'serial', colour: COLOUR.edit,
      text: `issued a serial number from **${key}** by hand`,
      fields: [f('Serial', code(ctx.params.serialKey)), f('Number', typeof res.serial === 'number' ? `#${n(res.serial)}` : '?'), f('Remaining', res.remaining === null ? 'unlimited' : n(res.remaining))],
    });
  }
  if (r.endsWith('/serial/:serialKey') && m === 'DELETE') {
    return D({ emoji: '🗑️', title: 'Serial deleted', category: 'Serials', tab: 'serial', colour: COLOUR.danger, text: `deleted serial **${key}**`, fields: [f('Serial', code(ctx.params.serialKey))] });
  }
  if (r.endsWith('/serial/:serialKey/restore')) {
    return D({ emoji: '♻️', title: 'Serial restored', category: 'Serials', tab: 'serial', colour: COLOUR.create, text: `restored serial **${key}**`, fields: [f('Serial', code(ctx.params.serialKey))] });
  }
  if (r.endsWith('/serial/:serialKey/purge')) {
    return D({
      emoji: '☠️', title: 'Serial PURGED', category: 'Serials', tab: 'serial', colour: COLOUR.destroy,
      text: `**PURGED** serial **${key}** — the issuer and its history are gone`,
      fields: [f('Serial', code(ctx.params.serialKey)), f('Effect', 'Permanent. This cannot be undone.', false)],
    });
  }

  // ---- game api keys ---- (label and scopes only: the key itself lives in the response)
  if (r.endsWith('/games/:gameId/keys') && m === 'POST') {
    const scopes = Array.isArray(b.scopes) ? (b.scopes as string[]).join(', ') : '';
    return D({
      emoji: '🔑', title: 'API key created', category: 'API keys', tab: 'keys', colour: COLOUR.create,
      text: `created an API key **${line(b.label) || '?'}**${scopes ? ` — ${line(scopes)}` : ''}`,
      fields: [f('Name', line(b.label)), f('Works for', 'This game only'), f('Scopes', list(b.scopes), false)],
    });
  }
  if (r.endsWith('/keys/:keyId') && m === 'PATCH') {
    const scopes = Array.isArray(b.scopes) ? ` — scopes now ${line((b.scopes as string[]).join(', '))}` : '';
    const label = b.label !== undefined ? ` — renamed to **${line(b.label)}**` : '';
    return D({
      emoji: '🔑', title: 'API key edited', category: 'API keys', tab: 'keys', colour: COLOUR.edit,
      text: `edited API key \`${line(ctx.params.keyId) || '?'}\`${label}${scopes}`,
      fields: [f('Key', code(ctx.params.keyId)), ...(b.label !== undefined ? [f('New name', line(b.label))] : []), ...(Array.isArray(b.scopes) ? [f('Scopes', list(b.scopes), false)] : [])],
    });
  }
  if (r.endsWith('/keys/:keyId/revoke')) {
    return D({
      emoji: '🚫', title: 'API key revoked', category: 'API keys', tab: 'keys', colour: COLOUR.danger,
      text: `revoked API key \`${line(ctx.params.keyId) || '?'}\``,
      fields: [f('Key', code(ctx.params.keyId)), f('Effect', 'Servers using it stop working within a minute.', false)],
    });
  }

  // ---- groups ----
  const g = ctx.group;
  const groupName = g ? `**${line(g.name)}**${g.tag ? ` [${line(g.tag)}]` : ''}` : `\`${line(ctx.params.groupId ?? '?').slice(0, 8)}\``;
  const groupFields = (): EmbedField[] =>
    g ? [f('Group', `${line(g.name)}${g.tag ? ` [${line(g.tag)}]` : ''}`), f('Kind', code(g.kind))] : [f('Group', code(ctx.params.groupId))];
  const player = line(ctx.params.playerId ?? '');
  if (r.endsWith('/groups') && m === 'POST') {
    return D({
      emoji: '🛡️', title: 'Group created', category: 'Groups', tab: 'groups', colour: COLOUR.create,
      text: `created the ${line(b.kind) || 'group'} **${line(b.name) || '?'}**`,
      fields: [
        f('Group', `${line(b.name)}${b.tag ? ` [${line(b.tag)}]` : ''}`), f('Kind', code(b.kind ?? 'default')), f('Leader', code(b.leaderId)),
        f('Member limit', b.maxMembers ? n(b.maxMembers) : 'none'), ...(typeof res.groupId === 'string' ? [f('Group id', code(res.groupId), false)] : []),
      ],
    });
  }
  if (r.endsWith('/groups/:groupId') && m === 'PATCH') {
    const changes = ['name', 'tag', 'maxMembers', 'defaultRoleId'].filter((k) => k in b).map((k) => f(k === 'maxMembers' ? 'Member limit' : k === 'defaultRoleId' ? 'Default role' : k[0]!.toUpperCase() + k.slice(1), line(b[k] === null ? 'none' : b[k])));
    return D({ emoji: '✏️', title: 'Group edited', category: 'Groups', tab: 'groups', colour: COLOUR.edit, text: `edited ${groupName}`, fields: [...groupFields(), ...changes] });
  }
  if (r.endsWith('/groups/:groupId') && m === 'DELETE') {
    return D({
      emoji: '💥', title: 'Group disbanded', category: 'Groups', tab: 'groups', colour: COLOUR.danger,
      text: `disbanded ${groupName}`,
      fields: [...groupFields(), f('Effect', 'Members, roles, treasury and inventory were deleted.', false)],
    });
  }
  if (r.endsWith('/groups/:groupId/data')) {
    return D({ emoji: '🧾', title: 'Group data changed', category: 'Groups', tab: 'groups', colour: COLOUR.edit, text: `${m === 'PUT' ? 'replaced' : 'updated'} the data of ${groupName}`, fields: [...groupFields(), f('Keys', list(Object.keys(obj(b.data))), false)] });
  }
  if (r.endsWith('/groups/:groupId/members') && m === 'POST') {
    return D({ emoji: '➕', title: 'Member added to group', category: 'Groups', tab: 'groups', colour: COLOUR.people, text: `added player \`${line(b.playerId)}\` to ${groupName}`, fields: [...groupFields(), f('Player', code(b.playerId)), f('Role', code(res.roleName ?? b.roleId ?? 'default'))] });
  }
  if (r.endsWith('/groups/:groupId/members/:playerId') && m === 'DELETE') {
    return D({ emoji: '➖', title: 'Member removed from group', category: 'Groups', tab: 'groups', colour: COLOUR.danger, text: `removed player \`${player}\` from ${groupName}`, fields: [...groupFields(), f('Player', code(ctx.params.playerId))] });
  }
  if (r.endsWith('/groups/:groupId/members/:playerId/role')) {
    return D({
      emoji: '🎖️', title: 'Group role changed', category: 'Groups', tab: 'groups', colour: COLOUR.people,
      text: `set player \`${player}\` to ${code(res.roleName ?? b.roleId)} in ${groupName}`,
      fields: [...groupFields(), f('Player', code(ctx.params.playerId)), f('Before', code(res.previousRoleId)), f('After', code(res.roleId ?? b.roleId))],
    });
  }
  const step = /\/groups\/:groupId\/members\/:playerId\/(promote|demote)$/.exec(r)?.[1];
  if (step) {
    return D({
      emoji: step === 'promote' ? '⬆️' : '⬇️', title: step === 'promote' ? 'Member promoted' : 'Member demoted', category: 'Groups', tab: 'groups', colour: COLOUR.people,
      text: `${step}d player \`${player}\` in ${groupName}`,
      fields: [...groupFields(), f('Player', code(ctx.params.playerId)), f('Before', code(res.previousRoleId)), f('After', code(res.roleName ?? res.roleId))],
    });
  }
  if (r.endsWith('/groups/:groupId/leader')) {
    return D({
      emoji: '👑', title: 'Leadership transferred', category: 'Groups', tab: 'groups', colour: COLOUR.people,
      text: `made player \`${line(b.playerId)}\` the leader of ${groupName}`,
      fields: [...groupFields(), f('New leader', code(b.playerId)), f('Previous leader', code(res.previousLeaderId))],
    });
  }
  if (r.endsWith('/groups/:groupId/roles') && m === 'POST') {
    return D({ emoji: '🏷️', title: 'Group role created', category: 'Groups', tab: 'groups', colour: COLOUR.create, text: `created the role **${line(b.name)}** in ${groupName}`, fields: [...groupFields(), f('Role', code(b.roleId)), f('Rank', n(b.rank)), f('Permissions', list(b.permissions), false)] });
  }
  if (r.endsWith('/groups/:groupId/roles/:roleId')) {
    return m === 'DELETE'
      ? D({ emoji: '🏷️', title: 'Group role deleted', category: 'Groups', tab: 'groups', colour: COLOUR.danger, text: `deleted the role ${code(ctx.params.roleId)} in ${groupName}`, fields: [...groupFields(), f('Role', code(ctx.params.roleId))] })
      : D({ emoji: '🏷️', title: 'Group role edited', category: 'Groups', tab: 'groups', colour: COLOUR.edit, text: `edited the role ${code(ctx.params.roleId)} in ${groupName}`, fields: [...groupFields(), f('Role', code(ctx.params.roleId)), ...(b.name ? [f('Name', line(b.name))] : []), ...(b.rank !== undefined ? [f('Rank', n(b.rank))] : []), ...(Array.isArray(b.permissions) ? [f('Permissions', list(b.permissions), false)] : [])] });
  }
  if (r.endsWith('/groups/:groupId/balances/:currency/adjust')) {
    const d = typeof b.delta === 'number' ? b.delta : 0;
    return D({
      emoji: '💰', title: d < 0 ? 'Treasury withdrawal' : 'Treasury deposit', category: 'Groups', tab: 'groups', colour: COLOUR.economy,
      text: `${d < 0 ? 'took' : 'added'} ${n(Math.abs(d))} ${line(ctx.params.currency)} ${d < 0 ? 'from' : 'to'} ${groupName}`,
      fields: [...groupFields(), f('Currency', code(ctx.params.currency)), f('Change', signed(b.delta)), f('Balance now', n(res.balance))],
    });
  }
  if (r.endsWith('/groups/:groupId/inventory/:itemKey/adjust')) {
    const d = typeof b.delta === 'number' ? b.delta : 0;
    return D({
      emoji: '🎒', title: d < 0 ? 'Item taken from group' : 'Item added to group', category: 'Groups', tab: 'groups', colour: COLOUR.economy,
      text: `${d < 0 ? 'took' : 'added'} ${n(Math.abs(d))}× \`${line(ctx.params.itemKey)}\` ${d < 0 ? 'from' : 'to'} ${groupName}`,
      fields: [...groupFields(), f('Item', code(ctx.params.itemKey)), f('Change', signed(b.delta)), f('Quantity now', n(res.quantity))],
    });
  }

  // ---- RAP ----
  if (r.endsWith('/rap/batch')) return null; // a read that happens to be a POST
  if (r.endsWith('/rap/:itemKey/sales') && m === 'POST') {
    const before = typeof res.rapBefore === 'number' ? res.rapBefore : null;
    const after = typeof res.rap === 'number' ? res.rap : null;
    const move = before !== null && after !== null && before > 0 ? ` (${after >= before ? '▲' : '▼'} ${Math.abs(((after - before) / before) * 100).toFixed(1)}%)` : '';
    return D({
      emoji: '💹', title: 'Sale recorded', category: 'RAP', tab: 'rap', colour: COLOUR.economy,
      text: `recorded a sale of \`${line(ctx.params.itemKey)}\` at ${n(b.price)}`,
      fields: [
        f('Item', code(ctx.params.itemKey)), f('Unit price', n(b.price)), f('Quantity', n(b.quantity ?? 1)),
        f('RAP before', before === null ? 'none' : n(before)), f('RAP after', after === null ? '?' : `${n(after)}${move}`),
      ],
    });
  }
  if (r.endsWith('/rap/:itemKey/set')) {
    return D({
      emoji: '🛠️', title: 'RAP set by hand', category: 'RAP', tab: 'rap', colour: COLOUR.danger,
      text: `set the RAP of \`${line(ctx.params.itemKey)}\` to ${n(b.rap)}`,
      fields: [f('Item', code(ctx.params.itemKey)), f('New RAP', n(b.rap)), f('Note', 'A manual correction. Sales history is unchanged.', false)],
    });
  }

  // ---- images ----
  if (/\/images\/?$/.test(r) && m === 'POST') {
    if (res.duplicate === true) return null; // the same picture again: nothing new to report
    const pending = res.status === 'pending';
    return D({
      emoji: '🖼️', title: pending ? 'Image waiting for approval' : 'Image code created', category: 'Images', tab: 'images', colour: pending ? COLOUR.economy : COLOUR.create,
      text: `${pending ? 'sent an image for approval' : 'created the image code'} ${code(res.code)}${b.label ? ` (${line(b.label)})` : ''}`,
      fields: [
        f('Code', code(res.code)), f('Size', `${n(res.width)}×${n(res.height)}`), f('Status', pending ? 'Pending approval' : 'Approved'),
        ...(b.uploaderId ? [f('Uploader', code(b.uploaderId))] : []),
      ],
    });
  }
  if (r.endsWith('/images/settings') && m === 'PUT') {
    const parts = [
      b.requireApproval !== undefined ? f('Approval', b.requireApproval ? 'Required' : 'Off') : null,
      b.maxSize !== undefined ? f('Max size', `${n(b.maxSize)} px`) : null,
      b.maxImages !== undefined ? f('Max images', n(b.maxImages)) : null,
      b.perUploaderPerDay !== undefined ? f('Per uploader / day', b.perUploaderPerDay === 0 ? 'No limit' : n(b.perUploaderPerDay)) : null,
    ].filter((x): x is NonNullable<typeof x> => x !== null);
    return D({ emoji: '⚙️', title: 'Image rules changed', category: 'Images', tab: 'images', colour: COLOUR.edit, text: 'changed the image rules', fields: parts });
  }
  if (r.endsWith('/images/:code') && m === 'PATCH') {
    const st = b.status;
    const title = st === 'approved' ? 'Image approved' : st === 'rejected' ? 'Image rejected' : st === 'pending' ? 'Image sent back to the queue' : 'Image renamed';
    return D({
      emoji: st === 'approved' ? '✅' : st === 'rejected' ? '⛔' : '🖼️', title, category: 'Images', tab: 'images',
      colour: st === 'approved' ? COLOUR.create : st === 'rejected' ? COLOUR.danger : COLOUR.edit,
      text: `${st === 'approved' ? 'approved' : st === 'rejected' ? 'rejected' : 'updated'} the image ${code(ctx.params.code)}`,
      fields: [f('Code', code(ctx.params.code)), ...(res.uploaderId ? [f('Uploader', code(res.uploaderId))] : []), ...(b.label !== undefined ? [f('Label', b.label ? line(b.label) : 'none')] : [])],
    });
  }
  if (r.endsWith('/images/:code') && m === 'DELETE') {
    return D({ emoji: '🗑️', title: 'Image deleted', category: 'Images', tab: 'images', colour: COLOUR.danger, text: `deleted the image ${code(ctx.params.code)}; the code no longer works in game`, fields: [f('Code', code(ctx.params.code))] });
  }

  // ---- redeem codes ----
  if (/\/codes(\/batch)?\/?$/.test(r) && m === 'POST') {
    // Never a whole code: whoever reads the channel could redeem it.
    const made = (Array.isArray(res.items) ? res.items : [res]).map(obj);
    if (made[0]?.replayed === true) return null;
    const rewards = (Array.isArray(b.rewards) ? b.rewards : []).map(obj).map((x) => `${line(x.name ?? x.id ?? x.type, 60)}${typeof x.amount === 'number' ? ` ×${n(x.amount)}` : ''}`);
    const many = made.length > 1;
    return D({
      emoji: '🎟️', title: many ? 'Redeem codes created' : 'Redeem code created', category: 'Redeem codes', tab: 'codes', colour: COLOUR.create,
      text: many ? `created ${n(made.length)} redeem codes` : `created the redeem code ${code(made[0]?.codeHint)}`,
      fields: [
        f('Rewards', rewards.slice(0, 10).join(', ') + (rewards.length > 10 ? ` +${rewards.length - 10}` : ''), false),
        ...(typeof made[0]?.expiresAt === 'string' ? [f('Expires', `<t:${Math.floor(Date.parse(made[0].expiresAt) / 1000)}:R>`)] : []),
        ...(b.reason ? [f('Reason', line(b.reason), false)] : []),
      ],
    });
  }
  if (r.endsWith('/codes/settings') && m === 'PUT') {
    const p = res.prefix ? code(res.prefix) : 'none';
    return D({ emoji: '⚙️', title: 'Redeem code prefix changed', category: 'Redeem codes', tab: 'codes', colour: COLOUR.edit, text: `changed what new redeem codes start with: ${p}`, fields: [f('Prefix', p)] });
  }
  if (r.endsWith('/codes/:codeId/cancel')) {
    return D({ emoji: '⛔', title: 'Redeem code canceled', category: 'Redeem codes', tab: 'codes', colour: COLOUR.danger, text: `canceled the redeem code ${code(res.codeHint)}`, fields: [f('Code', code(res.codeHint)), ...(b.reason ? [f('Reason', line(b.reason), false)] : [])] });
  }
  if (r.endsWith('/codes/:codeId') && m === 'DELETE') {
    return D({ emoji: '🗑️', title: 'Redeem code deleted', category: 'Redeem codes', tab: 'codes', colour: COLOUR.danger, text: `deleted the redeem code ${code(res.codeHint)}`, fields: [f('Code', code(res.codeHint)), f('Status', line(res.status))] });
  }

  // ---- feature switches ----
  if (r.endsWith('/status/:feature') && m === 'PUT') {
    const on = b.enabled === true;
    return D({
      emoji: on ? '🟢' : '🔴', title: on ? 'Feature turned on' : 'Feature turned off', category: 'Status', tab: 'status', colour: on ? COLOUR.create : COLOUR.danger,
      text: `turned ${on ? 'on' : 'off'} ${code(ctx.params.feature)} for the game servers`,
      fields: [f('Feature', code(ctx.params.feature)), ...(!on && b.reason ? [f('Reason', line(b.reason), false)] : [])],
    });
  }

  // ---- events ----
  if (r.endsWith('/events/types/:type') && m === 'PUT') {
    const kept = b.retentionDays === 0 ? 'forever' : `${n(b.retentionDays)} days`;
    return D({ emoji: '🗓️', title: 'Event retention changed', category: 'Events', tab: 'events', colour: COLOUR.edit, text: `keeps **${line(ctx.params.type ?? '?')}** events ${kept}`, fields: [f('Type', line(ctx.params.type ?? '?')), f('Kept for', kept)] });
  }
  if (r.endsWith('/events/log')) return null; // the Events tab shows them

  // ---- webhook relay ----
  if (r.endsWith('/relay/targets/:target') && m === 'PUT') {
    // Never the URL (a bearer secret) nor the signing secret: the name, kind and switches only.
    const created = res.created === true;
    const t = obj(res.target);
    return D({
      emoji: '📡', title: created ? 'Relay target created' : 'Relay target changed', category: 'Webhook relay', tab: 'relay', colour: created ? COLOUR.create : COLOUR.edit,
      text: `${created ? 'created' : 'changed'} the relay target ${code(ctx.params.target)}`,
      fields: [
        f('Target', code(ctx.params.target)), f('Kind', t.kind === 'discord' ? 'Discord' : 'Other webhook'), f('On', t.enabled === false ? 'No' : 'Yes'),
        ...(b.url !== undefined ? [f('URL', 'Changed')] : []), ...(b.rotateSecret === true ? [f('Signing secret', 'Replaced')] : []),
      ],
    });
  }
  if (r.endsWith('/relay/targets/:target') && m === 'DELETE') {
    return D({ emoji: '🗑️', title: 'Relay target deleted', category: 'Webhook relay', tab: 'relay', colour: COLOUR.danger, text: `deleted the relay target ${code(ctx.params.target)}; sends to it now fail`, fields: [f('Target', code(ctx.params.target))] });
  }
  if (r.endsWith('/relay/targets/:target/pending')) {
    return D({ emoji: '🧹', title: 'Relay queue cleared', category: 'Webhook relay', tab: 'relay', colour: COLOUR.danger, text: `dropped ${n(res.dropped)} waiting messages of ${code(ctx.params.target)}`, fields: [f('Target', code(ctx.params.target)), f('Dropped', n(res.dropped))] });
  }
  if (r.includes('/relay/')) return null; // tests, retries and sends: the relay's own list shows them

  // ---- scripts ----
  if (r.endsWith('/scripts/:scriptId') && m === 'PUT') {
    const created = res.created === true;
    const routes = Array.isArray(res.routes) ? res.routes.map((x: any) => `${x.method} ${x.path}`) : [];
    return D({
      emoji: '📜', title: created ? 'Script created' : 'Script updated', category: 'Scripts', tab: 'scripts', colour: created ? COLOUR.create : COLOUR.edit,
      text: `${created ? 'created' : 'saved a new version of'} the script ${code(ctx.params.scriptId)}`,
      fields: [f('Script', code(ctx.params.scriptId)), f('Version', n(res.version)), f('Routes', list(routes), false)],
    });
  }
  if (r.endsWith('/scripts/:scriptId') && m === 'PATCH') {
    const on = b.enabled;
    return D({
      emoji: on === false ? '⏸️' : on === true ? '▶️' : '📜', title: on === false ? 'Script turned off' : on === true ? 'Script turned on' : 'Script settings changed', category: 'Scripts', tab: 'scripts',
      colour: on === false ? COLOUR.danger : COLOUR.edit, text: `${on === false ? 'turned off' : on === true ? 'turned on' : 'changed the settings of'} the script ${code(ctx.params.scriptId)}`,
      fields: [f('Script', code(ctx.params.scriptId))],
    });
  }
  if (r.endsWith('/scripts/:scriptId') && m === 'DELETE') {
    return D({ emoji: '🗑️', title: 'Script deleted', category: 'Scripts', tab: 'scripts', colour: COLOUR.danger, text: `deleted the script ${code(ctx.params.scriptId)}; its routes stop answering`, fields: [f('Script', code(ctx.params.scriptId))] });
  }
  if (r.includes('/scripts/')) return null; // runs, tests and kv: too frequent to log

  // ---- funnels ----
  // The funnel name is in its own param, so `key` (stockKey ?? serialKey) is empty here.
  if (r.endsWith('/funnels/:funnelName') && m === 'DELETE') {
    // Said explicitly because it is not what deleting a stock key does: the game's ingest starts
    // DROPPING events, so silence in the analytics would otherwise look like the game broke.
    return D({ emoji: '🗑️', title: 'Funnel deleted', category: 'Funnels', tab: 'funnels', colour: COLOUR.danger, text: `deleted funnel **${funnel}** — the game's events are now dropped`, fields: [f('Funnel', code(ctx.params.funnelName))] });
  }
  if (r.endsWith('/funnels/:funnelName/restore')) {
    return D({ emoji: '♻️', title: 'Funnel restored', category: 'Funnels', tab: 'funnels', colour: COLOUR.create, text: `restored funnel **${funnel}**`, fields: [f('Funnel', code(ctx.params.funnelName))] });
  }
  if (r.endsWith('/funnels/:funnelName/purge')) {
    return D({ emoji: '☠️', title: 'Funnel PURGED', category: 'Funnels', tab: 'funnels', colour: COLOUR.destroy, text: `**PURGED** funnel **${funnel}** — every event and run is gone`, fields: [f('Funnel', code(ctx.params.funnelName)), f('Effect', 'Permanent. This cannot be undone.', false)] });
  }
  if (r.endsWith('/funnels/:funnelName') && m === 'PATCH') {
    return D({ emoji: '✏️', title: 'Funnel renamed', category: 'Funnels', tab: 'funnels', colour: COLOUR.edit, text: `renamed funnel **${funnel}** to "${line(b.displayName) || '—'}"`, fields: [f('Funnel', code(ctx.params.funnelName)), f('Display name', line(b.displayName))] });
  }

  // ---- game ----
  if (r.endsWith('/games/:gameId/reset') || r.endsWith('/reset/:resetId/restore')) {
    const names = Array.isArray(res.items) ? res.items.map((i) => RESET_LABEL[i as ResetItem] ?? line(i)).join(', ') : '?';
    return r.endsWith('/restore')
      ? D({ emoji: '♻️', title: 'Game data restore started', category: 'Game', tab: 'reset', colour: COLOUR.create, text: `is restoring a data backup of this game: **${names}**`, fields: [f('Data', names, false), f('Effect', 'Replaces what is there now, which is backed up first.', false)] })
      : D({ emoji: '🧹', title: 'Game data reset started', category: 'Game', tab: 'reset', colour: COLOUR.destroy, text: `is erasing data of this game: **${names}**`, fields: [f('Data', names, false), f('Backup', `Kept for ${RESET_BACKUP_DAYS} days; it can be restored from the panel.`, false)] });
  }
  if (r.endsWith('/games/:gameId') && m === 'DELETE') {
    return D({ emoji: '🗑️', title: 'Game deleted', category: 'Game', colour: COLOUR.danger, text: `deleted this game — its API keys stop working`, fields: [f('Keys disabled', n(res.keysDisabled)), f('Effect', 'Game servers are refused. It can be restored.', false)] });
  }
  if (r.endsWith('/games/:gameId/restore')) {
    return D({ emoji: '♻️', title: 'Game restored', category: 'Game', colour: COLOUR.create, text: `restored this game` });
  }
  if (r.endsWith('/webhook/routes/:channel/test')) return null; // sends its own message
  if (r.endsWith('/webhook/routes/:channel')) {
    const label = WEBHOOK_CHANNELS.find((c) => c.channel === ctx.params.channel)?.label ?? line(ctx.params.channel);
    const what = m === 'DELETE' ? 'now goes to the main webhook' : b.muted === true ? 'is now muted' : 'now has its own channel';
    return D({ emoji: '🔀', title: 'Webhook routing changed', category: 'Discord log', tab: 'webhook', colour: COLOUR.edit, text: `changed where **${label}** messages go: ${what}`, fields: [f('Messages', label), f('Now', m === 'DELETE' ? 'Main webhook' : b.muted === true ? 'Muted' : 'Own channel')] });
  }
  if (r.endsWith('/webhook/test')) {
    return D({ emoji: '🔔', title: 'Webhook test', category: 'Discord log', tab: 'webhook', colour: COLOUR.edit, text: 'sent a test message — the webhook is connected' });
  }
  if (r.endsWith('/webhook')) {
    return m === 'DELETE'
      ? D({ emoji: '🔕', title: 'Webhook removed', category: 'Discord log', tab: 'webhook', colour: COLOUR.danger, text: `removed this webhook — no further actions will be logged here` })
      : D({ emoji: '🔔', title: 'Webhook updated', category: 'Discord log', tab: 'webhook', colour: COLOUR.edit, text: `updated this webhook`, fields: [f('Enabled', b.enabled === false ? 'no' : 'yes')] });
  }

  // ---- config ----
  // Only what changes what games read. Draft edits are work in progress: logging every keystroke-
  // sized PATCH would bury the publish that matters.
  if (r.endsWith('/config/draft')) return null;
  if (r.endsWith('/config/publish')) {
    return D({
      emoji: '⚙️', title: 'Config published', category: 'Config', tab: 'config', colour: COLOUR.edit,
      text: `published a new config version${b.message ? `: ${line(b.message)}` : ''}`,
      fields: [...(typeof res.version === 'number' ? [f('Version', `v${n(res.version)}`)] : []), f('Message', line(b.message) || '—', false), f('Effect', 'Live servers pick it up within seconds.', false)],
    });
  }
  if (r.endsWith('/config/revisions/:version/restore')) {
    return D({ emoji: '⏪', title: 'Config version staged', category: 'Config', tab: 'config', colour: COLOUR.edit, text: `staged config version ${line(ctx.params.version)} to restore (not live until published)`, fields: [f('Version', `v${line(ctx.params.version)}`)] });
  }

  // ---- roblox ----
  // The PUT body carries an Open Cloud API key with publish rights on a real experience. These
  // cases exist to say so out loud: describe the ACT, never the body.
  if (r.endsWith('/roblox')) {
    return m === 'DELETE'
      ? D({ emoji: '🔌', title: 'Roblox disconnected', category: 'Roblox', tab: 'roblox', colour: COLOUR.danger, text: `disconnected this game from Roblox` })
      : D({ emoji: '🔌', title: 'Roblox connection updated', category: 'Roblox', tab: 'roblox', colour: COLOUR.edit, text: `updated the Roblox connection`, fields: [f('Universe', code(b.universeId))] });
  }
  if (r.endsWith('/roblox/publish')) {
    // Free-form operator text headed for a game chat: through line(), so it can't forge lines.
    return D({
      emoji: '📣', title: 'Message sent to live servers', category: 'Roblox', tab: 'roblox', colour: COLOUR.edit,
      text: `published to Roblox topic **${line(b.topic)}**: ${line(b.message)}`,
      fields: [f('Topic', code(b.topic)), f('Message', line(b.message, 900), false)],
    });
  }

  // ---- project administration (sent to every webhook in the project) ----
  if (r.includes('/admin/projects/:projectId')) {
    if (r.endsWith('/members') && m === 'POST') {
      return D({ emoji: '👤', title: 'Person added to project', category: 'Access', colour: COLOUR.people, text: `added **${line(b.email ?? res.email)}** to the project`, fields: [f('Person', line(b.email ?? res.email)), f('Role', code(res.roleName ?? b.roleId))] });
    }
    if (r.endsWith('/members/:userId') && m === 'PATCH') {
      return D({ emoji: '🎖️', title: 'Project role changed', category: 'Access', colour: COLOUR.people, text: `changed the role of **${line(res.email) || 'a member'}** to ${code(res.roleName ?? b.roleId)}`, fields: [f('Person', line(res.email) || code(ctx.params.userId)), f('New role', code(res.roleName ?? b.roleId))] });
    }
    if (r.endsWith('/members/:userId') && m === 'DELETE') {
      return D({ emoji: '🚪', title: 'Person removed from project', category: 'Access', colour: COLOUR.danger, text: `removed a person from the project`, fields: [f('User id', code(ctx.params.userId))] });
    }
    if (r.endsWith('/api-keys') && m === 'POST') {
      return D({ emoji: '🔑', title: 'Project API key created', category: 'API keys', colour: COLOUR.create, text: `created the project key **${line(b.name)}**`, fields: [f('Name', line(b.name)), f('Works for', 'Every game in the project'), f('Permissions', list(b.permissions), false)] });
    }
    if (r.endsWith('/api-keys/:keyId') && m === 'DELETE') {
      return D({ emoji: '🚫', title: 'Project API key revoked', category: 'API keys', colour: COLOUR.danger, text: `revoked the project key ${code(ctx.params.keyId)}`, fields: [f('Key', code(ctx.params.keyId)), f('Effect', 'Servers using it stop working within a minute.', false)] });
    }
    if (r.endsWith('/roles') && m === 'POST') {
      return D({ emoji: '🏷️', title: 'Project role created', category: 'Access', colour: COLOUR.create, text: `created the role **${line(b.name)}**`, fields: [f('Role', line(b.name)), f('Permissions', list(b.permissions, 30), false)] });
    }
    if (r.endsWith('/roles/:roleId')) {
      return m === 'DELETE'
        ? D({ emoji: '🏷️', title: 'Project role deleted', category: 'Access', colour: COLOUR.danger, text: `deleted a project role`, fields: [f('Role', code(ctx.params.roleId))] })
        : D({ emoji: '🏷️', title: 'Project role edited', category: 'Access', colour: COLOUR.edit, text: `edited the role **${line(b.name ?? res.name) || '?'}**`, fields: [f('Role', line(b.name ?? res.name) || code(ctx.params.roleId)), ...(Array.isArray(b.permissions) ? [f('Permissions', list(b.permissions, 30), false)] : [])] });
    }
    if (r.endsWith('/admin/projects/:projectId') && m === 'PATCH') {
      return D({
        emoji: b.status === 'disabled' ? '⛔' : '✏️', title: b.status === 'disabled' ? 'Project disabled' : b.status === 'active' ? 'Project enabled' : 'Project renamed', category: 'Project',
        colour: b.status === 'disabled' ? COLOUR.danger : COLOUR.edit,
        text: b.status === 'disabled' ? 'disabled the project — every game in it stops answering servers' : b.status === 'active' ? 'enabled the project' : `renamed the project to **${line(b.name)}**`,
        fields: b.name ? [f('Name', line(b.name))] : [],
      });
    }
    if (r.endsWith('/games') && m === 'POST') {
      return D({ emoji: '🎮', title: 'Game added to project', category: 'Project', colour: COLOUR.create, text: `added the game **${line(b.name ?? b.gameId)}**`, fields: [f('Game id', code(b.gameId))] });
    }
  }

  return D({ emoji: '•', title: 'Panel action', category: 'Other', colour: COLOUR.info, text: `${m} ${r.replace('/v1/panel', '')}` });
}

// ---------------------------------------------------------------- delivery

export interface WebhookRow {
  gameId: string;
  url: string;
  enabled: boolean;
  gameName?: string;
  projectId?: string;
  projectName?: string;
  /** Set when this is a per-channel route rather than the main webhook: health goes to that row. */
  channel?: WebhookChannel;
}

/**
 * Where a game's message for `channel` goes: its own route, nowhere (muted), or the main
 * webhook. One query, so routing costs nothing extra per action.
 */
export async function resolveWebhook(pg: Pool, gameId: string, channel: WebhookChannel): Promise<WebhookRow | null> {
  const r = await pg.query(
    `SELECT g.game_id, g.name AS game_name, g.project_id, p.name AS project_name,
            w.url AS main_url, w.enabled AS main_enabled, r.url AS route_url, r.muted
       FROM game g JOIN project p ON p.project_id = g.project_id
       LEFT JOIN game_webhook w ON w.game_id = g.game_id
       LEFT JOIN game_webhook_route r ON r.game_id = g.game_id AND r.channel = $2
      WHERE g.game_id = $1`,
    [gameId, channel],
  );
  return pickTarget(r.rows[0], channel);
}

function pickTarget(row: Record<string, unknown> | undefined, channel: WebhookChannel): WebhookRow | null {
  if (!row) return null;
  const base = {
    gameId: row.game_id as string,
    gameName: row.game_name as string,
    projectId: row.project_id as string,
    projectName: row.project_name as string,
    enabled: true,
  };
  if (row.muted === true) return null;
  if (typeof row.route_url === 'string') return { ...base, url: row.route_url, channel };
  if (typeof row.main_url === 'string' && row.main_enabled === true) return { ...base, url: row.main_url };
  return null;
}

/** Project-wide events: the target for `channel` in every live game of the project, once per URL. */
export async function resolveProjectWebhooks(pg: Pool, projectId: string, channel: WebhookChannel): Promise<WebhookRow[]> {
  const r = await pg.query(
    `SELECT g.game_id, g.name AS game_name, g.project_id, p.name AS project_name,
            w.url AS main_url, w.enabled AS main_enabled, r.url AS route_url, r.muted
       FROM game g JOIN project p ON p.project_id = g.project_id
       LEFT JOIN game_webhook w ON w.game_id = g.game_id
       LEFT JOIN game_webhook_route r ON r.game_id = g.game_id AND r.channel = $2
      WHERE g.project_id = $1 AND g.deleted_at IS NULL
      ORDER BY g.game_id`,
    [projectId, channel],
  );
  const seen = new Set<string>();
  const out: WebhookRow[] = [];
  for (const row of r.rows) {
    const t = pickTarget(row, channel);
    if (t && !seen.has(t.url)) {
      seen.add(t.url);
      out.push(t);
    }
  }
  return out;
}

const HOOK_SELECT = `SELECT w.game_id, w.url, w.enabled, g.name AS game_name, g.project_id, p.name AS project_name
  FROM game_webhook w JOIN game g ON g.game_id = w.game_id JOIN project p ON p.project_id = g.project_id`;

const toRow = (row: Record<string, unknown>): WebhookRow => ({
  gameId: row.game_id as string,
  url: row.url as string,
  enabled: row.enabled as boolean,
  gameName: row.game_name as string,
  projectId: row.project_id as string,
  projectName: row.project_name as string,
});

/** Look up a game's webhook. Returns null when there is none or it is switched off. */
export async function findWebhook(pg: Pool, gameId: string): Promise<WebhookRow | null> {
  const r = await pg.query(`${HOOK_SELECT} WHERE w.game_id = $1 AND w.enabled`, [gameId]);
  return r.rows[0] ? toRow(r.rows[0]) : null;
}

/**
 * The webhooks of every live game in a project, one per distinct URL: project-wide events
 * (people, roles, project keys) go to each channel once, even when several games share it.
 */
export async function findProjectWebhooks(pg: Pool, projectId: string): Promise<WebhookRow[]> {
  const r = await pg.query(
    `SELECT DISTINCT ON (w.url) w.game_id, w.url, w.enabled, g.name AS game_name, g.project_id, p.name AS project_name
       FROM game_webhook w JOIN game g ON g.game_id = w.game_id JOIN project p ON p.project_id = g.project_id
      WHERE g.project_id = $1 AND w.enabled AND g.deleted_at IS NULL
      ORDER BY w.url, g.game_id`,
    [projectId],
  );
  return r.rows.map(toRow);
}

export interface DeliveryContent {
  username: string;
  role: string;
  gameId: string;
  action: Described;
  ip: string;
  requestId?: string;
  /** PANEL_ORIGIN, for the "open in panel" link. */
  panelOrigin?: string;
  /** Project-wide event: the embed names the project, not one game. */
  projectWide?: boolean;
}

const ROLE_LABEL: Record<string, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The Discord message for one action. Exported for tests: what reaches the channel is decided here. */
export function buildPayload(row: WebhookRow, c: DeliveryContent) {
  const a = c.action;
  const who = line(c.username, 120);
  const game = row.gameName ? `${line(row.gameName, 100)}\n\`${line(c.gameId, 64)}\`` : `\`${line(c.gameId, 64)}\``;
  const project = row.projectName ? line(row.projectName, 100) : null;
  const where: EmbedField[] = c.projectWide
    ? [{ name: 'Project', value: project ?? '—', inline: true }]
    : [{ name: 'Game', value: game, inline: true }, ...(project ? [{ name: 'Project', value: project, inline: true }] : [])];
  // Who did it is the embed's author line, so it is not repeated as a field.
  const fields = [...a.fields, ...where]
    .slice(0, 25)
    .map((x) => ({ name: cap(x.name, 256), value: cap(x.value || '—', 1024), inline: x.inline ?? true }));

  const base = c.panelOrigin?.replace(/\/+$/, '');
  const link = base
    ? c.projectWide && row.projectId
      ? `${base}/panel/projects/${encodeURIComponent(row.projectId)}`
      : `${base}/panel/games/${encodeURIComponent(c.gameId)}${a.tab ? `/${a.tab}` : ''}`
    : undefined;

  const footer = ['GameApi', a.category, c.requestId ? `req ${c.requestId.slice(0, 8)}` : null, c.ip ? `IP ${c.ip}` : null].filter(Boolean).join(' • ');

  return {
    username: 'GameApi',
    // Nothing this bot posts may ping anybody. Names in these messages are attacker-influenceable
    // — a funnel name comes from the game, so whoever holds a funnel:write key chooses it — and
    // "@everyone" in a webhook body pings for real unless this is set. Defended at the sink
    // rather than by banning '@' from names, because the name is legitimate data.
    allowed_mentions: { parse: [] as string[] },
    embeds: [
      {
        color: a.colour,
        author: { name: cap(`${c.username} • ${ROLE_LABEL[c.role] ?? c.role}`, 256) },
        title: cap(`${a.emoji}  ${a.title}`, 256),
        ...(link ? { url: link } : {}),
        description: cap(`**${who}** ${a.text}`, 4096),
        fields,
        timestamp: new Date().toISOString(),
        footer: { text: cap(footer, 2048) },
      },
    ],
  };
}

/**
 * POST one message. Fire-and-forget by contract: this never throws to the caller and never
 * delays the response — the action already happened, and Discord being down is not the
 * operator's problem. The outcome is recorded on the row so the panel can show a dead webhook
 * rather than leaving you to wonder.
 */
export async function deliver(pg: Pool, log: FastifyBaseLogger, row: WebhookRow, content: DeliveryContent): Promise<void> {
  const payload = buildPayload(row, content);

  let status = 0;
  let error: string | null = null;
  try {
    // Re-check the host HERE, not just at save time. The URL was validated when it was stored,
    // but DNS can be re-pointed at a private address afterwards (rebinding) — so a webhook that
    // passed once could resolve to postgres:5432 or 169.254.169.254 by the time we deliver.
    // This is fire-and-forget, so the extra lookup costs no request latency.
    await assertSafeWebhookUrl(row.url);
    const res = await fetch(row.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      // NEVER follow a redirect. The allowlist above only vets the host we POST to; a 302 from an
      // allowed host to an internal one would walk straight past it, turning the stored webhook
      // into a blind SSRF primitive. A real Discord/Slack webhook answers 2xx, never 3xx.
      redirect: 'manual',
    });
    status = res.status;
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      error = 'refused a redirect (possible SSRF)';
    } else if (!res.ok) {
      error = `HTTP ${res.status}`;
    }
  } catch (err) {
    error = err instanceof Error ? err.message.slice(0, 200) : 'delivery failed';
  }

  if (error) log.warn({ gameId: row.gameId, status, error }, 'webhook delivery failed');
  const health = `last_status = $2, last_error = $3, last_attempt_at = now(),
         last_ok_at = CASE WHEN $3::text IS NULL THEN now() ELSE last_ok_at END`;
  await pg
    .query(
      row.channel
        ? `UPDATE game_webhook_route SET ${health} WHERE game_id = $1 AND channel = $4`
        : `UPDATE game_webhook SET ${health} WHERE game_id = $1`,
      row.channel ? [row.gameId, status || null, error, row.channel] : [row.gameId, status || null, error],
    )
    .catch(() => {
      /* health bookkeeping must not become the thing that breaks */
    });
}
