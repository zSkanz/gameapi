import { useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Gauge, ShoppingCart, TrendingUp } from 'lucide-react';
import { api, newIdempotencyKey, type RapDay, type RapItem, type RapSort } from '../api';
import { IntervalPicker } from '../chart';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAsync } from '../useAsync';
import { EmptyState, ErrorState, FormDialog, LoadingState, Modal, Pager, TimeCell, num, relTime, useSubmit, useToast, TableWrap } from '../ui';
import type { GameContext } from './GameDetail';

const LIMIT = 50;

/** Recent Average Price: every recorded sale moves an item's RAP 10% toward the sale price. */
export function RapTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const [offset, setOffset] = useState(0);
  const [sort, onSort] = useSort<RapSort>('rap', 'desc', () => setOffset(0));
  const [open, setOpen] = useState<string | null>(null);
  const [selling, setSelling] = useState<string | null | ''>(null);
  const items = useAsync((signal) => api.listRap(gameId, { ...sort, limit: LIMIT, offset }, signal), [gameId, sort.sort, sort.order, offset]);

  return (
    <div className="stack">
      <div className="row row-wrap">
        <span className="sort-hint">Click a column title to sort by it: highest RAP, latest sale, most traded… Click again to reverse.</span>
        <div className="spacer" />
        {can.rapWrite ? (
          <button className="btn btn-primary" onClick={() => setSelling('')}>
            <ShoppingCart size={14} />
            Record sale
          </button>
        ) : null}
      </div>

      <div className={items.loading && items.data ? 'card is-busy' : 'card'}>
        {items.loading && !items.data ? (
          <LoadingState label="Loading prices…" />
        ) : items.error ? (
          <ErrorState error={items.error} retry={items.reload} />
        ) : !items.data || items.data.items.length === 0 ? (
          <EmptyState title="No prices yet" msg="An item gets a RAP from its first recorded sale. Your game records sales through the API." />
        ) : (
          <>
            <TableWrap>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="Item" k="item" text state={sort} onSort={onSort} />
                    <SortTh label="RAP" k="rap" num state={sort} onSort={onSort} />
                    <SortTh label="Last price" k="lastPrice" num state={sort} onSort={onSort} />
                    <SortTh label="Sales" k="sales" num state={sort} onSort={onSort} />
                    <SortTh label="Units traded" k="volume" num state={sort} onSort={onSort} />
                    <SortTh label="Last sale" k="recent" state={sort} onSort={onSort} />
                  </tr>
                </thead>
                <tbody>
                  {items.data.items.map((i) => (
                    <tr key={i.itemKey} className="row-click" onClick={() => setOpen(i.itemKey)}>
                      <td className="cell-key">{i.itemKey}</td>
                      <td className="num cell-strong">{num(i.rap)}</td>
                      <td className="num">
                        {num(i.lastPrice)}
                        <Trend rap={i.rap} last={i.lastPrice} />
                      </td>
                      <td className="num">{num(i.salesCount)}</td>
                      <td className="num">{num(i.volume)}</td>
                      <td>
                        <TimeCell iso={i.lastSaleAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <Pager total={items.data.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>

      {open ? (
        <RapItemDialog
          gameId={gameId}
          itemKey={open}
          canWrite={can.rapWrite}
          onClose={() => setOpen(null)}
          onSell={() => setSelling(open)}
          onChanged={items.reload}
        />
      ) : null}
      {selling !== null ? (
        <SaleDialog
          gameId={gameId}
          itemKey={selling}
          onClose={() => setSelling(null)}
          onDone={() => {
            setSelling(null);
            items.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function Trend({ rap, last }: { rap: number | null; last: number | null }) {
  if (rap === null || last === null || rap === 0) return null;
  const d = (last - rap) / rap;
  if (Math.abs(d) < 0.005) return null;
  return (
    <span style={{ marginLeft: 6, fontSize: 'var(--text-2xs)', color: d > 0 ? 'var(--success)' : 'var(--danger)' }}>
      {d > 0 ? '▲' : '▼'}
      {Math.abs(d * 100).toFixed(0)}%
    </span>
  );
}

function RapItemDialog({
  gameId,
  itemKey,
  canWrite,
  onClose,
  onSell,
  onChanged,
}: {
  gameId: string;
  itemKey: string;
  canWrite: boolean;
  onClose: () => void;
  onSell: () => void;
  onChanged: () => void;
}) {
  const [days, setDays] = useState(30);
  const [interval, setInterval_] = useState<'day' | 'hour'>('day');
  const [setting, setSetting] = useState(false);
  // 24 hours is always per hour; per hour goes up to 30 days.
  const effective = days === 1 ? 'hour' : days > 30 ? 'day' : interval;
  const history = useAsync((signal) => api.rapHistory(gameId, itemKey, days, effective, signal), [gameId, itemKey, days, effective]);
  const sales = useAsync((signal) => api.rapSales(gameId, itemKey, 20, signal), [gameId, itemKey]);
  const [sSort, onSSort] = useSort<'when' | 'price' | 'qty' | 'rapAfter' | 'seller'>('when', 'desc');
  const sortedSales = useSortedRows(sales.data, sSort, {
    when: (s) => at(s.at),
    price: (s) => s.price,
    qty: (s) => s.quantity,
    rapAfter: (s) => s.rapAfter,
    seller: (s) => s.sellerId,
  });
  const last = history.data?.[history.data.length - 1];

  return (
    <Modal title={itemKey} icon={<TrendingUp size={18} style={{ color: 'var(--accent)' }} />} onClose={onClose} wide>
      <div className="dialog-body">
        <div className="row row-wrap">
          <div className="seg" role="group" aria-label="Range">
            {[1, 7, 30, 90, 365].map((d) => (
              <button key={d} type="button" className="seg-btn" aria-pressed={days === d} onClick={() => setDays(d)}>
                {d === 1 ? '24h' : d === 365 ? '1y' : `${d}d`}
              </button>
            ))}
          </div>
          <IntervalPicker value={effective} onChange={setInterval_} withAuto={false} allowDay={days > 1} allowHour={days <= 30} />
          <div className="spacer" />
          {canWrite ? (
            <>
              <button className="btn btn-sm" onClick={() => setSetting(true)}>
                <Gauge size={13} />
                Set RAP
              </button>
              <button className="btn btn-sm btn-primary" onClick={onSell}>
                <ShoppingCart size={13} />
                Record sale
              </button>
            </>
          ) : null}
        </div>

        {history.loading ? (
          <LoadingState />
        ) : history.error ? (
          <ErrorState error={history.error} retry={history.reload} />
        ) : !history.data || history.data.length === 0 ? (
          <EmptyState title="No sales in this range" />
        ) : (
          <>
            <RapChart days={history.data} hourly={effective === 'hour'} />
            {last ? (
              <div className="list-meta">
                Last day: {num(last.sales)} sales, {num(last.volume)} units, average {num(last.averagePrice)} (min {num(last.minPrice)}, max {num(last.maxPrice)}).
              </div>
            ) : null}
          </>
        )}

        <div className="card">
          <div className="card-head">
            <span className="card-title">Recent sales</span>
          </div>
          {sales.loading ? (
            <LoadingState />
          ) : sales.error ? (
            <ErrorState error={sales.error} retry={sales.reload} />
          ) : !sales.data || sales.data.length === 0 ? (
            <EmptyState title="No sales recorded" />
          ) : (
            <TableWrap style={{ maxHeight: 240 }}>
              <table className="table">
                <thead>
                  <tr>
                    <SortTh label="When" k="when" state={sSort} onSort={onSSort} />
                    <SortTh label="Price" k="price" num state={sSort} onSort={onSSort} />
                    <SortTh label="Qty" k="qty" num state={sSort} onSort={onSSort} />
                    <SortTh label="RAP after" k="rapAfter" num state={sSort} onSort={onSSort} />
                    <SortTh label="Seller → buyer" k="seller" text state={sSort} onSort={onSSort} />
                  </tr>
                </thead>
                <tbody>
                  {sortedSales.map((s, i) => (
                    <tr key={i}>
                      <td title={s.at}>{relTime(s.at)}</td>
                      <td className="num">{num(s.price)}</td>
                      <td className="num">{num(s.quantity)}</td>
                      <td className="num">{num(s.rapAfter)}</td>
                      <td className="mono">
                        {s.sellerId ?? '—'} → {s.buyerId ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          )}
        </div>
      </div>
      {setting ? (
        <SetRapDialog
          gameId={gameId}
          itemKey={itemKey}
          onClose={() => setSetting(false)}
          onDone={() => {
            setSetting(false);
            history.reload();
            onChanged();
          }}
        />
      ) : null}
    </Modal>
  );
}

/** RAP line with the day's average price as dots. Plain SVG, scaled to the visible range. */
function RapChart({ days, hourly }: { days: RapDay[]; hourly: boolean }) {
  const when = (d: RapDay) =>
    hourly
      ? new Date(d.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : d.day;
  const W = 640;
  const H = 180;
  const P = { l: 56, r: 12, t: 12, b: 24 };
  const values = days.flatMap((d) => [d.rap ?? 0, d.averagePrice]);
  const max = Math.max(...values, 1);
  const lo = Math.min(...values, max);
  // Pad the range so a flat or one-day series is not drawn on the plot's edge.
  const pad = (max - lo) * 0.15 || max * 0.05 || 1;
  const min = Math.max(0, lo - pad);
  const top = max + pad;
  const span = top - min;
  const x = (i: number) => P.l + (days.length > 1 ? (i / (days.length - 1)) * (W - P.l - P.r) : (W - P.l - P.r) / 2);
  const y = (v: number) => P.t + (1 - (v - min) / span) * (H - P.t - P.b);
  const line = days.map((d, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(d.rap ?? 0).toFixed(1)}`).join(' ');
  const area = `${line} L${x(days.length - 1).toFixed(1)},${H - P.b} L${x(0).toFixed(1)},${H - P.b} Z`;
  const ticks = [top, min + span / 2, min];

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="RAP over time">
        <defs>
          <linearGradient id="rapfill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.25" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={P.l} x2={W - P.r} y1={y(t)} y2={y(t)} className="chart-grid-line" />
            <text x={P.l - 8} y={y(t) + 4} textAnchor="end" className="chart-axis-text">
              {num(Math.round(t))}
            </text>
          </g>
        ))}
        <path d={area} fill="url(#rapfill)" />
        <path d={line} className="chart-line" />
        {days.map((d, i) => (
          <circle key={`r${d.at}`} cx={x(i)} cy={y(d.rap ?? 0)} r={days.length === 1 ? 4 : 2.5} fill="var(--accent)" />
        ))}
        {days.map((d, i) => (
          <circle key={d.at} cx={x(i)} cy={y(d.averagePrice)} r={3} fill="var(--violet-500)" opacity={0.7}>
            <title>{`${when(d)}: RAP ${num(d.rap)}, average ${num(d.averagePrice)}, ${num(d.sales)} sales`}</title>
          </circle>
        ))}
        <text x={P.l} y={H - 6} className="chart-axis-text">
          {days[0] ? when(days[0]) : ''}
        </text>
        <text x={W - P.r} y={H - 6} textAnchor="end" className="chart-axis-text">
          {days.length ? when(days[days.length - 1]!) : ''}
        </text>
      </svg>
      <div className="chart-legend">
        <span className="chart-key">
          <span style={{ display: 'inline-block', width: 12, height: 2, background: 'var(--accent)', verticalAlign: 'middle', marginRight: 6 }} />
          RAP
        </span>
        <span className="chart-key">
          <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: 9, background: 'var(--violet-500)', verticalAlign: 'middle', marginRight: 6 }} />
          Average sale price {hourly ? 'that hour' : 'that day'}
        </span>
      </div>
    </div>
  );
}

function SaleDialog({ gameId, itemKey, onClose, onDone }: { gameId: string; itemKey: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [idem] = useState(newIdempotencyKey);
  const [key, setKey] = useState(itemKey);
  const [price, setPrice] = useState('');
  const [quantity, setQuantity] = useState('1');
  const p = Number(price);
  const q = Number(quantity);
  const { busy, error, submit } = useSubmit(async () => {
    const r = (await api.recordRapSale(gameId, key.trim(), { price: p, quantity: q }, idem)) as { rap: number };
    toast.success(`Recorded. RAP of ${key.trim()} is now ${num(r.rap)}.`);
    onDone();
  });
  return (
    <FormDialog
      title="Record a sale"
      submitLabel="Record"
      busy={busy}
      error={error}
      disabled={!key.trim() || !Number.isInteger(p) || p < 1 || !Number.isInteger(q) || q < 1}
      onSubmit={submit}
      onClose={onClose}
    >
      <div className="field">
        <label className="label" htmlFor="rs-k">Item key</label>
        <input id="rs-k" className="input mono" value={key} onChange={(e) => setKey(e.target.value)} placeholder="dragon-sword" autoFocus={!itemKey} />
      </div>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="rs-p">Unit price</label>
          <input id="rs-p" className="input input-num" type="number" min={1} value={price} onChange={(e) => setPrice(e.target.value)} autoFocus={!!itemKey} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="rs-q">Quantity</label>
          <input id="rs-q" className="input input-num" type="number" min={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </div>
      </div>
      <span className="hint">Counts like a real trade: the RAP moves 10% of the way toward this price for each unit.</span>
    </FormDialog>
  );
}

function SetRapDialog({ gameId, itemKey, onClose, onDone }: { gameId: string; itemKey: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [rap, setRap] = useState('');
  const n = Number(rap);
  const { busy, error, submit } = useSubmit(async () => {
    await api.setRap(gameId, itemKey, n);
    toast.success(`RAP of ${itemKey} set to ${num(n)}.`);
    onDone();
  });
  return (
    <FormDialog title={`Set RAP of ${itemKey}`} submitLabel="Set" busy={busy} error={error} disabled={rap === '' || !(n >= 0)} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="sr">New RAP</label>
        <input id="sr" className="input input-num" type="number" min={0} value={rap} onChange={(e) => setRap(e.target.value)} autoFocus />
        <span className="hint">For corrections, for example after a duplication exploit. Sales history is kept.</span>
      </div>
    </FormDialog>
  );
}

export type { RapItem };
