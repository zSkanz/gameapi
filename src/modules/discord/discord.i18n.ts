/**
 * Every word the Discord bot says, per language. English is the default and the fallback for any
 * missing key. Each game picks a language in the panel (Discord bot → Language):
 *   - "auto": every person sees answers in their own Discord language when we have it, and the
 *     commands are registered with Discord *_localizations for each language below;
 *   - a fixed language ("pt-BR", ...): every answer and every command description uses it.
 *
 * To add a language, copy the `en` block under a Discord locale code (see
 * discord.com/developers/docs/reference#locales), translate the values and add it to LANGUAGES.
 * Command and option NAMES (`*.name`) stay in English: Discord sends them back to us by their
 * default name, and players type the same command in every server. Translate descriptions only.
 */
const en = {
  // command definitions
  'cmd.image.name': 'image',
  'cmd.image.description': 'Turn a picture into a code to use in the game',
  'cmd.image.file.name': 'file',
  'cmd.image.file.description': 'The picture: PNG, JPEG, WebP or GIF, up to 8 MB',
  'cmd.image.label.name': 'label',
  'cmd.image.label.description': 'Optional name for the picture',
  'cmd.leaderboard.name': 'leaderboard',
  'cmd.leaderboard.description': 'Top groups by members, a balance, an item or any stat',
  'cmd.leaderboard.by.name': 'by',
  'cmd.leaderboard.by.description': 'members, balance:<currency>, item:<item> or data.<field>',
  'cmd.leaderboard.kind.name': 'kind',
  'cmd.leaderboard.kind.description': 'Group kind, e.g. guild or clan',
  'cmd.leaderboard.top.name': 'top',
  'cmd.leaderboard.top.description': 'How many to show (1-25, default 10)',
  'cmd.rap.name': 'rap',
  'cmd.rap.description': 'Recent average price of an item',
  'cmd.rap.item.name': 'item',
  'cmd.rap.item.description': 'Item key, e.g. dragon-sword',

  // /image
  'image.attach': 'Attach a picture to the command (the **file** option).',
  'image.title.ready': '🖼️ Your image code is ready',
  'image.title.pending': '⏳ Your picture is waiting for approval',
  'image.title.rejected': '🚫 This picture was rejected',
  'image.yourCode': 'Your code',
  'image.howTo': 'How to use it',
  'image.step1': 'Open the game.',
  'image.step2': 'Find where the game asks for an image code.',
  'image.step3': 'Type the code above and confirm.',
  'image.pendingNote': 'A moderator has to approve it first. The code starts working in game once it is approved.',
  'image.rejectedNote': 'It will not show in game. Try another picture.',
  'image.expires': '⏰ Expires',
  'image.expiresValue': '{relative} ({time})',
  'image.expiresAfterApproval': 'Counts from the approval',
  'image.never': 'Never',
  'image.size': '📐 Size',
  'image.replaced': '♻️ Your previous code {codes} was deleted: you keep one picture at a time.',
  'image.duplicate': '♻️ This picture was already uploaded, so it kept the same code.',
  'image.footer': 'Sent by {user}',
  'image.copy': 'Copy code',
  'image.copyHint': 'Long-press (phone) or select (computer) the code below to copy it:',

  // /leaderboard and /rap
  'leaderboard.title': '🏆 Leaderboard: {by}',
  'leaderboard.empty': 'No groups on this board yet.',
  'leaderboard.footer': '{total} groups ranked · /leaderboard by:<stat> to rank by something else',
  'rap.title': '💹 {item}',
  'rap.none': '`{item}` has no recorded sales yet.',
  'rap.lastPrice': 'Last price',
  'rap.sales': 'Sales',
  'rap.footer': 'RAP = recent average price · last sale',

  // errors (error.<API code> is picked automatically when it exists)
  'error.generic': 'Something went wrong. Try again in a moment.',
  'error.IMAGE_TOO_LARGE': 'The picture is too large. The limit is 8 MB.',
  'error.IMAGE_UNREADABLE': 'That file is not a picture I can read. Use PNG, JPEG, WebP or GIF.',
  'error.IMAGE_FETCH_FAILED': 'I could not download that picture. Try uploading it again.',
  'error.IMAGE_UPLOADER_LIMIT': 'You reached your daily limit of pictures. Try again tomorrow.',
  'error.IMAGE_QUOTA_EXCEEDED': 'This game cannot store more pictures right now. Ask an admin.',
  'error.FORBIDDEN': 'This bot is not allowed to do that. An admin can change its permissions in the game panel.',
  'error.RATE_LIMITED': 'Too many requests. Try again in a moment.',
  'error.SCRIPT_TIMEOUT': 'That took too long. Try again.',
  'error.unknownCommand': 'This command is not set up anymore. Ask an admin to register the bot commands again.',
  'error.disabled': 'This bot is turned off right now.',
  'error.guildOnly': 'Use this command in the server.',
  'error.wrongChannel': 'This command works only in {channels}.',
  'error.missingRole': 'You need one of these roles to use this command: {roles}.',
  'error.cooldown': 'Slow down! You can use another command in {seconds}s.',
  'error.tooMany': 'You are using commands too fast. Try again in a minute.',
};

export type MessageKey = keyof typeof en;
type Catalog = Partial<Record<MessageKey, string>>;

const ptBR: Catalog = {
  'cmd.image.description': 'Transforme uma imagem em um código para usar no jogo',
  'cmd.image.file.description': 'A imagem: PNG, JPEG, WebP ou GIF, até 8 MB',
  'cmd.image.label.description': 'Nome opcional para a imagem',
  'cmd.leaderboard.description': 'Ranking de grupos por membros, saldo, item ou qualquer valor',
  'cmd.leaderboard.by.description': 'members, balance:<moeda>, item:<item> ou data.<campo>',
  'cmd.leaderboard.kind.description': 'Tipo de grupo, por exemplo guild ou clan',
  'cmd.leaderboard.top.description': 'Quantos mostrar (1-25, padrão 10)',
  'cmd.rap.description': 'Preço médio recente de um item',
  'cmd.rap.item.description': 'Chave do item, por exemplo dragon-sword',

  'image.attach': 'Anexe uma imagem ao comando (a opção **file**).',
  'image.title.ready': '🖼️ Seu código de imagem está pronto',
  'image.title.pending': '⏳ Sua imagem está aguardando aprovação',
  'image.title.rejected': '🚫 Esta imagem foi recusada',
  'image.yourCode': 'Seu código',
  'image.howTo': 'Como usar',
  'image.step1': 'Abra o jogo.',
  'image.step2': 'Vá até onde o jogo pede um código de imagem.',
  'image.step3': 'Digite o código acima e confirme.',
  'image.pendingNote': 'Um moderador precisa aprovar primeiro. O código passa a funcionar no jogo depois da aprovação.',
  'image.rejectedNote': 'Ela não vai aparecer no jogo. Tente outra imagem.',
  'image.expires': '⏰ Expira',
  'image.expiresValue': '{relative} ({time})',
  'image.expiresAfterApproval': 'Conta a partir da aprovação',
  'image.never': 'Nunca',
  'image.size': '📐 Tamanho',
  'image.replaced': '♻️ Seu código anterior {codes} foi apagado: cada pessoa fica com uma imagem por vez.',
  'image.duplicate': '♻️ Esta imagem já tinha sido enviada, então manteve o mesmo código.',
  'image.footer': 'Enviado por {user}',
  'image.copy': 'Copiar código',
  'image.copyHint': 'Segure (celular) ou selecione (computador) o código abaixo para copiar:',

  'leaderboard.title': '🏆 Ranking: {by}',
  'leaderboard.empty': 'Ainda não há grupos neste ranking.',
  'leaderboard.footer': '{total} grupos no ranking · /leaderboard by:<valor> para ordenar por outra coisa',
  'rap.none': '`{item}` ainda não tem vendas registradas.',
  'rap.lastPrice': 'Último preço',
  'rap.sales': 'Vendas',
  'rap.footer': 'RAP = preço médio recente · última venda',

  'error.generic': 'Algo deu errado. Tente de novo daqui a pouco.',
  'error.IMAGE_TOO_LARGE': 'A imagem é grande demais. O limite é 8 MB.',
  'error.IMAGE_UNREADABLE': 'Esse arquivo não é uma imagem que eu consiga ler. Use PNG, JPEG, WebP ou GIF.',
  'error.IMAGE_FETCH_FAILED': 'Não consegui baixar essa imagem. Tente enviar de novo.',
  'error.IMAGE_UPLOADER_LIMIT': 'Você chegou ao limite diário de imagens. Tente de novo amanhã.',
  'error.IMAGE_QUOTA_EXCEEDED': 'Este jogo não pode guardar mais imagens agora. Fale com um admin.',
  'error.FORBIDDEN': 'Este bot não tem permissão para isso. Um admin pode mudar as permissões no painel do jogo.',
  'error.RATE_LIMITED': 'Muitas requisições. Tente de novo daqui a pouco.',
  'error.SCRIPT_TIMEOUT': 'Demorou demais. Tente de novo.',
  'error.unknownCommand': 'Este comando não está mais configurado. Peça a um admin para registrar os comandos do bot de novo.',
  'error.disabled': 'Este bot está desligado no momento.',
  'error.guildOnly': 'Use este comando no servidor.',
  'error.wrongChannel': 'Este comando só funciona em {channels}.',
  'error.missingRole': 'Você precisa de um destes cargos para usar este comando: {roles}.',
  'error.cooldown': 'Calma! Você pode usar outro comando em {seconds}s.',
  'error.tooMany': 'Você está usando comandos rápido demais. Tente de novo em um minuto.',
};

const esES: Catalog = {
  'cmd.image.description': 'Convierte una imagen en un código para usar en el juego',
  'cmd.image.file.description': 'La imagen: PNG, JPEG, WebP o GIF, hasta 8 MB',
  'cmd.image.label.description': 'Nombre opcional para la imagen',
  'cmd.leaderboard.description': 'Ranking de grupos por miembros, saldo, objeto o cualquier valor',
  'cmd.leaderboard.by.description': 'members, balance:<moneda>, item:<objeto> o data.<campo>',
  'cmd.leaderboard.kind.description': 'Tipo de grupo, por ejemplo guild o clan',
  'cmd.leaderboard.top.description': 'Cuántos mostrar (1-25, por defecto 10)',
  'cmd.rap.description': 'Precio medio reciente de un objeto',
  'cmd.rap.item.description': 'Clave del objeto, por ejemplo dragon-sword',

  'image.attach': 'Adjunta una imagen al comando (la opción **file**).',
  'image.title.ready': '🖼️ Tu código de imagen está listo',
  'image.title.pending': '⏳ Tu imagen está esperando aprobación',
  'image.title.rejected': '🚫 Esta imagen fue rechazada',
  'image.yourCode': 'Tu código',
  'image.howTo': 'Cómo usarlo',
  'image.step1': 'Abre el juego.',
  'image.step2': 'Ve a donde el juego pide un código de imagen.',
  'image.step3': 'Escribe el código de arriba y confirma.',
  'image.pendingNote': 'Un moderador tiene que aprobarla primero. El código funciona en el juego después de la aprobación.',
  'image.rejectedNote': 'No aparecerá en el juego. Prueba con otra imagen.',
  'image.expires': '⏰ Caduca',
  'image.expiresValue': '{relative} ({time})',
  'image.expiresAfterApproval': 'Cuenta desde la aprobación',
  'image.never': 'Nunca',
  'image.size': '📐 Tamaño',
  'image.replaced': '♻️ Tu código anterior {codes} se borró: cada persona tiene una imagen a la vez.',
  'image.duplicate': '♻️ Esta imagen ya se había enviado, así que mantiene el mismo código.',
  'image.footer': 'Enviado por {user}',
  'image.copy': 'Copiar código',
  'image.copyHint': 'Mantén pulsado (móvil) o selecciona (ordenador) el código de abajo para copiarlo:',

  'leaderboard.title': '🏆 Ranking: {by}',
  'leaderboard.empty': 'Todavía no hay grupos en este ranking.',
  'leaderboard.footer': '{total} grupos en el ranking · /leaderboard by:<valor> para ordenar por otra cosa',
  'rap.none': '`{item}` todavía no tiene ventas registradas.',
  'rap.lastPrice': 'Último precio',
  'rap.sales': 'Ventas',
  'rap.footer': 'RAP = precio medio reciente · última venta',

  'error.generic': 'Algo salió mal. Inténtalo de nuevo en un momento.',
  'error.IMAGE_TOO_LARGE': 'La imagen es demasiado grande. El límite es 8 MB.',
  'error.IMAGE_UNREADABLE': 'Ese archivo no es una imagen que pueda leer. Usa PNG, JPEG, WebP o GIF.',
  'error.IMAGE_FETCH_FAILED': 'No pude descargar esa imagen. Intenta subirla de nuevo.',
  'error.IMAGE_UPLOADER_LIMIT': 'Llegaste al límite diario de imágenes. Inténtalo mañana.',
  'error.IMAGE_QUOTA_EXCEEDED': 'Este juego no puede guardar más imágenes ahora. Avisa a un admin.',
  'error.FORBIDDEN': 'Este bot no tiene permiso para eso. Un admin puede cambiar sus permisos en el panel del juego.',
  'error.RATE_LIMITED': 'Demasiadas solicitudes. Inténtalo de nuevo en un momento.',
  'error.SCRIPT_TIMEOUT': 'Tardó demasiado. Inténtalo de nuevo.',
  'error.unknownCommand': 'Este comando ya no está configurado. Pide a un admin que registre de nuevo los comandos del bot.',
  'error.disabled': 'Este bot está apagado ahora mismo.',
  'error.guildOnly': 'Usa este comando en el servidor.',
  'error.wrongChannel': 'Este comando solo funciona en {channels}.',
  'error.missingRole': 'Necesitas uno de estos roles para usar este comando: {roles}.',
  'error.cooldown': '¡Más despacio! Podrás usar otro comando en {seconds}s.',
  'error.tooMany': 'Estás usando comandos demasiado rápido. Inténtalo en un minuto.',
};

export const MESSAGES: Record<string, Catalog> & { en: typeof en } = { en, 'pt-BR': ptBR, 'es-ES': esES };

/** What a game can pick in the panel. 'auto' = each person's own Discord language. */
export const LANGUAGES = ['auto', 'en', 'pt-BR', 'es-ES'] as const;
export type Language = (typeof LANGUAGES)[number];

/** Languages other than English that have a catalog (for Discord *_localizations). */
export const EXTRA_LOCALES = Object.keys(MESSAGES).filter((l) => l !== 'en');

/** Best catalog for a Discord locale: exact ('pt-BR'), then language ('pt'), then English. */
function catalogFor(locale: string | undefined): Catalog {
  if (locale) {
    if (MESSAGES[locale]) return MESSAGES[locale]!;
    const lang = locale.split('-')[0]!;
    const match = Object.keys(MESSAGES).find((l) => l.split('-')[0] === lang);
    if (match) return MESSAGES[match]!;
  }
  return MESSAGES.en;
}

export function t(locale: string | undefined, key: MessageKey, vars: Record<string, string | number> = {}): string {
  const text = catalogFor(locale)[key] ?? en[key];
  return text.replace(/\{(\w+)\}/g, (_, k: string) => (k in vars ? String(vars[k]) : `{${k}}`));
}

/** Has this key a translation for this exact error code? */
export const hasKey = (key: string): key is MessageKey => key in en;

/** { 'pt-BR': '...' } for every extra locale that translates the key, for Discord's registration. */
export function localizations(key: MessageKey): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const l of EXTRA_LOCALES) {
    const v = MESSAGES[l]![key];
    if (v) out[l] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The locale answers use: the game's fixed language, or the person's own. */
export const answerLocale = (language: string, userLocale: string | undefined): string | undefined =>
  language === 'auto' ? userLocale : language;
