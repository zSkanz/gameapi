import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Navigate, useOutletContext } from 'react-router-dom';
import { Eraser, History, RotateCcw } from 'lucide-react';
import { api, type ResetItem, type ResetJob } from '../api';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAsync } from '../useAsync';
import { Alert, ConfirmModal, EmptyState, ErrorState, LoadingState, Spinner, TimeCell, num, useSubmit, useToast, TableWrap } from '../ui';
import type { GameContext } from './GameDetail';

const ITEM: Record<ResetItem, { label: string; about: string }> = {
  groups: { label: 'Groups', about: 'Guilds, clans and every other kind, with members, roles, treasury and inventory' },
  rap: { label: 'RAP', about: 'The RAP of every item. The sales history stays' },
  sales: { label: 'Sales', about: 'Sales history, units traded and last price. The RAP stays' },
  stock: { label: 'Stock', about: 'Stock keys and their history. A serial linked to a stock waits until that stock exists again' },
  serial: { label: 'Serials', about: 'Serials and the numbers already handed out. New ones start over' },
  funnels: { label: 'Funnels', about: 'Funnels and every event in them' },
  events: { label: 'Events', about: 'Trades, drops and every other logged event. How long each type is kept stays' },
  images: { label: 'Images', about: 'Image codes. The image rules stay' },
  scriptData: { label: 'Script data', about: 'What scripts saved in their storage. The scripts stay' },
  config: { label: 'Config', about: 'Every config value, the draft and the versions. Live servers get an empty config' },
};
const ORDER = Object.keys(ITEM) as ResetItem[];
const names = (items: readonly ResetItem[]) => items.map((i) => ITEM[i].label).join(', ');
const total = (job: ResetJob) => Object.values(job.records).reduce((a, b) => a + b, 0);

const POLL_MS = 1_000;

/** Erase a game's data by kind, before a launch for example, and put a backup back. Owners only. */
export function ResetTab() {
  const { can } = useOutletContext<GameContext>();
  return can.purge ? <ResetContent /> : <Navigate to=".." replace />;
}

function ResetContent() {
  const { gameId, reloadGame } = useOutletContext<GameContext>();
  const toast = useToast();
  const info = useAsync((signal) => api.resetInfo(gameId, signal), [gameId]);
  const history = useAsync((signal) => api.resetHistory(gameId, signal), [gameId]);
  const [selected, setSelected] = useState<ReadonlySet<ResetItem>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [restoring, setRestoring] = useState<ResetJob | null>(null);

  const jobs = history.data?.items ?? [];
  const running = jobs.find((j) => j.status === 'running');
  const last = running ?? jobs[0];

  // Follow a running job, then refresh the numbers here and in the page header when it ends.
  const wasRunning = useRef<number | null>(null);
  useEffect(() => {
    if (running) {
      wasRunning.current = running.resetId;
      const id = setTimeout(history.reload, POLL_MS);
      return () => clearTimeout(id);
    }
    const ended = jobs.find((j) => j.resetId === wasRunning.current);
    if (ended) {
      wasRunning.current = null;
      if (ended.status === 'done') toast.success(ended.kind === 'reset' ? 'Data erased. The backup is in the list below.' : 'Backup restored.');
      info.reload();
      reloadGame();
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history.data]);

  const items = info.data?.items ?? [];
  const selectable = items.filter((i) => i.records > 0).map((i) => i.item);
  const chosen = ORDER.filter((i) => selected.has(i) && selectable.includes(i));
  const all = selectable.length > 0 && chosen.length === selectable.length;

  const [sort, onSort] = useSort<'data' | 'count' | 'records'>('data', 'asc');
  const rows = useSortedRows(items, sort, { data: (r) => ITEM[r.item].label, count: (r) => r.count, records: (r) => r.records });

  const toggle = (item: ResetItem) =>
    setSelected((s) => {
      const next = new Set(s);
      if (!next.delete(item)) next.add(item);
      return next;
    });

  const plus = (n: number, capped: boolean) => `${num(n)}${capped ? '+' : ''}`;
  const chosenRecords = items.filter((i) => chosen.includes(i.item));
  const chosenTotal = plus(chosenRecords.reduce((a, i) => a + i.records, 0), chosenRecords.some((i) => i.capped));

  return (
    <div className="stack">
      <Alert kind="info">
        Pick what to erase, for example before the official launch. A backup is saved first and kept for {info.data?.backupDays ?? 30} days.
        API keys, scripts, webhooks, the Discord bot, people and settings are never touched. Best done with no servers running: open servers keep writing new data.
      </Alert>

      {running ? (
        <Alert kind="warn">
          <span className="row">
            <Spinner size={14} />
            {running.kind === 'reset' ? 'Erasing' : 'Restoring'} {names(running.items.filter((i) => !running.doneItems.includes(i)))}… {running.doneItems.length} of {running.items.length} done, {num(total(running))} records saved to the backup.
          </span>
        </Alert>
      ) : last?.status === 'failed' ? (
        <Alert>{last.error}</Alert>
      ) : null}

      <div className="card">
        <div className="card-head">
          <span className="card-title">
            <Eraser size={15} /> What to erase
          </span>
          <div className="spacer" />
          <button className="btn btn-sm btn-purge" disabled={chosen.length === 0 || !!running} onClick={() => setConfirming(true)}>
            {chosen.length === 0 ? 'Erase selected' : `Erase ${chosen.length} selected`}
          </button>
        </div>
        {info.error ? (
          <ErrorState error={info.error} retry={info.reload} />
        ) : !info.data ? (
          <LoadingState label="Counting…" />
        ) : (
          <TableWrap>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 1 }}>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={all}
                        ref={(el) => {
                          if (el) el.indeterminate = chosen.length > 0 && !all;
                        }}
                        disabled={selectable.length === 0 || !!running}
                        onChange={() => setSelected(new Set(all ? [] : selectable))}
                      />
                      Select all
                    </label>
                  </th>
                  <SortTh label="Data" k="data" text state={sort} onSort={onSort} />
                  <SortTh label="Items" k="count" num state={sort} onSort={onSort} />
                  <SortTh label="Records" k="records" num state={sort} onSort={onSort} />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const empty = r.records === 0;
                  return (
                    <tr key={r.item}>
                      <td>
                        <label className="check">
                          <input
                            type="checkbox"
                            aria-label={ITEM[r.item].label}
                            checked={chosen.includes(r.item)}
                            disabled={empty || !!running}
                            onChange={() => toggle(r.item)}
                          />
                        </label>
                      </td>
                      <td style={empty ? { opacity: 0.55 } : undefined}>
                        <div className="cell-strong">{ITEM[r.item].label}</div>
                        <div className="list-meta cell-text">{ITEM[r.item].about}</div>
                      </td>
                      <td className="num">{plus(r.count, r.capped && r.count > 0)}</td>
                      <td className="num" title="Every row erased, history and details included">{empty ? <span className="list-meta">nothing</span> : plus(r.records, r.capped)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>

      <HistoryCard jobs={jobs} error={history.data ? null : history.error} loading={!history.data} retry={history.reload} busy={!!running} onRestore={setRestoring} />

      {confirming && info.data ? (
        <RunDialog
          title={`Erase ${chosen.length === 1 ? ITEM[chosen[0]!].label : `${chosen.length} kinds of data`}?`}
          verb="Erase"
          gameName={info.data.gameName}
          onRun={(confirm) => api.resetData(gameId, chosen, confirm)}
          onStarted={() => {
            setSelected(new Set());
            history.reload();
          }}
          onClose={() => setConfirming(false)}
        >
          <p>
            Erases <strong>{names(chosen)}</strong> from this game: {chosenTotal} records.
          </p>
          <div className="hint">You can restore it from the backup for {info.data.backupDays} days. After that it is gone for good.</div>
        </RunDialog>
      ) : null}

      {restoring && info.data ? (
        <RunDialog
          title="Restore this backup?"
          verb="Restore"
          gameName={info.data.gameName}
          onRun={(confirm) => api.restoreReset(gameId, restoring.resetId, confirm)}
          onStarted={history.reload}
          onClose={() => setRestoring(null)}
        >
          <p>
            Brings back <strong>{names(ORDER.filter((i) => (restoring.records[i] ?? 0) > 0))}</strong>: {num(total(restoring))} records.
          </p>
          <Alert kind="warn">It replaces what the game has now in those kinds. The current data goes to a new backup first.</Alert>
        </RunDialog>
      ) : null}
    </div>
  );
}

const STATUS: Record<ResetJob['status'], [string, string]> = { running: ['badge-warn', 'Running'], done: ['badge-ok', 'Done'], failed: ['badge-danger', 'Stopped'] };

function HistoryCard({ jobs, error, loading, retry, busy, onRestore }: { jobs: ResetJob[]; error: unknown; loading: boolean; retry: () => void; busy: boolean; onRestore: (j: ResetJob) => void }) {
  const [sort, onSort] = useSort<'when' | 'action' | 'data' | 'records' | 'by' | 'status' | 'until'>('when', 'desc');
  const rows = useSortedRows(jobs, sort, {
    when: (j) => at(j.startedAt),
    action: (j) => j.kind,
    data: (j) => names(j.items),
    records: total,
    by: (j) => j.by,
    status: (j) => STATUS[j.status][1],
    until: (j) => (j.restorable ? at(j.expiresAt) : null),
  });
  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">
          <History size={15} /> Backups and history
        </span>
      </div>
      {error ? (
        <ErrorState error={error} retry={retry} />
      ) : loading ? (
        <LoadingState />
      ) : jobs.length === 0 ? (
        <EmptyState title="Nothing erased yet" msg="Each reset shows up here with its backup." />
      ) : (
        <TableWrap>
          <table className="table">
            <thead>
              <tr>
                <SortTh label="When" k="when" state={sort} onSort={onSort} />
                <SortTh label="Action" k="action" text state={sort} onSort={onSort} />
                <SortTh label="Data" k="data" text state={sort} onSort={onSort} />
                <SortTh label="Records saved" k="records" num state={sort} onSort={onSort} />
                <SortTh label="By" k="by" text state={sort} onSort={onSort} />
                <SortTh label="Status" k="status" text state={sort} onSort={onSort} />
                <SortTh label="Backup expires" k="until" state={sort} onSort={onSort} />
                <th className="actions" />
              </tr>
            </thead>
            <tbody>
              {rows.map((j) => (
                <tr key={j.resetId}>
                  <td style={{ whiteSpace: 'nowrap' }}><TimeCell iso={j.startedAt} /></td>
                  <td>{j.kind === 'reset' ? 'Erased' : 'Restored'}</td>
                  <td>{names(j.items)}</td>
                  <td className="num">{num(total(j))}</td>
                  <td>{j.by}</td>
                  <td><span className={`badge ${STATUS[j.status][0]}`} title={j.error ?? undefined}>{STATUS[j.status][1]}</span></td>
                  <td style={{ whiteSpace: 'nowrap' }}>{j.restorable ? <TimeCell iso={j.expiresAt} /> : <span className="list-meta">—</span>}</td>
                  <td className="actions">
                    {j.restorable ? (
                      <button className="btn btn-sm" disabled={busy} onClick={() => onRestore(j)}>
                        <RotateCcw size={13} />
                        Restore
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </div>
  );
}

function RunDialog({ title, verb, gameName, onRun, onStarted, onClose, children }: {
  title: string;
  verb: string;
  gameName: string;
  onRun: (confirm: string) => Promise<unknown>;
  onStarted: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { busy, error, submit } = useSubmit(async () => {
    await onRun(gameName);
    onStarted();
    onClose();
  });
  return (
    <ConfirmModal title={title} verb={verb} purge={verb === 'Erase'} danger={verb === 'Erase'} confirmText={gameName} busy={busy} onConfirm={() => void submit()} onClose={onClose}>
      {error ? <Alert>{error instanceof Error ? error.message : 'Something went wrong.'}</Alert> : null}
      {children}
    </ConfirmModal>
  );
}
