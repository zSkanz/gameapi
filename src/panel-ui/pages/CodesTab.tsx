import { useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Ban, Plus, RefreshCw, Settings2, Trash2, X } from 'lucide-react';
import { api, newIdempotencyKey, type CodeSettings, type CodeSort, type CodeStatus, type RedeemCode, type Reward } from '../api';
import { JsonBlock } from '../json';
import { SortTh, useSort } from '../sort';
import { useAsync } from '../useAsync';
import { useDebounced } from '../useDebounced';
import {
  ConfirmModal, CopyButton, EmptyState, ErrorState, FormDialog, IconBtn, LoadingState, Modal, Pager, SearchInput, Spinner, TableWrap, TimeCell, absTime, num, useSubmit, useToast,
} from '../ui';
import type { GameContext } from './GameDetail';

const LIMIT = 50;
const MAX_QUANTITY = 100;
type Filter = 'all' | CodeStatus;

const STATUS_BADGE: Record<CodeStatus, string> = { active: 'badge badge-ok', redeemed: 'badge badge-admin', canceled: 'badge badge-danger', expired: 'badge badge-muted' };
const STATUS_LABEL: Record<CodeStatus, string> = { active: 'Active', redeemed: 'Redeemed', canceled: 'Canceled', expired: 'Expired' };
const UNITS = { hours: 3600, days: 86_400 } as const;

const rewardLabel = (r: Reward) => `${typeof r.amount === 'number' ? `${num(r.amount)} × ` : ''}${String(r.name ?? r.id ?? r.type)}`;
const shown = (c: RedeemCode) => c.code ?? c.codeHint;

/** One-time codes: whoever types one in the game first gets its rewards. Services create them through the API, people here. */
export function CodesTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<RedeemCode | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const settings = useAsync((signal) => api.codeSettings(gameId, signal), [gameId]);
  const [created, setCreated] = useState<RedeemCode[] | null>(null);
  const [sort, onSort] = useSort<CodeSort>('created', 'desc', () => setOffset(0));
  const text = useDebounced(q.trim(), 300);
  const list = useAsync(
    (signal) => api.listCodes(gameId, { ...(filter === 'all' ? {} : { status: filter }), ...(text ? { q: text } : {}), ...sort, limit: LIMIT, offset }, signal),
    [gameId, filter, text, sort.sort, sort.order, offset],
  );
  const changed = () => {
    setOpen(null);
    // Deleting the only row of the last page would leave an empty one.
    if (list.data?.items.length === 1 && offset > 0) setOffset(offset - LIMIT);
    else list.reload();
  };

  return (
    <div className="stack">
      <div className="row row-wrap">
        <div className="seg" role="group" aria-label="Filter">
          {(['all', 'active', 'redeemed', 'expired', 'canceled'] as const).map((f) => (
            <button key={f} type="button" className="seg-btn" aria-pressed={filter === f} onClick={() => { setFilter(f); setOffset(0); }}>
              {f === 'all' ? 'All' : STATUS_LABEL[f]}
            </button>
          ))}
        </div>
        <div className="spacer" />
        <button className="btn" onClick={list.reload} disabled={list.loading}>
          {list.loading ? <Spinner size={14} /> : <RefreshCw size={14} />}
          Refresh
        </button>
        {can.manage ? (
          <button className="btn" onClick={() => setEditing(true)} disabled={!settings.data}>
            <Settings2 size={14} />
            {settings.data?.prefix ? `Prefix: ${settings.data.prefix}` : 'Set prefix'}
          </button>
        ) : null}
        {can.codesWrite ? (
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={14} />
            Create codes
          </button>
        ) : null}
      </div>
      <div className="row row-wrap">
        <SearchInput value={q} onChange={(v) => { setQ(v); setOffset(0); }} placeholder="Code, player id, reward, reason" />
        <span className="sort-hint">Click a row for the details, or a column title to sort by it.</span>
      </div>

      <div className={list.loading && list.data ? 'card is-busy' : 'card'}>
        {list.loading && !list.data ? (
          <LoadingState label="Loading codes…" />
        ) : list.error ? (
          <ErrorState error={list.error} retry={list.reload} />
        ) : !list.data || list.data.items.length === 0 ? (
          filter !== 'all' || text ? (
            <EmptyState title="Nothing found" msg="Try another status or a shorter search." />
          ) : (
            <EmptyState title="No codes yet" msg="A code gives its rewards once, to the first player who types it in the game. Create one here, or from a service with POST /codes." />
          )
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="Code" k="code" text state={sort} onSort={onSort} />
                    <SortTh label="Status" k="status" text state={sort} onSort={onSort} />
                    <SortTh label="Rewards" k="rewards" text state={sort} onSort={onSort} />
                    <SortTh label="Expires" k="expires" state={sort} onSort={onSort} />
                    <SortTh label="Created" k="created" state={sort} onSort={onSort} />
                    <SortTh label="Redeemed by" k="redeemedBy" text state={sort} onSort={onSort} />
                    <SortTh label="Redeemed" k="redeemed" state={sort} onSort={onSort} />
                    <SortTh label="Reason" k="reason" text state={sort} onSort={onSort} />
                    <SortTh label="Source" k="source" text state={sort} onSort={onSort} />
                  </tr>
                </thead>
                <tbody>
                  {list.data.items.map((c) => {
                    const rewards = c.rewards.map(rewardLabel).join(', ');
                    return (
                      <tr key={c.codeId} className="row-click" onClick={() => setOpen(c)}>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {/* A real button, so the details open from the keyboard too. */}
                          <button type="button" className="event-link cell-strong mono" onClick={(ev) => { ev.stopPropagation(); setOpen(c); }}>
                            {shown(c)}
                          </button>
                        </td>
                        <td><span className={STATUS_BADGE[c.status]}>{STATUS_LABEL[c.status]}</span></td>
                        <td><div className="event-cell" title={rewards}>{rewards}</div></td>
                        <td style={{ whiteSpace: 'nowrap' }}><TimeCell iso={c.expiresAt} /></td>
                        <td style={{ whiteSpace: 'nowrap' }}><TimeCell iso={c.createdAt} /></td>
                        <td className="mono">{c.redeemedBy ?? '—'}</td>
                        <td style={{ whiteSpace: 'nowrap' }}><TimeCell iso={c.redeemedAt} /></td>
                        <td><div className="event-cell" title={c.reason ?? ''}>{c.reason ?? '—'}</div></td>
                        <td>{c.source ?? '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={list.data.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>

      {open ? <CodeDialog gameId={gameId} c={open} canWrite={can.codesWrite} onClose={() => setOpen(null)} onDone={changed} /> : null}
      {creating ? (
        <CreateDialog
          gameId={gameId}
          onClose={() => setCreating(false)}
          onDone={(codes) => {
            setCreating(false);
            setCreated(codes);
            list.reload();
          }}
        />
      ) : null}
      {editing && settings.data ? (
        <PrefixDialog gameId={gameId} current={settings.data} onClose={() => setEditing(false)} onDone={() => { setEditing(false); settings.reload(); }} />
      ) : null}
      {created ? <CreatedDialog codes={created} onClose={() => setCreated(null)} /> : null}
    </div>
  );
}

function CodeDialog({ gameId, c, canWrite, onClose, onDone }: { gameId: string; c: RedeemCode; canWrite: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<'cancel' | 'delete' | null>(null);
  const run = async (what: 'cancel' | 'delete') => {
    setBusy(true);
    try {
      await (what === 'cancel' ? api.cancelCode(gameId, c.codeId) : api.deleteCode(gameId, c.codeId));
      toast.success(`${shown(c)} ${what === 'cancel' ? 'canceled' : 'deleted'}.`);
      onDone();
    } catch (err) {
      toast.error(err);
      setBusy(false);
    }
  };

  if (asking === 'cancel') {
    return (
      <ConfirmModal title={`Cancel ${shown(c)}?`} verb="Cancel code" busy={busy} onConfirm={() => run('cancel')} onClose={() => setAsking(null)}>
        Nobody will be able to redeem it. It stays in this list as canceled. This cannot be undone.
      </ConfirmModal>
    );
  }
  if (asking === 'delete') {
    return (
      <ConfirmModal title={`Delete ${shown(c)}?`} busy={busy} onConfirm={() => run('delete')} onClose={() => setAsking(null)}>
        {c.status === 'redeemed'
          ? 'It leaves this list. The player keeps the rewards.'
          : 'It leaves this list and nobody will be able to redeem it. This cannot be undone.'}
      </ConfirmModal>
    );
  }
  return (
    <Modal
      title="Redeem code"
      wide
      onClose={onClose}
      footer={
        <>
          {canWrite ? (
            <>
              <button className="btn btn-danger" onClick={() => setAsking('delete')}>
                <Trash2 size={14} />
                Delete
              </button>
              {c.status === 'active' ? (
                <button className="btn" onClick={() => setAsking('cancel')}>
                  <Ban size={14} />
                  Cancel code
                </button>
              ) : null}
            </>
          ) : null}
          <div className="spacer" />
          <button className="btn" onClick={onClose}>Close</button>
        </>
      }
    >
      <div className="dialog-body">
        <dl className="kv">
          <dt>Code</dt>
          <dd>
            <span className="mono cell-strong">{shown(c)}</span> {c.code ? <CopyButton value={c.code} /> : null}
          </dd>
          <dt>Status</dt>
          <dd><span className={STATUS_BADGE[c.status]}>{STATUS_LABEL[c.status]}</span></dd>
          <dt>Reason</dt>
          <dd>{c.reason ?? '—'}</dd>
          <dt>Source</dt>
          <dd>{c.source ?? '—'}</dd>
          <dt>Created</dt>
          <dd>{absTime(c.createdAt)}</dd>
          <dt>Expires</dt>
          <dd>{absTime(c.expiresAt)}</dd>
          {c.redeemedAt ? (<><dt>Redeemed</dt><dd>{absTime(c.redeemedAt)} by player <span className="mono">{c.redeemedBy}</span></dd></>) : null}
          {c.deliveryId ? (<><dt>Delivery</dt><dd className="mono">{c.deliveryId}</dd></>) : null}
          {c.canceledAt ? (<><dt>Canceled</dt><dd>{absTime(c.canceledAt)}{c.cancelReason ? `: ${c.cancelReason}` : ''}</dd></>) : null}
        </dl>
        <div className="field">
          <span className="label">Rewards</span>
          <JsonBlock value={c.rewards} />
        </div>
      </div>
    </Modal>
  );
}

function PrefixDialog({ gameId, current, onClose, onDone }: { gameId: string; current: CodeSettings; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [prefix, setPrefix] = useState(current.prefix);
  const clean = prefix.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const valid = clean === '' || clean.length >= 2;
  const older = current.prefixes.filter((p) => p !== current.prefix);
  const { busy, error, submit } = useSubmit(async () => {
    await api.putCodeSettings(gameId, { prefix: clean });
    toast.success(clean ? `New codes start with ${clean}.` : 'New codes have no prefix.');
    onDone();
  });
  return (
    <FormDialog title="Code prefix" submitLabel="Save" busy={busy} error={error} disabled={!valid || clean === current.prefix} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="cp-p">New codes start with</label>
        <input id="cp-p" className="input mono" value={prefix} maxLength={8} autoComplete="off" spellCheck={false} placeholder="NH" onChange={(e) => setPrefix(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
        <span className="hint">2 to 8 letters or digits, or empty for none. Example: <span className="mono">{clean ? `${clean}-` : ''}K7M2-Q9XA-4TBW</span></span>
      </div>
      <span className="hint">
        The game asks the API only about codes that look like this, so do not start your own codes with it. Codes already created keep their prefix and still work.
        Game servers learn a new prefix within a minute.
      </span>
      {older.length > 0 ? <span className="hint">Still accepted until their codes expire: {older.map((p) => p || 'no prefix').join(', ')}.</span> : null}
    </FormDialog>
  );
}

interface RewardRow {
  type: string;
  id: string;
  amount: string;
}
const fromRow = (r: RewardRow): Reward => ({ type: r.type.trim(), ...(r.id.trim() ? { id: r.id.trim() } : {}), ...(r.amount.trim() ? { amount: Number(r.amount) } : {}) });

/** The rewards in the JSON box, or null while they are not a list of { type, … }. */
function parseRewards(json: string): Reward[] | null {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.length > 0 && v.every((r) => r && typeof r === 'object' && typeof (r as Reward).type === 'string' && (r as Reward).type.trim()) ? (v as Reward[]) : null;
  } catch {
    return null;
  }
}

function CreateDialog({ gameId, onClose, onDone }: { gameId: string; onClose: () => void; onDone: (codes: RedeemCode[]) => void }) {
  const [rows, setRows] = useState<RewardRow[]>([{ type: 'currency', id: '', amount: '' }]);
  const [json, setJson] = useState<string | null>(null);
  const [quantity, setQuantity] = useState('1');
  const [time, setTime] = useState('30');
  const [unit, setUnit] = useState<keyof typeof UNITS>('days');
  const [reason, setReason] = useState('');
  // The same request sent again (a lost answer) must not make more codes; a changed one is a new request.
  const sent = useRef({ body: '', key: '' });

  const rewards = json === null ? rows.map(fromRow) : parseRewards(json);
  const count = Number(quantity);
  const seconds = Number(time) * UNITS[unit];
  const valid =
    rewards !== null &&
    (json !== null || rows.every((r) => r.type.trim() && (r.id.trim() || r.amount.trim()) && Number.isFinite(Number(r.amount)))) &&
    Number.isInteger(count) && count >= 1 && count <= MAX_QUANTITY &&
    Number.isInteger(seconds) && seconds >= 60 && seconds <= 315_360_000;
  const set = (i: number, part: Partial<RewardRow>) => setRows(rows.map((r, n) => (n === i ? { ...r, ...part } : r)));

  const { busy, error, submit } = useSubmit(async () => {
    const body = { quantity: count, rewards: rewards!, source: 'panel', expiresInSeconds: seconds, ...(reason.trim() ? { reason: reason.trim() } : {}) };
    const text = JSON.stringify(body);
    if (sent.current.body !== text) sent.current = { body: text, key: newIdempotencyKey() };
    onDone((await api.createCodes(gameId, body, sent.current.key)).items);
  });

  return (
    <FormDialog title="Create redeem codes" submitLabel={count > 1 ? `Create ${num(count)} codes` : 'Create code'} wide busy={busy} error={error} disabled={!valid} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <div className="row">
          <span className="label">Rewards</span>
          <div className="spacer" />
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              if (json === null) return setJson(JSON.stringify(rows.map(fromRow), null, 2));
              // Fields hold only type, id and amount: going back would drop anything else.
              const simple = rewards?.every((r) => Object.keys(r).every((k) => k === 'type' || (k === 'id' && typeof r.id === 'string') || (k === 'amount' && typeof r.amount === 'number')));
              if (!simple) return;
              setRows(rewards!.map((r) => ({ type: r.type, id: String(r.id ?? ''), amount: String(r.amount ?? '') })));
              setJson(null);
            }}
          >
            {json === null ? 'Edit as JSON' : 'Edit as fields'}
          </button>
        </div>
        {json === null ? (
          <>
            {rows.map((r, i) => (
              <div className="row" key={i}>
                <input className="input" style={{ flex: 1, minWidth: 0 }} aria-label="Reward type" list="reward-types" value={r.type} maxLength={64} placeholder="type" onChange={(e) => set(i, { type: e.target.value })} />
                <input className="input" style={{ flex: 2, minWidth: 0 }} aria-label="Reward id" value={r.id} placeholder="id, such as Cash" onChange={(e) => set(i, { id: e.target.value })} />
                <input className="input input-num" style={{ flex: 1, minWidth: 0 }} type="number" step="any" aria-label="Amount" value={r.amount} placeholder="amount" onChange={(e) => set(i, { amount: e.target.value })} />
                <IconBtn title="Remove reward" disabled={rows.length === 1} onClick={() => setRows(rows.filter((_, n) => n !== i))}>
                  <X size={14} />
                </IconBtn>
              </div>
            ))}
            <datalist id="reward-types">
              {['currency', 'item', 'xp', 'spin'].map((t) => <option key={t} value={t} />)}
            </datalist>
            <div>
              <button type="button" className="btn btn-sm" disabled={rows.length >= 20} onClick={() => setRows([...rows, { type: 'item', id: '', amount: '1' }])}>
                <Plus size={13} />
                Add reward
              </button>
            </div>
            <span className="hint">Use the types and ids your game understands. Types like xp need no id.</span>
          </>
        ) : (
          <>
            <textarea className="input mono" rows={8} aria-label="Rewards as JSON" spellCheck={false} value={json} onChange={(e) => setJson(e.target.value)} />
            <span className="hint">{rewards ? 'Every reward needs a type. Any other field goes to the game as it is. Only type, id and amount can be edited as fields.' : 'Not valid yet: it must be a list such as [{ "type": "currency", "id": "Cash", "amount": 500 }].'}</span>
          </>
        )}
      </div>
      <div className="row row-wrap" style={{ alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="cc-q">How many codes</label>
          <input id="cc-q" className="input input-num" type="number" min={1} max={MAX_QUANTITY} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          <span className="hint">Up to {MAX_QUANTITY}. Each one works once.</span>
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="cc-e">Expires after</label>
          <div className="row">
            <input id="cc-e" className="input input-num" style={{ flex: 1, minWidth: 0 }} type="number" min={1} value={time} onChange={(e) => setTime(e.target.value)} />
            <select className="select" style={{ flex: 1, minWidth: 0, width: 'auto' }} aria-label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as keyof typeof UNITS)}>
              <option value="hours">hours</option>
              <option value="days">days</option>
            </select>
          </div>
        </div>
      </div>
      <div className="field">
        <label className="label" htmlFor="cc-r">Reason (optional)</label>
        <input id="cc-r" className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Raffle winner" />
      </div>
    </FormDialog>
  );
}

function CreatedDialog({ codes, onClose }: { codes: RedeemCode[]; onClose: () => void }) {
  const all = codes.map(shown).join('\n');
  return (
    <Modal
      title={codes.length === 1 ? 'Code created' : `${num(codes.length)} codes created`}
      onClose={onClose}
      footer={
        <>
          <CopyButton value={all} label={codes.length === 1 ? 'Copy code' : 'Copy all'} />
          <div className="spacer" />
          <button className="btn btn-primary" onClick={onClose}>Done</button>
        </>
      }
    >
      <div className="dialog-body">
        <textarea className="input mono" readOnly aria-label="Codes" rows={Math.min(codes.length, 10)} value={all} onFocus={(e) => e.target.select()} />
        <span className="hint">Expires {absTime(codes[0]?.expiresAt)}. You can find {codes.length === 1 ? 'it' : 'them'} again in the list.</span>
      </div>
    </Modal>
  );
}
