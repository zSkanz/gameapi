/**
 * Every word the Discord bot says, per language. English is the default and the only one so far;
 * to add a language, copy the `en` block under a Discord locale code (e.g. 'pt-BR', 'es-ES',
 * see discord.com/developers/docs/reference#locales) and translate the values. Nothing else
 * changes:
 *   - slash command names/descriptions get the translation as Discord *_localizations (Discord
 *     shows each user the command in their client language), and
 *   - answers use the language of the person who ran the command (interaction.locale), falling
 *     back to English for any locale or key that is missing.
 */
export const MESSAGES = {
  en: {
    // command definitions
    'cmd.image.name': 'image',
    'cmd.image.description': 'Turn a picture into a code you can use in the game',
    'cmd.image.file.name': 'file',
    'cmd.image.file.description': 'PNG, JPEG, WebP or GIF',
    'cmd.image.label.name': 'label',
    'cmd.image.label.description': 'A name for the picture',
    'cmd.leaderboard.name': 'leaderboard',
    'cmd.leaderboard.description': 'Top groups by a number: members, balance:coins, data.power…',
    'cmd.leaderboard.by.name': 'by',
    'cmd.leaderboard.by.description': 'members, balance:<currency>, item:<item> or data.<field>',
    'cmd.leaderboard.kind.name': 'kind',
    'cmd.leaderboard.kind.description': 'Group kind, e.g. guild or clan',
    'cmd.leaderboard.top.name': 'top',
    'cmd.leaderboard.top.description': 'How many (1-25, default 10)',
    'cmd.rap.name': 'rap',
    'cmd.rap.description': 'Recent average price of an item',
    'cmd.rap.item.name': 'item',
    'cmd.rap.item.description': 'Item key, e.g. dragon-sword',

    // answers
    'image.attach': 'Attach a picture.',
    'image.code': 'Code: {code}',
    'image.ready': '✅ Ready! Use this code in the game.',
    'image.readyExpires': '✅ Ready! Type this code in the game before it expires.',
    'image.expires': 'Expires',
    'image.replaced': 'Your previous code {codes} was deleted. You keep one picture at a time.',
    'image.pending': '⏳ Waiting for approval. The code works in game once it is approved.',
    'image.rejected': 'This picture was rejected and will not show in game.',
    'image.size': 'Size',
    'image.note': 'Note',
    'image.duplicate': 'This picture already had this code.',
    'leaderboard.title': '🏆 Leaderboard: {by}',
    'leaderboard.empty': 'No groups on this board yet.',
    'leaderboard.footer': '{total} groups on the board',
    'rap.none': '`{item}` has no recorded sales yet.',
    'rap.lastPrice': 'Last price',
    'rap.sales': 'Sales',

    // errors
    'error.generic': 'Something went wrong.',
    'error.IMAGE_TOO_LARGE': 'The picture is too large (max 8 MB).',
    'error.IMAGE_UNREADABLE': 'That file is not a picture I can read (PNG, JPEG, WebP, GIF).',
    'error.IMAGE_FETCH_FAILED': 'I could not download that picture. Try uploading it again.',
    'error.IMAGE_UPLOADER_LIMIT': 'You reached your daily limit of pictures. Try again tomorrow.',
    'error.IMAGE_QUOTA_EXCEEDED': 'This game cannot store more pictures right now.',
    'error.FORBIDDEN': 'This bot is not allowed to do that. Its permissions are set in the game panel.',
    'error.RATE_LIMITED': 'Too many requests. Try again in a moment.',
    'error.SCRIPT_TIMEOUT': 'That took too long. Try again.',
    'error.unknownCommand': 'This command is not set up anymore. Ask an admin to sync the bot commands.',
    'error.disabled': 'This bot is turned off.',
    'error.guildOnly': 'Use this command in the server.',
    'error.wrongChannel': 'Use this command in {channels}.',
    'error.missingRole': 'You need one of these roles to use this command: {roles}.',
    'error.cooldown': 'Slow down! Try again in {seconds}s.',
    'error.tooMany': 'You are using commands too fast. Try again in a minute.',
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)['en'];
type Catalog = Partial<Record<MessageKey, string>>;
const CATALOGS = MESSAGES as unknown as Record<string, Catalog>;

/** Languages other than English that have a catalog (for Discord *_localizations). */
export const EXTRA_LOCALES = Object.keys(CATALOGS).filter((l) => l !== 'en');

/** Best catalog for a Discord locale: exact ('pt-BR'), then language ('pt'), then English. */
function catalogFor(locale: string | undefined): Catalog {
  if (locale) {
    if (CATALOGS[locale]) return CATALOGS[locale]!;
    const lang = locale.split('-')[0]!;
    const match = Object.keys(CATALOGS).find((l) => l.split('-')[0] === lang);
    if (match) return CATALOGS[match]!;
  }
  return CATALOGS.en!;
}

export function t(locale: string | undefined, key: MessageKey, vars: Record<string, string | number> = {}): string {
  const text = catalogFor(locale)[key] ?? MESSAGES.en[key];
  return text.replace(/\{(\w+)\}/g, (_, k: string) => (k in vars ? String(vars[k]) : `{${k}}`));
}

/** Has this key a translation for this exact error code? */
export const hasKey = (key: string): key is MessageKey => key in MESSAGES.en;

/** { 'pt-BR': '...' } for every extra locale that translates the key, for Discord's registration. */
export function localizations(key: MessageKey): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const l of EXTRA_LOCALES) {
    const v = CATALOGS[l]![key];
    if (v) out[l] = v;
  }
  return Object.keys(out).length ? out : undefined;
}
