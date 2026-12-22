import { useState, type FormEvent } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Bell, BellOff, Link2, Send, Split, Trash2, Volume2, VolumeX } from 'lucide-react';
import { api, errorMessage, type WebhookChannelInfo, type WebhookRoute } from '../api';
import { SortTh, at, sortRows, useSort } from '../sort';
import { useAsync } from '../useAsync';
import { Alert, CollapsibleCard, ConfirmModal, DeliveryBadge, ErrorState, FormDialog, IconBtn, LoadingState, Spinner, TimeCell, useSubmit, useToast, TableWrap } from '../ui';
import type { GameContext } from './GameDetail';

/**
 * Discord logging for this game.
 *
 * Logs what PEOPLE do in the panel — not what the games do through the API. A Roblox server
 * decrementing stock thousands of times a minute is not a chat message; the ledger already has
 * it. The server decides this by looking for a panel session on the request, so it is not a
 * filter that can drift out of sync with reality.
 */
export function WebhookTab() {
  const { gameId } = useOutletContext<GameContext>();
  const canManage = useOutletContext<GameContext>().can.manage;
  const toast = useToast();

  const hook = useAsync((signal) => api.getWebhook(gameId, signal), [gameId]);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState(false);

  const current = hook.data?.webhook ?? null;

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.setWebhook(gameId, { url, enabled: true });
      setUrl(''); // never keep the secret in a form field after it is stored
      toast.success('Webhook saved. Send a test to check it.');
      hook.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function toggle(enabled: boolean) {
    // Toggling needs the URL, which the server will not give back — so off/on is delete/re-add.
    setBusy(true);
    try {
      if (!enabled) {
        await api.removeWebhook(gameId);
        toast.success('Logging off. Add the URL again to turn it back on.');
      }
      hook.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    try {
      const r = await api.testWebhook(gameId);
      if (r.delivered) toast.success('Test message delivered — check the channel.');
      else toast.error(new Error(r.webhook?.lastError ?? 'Discord did not accept it.'));
      hook.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  if (hook.loading && !hook.data) return <LoadingState label="Loading webhook…" />;
  if (hook.error) return <ErrorState error={hook.error} retry={hook.reload} />;

  return (
    <div className="stack">
      <Alert kind="info">
        Posts to Discord whenever <strong>a person</strong> changes something here: stock, serials, groups, RAP, API keys, people and roles, configs and this
        game. Actions your games take through the API are <strong>not</strong> logged: they are the ledger's job, and
        they would flood the channel.
      </Alert>

      {current ? (
        <div className="card">
          <div className="card-body row row-wrap">
            <div className="stack" style={{ flex: 1 }}>
              <div className="row">
                {current.enabled ? <Bell size={15} /> : <BellOff size={15} />}
                <span className="cell-strong">{current.enabled ? 'Logging to Discord' : 'Logging off'}</span>
                <DeliveryBadge status={current} />
              </div>
              <div className="mono" style={{ color: 'var(--fg-subtle)' }}>
                {current.url}
              </div>
              <div className="hint">
                {current.lastAttemptAt ? (
                  <>
                    Last delivery <TimeCell iso={current.lastAttemptAt} />
                    {current.lastError ? ` — ${current.lastError}` : ''}
                  </>
                ) : (
                  'Nothing sent yet.'
                )}
              </div>
            </div>
            {canManage ? (
              <div className="row">
                <button className="btn btn-sm" onClick={() => void test()} disabled={busy}>
                  {busy ? <Spinner size={13} /> : <Send size={13} />}
                  Send test
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => setRemoving(true)} disabled={busy}>
                  <Trash2 size={13} />
                  Remove
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <Alert kind="warn">No webhook yet — nothing is being logged for this game.</Alert>
      )}

      {canManage ? (
        <div className="card">
          <form className="card-body stack" onSubmit={save}>
            {error ? <Alert>{errorMessage(error)}</Alert> : null}
            <div className="field">
              <label className="label" htmlFor="hook-url">
                {current ? 'Replace the webhook URL' : 'Discord webhook URL'}
              </label>
              <input
                id="hook-url"
                className="input mono"
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/…"
                autoComplete="off"
                spellCheck={false}
                required
                disabled={busy}
              />
              <span className="hint">
                Discord → Server settings → Integrations → Webhooks → New webhook → Copy URL. Anyone holding this URL
                can post to that channel, so it is stored write-only: you will never see it here again.
              </span>
            </div>
            <div className="row">
              <button className="btn btn-primary" type="submit" disabled={busy || !url}>
                {busy ? <Spinner size={14} /> : null}
                {current ? 'Replace webhook' : 'Save webhook'}
              </button>
            </div>
          </form>
        </div>
      ) : (
        <Alert kind="info">Only an owner can change the webhook.</Alert>
      )}

      <ChannelRouting
        gameId={gameId}
        canManage={canManage}
        hasMain={!!current}
        channels={hook.data?.channels ?? []}
        routes={hook.data?.routes ?? []}
        reload={hook.reload}
      />

      {removing ? (
        <ConfirmModal
          title="Remove this webhook?"
          verb="Remove"
          busy={busy}
          onClose={() => setRemoving(false)}
          onConfirm={() => {
            void toggle(false).then(() => setRemoving(false));
          }}
        >
          <p>Panel actions stop being posted to Discord. Nothing else changes, and the ledger keeps recording them.</p>
        </ConfirmModal>
      ) : null}
    </div>
  );
}

/**
 * Delivery is fire-and-forget, so a broken webhook is otherwise invisible — the actions still
 * succeed and the messages just never arrive. This is the only place that says so.
 */

/**
 * Optional: send each kind of action to its own Discord channel, or mute it. A kind with no
 * route goes to the main webhook above, so a game that never opens this behaves as before.
 */
function ChannelRouting({
  gameId,
  canManage,
  hasMain,
  channels,
  routes,
  reload,
}: {
  gameId: string;
  canManage: boolean;
  hasMain: boolean;
  channels: WebhookChannelInfo[];
  routes: WebhookRoute[];
  reload: () => void;
}) {
  const toast = useToast();
  const [editing, setEditing] = useState<WebhookChannelInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const byChannel = new Map(routes.map((r) => [r.channel, r]));
  const [sort, onSort] = useSort<'messages' | 'goesTo' | 'lastDelivery'>('messages', 'asc');
  const sortedChannels = sortRows(channels, sort, {
    messages: (c) => c.label,
    goesTo: (c) => {
      const r = byChannel.get(c.channel);
      return !r ? 'Main webhook' : r.mode === 'muted' ? 'Muted' : `Own channel ${r.url}`;
    },
    lastDelivery: (c) => at(byChannel.get(c.channel)?.lastAttemptAt),
  });

  async function run(channel: string, fn: () => Promise<unknown>, done: string) {
    setBusy(channel);
    try {
      await fn();
      toast.success(done);
      reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
    }
  }

  async function test(c: WebhookChannelInfo) {
    setBusy(c.channel);
    try {
      const r = await api.testWebhookRoute(gameId, c.channel);
      if (r.delivered) toast.success(`Test sent to ${r.target === 'own' ? 'its own channel' : 'the main webhook'}.`);
      else toast.error(new Error('Discord did not accept it. Check the URL.'));
      reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
    }
  }

  return (
    <CollapsibleCard
      title={`Separate channels (advanced)${routes.length ? ` · ${routes.length} set` : ''}`}
      icon={<Split size={15} />}
      defaultOpen={routes.length > 0}
    >
      <div className="hint" style={{ marginTop: 0 }}>
        Optional. Send each kind of action to its own Discord channel, for example stock in #stock-log and groups in
        #guild-log, or mute a kind you do not want. Anything without its own channel goes to the main webhook
        {hasMain ? '' : ' (none is set yet, so those are not sent)'}.
      </div>
      <div className="card">
        <TableWrap>
          <table className="table">
            <thead>
              <tr>
                <SortTh label="Messages" k="messages" text state={sort} onSort={onSort} />
                <SortTh label="Goes to" k="goesTo" text state={sort} onSort={onSort} />
                <SortTh label="Last delivery" k="lastDelivery" state={sort} onSort={onSort} />
                {canManage ? <th className="actions" /> : null}
              </tr>
            </thead>
            <tbody>
              {sortedChannels.map((c) => {
                const r = byChannel.get(c.channel);
                return (
                  <tr key={c.channel}>
                    <td>
                      <div className="cell-strong">{c.label}</div>
                      <div className="list-meta">{c.description}</div>
                    </td>
                    <td>
                      {!r ? (
                        <span className={`badge ${hasMain ? 'badge-muted' : 'badge-warn'}`}>{hasMain ? 'Main webhook' : 'Nowhere'}</span>
                      ) : r.mode === 'muted' ? (
                        <span className="badge badge-warn">Muted</span>
                      ) : (
                        <div>
                          <span className="badge badge-admin">Own channel</span>
                          <div className="list-meta mono">{r.url}</div>
                        </div>
                      )}
                    </td>
                    <td>
                      {r && r.mode === 'own' ? (
                        <div className="row">
                          <DeliveryBadge status={r} />
                          {r.lastAttemptAt ? <TimeCell iso={r.lastAttemptAt} /> : null}
                        </div>
                      ) : (
                        <span className="list-meta">—</span>
                      )}
                    </td>
                    {canManage ? (
                      <td className="actions">
                        <div className="row" style={{ justifyContent: 'flex-end' }}>
                          {busy === c.channel ? <Spinner size={13} /> : null}
                          <IconBtn title="Use its own channel" onClick={() => setEditing(c)} disabled={!!busy}>
                            <Link2 size={13} />
                          </IconBtn>
                          {r?.mode === 'muted' ? null : (
                            <IconBtn title="Mute these messages" onClick={() => void run(c.channel, () => api.setWebhookRoute(gameId, c.channel, { muted: true }), `${c.label} messages muted.`)} disabled={!!busy}>
                              <VolumeX size={13} />
                            </IconBtn>
                          )}
                          {r ? (
                            <IconBtn title="Send to the main webhook again" onClick={() => void run(c.channel, () => api.removeWebhookRoute(gameId, c.channel), `${c.label} messages go to the main webhook.`)} disabled={!!busy}>
                              <Volume2 size={13} />
                            </IconBtn>
                          ) : null}
                          {r?.mode === 'muted' || (!r && !hasMain) ? null : (
                            <IconBtn title="Send a test" onClick={() => void test(c)} disabled={!!busy}>
                              <Send size={13} />
                            </IconBtn>
                          )}
                        </div>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableWrap>
      </div>
      {editing ? (
        <RouteDialog
          gameId={gameId}
          channel={editing}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}
    </CollapsibleCard>
  );
}

function RouteDialog({ gameId, channel, onClose, onDone }: { gameId: string; channel: WebhookChannelInfo; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [url, setUrl] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await api.setWebhookRoute(gameId, channel.channel, { url: url.trim() });
    toast.success(`${channel.label} messages now go to their own channel. Send a test to check it.`);
    onDone();
  });
  return (
    <FormDialog title={`${channel.label}: own channel`} submitLabel="Save" busy={busy} error={error} disabled={!url.trim()} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="route-url">Discord webhook URL for {channel.label}</label>
        <input id="route-url" className="input mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://discord.com/api/webhooks/…" autoComplete="off" spellCheck={false} autoFocus />
        <span className="hint">{channel.description} Stored write-only, like the main webhook.</span>
      </div>
    </FormDialog>
  );
}
