import { useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Eraser, Pencil, Plus, Power, PowerOff, Radio, RotateCcw, Send, Trash2 } from 'lucide-react';
import { api, type RelayMessage, type RelayStatus, type RelayTarget } from '../api';
import { Luau } from '../luau';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAsync } from '../useAsync';
import {
  Alert,
  CollapsibleCard,
  ConfirmModal,
  CopyButton,
  DeliveryBadge,
  EmptyState,
  ErrorState,
  FormDialog,
  IconBtn,
  LoadingState,
  SecretModal,
  Spinner,
  TimeCell,
  num,
  useSubmit,
  useToast,
} from '../ui';
import type { GameContext } from './GameDetail';

/**
 * Webhook relay: game servers send their Discord (or other webhook) messages through the API,
 * which delivers them from its own address. Discord blocks and rate-limits a lot of what comes
 * straight from Roblox; this is the optional way around it.
 */
export function RelayTab() {
  const ctx = useOutletContext<GameContext>();
  const { gameId } = ctx;
  const canWrite = ctx.can.relayWrite;
  const toast = useToast();

  const targets = useAsync((signal) => api.relayTargets(gameId, signal), [gameId]);
  const [editing, setEditing] = useState<RelayTarget | 'new' | null>(null);
  const [deleting, setDeleting] = useState<RelayTarget | null>(null);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0); // bumps the messages list after an action

  const [sort, onSort] = useSort<'name' | 'kind' | 'state' | 'pending' | 'sent' | 'failed' | 'last'>('name', 'asc');
  const rows = useSortedRows(targets.data?.items, sort, {
    name: (t) => t.name,
    kind: (t) => t.kind,
    state: (t) => (!t.enabled ? 'off' : t.blockedUntil ? 'waiting' : t.lastError ? 'failing' : 'on'),
    pending: (t) => t.pending,
    sent: (t) => t.sentCount,
    failed: (t) => t.failedCount,
    last: (t) => at(t.lastAttemptAt),
  });

  // While anything waits, refresh so the counts and health move on their own.
  const waiting = (targets.data?.items ?? []).some((t) => t.pending > 0);
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => targets.reload(), 4000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting]);

  async function run(name: string, fn: () => Promise<unknown>, done: string) {
    setBusy(name);
    try {
      await fn();
      toast.success(done);
      targets.reload();
      setNonce((n) => n + 1);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
    }
  }

  const firstName = targets.data?.items.find((t) => t.origin === 'panel')?.name ?? 'logs';
  const usage = `const GameApi = require(game.ServerScriptService.GameApiClient)
const api = GameApi.new({ baseUrl = "https://api.yourgame.com", apiKey = HttpService:GetSecret("gameapi_key"), gameId = "${gameId}" })

-- a target from this tab (the webhook URL never leaves the server)
api:sendWebhook("${firstName}", { content = \`{player.Name} bought the Dragon Sword\` })
api:sendWebhook("${firstName}", "Server started") -- a string is sent as content

-- or keep the Discord URL you already have, with no setup here
api:sendDiscordWebhook(HttpService:GetSecret("discord_hook"), {
	embeds = { { title = "Purchase", description = "Dragon Sword", color = 0xF1C40F } },
})

-- never wait for it
task.spawn(api.sendWebhook, api, "${firstName}", "Round ended")`;

  return (
    <div className="stack">
      <Alert kind="info">
        Optional. Discord blocks and rate-limits many requests that come straight from Roblox servers, so messages get lost. With the relay, your game sends to
        this API instead: it answers at once and delivers from its own address, one message at a time per webhook, following Discord&apos;s limits and
        retrying on errors. The game&apos;s API key needs the <code className="mono">relay:send</code> scope (API keys tab). Works with Discord and any other
        https webhook (Slack, n8n, Zapier, your own server).
      </Alert>

      <div className="card">
        <div className="card-head">
          <span className="card-title">
            <Radio size={15} /> Targets
          </span>
          <div className="spacer" />
          {canWrite ? (
            <button className="btn btn-primary btn-sm" onClick={() => setEditing('new')}>
              <Plus size={13} />
              New target
            </button>
          ) : null}
        </div>
        {targets.loading && !targets.data ? (
          <LoadingState label="Loading targets…" />
        ) : targets.error ? (
          <ErrorState error={targets.error} retry={targets.reload} />
        ) : rows.length === 0 ? (
          <EmptyState
            title="No targets yet"
            msg="Add a Discord webhook URL here and send to it by name from the game, or just call sendDiscordWebhook with your URL: it shows up here on the first message."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <SortTh label="Target" k="name" text state={sort} onSort={onSort} />
                  <SortTh label="Kind" k="kind" text state={sort} onSort={onSort} />
                  <SortTh label="State" k="state" text state={sort} onSort={onSort} />
                  <SortTh label="Waiting" k="pending" num state={sort} onSort={onSort} />
                  <SortTh label="Sent" k="sent" num state={sort} onSort={onSort} />
                  <SortTh label="Failed" k="failed" num state={sort} onSort={onSort} />
                  <SortTh label="Last delivery" k="last" state={sort} onSort={onSort} />
                  {canWrite ? <th className="actions" /> : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.name}>
                    <td>
                      <div className="cell-strong mono">{t.name}</div>
                      <div className="list-meta mono">
                        {t.url}
                        {t.origin === 'direct' ? ' · created by the game' : ''}
                      </div>
                    </td>
                    <td>
                      <span className={`badge ${t.kind === 'discord' ? 'badge-admin' : 'badge-muted'}`}>{t.kind === 'discord' ? 'Discord' : 'Webhook'}</span>
                      {t.kind === 'generic' && t.signed ? <div className="list-meta">signed</div> : null}
                    </td>
                    <td>
                      {!t.enabled ? (
                        <span className="badge badge-warn">Off</span>
                      ) : t.blockedUntil ? (
                        <span className="badge badge-warn" title="Discord asked to slow down; sending resumes on its own">
                          Paused by Discord
                        </span>
                      ) : (
                        <DeliveryBadge status={t} />
                      )}
                      {t.lastError ? <div className="list-meta" style={{ maxWidth: 240 }}>{t.lastError}</div> : null}
                    </td>
                    <td className="num">{num(t.pending)}</td>
                    <td className="num">{num(t.sentCount)}</td>
                    <td className="num">{num(t.failedCount)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{t.lastAttemptAt ? <TimeCell iso={t.lastAttemptAt} /> : <span className="list-meta">—</span>}</td>
                    {canWrite ? (
                      <td className="actions">
                        <div className="row" style={{ justifyContent: 'flex-end' }}>
                          {busy === t.name ? <Spinner size={13} /> : null}
                          {t.enabled ? (
                            <IconBtn
                              title="Send a test"
                              onClick={() => void run(t.name, () => api.testRelayTarget(gameId, t.name), 'Test queued. It shows below in a moment.')}
                              disabled={!!busy}
                            >
                              <Send size={13} />
                            </IconBtn>
                          ) : null}
                          <IconBtn title="Edit" onClick={() => setEditing(t)} disabled={!!busy}>
                            <Pencil size={13} />
                          </IconBtn>
                          <IconBtn
                            title={t.enabled ? 'Turn off' : 'Turn on'}
                            onClick={() => void run(t.name, () => api.putRelayTarget(gameId, t.name, { enabled: !t.enabled }), t.enabled ? `${t.name} turned off.` : `${t.name} turned on.`)}
                            disabled={!!busy}
                          >
                            {t.enabled ? <PowerOff size={13} /> : <Power size={13} />}
                          </IconBtn>
                          {t.pending > 0 ? (
                            <IconBtn
                              title="Drop the waiting messages"
                              onClick={() => void run(t.name, () => api.clearRelayPending(gameId, t.name), 'Waiting messages dropped.')}
                              disabled={!!busy}
                            >
                              <Eraser size={13} />
                            </IconBtn>
                          ) : null}
                          <IconBtn title="Delete" danger onClick={() => setDeleting(t)} disabled={!!busy}>
                            <Trash2 size={13} />
                          </IconBtn>
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <MessagesCard gameId={gameId} targets={targets.data?.items ?? []} canWrite={canWrite} nonce={nonce} />

      <CollapsibleCard title="How to send from the game" actions={<CopyButton value={usage} />}>
        <div className="hint">
          Uses the Roblox package (Client tab). Each call returns as soon as the message is queued, with an id you can check with getWebhookMessage. Mentions
          (@everyone, roles, users) are blocked unless the target allows them. Files are not relayed: put image links in embeds.
        </div>
        <Luau code={usage} />
      </CollapsibleCard>

      {editing ? (
        <TargetDialog
          gameId={gameId}
          target={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(name, signingSecret) => {
            setEditing(null);
            targets.reload();
            if (signingSecret) setSecret({ name, value: signingSecret });
            else toast.success('Target saved. Send a test to check it.');
          }}
        />
      ) : null}
      {deleting ? (
        <ConfirmModal
          title={`Delete ${deleting.name}?`}
          busy={busy === deleting.name}
          onClose={() => setDeleting(null)}
          onConfirm={() =>
            void run(deleting.name, () => api.deleteRelayTarget(gameId, deleting.name), `${deleting.name} deleted.`).then(() => setDeleting(null))
          }
        >
          <p>
            Games sending to <code className="mono">{deleting.name}</code> get RELAY_TARGET_NOT_FOUND from now on, and its {num(deleting.pending)} waiting
            messages are dropped.
          </p>
        </ConfirmModal>
      ) : null}
      {secret ? (
        <SecretModal
          title="Signing secret"
          label={`Signing secret of ${secret.name}`}
          secret={secret.value}
          note={
            <>
              Every request carries <code className="mono">X-GameApi-Timestamp</code> and <code className="mono">X-GameApi-Signature</code> ={' '}
              <code className="mono">sha256=HMAC_SHA256(secret, timestamp + &quot;.&quot; + body)</code>. Check it on your server to know the message came from
              here.
            </>
          }
          onClose={() => {
            setSecret(null);
            toast.success('Target saved. Send a test to check it.');
          }}
        />
      ) : null}
    </div>
  );
}

function TargetDialog({
  gameId,
  target,
  onClose,
  onSaved,
}: {
  gameId: string;
  target: RelayTarget | null;
  onClose: () => void;
  onSaved: (name: string, signingSecret: string | null) => void;
}) {
  const [name, setName] = useState(target?.name ?? '');
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState(target?.username ?? '');
  const [allowMentions, setAllowMentions] = useState(target?.allowMentions ?? false);
  const [rotate, setRotate] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    const r = await api.putRelayTarget(gameId, name.trim().toLowerCase(), {
      ...(url.trim() ? { url: url.trim() } : {}),
      username: username.trim() ? username.trim() : null,
      allowMentions,
      ...(rotate ? { rotateSecret: true } : {}),
    });
    onSaved(r.target.name, r.signingSecret);
  });

  return (
    <FormDialog
      title={target ? `Edit ${target.name}` : 'New relay target'}
      submitLabel={target ? 'Save' : 'Create'}
      busy={busy}
      error={error}
      disabled={!name.trim() || (!target && !url.trim())}
      onSubmit={submit}
      onClose={onClose}
      wide
    >
      <div className="field">
        <label className="label" htmlFor="relay-name">
          Name
        </label>
        <input
          id="relay-name"
          className="input mono"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="purchases"
          disabled={busy || !!target}
          autoComplete="off"
          spellCheck={false}
          required
        />
        <span className="hint">What the game sends to: api:sendWebhook(&quot;{name.trim().toLowerCase() || 'purchases'}&quot;, …). Lower case, digits, - and _.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="relay-url">
          {target ? 'Replace the webhook URL (leave empty to keep it)' : 'Webhook URL'}
        </label>
        <input
          id="relay-url"
          className="input mono"
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://discord.com/api/webhooks/…"
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          required={!target}
        />
        <span className="hint">
          A Discord webhook (Server settings → Integrations → Webhooks → Copy URL), or any https URL that takes JSON. Stored here and never shown again; add
          ?thread_id=… to post into a thread.
        </span>
      </div>
      {!target || target.kind === 'discord' ? (
        <>
          <div className="field">
            <label className="label" htmlFor="relay-username">
              Default name (Discord)
            </label>
            <input
              id="relay-username"
              className="input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Uses the webhook's own name"
              maxLength={80}
              disabled={busy}
            />
            <span className="hint">Used when a message does not set its own username.</span>
          </div>
          <label className="check">
            <input type="checkbox" checked={allowMentions} onChange={(e) => setAllowMentions(e.target.checked)} disabled={busy} />
            Allow mentions (@everyone, @here, roles and users can ping)
          </label>
        </>
      ) : null}
      {target?.kind === 'generic' ? (
        <label className="check">
          <input type="checkbox" checked={rotate} onChange={(e) => setRotate(e.target.checked)} disabled={busy} />
          Make a new signing secret (the old one stops working at once)
        </label>
      ) : null}
    </FormDialog>
  );
}

const STATUS_BADGE: Record<RelayStatus, string> = { pending: 'badge-warn', sent: 'badge-ok', failed: 'badge-danger' };
const STATUS_LABEL: Record<RelayStatus, string> = { pending: 'Waiting', sent: 'Delivered', failed: 'Failed' };

function MessagesCard({ gameId, targets, canWrite, nonce }: { gameId: string; targets: RelayTarget[]; canWrite: boolean; nonce: number }) {
  const toast = useToast();
  const [target, setTarget] = useState('');
  const [status, setStatus] = useState<RelayStatus | ''>('');
  const [busy, setBusy] = useState<number | null>(null);
  const list = useAsync(
    (signal) => api.relayMessages(gameId, { target: target || undefined, status: status || undefined, limit: 200 }, signal),
    [gameId, target, status, nonce],
  );

  const [sort, onSort] = useSort<'id' | 'target' | 'status' | 'attempts' | 'created' | 'done' | 'preview'>('id', 'desc');
  const rows = useSortedRows(list.data?.items, sort, {
    id: (m) => m.id,
    target: (m) => m.target,
    status: (m) => m.status,
    attempts: (m) => m.attempts,
    created: (m) => at(m.createdAt),
    done: (m) => at(m.doneAt),
    preview: (m) => m.preview,
  });

  const waiting = (list.data?.items ?? []).some((m) => m.status === 'pending');
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => list.reload(), 4000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting]);

  async function retry(m: RelayMessage) {
    setBusy(m.id);
    try {
      await api.retryRelayMessage(gameId, m.id);
      toast.success(`Message #${m.id} queued again.`);
      list.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title" style={{ whiteSpace: 'nowrap' }}>Recent messages</span>
        <div className="spacer" />
        <select className="select" style={{ width: 'auto' }} value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Target">
          <option value="">All targets</option>
          {targets.map((t) => (
            <option key={t.name} value={t.name}>
              {t.name}
            </option>
          ))}
        </select>
        <select className="select" style={{ width: 'auto' }} value={status} onChange={(e) => setStatus(e.target.value as RelayStatus | '')} aria-label="Status">
          <option value="">Any status</option>
          <option value="pending">Waiting</option>
          <option value="sent">Delivered</option>
          <option value="failed">Failed</option>
        </select>
      </div>
      {list.loading && !list.data ? (
        <LoadingState label="Loading messages…" />
      ) : list.error ? (
        <ErrorState error={list.error} retry={list.reload} />
      ) : rows.length === 0 ? (
        <EmptyState title="Nothing sent yet" msg="Messages from the last 24 hours show here, with why any of them failed." />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <SortTh label="#" k="id" num state={sort} onSort={onSort} />
                <SortTh label="Target" k="target" text state={sort} onSort={onSort} />
                <SortTh label="Status" k="status" text state={sort} onSort={onSort} />
                <SortTh label="Attempts" k="attempts" num state={sort} onSort={onSort} />
                <SortTh label="Queued" k="created" state={sort} onSort={onSort} />
                <SortTh label="Finished" k="done" state={sort} onSort={onSort} />
                <SortTh label="Message" k="preview" text state={sort} onSort={onSort} />
                {canWrite ? <th className="actions" /> : null}
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id}>
                  <td className="num mono">{m.id}</td>
                  <td className="mono">{m.target}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[m.status]}`}>{STATUS_LABEL[m.status]}</span>
                    {m.lastError ? <div className="list-meta" style={{ maxWidth: 240 }}>{m.lastError}</div> : null}
                  </td>
                  <td className="num">{m.attempts}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <TimeCell iso={m.createdAt} />
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>{m.doneAt ? <TimeCell iso={m.doneAt} /> : <span className="list-meta">—</span>}</td>
                  <td>
                    <div className="list-meta mono" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={m.preview}>
                      {m.preview}
                    </div>
                  </td>
                  {canWrite ? (
                    <td className="actions">
                      {m.status === 'failed' ? (
                        <IconBtn title="Send again" onClick={() => void retry(m)} disabled={busy !== null}>
                          {busy === m.id ? <Spinner size={13} /> : <RotateCcw size={13} />}
                        </IconBtn>
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
