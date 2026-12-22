import { useEffect, useState } from 'react';
import { Link, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { ChevronLeft, Flame, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { api, errorMessage, isApiError, type FunnelPlatform, type FunnelRange, type FunnelStep, type ChartInterval } from '../api';
import { SortTh, sortRows, useSort } from '../sort';
import { useAsync } from '../useAsync';
import { IntervalPicker, LineChart, MeterCell, type ChartPoint } from '../chart';
import { Alert, ConfirmModal, EmptyState, ErrorState, LoadingState, Spinner, num, relTime, useToast, TableWrap, absTime } from '../ui';
import type { GameContext } from './GameDetail';

/** undefined = not narrowed; null = the runs that never said. */
interface PlatformFilter {
  platform?: string | null;
  subplatform?: string | null;
}

const NOT_INFORMED = 'Not informed';

const platformLabel = (f: PlatformFilter): string =>
  f.platform === undefined
    ? 'All platforms'
    : [f.platform, ...(f.subplatform === undefined ? [] : [f.subplatform])].map((n) => n ?? NOT_INFORMED).join(' · ');

const same = (a: PlatformFilter, b: PlatformFilter): boolean =>
  a.platform?.toLowerCase() === b.platform?.toLowerCase() &&
  (a.platform === null) === (b.platform === null) &&
  a.subplatform?.toLowerCase() === b.subplatform?.toLowerCase() &&
  (a.subplatform === null) === (b.subplatform === null);

/** Everything the picker offers: each platform, followed by its subplatforms. */
const platformChoices = (platforms: FunnelPlatform[]): PlatformFilter[] =>
  platforms.flatMap((p) => [
    { platform: p.platform },
    ...p.subplatforms.map((s) => ({ platform: p.platform, subplatform: s.subplatform })),
  ]);

const RANGES: { id: FunnelRange; label: string }[] = [
  { id: '1h', label: '1 Hour' },
  { id: '1d', label: '1 Day' },
  { id: '7d', label: '7 Days' },
  { id: '30d', label: '30 Days' },
];

/** Day boundaries are cut server-side in whatever zone the person looking is in. */
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function FunnelDetail() {
  const { gameId, reloadGame } = useOutletContext<GameContext>();
  const { funnelName = '' } = useParams();
  const canPurge = useOutletContext<GameContext>().can.purge;
  const toast = useToast();
  const navigate = useNavigate();

  // 7 days, not 30, on purpose: the AVG TIME scan over 30 days is the heaviest query in the
  // panel, and a month should be a click rather than the cost of opening the page.
  const [range, setRange] = useState<FunnelRange>('7d');
  const [interval, setInterval_] = useState<ChartInterval>('auto');
  const [filter, setFilter] = useState<PlatformFilter>({});
  const [action, setAction] = useState<'delete' | 'purge' | null>(null);
  const [loadedAt, setLoadedAt] = useState(() => new Date().toISOString());

  const report = useAsync(
    (signal) => api.getFunnel(
        gameId,
        funnelName,
        {
          range,
          tz: TZ,
          interval,
          platform: filter.platform ?? undefined,
          subplatform: filter.subplatform ?? undefined,
          noPlatform: filter.platform === null || undefined,
          noSubplatform: filter.subplatform === null || undefined,
        },
        signal,
      ),
    [gameId, funnelName, range, interval, filter],
  );

  useEffect(() => {
    if (report.data) setLoadedAt(new Date().toISOString());
  }, [report.data]);

  // Re-render the "loaded N ago" label on a timer. This is NOT polling — nothing is fetched;
  // without it the label would be frozen at the string it was born with, which is a lie.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  async function restore() {
    try {
      await api.restoreFunnel(gameId, funnelName);
      toast.success(`Restored ${funnelName}.`);
      report.reload();
      // The tab badge counts non-deleted funnels; a restore just changed that count.
      reloadGame();
    } catch (err) {
      toast.error(err);
    }
  }

  const d = report.data;

  if (report.loading && !d) return <LoadingState label="Loading funnel…" />;

  if (report.error && !d) {
    return isApiError(report.error, 'FUNNEL_NOT_FOUND') ? (
      <EmptyState
        title="No such funnel"
        msg={`Nothing named "${funnelName}" on this game. It may have been purged, or the name may be misspelled.`}
        action={
          <Link className="btn btn-sm" to="..">
            Back to funnels
          </Link>
        }
      />
    ) : (
      <ErrorState error={report.error} retry={report.reload} />
    );
  }

  if (!d) return <ErrorState error={report.error} retry={report.reload} />;

  const points: ChartPoint[] = d.buckets.map((b) => ({
    label: bucketLabel(b.at, range, interval),
    title: absTime(b.at),
    value: b.entrants === 0 ? 0 : b.completed / b.entrants,
    entrants: b.entrants,
    completed: b.completed,
    partial: b.partial,
  }));

  const deleted = !!d.deletedAt;

  // The picked one stays on the list when a shorter range has none of it, or the select would
  // show "All platforms" over filtered numbers.
  const choices = platformChoices(d.platforms);
  if (filter.platform !== undefined && !choices.some((c) => same(c, filter))) choices.push(filter);

  return (
    <div className="stack">
      <div className="row row-wrap">
        <Link to=".." className="btn btn-ghost btn-sm" style={{ marginLeft: 'calc(var(--sp-2) * -1)' }}>
          <ChevronLeft size={14} />
          Funnels
        </Link>
        <span className="cell-strong">{d.displayName || d.funnelName}</span>
        <span className={`badge badge-${d.kind === 'onboarding' ? 'owner' : 'admin'}`}>{d.kind}</span>
        {deleted ? <span className="badge badge-danger">deleted</span> : null}

        <div className="spacer" />

        {/* One filter row, above everything it scopes: tiles, chart and table all re-render
            against the same window, so the numbers can never disagree with each other. */}
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              className="seg-btn"
              aria-pressed={range === r.id}
              disabled={report.loading}
              onClick={() => {
                setRange(r.id);
                // one point per day over 1 hour or 1 day says nothing: fall back to automatic
                if ((r.id === '1h' || r.id === '1d') && interval === 'day') setInterval_('auto');
              }}
            >
              {r.label}
            </button>
          ))}
        </div>
        <IntervalPicker value={interval} onChange={setInterval_} disabled={report.loading} allowDay={range === '7d' || range === '30d'} />

        <select
          className="select platform-select"
          aria-label="Platform"
          value={filter.platform === undefined ? '' : String(choices.findIndex((c) => same(c, filter)))}
          disabled={report.loading}
          onChange={(e) => setFilter(e.target.value === '' ? {} : choices[Number(e.target.value)]!)}
        >
          <option value="">All platforms</option>
          {choices.map((c, i) => (
            <option key={i} value={i}>
              {platformLabel(c)}
            </option>
          ))}
        </select>

        <button className="btn btn-sm" onClick={report.reload} disabled={report.loading}>
          {report.loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
          Refresh
        </button>
        <span className="hint" style={{ whiteSpace: 'nowrap' }}>
          loaded {relTime(loadedAt)}
        </span>

        {canPurge ? (
          <>
            {deleted ? (
              <button className="btn btn-sm" onClick={() => void restore()}>
                <RotateCcw size={13} />
                Restore
              </button>
            ) : (
              <button className="btn btn-sm" style={{ color: 'var(--danger)' }} onClick={() => setAction('delete')}>
                <Trash2 size={13} />
                Delete
              </button>
            )}
            <button className="btn btn-sm" style={{ color: 'var(--danger)' }} onClick={() => setAction('purge')}>
              <Flame size={13} />
              Purge
            </button>
          </>
        ) : null}
      </div>

      {/* Refetch holds the previous render at reduced opacity — no skeleton flash, no jump. */}
      <div className="stack" style={{ opacity: report.loading ? 0.55 : 1 }}>
        <div className="stats">
          <div className="stat">
            <div className="stat-label">Total players started</div>
            <div className="stat-value">{num(d.entrants)}</div>
          </div>
          <div className="stat">
            <div className="stat-label">Completed all steps</div>
            <div className="stat-value">{num(d.completed)}</div>
          </div>
          <div className="stat">
            <div className="stat-label">Overall completion</div>
            <div className="stat-value" style={{ color: 'var(--success)' }}>
              {pct(d.completionRate)}
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-head">
            <span className="card-title">Completion rate over time</span>
            <div className="spacer" />
            <span className="hint">{d.stepCount} steps</span>
          </div>
          <div className="card-body">
            <LineChart points={points} />
          </div>
        </div>

        <div className="card">
          <div className="card-head">
            <span className="card-title">Platforms</span>
            <div className="spacer" />
            <span className="hint">
              {d.platformsTruncated ? 'Too many different names, showing the biggest' : 'Click one to see only its numbers'}
            </span>
          </div>
          {d.platforms.some((p) => p.platform !== null) ? (
            <PlatformTable platforms={d.platforms} filter={filter} onPick={setFilter} />
          ) : (
            <EmptyState
              title="No platform in this range"
              msg="Categories appear here by themselves once the game calls setPlayerPlatform. The guide on the Funnels tab has the scripts."
            />
          )}
        </div>

        <div className="card">
          <div className="card-head">
            <span className="card-title">Steps{filter.platform === undefined ? '' : `: ${platformLabel(filter)}`}</span>
          </div>
          {d.steps.length === 0 ? (
            <EmptyState title="No steps in this range" msg="Nothing was logged for this funnel in the window above." />
          ) : (
            <StepTable steps={d.steps} />
          )}
        </div>
      </div>

      {action === 'delete' ? (
        <DeleteFunnelDialog
          gameId={gameId}
          funnelName={funnelName}
          onClose={() => setAction(null)}
          onDone={() => {
            // Drop the funnel out of the tab badge's non-deleted count before leaving.
            reloadGame();
            navigate('..');
          }}
        />
      ) : null}
      {action === 'purge' ? (
        <PurgeFunnelDialog
          gameId={gameId}
          funnelName={funnelName}
          onClose={() => setAction(null)}
          onDone={() => navigate('..')}
        />
      ) : null}
    </div>
  );
}

type PlatformSort = 'name' | 'entrants' | 'share' | 'completed' | 'completionRate';

/**
 * Players per platform, subplatforms under their own platform. Sorting orders the platforms, and
 * the subplatforms inside each, so a child never leaves its parent. Always the whole range: the
 * filter highlights a row here instead of hiding the others.
 */
function PlatformTable({
  platforms,
  filter,
  onPick,
}: {
  platforms: FunnelPlatform[];
  filter: PlatformFilter;
  onPick: (f: PlatformFilter) => void;
}) {
  const [sort, onSort] = useSort<PlatformSort>('entrants', 'desc');
  const total = platforms.reduce((n, p) => n + p.entrants, 0);

  type Row = { name: string | null; entrants: number; completed: number; completionRate: number };
  const by = {
    name: (r: Row) => r.name,
    entrants: (r: Row) => r.entrants,
    share: (r: Row) => r.entrants,
    completed: (r: Row) => r.completed,
    completionRate: (r: Row) => r.completionRate,
  };
  const rows = sortRows(platforms.map((p) => ({ ...p, name: p.platform })), sort, by).flatMap((p) => [
    { row: p as Row, pick: { platform: p.platform } as PlatformFilter },
    ...sortRows(p.subplatforms.map((s) => ({ ...s, name: s.subplatform })), sort, by).map((s) => ({
      row: s as Row,
      pick: { platform: p.platform, subplatform: s.subplatform } as PlatformFilter,
    })),
  ]);

  return (
    <TableWrap>
      <table className="table">
        <thead>
          <tr>
            <SortTh label="Platform" k="name" text state={sort} onSort={onSort} />
            <SortTh label="Players" k="entrants" num state={sort} onSort={onSort} />
            <SortTh label="Share" k="share" num state={sort} onSort={onSort} />
            <SortTh label="Completed" k="completed" num state={sort} onSort={onSort} />
            <SortTh label="Completion rate" k="completionRate" state={sort} onSort={onSort} />
          </tr>
        </thead>
        <tbody>
          {rows.map(({ row, pick }) => {
            const picked = same(pick, filter);
            const toggle = () => onPick(picked ? {} : pick);
            return (
              <tr
                key={JSON.stringify([pick.platform, 'subplatform' in pick, pick.subplatform])}
                className={picked ? 'platform-row is-picked' : 'platform-row'}
                onClick={toggle}
              >
                <td className={'subplatform' in pick ? 'platform-sub' : undefined}>
                  <button
                    type="button"
                    className="platform-pick"
                    aria-pressed={picked}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggle();
                    }}
                  >
                    {row.name ?? <span style={{ color: 'var(--fg-subtle)' }}>{NOT_INFORMED}</span>}
                  </button>
                </td>
                <td className="num">{num(row.entrants)}</td>
                <td className="num">{pct(total === 0 ? 0 : row.entrants / total)}</td>
                <td className="num">{num(row.completed)}</td>
                <td>
                  <MeterCell value={row.completionRate} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableWrap>
  );
}

export type SortKey = 'step' | 'name' | 'players' | 'completionRate' | 'churnRate' | 'avgMs';
type SortDir = 'asc' | 'desc';

const COLUMNS: { key: SortKey; label: string; num: boolean; startDesc: boolean }[] = [
  { key: 'step', label: 'Step', num: true, startDesc: false },
  { key: 'name', label: 'Name', num: false, startDesc: false },
  // First click on a measure sorts HIGH first: nobody opens this asking which step lost the
  // fewest players.
  { key: 'players', label: 'Players', num: true, startDesc: true },
  { key: 'completionRate', label: 'Completion rate', num: false, startDesc: true },
  { key: 'churnRate', label: 'Churn rate', num: true, startDesc: true },
  { key: 'avgMs', label: 'Avg time', num: true, startDesc: true },
];

/**
 * The per-step table, sortable.
 *
 * Step order is the default and the thing to come back to — a funnel is a sequence, and reading it
 * out of order costs you the shape. But "which step bleeds the most" is the question this table
 * exists to answer, and scanning 59 rows for it by eye does not work. Sorting by churn descending
 * answers it in one click.
 *
 * Sorting never recomputes anything: churn is still measured against the step BEFORE it in the
 * funnel, whatever order the rows happen to sit in.
 */
function StepTable({ steps }: { steps: FunnelStep[] }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'step', dir: 'asc' });

  function toggle(col: (typeof COLUMNS)[number]) {
    setSort((s) =>
      s.key === col.key
        ? { key: col.key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
        : { key: col.key, dir: col.startDesc ? 'desc' : 'asc' },
    );
  }

  const sorted = [...steps].sort((a, b) => {
    const dir = sort.dir === 'asc' ? 1 : -1;
    // A step with no name yet sorts as its number, so it lands somewhere sensible instead of
    // clumping at one end under an empty string.
    if (sort.key === 'name') {
      return (a.name || `Step ${a.step}`).localeCompare(b.name || `Step ${b.step}`) * dir;
    }
    const av = a[sort.key];
    const bv = b[sort.key];
    // Step 1's churn and avg time are null — not zero. Park them at the bottom either way rather
    // than letting them masquerade as the lowest value.
    if (av === null && bv === null) return a.step - b.step;
    if (av === null) return 1;
    if (bv === null) return -1;
    return (av - bv) * dir || a.step - b.step;
  });

  // The worst step in THIS funnel, whatever its magnitude. A funnel where the biggest drop is 3%
  // still has a biggest drop, and that is the one to go look at.
  const worst = steps.reduce<number | null>(
    (acc, s) => (s.churnRate !== null && (acc === null || s.churnRate > acc) ? s.churnRate : acc),
    null,
  );

  return (
    <TableWrap>
      <table className="table">
        <thead>
          <tr>
            {COLUMNS.map((col) => {
              return (
                <SortTh
                  key={col.key}
                  label={col.label}
                  k={col.key}
                  num={col.num}
                  text={!col.startDesc}
                  state={{ sort: sort.key, order: sort.dir }}
                  onSort={() => toggle(col)}
                />
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((s) => (
            <StepRow key={s.step} step={s} isWorst={worst !== null && s.churnRate === worst && worst > 0} />
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}

/**
 * How loudly to shout about a drop-off.
 *
 * Absolute bands, not a scale relative to this funnel: 4% churn means the same thing whether the
 * rest of the funnel is flat or terrible, and a relative scale would paint a healthy funnel red
 * just because something has to be worst. The worst step gets its own marker instead.
 */
export function churnLevel(rate: number | null): '' | 'warn' | 'danger' {
  if (rate === null) return '';
  if (rate >= 0.15) return 'danger';
  if (rate >= 0.05) return 'warn';
  return '';
}

function StepRow({ step, isWorst }: { step: FunnelStep; isWorst: boolean }) {
  const level = churnLevel(step.churnRate);
  return (
    <tr>
      <td className="num">{step.step}</td>
      <td>{step.name || <span style={{ color: 'var(--fg-subtle)' }}>—</span>}</td>
      <td className="num">{num(step.players)}</td>
      <td>
        <MeterCell value={step.completionRate} />
      </td>
      {/* Step 1 has no previous step, so churn and the gap to it are not "0" — they do not
          exist. A dash says that; a zero would be a claim. */}
      <td className={`num churn${level ? ` churn-${level}` : ''}`}>
        {step.churnRate === null ? (
          '—'
        ) : (
          <>
            {pct(step.churnRate)}
            {isWorst ? (
              <span className="churn-worst" title="Biggest drop-off in this funnel">
                worst
              </span>
            ) : null}
          </>
        )}
      </td>
      <td className="num" title={`${step.samples.toLocaleString('en-US')} samples`}>
        {step.avgMs === null ? '—' : duration(step.avgMs)}
      </td>
    </tr>
  );
}

function DeleteFunnelDialog({
  gameId,
  funnelName,
  onClose,
  onDone,
}: {
  gameId: string;
  funnelName: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await api.deleteFunnel(gameId, funnelName);
      toast.success(`Deleted ${funnelName}.`);
      onDone();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <ConfirmModal title={`Delete ${funnelName}?`} verb="Delete" busy={busy} onConfirm={() => void confirm()} onClose={onClose}>
      {error ? <Alert>{errorMessage(error)}</Alert> : null}
      <p>
        This is a soft delete and can be undone here. The events already recorded are kept, but the game's log calls
        for this funnel are <strong>dropped</strong> from now on rather than re-creating it.
      </p>
    </ConfirmModal>
  );
}

function PurgeFunnelDialog({
  gameId,
  funnelName,
  onClose,
  onDone,
}: {
  gameId: string;
  funnelName: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      // No Idempotency-Key: a hard delete replayed is a no-op by construction.
      const res = await api.purgeFunnel(gameId, funnelName, funnelName);
      toast.success(
        `Purged ${funnelName}. ${res.eventsDeleted.toLocaleString('en-US')} events and ` +
          `${res.runsDeleted.toLocaleString('en-US')} runs deleted.`,
      );
      onDone();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <ConfirmModal
      title={`Purge ${funnelName}`}
      verb="Purge permanently"
      purge
      confirmText={funnelName}
      busy={busy}
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      {error ? <Alert>{errorMessage(error)}</Alert> : null}
      <Alert>
        <strong>This cannot be undone.</strong> Unlike delete, purge destroys the funnel, its step names and every
        event and run recorded against it. There is no restore, and the history cannot be rebuilt.
      </Alert>
    </ConfirmModal>
  );
}

/** 0..1 fraction to a percentage. The API never sends percentages; formatting lives here. */
function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  if (mins < 60) return `${mins}m ${secs}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function bucketLabel(iso: string, range: FunnelRange, interval: ChartInterval): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return '—';
  if (interval === 'day') return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  if (interval === 'hour' && range !== '1h' && range !== '1d') {
    return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
  }
  return range === '1h' || range === '1d' || interval === 'hour'
    ? at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
    : at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
