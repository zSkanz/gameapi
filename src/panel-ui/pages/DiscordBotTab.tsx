import { useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Bot, Plus, RefreshCw, Save, Trash2, Unlink } from 'lucide-react';
import { discordApi, errorMessage, scriptsApi, type DiscordAccess, type DiscordBot, type DiscordCommand, type DiscordLanguage, type DiscordOptionType } from '../api';
import { useAsync } from '../useAsync';
import { Alert, CollapsibleCard, ConfirmModal, CopyButton, ErrorState, IconBtn, LoadingState, num, relTime, useToast } from '../ui';
import type { GameContext } from './GameDetail';

/** What a bot may be allowed to do in the game (the game-key permissions). */
const BOT_PERMISSIONS: [string, string][] = [
  ['images:read', 'Read image codes'],
  ['images:write', 'Create image codes (needed by /image)'],
  ['groups:read', 'Read groups and leaderboards (needed by /leaderboard)'],
  ['groups:write', 'Change groups'],
  ['rap:read', 'Read item RAP (needed by /rap)'],
  ['rap:write', 'Record sales'],
  ['stock:read', 'Read stock'],
  ['stock:write', 'Change stock'],
  ['serial:read', 'Read serials'],
  ['serial:write', 'Issue serials'],
  ['scripts:run', 'Run game scripts (needed by custom commands)'],
  ['config:read', 'Read live config'],
  ['funnel:read', 'Read funnels'],
];
const DEFAULT_PERMISSIONS = ['images:read', 'images:write', 'groups:read', 'rap:read', 'scripts:run'];
const BUILTINS: { key: 'image' | 'leaderboard' | 'rap'; usage: string; what: string }[] = [
  { key: 'image', usage: '/image file:<picture> label:<name>', what: 'Turns the picture into a code for the game.' },
  { key: 'leaderboard', usage: '/leaderboard by:data.power kind:guild top:10', what: 'Top groups by members, a balance, an item or any number in their data.' },
  { key: 'rap', usage: '/rap item:dragon-sword', what: 'RAP, last price and sales of an item.' },
];
const LANGUAGES: [DiscordLanguage, string][] = [
  ['auto', 'Automatic: each person\'s Discord language'],
  ['en', 'English'],
  ['pt-BR', 'Português (Brasil)'],
  ['es-ES', 'Español'],
];
const OPTION_TYPES: DiscordOptionType[] = ['string', 'integer', 'number', 'boolean', 'user', 'attachment'];
const NAME_RE = /^[-_a-z0-9]{1,32}$/;

/**
 * Link a Discord bot to this game. Every game owner creates their own application in the
 * Discord Developer Portal; Discord then calls this API for the bot's slash commands.
 */
export function DiscordBotTab() {
  const { gameId } = useOutletContext<GameContext>();
  const state = useAsync((signal) => discordApi.get(gameId, signal), [gameId]);
  const scripts = useAsync((signal) => scriptsApi.list(gameId, signal).catch(() => []), [gameId]);

  if (state.loading) return <div className="card"><LoadingState label="Loading bot…" /></div>;
  if (state.error) return <div className="card"><ErrorState error={state.error} retry={state.reload} /></div>;
  const data = state.data!;
  const bot = 'applicationId' in data ? data : null;
  return (
    <div className="stack">
      <Guide url={data.interactionsUrl} linked={!!bot} />
      <BotForm key={bot?.updatedAt ?? 'new'} gameId={gameId} bot={bot} scriptIds={(scripts.data ?? []).map((s) => s.scriptId)} onSaved={state.reload} />
    </div>
  );
}

function Guide({ url, linked }: { url: string; linked: boolean }) {
  return (
    <CollapsibleCard title="How to link a bot" subtitle="About 5 minutes, once per game. Every game has its own bot." defaultOpen={!linked} icon={<Bot size={16} />}>
      <ol className="guide-steps">
        <li>
          Open the <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">Discord Developer Portal</a> and click <b>New Application</b>. The application&apos;s
          name and icon are what players see as the bot&apos;s name and picture; change them there any time (<b>General Information</b> and <b>Bot</b>).
        </li>
        <li>
          In <b>General Information</b>, copy the <b>Application ID</b> and the <b>Public Key</b> into the form below.
        </li>
        <li>
          In <b>Bot</b>, click <b>Reset Token</b> and paste the token below. It is only used to register the commands and is never shown again.
        </li>
        <li>
          Click <b>Save</b> here, then paste this URL in <b>General Information → Interactions Endpoint URL</b> and save it there. Discord checks it right away.
          <div className="guide-url">
            <span className="mono">{url}</span>
            <CopyButton value={url} />
          </div>
        </li>
        <li>
          Click <b>Register commands</b> below. Put a <b>Server ID</b> in the form to see them in that server at once; global commands can take up to an hour.
        </li>
        <li>
          Invite the bot: <b>Installation</b> (or OAuth2 → URL Generator) with the <span className="mono">applications.commands</span> scope, and open the link.
        </li>
        <li>
          Done: everyone in the server can use the commands. Limit channels, roles and spam in <b>Who can use it</b> below. Nothing admin is reachable from Discord; the bot only
          has the permissions you tick at the bottom.
        </li>
      </ol>
    </CollapsibleCard>
  );
}

/** One "who can use it" row in the form: ids typed as comma or space separated lists. */
interface RuleRow {
  command: string;
  roles: string;
  channels: string;
}
const ids = (text: string) => text.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const idsOk = (text: string) => ids(text).every((x) => /^\d{15,25}$/.test(x));
const toRows = (a: DiscordAccess | undefined): RuleRow[] =>
  Object.entries(a ?? {}).map(([command, r]) => ({ command, roles: r.roles.join(', '), channels: r.channels.join(', ') }));

/** What /image answers look like, so admins see the message before players do. */
const PREVIEW: Record<Exclude<DiscordLanguage, 'auto'>, { title: string; code: string; how: string; s1: string; s2: string; s3: string; exp: string; size: string; copy: string; in1h: string }> = {
  en: { title: '🖼️ Your image code is ready', code: 'Your code', how: 'How to use it', s1: 'Open the game.', s2: 'Find where the game asks for an image code.', s3: 'Type the code above and confirm.', exp: '⏰ Expires', size: '📐 Size', copy: 'Copy code', in1h: 'in 1 hour' },
  'pt-BR': { title: '🖼️ Seu código de imagem está pronto', code: 'Seu código', how: 'Como usar', s1: 'Abra o jogo.', s2: 'Vá até onde o jogo pede um código de imagem.', s3: 'Digite o código acima e confirme.', exp: '⏰ Expira', size: '📐 Tamanho', copy: 'Copiar código', in1h: 'em 1 hora' },
  'es-ES': { title: '🖼️ Tu código de imagen está listo', code: 'Tu código', how: 'Cómo usarlo', s1: 'Abre el juego.', s2: 'Ve a donde el juego pide un código de imagen.', s3: 'Escribe el código de arriba y confirma.', exp: '⏰ Caduca', size: '📐 Tamaño', copy: 'Copiar código', in1h: 'dentro de 1 hora' },
};
function ImagePreview({ language, imageHelp }: { language: DiscordLanguage; imageHelp: string }) {
  const p = PREVIEW[language === 'auto' ? 'en' : language];
  return (
    <div className="discord-preview" aria-label="Preview of the /image answer">
      <span className="hint">Preview of the /image answer{language === 'auto' ? ' (each person sees their own language)' : ''}</span>
      <div className="discord-embed">
        <b>{p.title}</b>
        <span className="discord-embed-label">{p.code}</span>
        <span className="discord-embed-code">K7M2Q</span>
        <span className="discord-embed-label">{p.how}</span>
        <span>1. {p.s1}</span>
        <span>2. {imageHelp || p.s2}</span>
        <span>3. {p.s3}</span>
        <div className="row" style={{ gap: 24, marginTop: 6 }}>
          <span><b>{p.exp}</b><br />{p.in1h}</span>
          <span><b>{p.size}</b><br />256×256</span>
        </div>
      </div>
      <span className="discord-button">📋 {p.copy}</span>
    </div>
  );
}

const emptyCommand = (): DiscordCommand => ({ name: '', description: '', scriptId: '', path: '/', ephemeral: false, options: [] });

function BotForm({ gameId, bot, scriptIds, onSaved }: { gameId: string; bot: DiscordBot | null; scriptIds: string[]; onSaved: () => void }) {
  const toast = useToast();
  const [applicationId, setApplicationId] = useState(bot?.applicationId ?? '');
  const [publicKey, setPublicKey] = useState(bot?.publicKey ?? '');
  const [token, setToken] = useState('');
  const [guildId, setGuildId] = useState(bot?.guildId ?? '');
  const [enabled, setEnabled] = useState(bot?.enabled ?? true);
  const [perms, setPerms] = useState<string[]>(bot?.permissions ?? DEFAULT_PERMISSIONS);
  const [builtins, setBuiltins] = useState(bot?.builtins ?? { image: true, leaderboard: true, rap: true });
  const [commands, setCommands] = useState<DiscordCommand[]>(bot?.commands ?? []);
  const [rules, setRules] = useState<RuleRow[]>(toRows(bot?.access));
  const [cooldown, setCooldown] = useState(String(bot?.cooldownSeconds ?? 3));
  const [perMinute, setPerMinute] = useState(String(bot?.perMinute ?? 10));
  const [language, setLanguage] = useState<DiscordLanguage>(bot?.language ?? 'auto');
  const [imageHelp, setImageHelp] = useState(bot?.imageHelp ?? '');
  const [busy, setBusy] = useState<'save' | 'sync' | 'unlink' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [unlinking, setUnlinking] = useState(false);
  const [syncInfo, setSyncInfo] = useState<string | null>(null);

  useEffect(() => setError(null), [applicationId, publicKey, token]);

  const idOk = /^\d{15,25}$/.test(applicationId.trim());
  const keyOk = /^[0-9a-fA-F]{64}$/.test(publicKey.trim());
  const guildOk = guildId.trim() === '' || /^\d{15,25}$/.test(guildId.trim());
  const commandsOk = commands.every((c) => NAME_RE.test(c.name) && c.description.trim() && c.scriptId && c.path.startsWith('/') && c.options.every((o) => NAME_RE.test(o.name) && o.description.trim()));
  const commandNames = ['*', ...BUILTINS.filter((b) => builtins[b.key]).map((b) => b.key), ...commands.map((c) => c.name).filter(Boolean)];
  const liveRules = rules.filter((r) => commandNames.includes(r.command));
  const rulesOk = liveRules.every((r) => idsOk(r.roles) && idsOk(r.channels)) && new Set(liveRules.map((r) => r.command)).size === liveRules.length;
  const cd = Number(cooldown);
  const pm = Number(perMinute);
  const limitsOk = Number.isInteger(cd) && cd >= 0 && cd <= 3600 && Number.isInteger(pm) && pm >= 1 && pm <= 120;
  const valid = idOk && keyOk && guildOk && commandsOk && rulesOk && limitsOk;

  const save = async () => {
    setBusy('save');
    setError(null);
    try {
      await discordApi.put(gameId, {
        applicationId: applicationId.trim(),
        publicKey: publicKey.trim(),
        ...(token.trim() ? { botToken: token.trim() } : {}),
        guildId: guildId.trim() || null,
        enabled,
        permissions: perms,
        builtins,
        commands: commands.map((c) => ({ ...c, description: c.description.trim(), options: c.options.map((o) => ({ ...o, description: o.description.trim() })) })),
        access: Object.fromEntries(liveRules.map((r) => [r.command, { roles: ids(r.roles), channels: ids(r.channels) }])),
        cooldownSeconds: cd,
        perMinute: pm,
        language,
        imageHelp: imageHelp.trim() || null,
      });
      if (bot && bot.language !== language && bot.hasToken) toast.info('Language changed: click Register commands so the command descriptions follow.');
      toast.success(bot ? 'Bot settings saved.' : 'Bot linked. Now paste the Interactions Endpoint URL in Discord and register the commands.');
      setToken('');
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const sync = async () => {
    setBusy('sync');
    setError(null);
    try {
      const r = await discordApi.sync(gameId);
      setSyncInfo(`Registered ${r.registered.map((n) => `/${n}`).join(', ')} ${r.scope === 'guild' ? 'in your server' : 'globally (can take up to an hour to appear)'}.`);
      toast.success('Commands registered with Discord.');
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const unlink = async () => {
    setBusy('unlink');
    try {
      await discordApi.remove(gameId);
      toast.success('Bot unlinked.');
      onSaved();
    } catch (err) {
      toast.error(err);
      setBusy(null);
    }
  };

  const setCommand = (i: number, c: DiscordCommand) => setCommands(commands.map((x, j) => (j === i ? c : x)));

  return (
    <>
      {bot ? (
        <div className="card card-body">
          <div className="row row-wrap script-stats">
            <span className={bot.enabled ? 'badge badge-ok' : 'badge badge-muted'}>{bot.enabled ? 'On' : 'Off'}</span>
            <span>{num(bot.interactions)} commands answered</span>
            {bot.lastInteractionAt ? <span>last {relTime(bot.lastInteractionAt)}</span> : <span>no commands yet</span>}
            <span>{bot.lastSyncAt ? `commands registered ${relTime(bot.lastSyncAt)}` : 'commands not registered yet'}</span>
          </div>
          {bot.lastSyncError ? <Alert>Last registration failed: {bot.lastSyncError}</Alert> : null}
          {bot.lastError ? <Alert kind="warn">Last command error {relTime(bot.lastErrorAt)}: {bot.lastError}</Alert> : null}
        </div>
      ) : null}

      <div className="card card-body stack">
        <b>Bot</b>
        <div className="row row-wrap" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 220px' }}>
            <label className="label" htmlFor="db-a">Application ID</label>
            <input id="db-a" className="input mono" value={applicationId} onChange={(e) => setApplicationId(e.target.value)} placeholder="1234567890123456789" />
          </div>
          <div className="field" style={{ flex: '2 1 360px' }}>
            <label className="label" htmlFor="db-k">Public Key</label>
            <input id="db-k" className="input mono" value={publicKey} onChange={(e) => setPublicKey(e.target.value)} placeholder="64 hex characters" />
          </div>
        </div>
        <div className="row row-wrap" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '2 1 360px' }}>
            <label className="label" htmlFor="db-t">Bot token</label>
            <input id="db-t" className="input mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={bot?.hasToken ? 'Saved. Leave empty to keep it' : 'Bot → Reset Token'} />
          </div>
          <div className="field" style={{ flex: '1 1 220px' }}>
            <label className="label" htmlFor="db-g">Server ID (optional)</label>
            <input id="db-g" className="input mono" value={guildId} onChange={(e) => setGuildId(e.target.value)} placeholder="Commands only in this server" />
            <span className="hint">Right-click the server with Developer Mode on → Copy Server ID.</span>
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Answer commands (turn off to pause the bot without unlinking it)
        </label>
      </div>

      <div className="card card-body stack">
        <b>Built-in commands</b>
        {BUILTINS.map((b) => (
          <label key={b.key} className="check discord-builtin">
            <input type="checkbox" checked={builtins[b.key]} onChange={(e) => setBuiltins({ ...builtins, [b.key]: e.target.checked })} />
            <span>
              <span className="mono cell-strong">{b.usage}</span>
              <span className="hint"> {b.what}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="card card-body stack">
        <b>Messages</b>
        <div className="row row-wrap" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 260px' }}>
            <label className="label" htmlFor="db-lang">Language</label>
            <select id="db-lang" className="select" value={language} onChange={(e) => setLanguage(e.target.value as DiscordLanguage)}>
              {LANGUAGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <span className="hint">Answers and command descriptions. After changing it, click Register commands.</span>
          </div>
          <div className="field" style={{ flex: '2 1 360px' }}>
            <label className="label" htmlFor="db-help">Where players type an image code</label>
            <input id="db-help" className="input" maxLength={300} value={imageHelp} onChange={(e) => setImageHelp(e.target.value)}
              placeholder="Find where the game asks for an image code." />
            <span className="hint">Shown as step 2 in the /image answer, e.g. &quot;Open Guild → Emblem → Image code&quot;.</span>
          </div>
        </div>
        <ImagePreview language={language} imageHelp={imageHelp.trim()} />
      </div>

      <div className="card card-body stack">
        <div className="row">
          <b>Custom commands</b>
          <div className="spacer" />
          <button className="btn btn-sm" onClick={() => setCommands([...commands, emptyCommand()])} disabled={commands.length >= 50}>
            <Plus size={13} />
            Add command
          </button>
        </div>
        <span className="hint">
          Each command calls a route of a game script with POST. The script gets <span className="mono">{'{ command, options, user, guildId, channelId, locale }'}</span> and returns
          a string, or <span className="mono">{'{ content, embeds, ephemeral }'}</span>.
        </span>
        {commands.length === 0 ? <p className="hint">None yet.</p> : null}
        {commands.map((c, i) => (
          <div key={i} className="discord-command">
            <div className="row row-wrap" style={{ alignItems: 'flex-end' }}>
              <div className="field" style={{ width: 160 }}>
                <label className="label">Name</label>
                <input className="input mono" value={c.name} maxLength={32} onChange={(e) => setCommand(i, { ...c, name: e.target.value.toLowerCase() })} placeholder="daily" />
              </div>
              <div className="field" style={{ flex: '1 1 220px' }}>
                <label className="label">Description</label>
                <input className="input" value={c.description} maxLength={100} onChange={(e) => setCommand(i, { ...c, description: e.target.value })} placeholder="Claim your daily reward" />
              </div>
              <div className="field" style={{ width: 170 }}>
                <label className="label">Script</label>
                <select className="select" value={c.scriptId} onChange={(e) => setCommand(i, { ...c, scriptId: e.target.value })}>
                  <option value="">Choose…</option>
                  {[...new Set([...scriptIds, ...(c.scriptId ? [c.scriptId] : [])])].map((s) => <option key={s}>{s}</option>)}
                </select>
              </div>
              <div className="field" style={{ width: 150 }}>
                <label className="label">Route</label>
                <input className="input mono" value={c.path} onChange={(e) => setCommand(i, { ...c, path: e.target.value })} placeholder="/daily" />
              </div>
              <IconBtn title="Remove command" danger onClick={() => setCommands(commands.filter((_, j) => j !== i))}><Trash2 size={14} /></IconBtn>
            </div>
            <label className="check">
              <input type="checkbox" checked={c.ephemeral} onChange={(e) => setCommand(i, { ...c, ephemeral: e.target.checked })} />
              Only the person who ran it sees the answer
            </label>
            {c.options.map((o, k) => (
              <div key={k} className="row row-wrap discord-option">
                <input className="input mono" style={{ width: 140 }} value={o.name} maxLength={32} placeholder="option" aria-label="Option name"
                  onChange={(e) => setCommand(i, { ...c, options: c.options.map((x, m) => (m === k ? { ...x, name: e.target.value.toLowerCase() } : x)) })} />
                <input className="input" style={{ flex: '1 1 180px' }} value={o.description} maxLength={100} placeholder="What to type" aria-label="Option description"
                  onChange={(e) => setCommand(i, { ...c, options: c.options.map((x, m) => (m === k ? { ...x, description: e.target.value } : x)) })} />
                <select className="select" style={{ width: 130 }} value={o.type} aria-label="Option type"
                  onChange={(e) => setCommand(i, { ...c, options: c.options.map((x, m) => (m === k ? { ...x, type: e.target.value as DiscordOptionType } : x)) })}>
                  {OPTION_TYPES.map((tp) => <option key={tp}>{tp}</option>)}
                </select>
                <label className="check">
                  <input type="checkbox" checked={o.required}
                    onChange={(e) => setCommand(i, { ...c, options: c.options.map((x, m) => (m === k ? { ...x, required: e.target.checked } : x)).sort((a, b) => Number(b.required) - Number(a.required)) })} />
                  Required
                </label>
                <IconBtn title="Remove option" onClick={() => setCommand(i, { ...c, options: c.options.filter((_, m) => m !== k) })}><Trash2 size={13} /></IconBtn>
              </div>
            ))}
            <button className="btn btn-sm btn-ghost" style={{ alignSelf: 'flex-start' }} disabled={c.options.length >= 25}
              onClick={() => setCommand(i, { ...c, options: [...c.options, { name: '', description: '', type: 'string', required: false }] })}>
              <Plus size={13} />
              Add option
            </button>
          </div>
        ))}
      </div>

      <div className="card card-body stack">
        <b>Who can use it</b>
        <span className="hint">
          The bot is public: everyone in your server can use its commands. Add a rule to limit a command (or all of them) to some channels or roles. Ids are copied with
          Developer Mode on (right-click → Copy Channel ID / Copy Role ID). Empty = every channel / everyone.
        </span>
        {rules.map((r, i) => {
          const set = (x: Partial<RuleRow>) => setRules(rules.map((y, j) => (j === i ? { ...y, ...x } : y)));
          const stale = !commandNames.includes(r.command);
          return (
            <div key={i} className="row row-wrap" style={{ alignItems: 'flex-end' }}>
              <div className="field" style={{ width: 170 }}>
                <label className="label">Command</label>
                <select className="select" value={r.command} onChange={(e) => set({ command: e.target.value })}>
                  {[...new Set([...commandNames, r.command])].map((n) => <option key={n} value={n}>{n === '*' ? 'All commands' : `/${n}`}</option>)}
                </select>
              </div>
              <div className="field" style={{ flex: '1 1 220px' }}>
                <label className="label">Only in channels</label>
                <input className={idsOk(r.channels) ? 'input mono' : 'input mono input-error'} value={r.channels} onChange={(e) => set({ channels: e.target.value })} placeholder="Any channel" />
              </div>
              <div className="field" style={{ flex: '1 1 220px' }}>
                <label className="label">Only for roles</label>
                <input className={idsOk(r.roles) ? 'input mono' : 'input mono input-error'} value={r.roles} onChange={(e) => set({ roles: e.target.value })} placeholder="Everyone" />
              </div>
              <IconBtn title="Remove rule" danger onClick={() => setRules(rules.filter((_, j) => j !== i))}><Trash2 size={14} /></IconBtn>
              {stale ? <span className="hint">This command is gone: the rule is dropped on save.</span> : null}
            </div>
          );
        })}
        <button className="btn btn-sm btn-ghost" style={{ alignSelf: 'flex-start' }} disabled={rules.length >= 60}
          onClick={() => setRules([...rules, { command: commandNames.find((n) => !rules.some((r) => r.command === n)) ?? '*', roles: '', channels: '' }])}>
          <Plus size={13} />
          Add rule
        </button>
        {!rulesOk ? <span className="hint">One rule per command, and ids are 15-25 digits.</span> : null}
        <div className="row row-wrap" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ width: 220 }}>
            <label className="label" htmlFor="db-cd">Wait between commands (seconds)</label>
            <input id="db-cd" className="input input-num" type="number" min={0} max={3600} value={cooldown} onChange={(e) => setCooldown(e.target.value)} />
            <span className="hint">Per person. 0 = no wait.</span>
          </div>
          <div className="field" style={{ width: 220 }}>
            <label className="label" htmlFor="db-pm">Commands per minute</label>
            <input id="db-pm" className="input input-num" type="number" min={1} max={120} value={perMinute} onChange={(e) => setPerMinute(e.target.value)} />
            <span className="hint">Per person, so nobody can flood the bot.</span>
          </div>
        </div>
      </div>

      <CollapsibleCard title="What the bot may do in this game" subtitle="Commands and the scripts they call act with exactly these permissions.">
        <div className="discord-perms">
          {BOT_PERMISSIONS.map(([p, label]) => (
            <label key={p} className="check">
              <input type="checkbox" checked={perms.includes(p)} onChange={(e) => setPerms(e.target.checked ? [...perms, p] : perms.filter((x) => x !== p))} />
              <span className="mono">{p}</span> <span className="hint">{label}</span>
            </label>
          ))}
        </div>
      </CollapsibleCard>

      {error ? <Alert>{errorMessage(error)}</Alert> : null}
      {syncInfo ? <Alert kind="info">{syncInfo}</Alert> : null}
      <div className="row row-wrap">
        <button className="btn btn-primary" onClick={save} disabled={!!busy || !valid}>
          <Save size={14} />
          {bot ? 'Save' : 'Link bot'}
        </button>
        {bot ? (
          <button className="btn" onClick={sync} disabled={!!busy || !bot.hasToken} title={bot.hasToken ? undefined : 'Save the bot token first'}>
            <RefreshCw size={14} />
            Register commands
          </button>
        ) : null}
        <div className="spacer" />
        {!valid ? <span className="hint">Check the highlighted fields: ids are digits, the key is 64 hex characters, command names are lower case.</span> : null}
        {bot ? (
          <button className="btn btn-ghost-danger" onClick={() => setUnlinking(true)} disabled={!!busy}>
            <Unlink size={14} />
            Unlink
          </button>
        ) : null}
      </div>

      {unlinking ? (
        <ConfirmModal title="Unlink the Discord bot?" verb="Unlink" busy={busy === 'unlink'} onConfirm={unlink} onClose={() => setUnlinking(false)}>
          Its commands stop working here at once. The application stays in your Discord Developer Portal.
        </ConfirmModal>
      ) : null}
    </>
  );
}
