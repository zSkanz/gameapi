import { useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { ArrowLeftRight, BookOpen, CalendarClock, RefreshCw, ScrollText, X } from 'lucide-react';
import { api, type EventItem, type EventSort, type EventTypeRow, type GameEvent } from '../api';
import { JsonBlock } from '../json';
import { Luau } from '../luau';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAsync } from '../useAsync';
import { useDebounced } from '../useDebounced';
import {
  Alert, CollapsibleCard, CopyButton, EmptyState, ErrorState, FormDialog, LoadingState, Modal, Pager, SearchInput, Spinner, TableWrap, TimeCell, absTime, num, useSubmit, useToast,
} from '../ui';
import type { GameContext } from './GameDetail';

const LIMIT = 50;
const DAY = 86_400_000;
const PERIODS = [
  { id: '1', label: 'Last 24 hours' },
  { id: '7', label: 'Last 7 days' },
  { id: '30', label: 'Last 30 days' },
  { id: '90', label: 'Last 90 days' },
  { id: 'all', label: 'All time' },
  { id: 'custom', label: 'Choose dates…' },
];

const itemLabel = (i: EventItem) => `${i.name ?? i.item}${i.serial === undefined ? '' : ` #${i.serial}`}${(i.quantity ?? 1) > 1 ? ` ×${num(i.quantity)}` : ''}`;
/** Finds this exact item again: its key, and its serial when it has one. */
const itemSearch = (i: EventItem) => `${i.item}${i.serial === undefined ? '' : ` #${i.serial}`}`;
const playerLabel = (p: { id: string; name?: string }) => p.name ?? p.id;
const kept = (days: number) => (days === 0 ? 'Forever' : `${num(days)} day${days === 1 ? '' : 's'}`);
/** A date input's local day, as the instant it starts (or, for `end`, its last millisecond). */
const dayEdge = (day: string, end: boolean): string | undefined => {
  const d = new Date(`${day}T${end ? '23:59:59.999' : '00:00:00.000'}`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

/** What happened in the game (trades, drops, bans...), as its servers logged it. */
export function EventsTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const [type, setType] = useState('');
  const [player, setPlayer] = useState('');
  const [item, setItem] = useState('');
  const [q, setQ] = useState('');
  const [period, setPeriod] = useState('7');
  const [fromDay, setFromDay] = useState('');
  const [toDay, setToDay] = useState('');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<GameEvent | null>(null);
  const [sort, onSort] = useSort<EventSort>('when', 'desc', () => setOffset(0));

  // Every filter goes back to the first page.
  const filterBy = (set: (v: string) => void) => (v: string) => {
    set(v);
    setOffset(0);
  };
  const text = useDebounced(JSON.stringify([player.trim(), item.trim(), q.trim()]), 300);
  const [dPlayer, dItem, dQ] = JSON.parse(text) as [string, string, string];

  const types = useAsync((signal) => api.eventTypes(gameId, signal), [gameId]);
  const events = useAsync(
    (signal) =>
      api.listEvents(
        gameId,
        {
          type,
          player: dPlayer,
          item: dItem,
          q: dQ,
          from: period === 'custom' ? dayEdge(fromDay, false) : period === 'all' ? undefined : new Date(Date.now() - Number(period) * DAY).toISOString(),
          to: period === 'custom' ? dayEdge(toDay, true) : undefined,
          ...sort,
          limit: LIMIT,
          offset,
        },
        signal,
      ),
    [gameId, type, text, period, fromDay, toDay, sort.sort, sort.order, offset],
  );

  const filtered = !!(type || player || item || q);
  const clear = () => {
    for (const set of [setType, setPlayer, setItem, setQ]) set('');
    setOffset(0);
  };
  const refresh = () => {
    events.reload();
    types.reload();
  };
  /** From the details: close them and show everything about one player or item. */
  const jump = (set: (v: string) => void) => (v: string) => {
    clear();
    set(v);
    setOpen(null);
  };

  return (
    <div className="stack">
      <div className="event-filters">
        <SearchInput value={player} onChange={filterBy(setPlayer)} placeholder="Player name or id" />
        <SearchInput value={item} onChange={filterBy(setItem)} placeholder="Item, on any side" />
        <SearchInput value={q} onChange={filterBy(setQ)} placeholder="Any text, data included" />
        <select className="select" aria-label="Event type" value={type} onChange={(e) => filterBy(setType)(e.target.value)}>
          <option value="">All types</option>
          {(types.data?.items ?? []).map((t) => (
            <option key={t.type} value={t.type}>
              {t.type}
            </option>
          ))}
        </select>
        <select className="select" aria-label="Period" value={period} onChange={(e) => filterBy(setPeriod)(e.target.value)}>
          {PERIODS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        {period === 'custom' ? (
          <>
            <input className="input" type="date" aria-label="From" title="From" value={fromDay} max={toDay || undefined} onChange={(e) => filterBy(setFromDay)(e.target.value)} />
            <input className="input" type="date" aria-label="To" title="To" value={toDay} min={fromDay || undefined} onChange={(e) => filterBy(setToDay)(e.target.value)} />
          </>
        ) : null}
      </div>
      <div className="row row-wrap">
        <span className="sort-hint">Click a row for the details, or a column title to sort by it.</span>
        <div className="spacer" />
        {filtered ? (
          <button className="btn btn-sm btn-ghost" onClick={clear}>
            <X size={13} />
            Clear filters
          </button>
        ) : null}
        <button className="btn btn-sm" onClick={refresh} disabled={events.loading}>
          {events.loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
          Refresh
        </button>
      </div>

      <div className={events.loading && events.data ? 'card is-busy' : 'card'}>
        {events.loading && !events.data ? (
          <LoadingState label="Loading events…" />
        ) : events.error ? (
          <ErrorState error={events.error} retry={events.reload} />
        ) : !events.data || events.data.items.length === 0 ? (
          types.data?.items.length === 0 ? (
            <EmptyState title="No events yet" msg="They appear here once the game logs them. The guide below has the script." />
          ) : (
            <EmptyState title="Nothing found" msg="Try a longer period or fewer filters." />
          )
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="When" k="when" state={sort} onSort={onSort} />
                    <SortTh label="Type" k="type" text state={sort} onSort={onSort} />
                    <SortTh label="Players" k="player" text state={sort} onSort={onSort} />
                    <SortTh label="Items" k="item" text state={sort} onSort={onSort} />
                    <SortTh label="Units" k="units" num state={sort} onSort={onSort} />
                  </tr>
                </thead>
                <tbody>
                  {events.data.items.map((e) => (
                    <EventRow key={e.eventId} e={e} onOpen={() => setOpen(e)} />
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={events.data.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
            {events.data.totalCapped ? (
              <div className="list-meta" style={{ padding: '0 var(--sp-5) var(--sp-4)' }}>
                More than {num(events.data.total)} events match. Narrow the filters to reach the rest.
              </div>
            ) : null}
          </>
        )}
      </div>

      {types.data && types.data.items.length > 0 ? <TypesCard gameId={gameId} rows={types.data.items} canManage={can.manage} onChanged={types.reload} /> : null}
      <SetupGuide />

      {open ? <EventDialog e={open} onClose={() => setOpen(null)} onPlayer={jump(setPlayer)} onItem={jump(setItem)} /> : null}
    </div>
  );
}

const isTrade = (e: GameEvent) => e.players.length === 2 && e.players.some((p) => p.items.length > 0);

function EventRow({ e, onOpen }: { e: GameEvent; onOpen: () => void }) {
  const players = e.players.map(playerLabel).join(isTrade(e) ? ' ⇄ ' : ', ');
  const items = isTrade(e)
    ? e.players.map((p) => p.items.map(itemLabel).join(', ') || 'nothing').join(' ⇄ ')
    : [...e.players.flatMap((p) => p.items), ...e.items].map(itemLabel).join(', ');
  return (
    <tr className="row-click" onClick={onOpen}>
      <td style={{ whiteSpace: 'nowrap' }}>
        {/* A real button, so the details open from the keyboard too. */}
        <button type="button" className="event-link" onClick={(ev) => { ev.stopPropagation(); onOpen(); }}>
          <TimeCell iso={e.at} />
        </button>
      </td>
      <td>
        <span className="badge badge-admin">{e.type}</span>
      </td>
      <td>
        <div className="event-cell cell-strong" title={players}>{players || '—'}</div>
      </td>
      <td>
        <div className="event-cell" title={items || e.message || ''}>{items || e.message || '—'}</div>
      </td>
      <td className="num">{e.itemCount > 0 ? num(e.itemCount) : '—'}</td>
    </tr>
  );
}

function EventDialog({ e, onClose, onPlayer, onItem }: { e: GameEvent; onClose: () => void; onPlayer: (id: string) => void; onItem: (item: string) => void }) {
  const trade = isTrade(e);
  const items = (list: EventItem[]) => (
    <div className="event-items">
      {list.map((i, n) => (
        <button key={n} type="button" className="chip event-link" title={`Every event with ${itemSearch(i)}`} onClick={() => onItem(itemSearch(i))}>
          {itemLabel(i)}
        </button>
      ))}
    </div>
  );
  return (
    <Modal
      title={e.type}
      wide
      icon={trade ? <ArrowLeftRight size={18} style={{ color: 'var(--accent)' }} /> : <ScrollText size={18} style={{ color: 'var(--accent)' }} />}
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="dialog-body">
        <div className="list-meta">
          {absTime(e.at)} (<TimeCell iso={e.at} />)
        </div>
        {e.message ? <p>{e.message}</p> : null}
        {e.players.length > 0 ? (
          <div className="event-sides">
            {e.players.map((p, n) => (
              <div key={n} className="event-side">
                <div>
                  <button type="button" className="event-link cell-strong" title="Every event of this player" onClick={() => onPlayer(p.id)}>
                    {playerLabel(p)}
                  </button>
                  {p.name ? <div className="list-meta mono">{p.id}</div> : null}
                </div>
                {trade ? <span className="label">Gave</span> : null}
                {p.items.length > 0 ? items(p.items) : trade ? <span className="list-meta">Nothing</span> : null}
              </div>
            ))}
          </div>
        ) : null}
        {e.items.length > 0 ? (
          <div className="field">
            <span className="label">Items</span>
            {items(e.items)}
          </div>
        ) : null}
        {e.data ? (
          <div className="field">
            <span className="label">Data</span>
            <JsonBlock value={e.data} />
          </div>
        ) : null}
        <CollapsibleCard title="Full event" actions={<CopyButton value={JSON.stringify(e, null, 2)} />}>
          <JsonBlock value={e} />
        </CollapsibleCard>
      </div>
    </Modal>
  );
}

function TypesCard({ gameId, rows, canManage, onChanged }: { gameId: string; rows: EventTypeRow[]; canManage: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState<EventTypeRow | null>(null);
  const [sort, onSort] = useSort<'type' | 'events' | 'last' | 'kept'>('last', 'desc');
  const sorted = useSortedRows(rows, sort, {
    type: (r) => r.type,
    events: (r) => r.events,
    last: (r) => at(r.lastEventAt),
    kept: (r) => (r.retentionDays === 0 ? Number.MAX_SAFE_INTEGER : r.retentionDays),
  });
  return (
    <CollapsibleCard title="Types and how long they are kept" subtitle="Each type is kept for 90 days unless you change it." icon={<CalendarClock size={16} style={{ color: 'var(--accent)' }} />}>
      <TableWrap>
        <table className="table">
          <thead>
            <tr>
              <SortTh label="Type" k="type" text state={sort} onSort={onSort} />
              <SortTh label="Events" k="events" num state={sort} onSort={onSort} />
              <SortTh label="Last event" k="last" state={sort} onSort={onSort} />
              <SortTh label="Kept for" k="kept" state={sort} onSort={onSort} />
              {canManage ? <th className="actions" /> : null}
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => (
              <tr key={r.type}>
                <td className="cell-strong">{r.type}</td>
                <td className="num">
                  {num(r.events)}
                  {r.capped ? '+' : ''}
                </td>
                <td>
                  <TimeCell iso={r.lastEventAt} />
                </td>
                <td>{kept(r.retentionDays)}</td>
                {canManage ? (
                  <td className="actions">
                    <button className="btn btn-sm" onClick={() => setEditing(r)}>
                      Change
                    </button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </TableWrap>
      {editing ? (
        <RetentionDialog
          gameId={gameId}
          row={editing}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            onChanged();
          }}
        />
      ) : null}
    </CollapsibleCard>
  );
}

function RetentionDialog({ gameId, row, onClose, onDone }: { gameId: string; row: EventTypeRow; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [forever, setForever] = useState(row.retentionDays === 0);
  const [days, setDays] = useState(String(row.retentionDays || 90));
  const n = Number(days);
  const valid = forever || (Number.isInteger(n) && n >= 1 && n <= 3650);
  const shorter = !forever && valid && (row.retentionDays === 0 || n < row.retentionDays);
  const { busy, error, submit } = useSubmit(async () => {
    await api.setEventRetention(gameId, row.type, forever ? 0 : n);
    toast.success(`${row.type}: kept ${forever ? 'forever' : `for ${kept(n)}`}.`);
    onDone();
  });
  return (
    <FormDialog title={`How long to keep "${row.type}"`} submitLabel="Save" danger={shorter} busy={busy} error={error} disabled={!valid} onSubmit={submit} onClose={onClose}>
      <label className="check">
        <input type="checkbox" checked={forever} onChange={(e) => setForever(e.target.checked)} disabled={busy} />
        Keep forever
      </label>
      {forever ? (
        <span className="hint">The database grows with every event. Fine for trades in most games, less so for something logged every second.</span>
      ) : (
        <div className="field">
          <label className="label" htmlFor="ev-days">
            Days
          </label>
          <input id="ev-days" className="input input-num" type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} disabled={busy} autoFocus />
        </div>
      )}
      {shorter ? <Alert kind="warn">Events older than {kept(n)} are deleted within the hour. This cannot be undone.</Alert> : null}
    </FormDialog>
  );
}

function SetupGuide() {
  const code = `-- After a trade is done: what each side GAVE. It only records; nothing moves.
api:logTrade(
\tplayerA, { { item = "legendary-sword", serial = 43 } },
\tplayerB, { { item = "golden-crown", serial = 7 }, "shield" }
)

-- Anything else. A new type creates its own filter on this page.
api:logEvent("rare-drop", {
\tplayers = { player },
\titems = { "dragon-egg" },
\tdata = { chance = 0.001, zone = "Volcano" },
})

-- A UserId works too, for someone who is not in the server.
api:logEvent("ban", { players = { 1234567890 }, message = "Exploiting" })`;
  return (
    <CollapsibleCard title="How to log events" icon={<BookOpen size={16} style={{ color: 'var(--accent)' }} />} actions={<CopyButton value={code} label="Copy script" />}>
      <ol className="steps-list">
        <li>
          <strong>Update the Roblox package.</strong> Download the current one from the <Link to="../client">Client</Link> tab and replace the old module.
        </li>
        <li>
          <strong>Allow it on the key.</strong> On the <Link to="../keys">API keys</Link> tab, edit the key your game uses and tick <span className="mono">events:write</span>.
          Keys made before this page existed do not have it.
        </li>
        <li>
          <strong>Log what matters,</strong> in a server script:
        </li>
      </ol>
      <Luau code={code} />
      <div className="hint">
        Events are sent in batches, every 20 seconds or 50 events. If the API is down they wait in the game server and are sent when it comes back. Keep the type
        short and fixed (<span className="mono">trade</span>, <span className="mono">rare-drop</span>); names and ids go in players, items or data. A game can have up to 100 types.
      </div>
    </CollapsibleCard>
  );
}
