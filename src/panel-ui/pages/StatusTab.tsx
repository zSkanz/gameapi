import { useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Activity, Power, PowerOff, RefreshCw } from 'lucide-react';
import { api, type FeatureState, type GameFeature } from '../api';
import { Luau } from '../luau';
import { SortTh, at, useSort, useSortedRows } from '../sort';
import { useAsync } from '../useAsync';
import { Alert, CollapsibleCard, CopyButton, ErrorState, FormDialog, IconBtn, LoadingState, Spinner, TimeCell, useSubmit, useToast, TableWrap } from '../ui';
import type { GameContext } from './GameDetail';

const FEATURE: Record<GameFeature, { label: string; about: string }> = {
  stock: { label: 'Stock', about: 'Limited stock and purchases' },
  serial: { label: 'Serials', about: 'Unique serial numbers' },
  groups: { label: 'Groups', about: 'Guilds, clans, treasury and inventory' },
  rap: { label: 'RAP', about: 'Item prices and sales' },
  images: { label: 'Images', about: 'Image codes' },
  scripts: { label: 'Scripts', about: 'Game scripts called by the servers' },
  funnel: { label: 'Funnels', about: 'Funnel analytics' },
  events: { label: 'Events', about: 'Trades, drops and everything else the game logs' },
  config: { label: 'Config', about: 'Live config values' },
  roblox: { label: 'Roblox data', about: 'Stats, users, groups and badges read from Roblox' },
  relay: { label: 'Webhook relay', about: 'Discord and other webhook messages' },
  links: { label: 'Account links', about: 'Players linked to accounts on other platforms' },
  deliveries: { label: 'Deliveries', about: 'Rewards left for players by other services' },
  codes: { label: 'Redeem codes', about: 'One-time codes that players type in the game' },
};
const LABEL: Record<FeatureState, string> = { on: 'Working', off: 'Turned off', down: 'Not responding' };
const BADGE: Record<FeatureState, string> = { on: 'badge-ok', off: 'badge-warn', down: 'badge-danger' };
const REFRESH_MS = 15_000;

interface Row {
  feature: GameFeature;
  state: FeatureState;
  reason: string | null;
  disabledBy: string | null;
  disabledAt: string | null;
}

/** What game servers see when they ask the API what works, with a switch for each feature. */
export function StatusTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const toast = useToast();
  const status = useAsync((signal) => api.gameStatus(gameId, signal), [gameId]);
  const [turningOff, setTurningOff] = useState<GameFeature | null>(null);
  const [busy, setBusy] = useState<GameFeature | null>(null);

  const [sort, onSort] = useSort<'feature' | 'state' | 'reason' | 'by' | 'since'>('feature', 'asc');
  const items: Row[] = Object.entries(status.data?.features ?? {}).map(([feature, f]) => ({ feature: feature as GameFeature, ...f }));
  const rows = useSortedRows(items, sort, {
    feature: (r) => FEATURE[r.feature].label,
    state: (r) => LABEL[r.state],
    reason: (r) => r.reason,
    by: (r) => r.disabledBy,
    since: (r) => at(r.disabledAt),
  });

  useEffect(() => {
    const id = setInterval(() => status.reload(), REFRESH_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId]);

  async function turnOn(feature: GameFeature) {
    setBusy(feature);
    try {
      await api.setFeature(gameId, feature, { enabled: true });
      toast.success(`${FEATURE[feature].label} turned on.`);
      status.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
    }
  }

  const usage = `-- Once, when the server starts. Checks now, then every 60 seconds.
const status = api:watchStatus()

-- Runs right away, and again each time RAP goes or comes back
status:Observe("rap", function(available, reason)
	tradingEnabled = available
end)

-- Or ask at any moment
if status:IsAvailable("stock") then
	-- open the shop
end`;

  const notWorking = items.filter((r) => r.state !== 'on').length;

  return (
    <div className="stack">
      <Alert kind="info">
        Game servers using <code className="mono">watchStatus</code> read this when they start and then every minute, so they can disable what is not working.
        Turning a feature off here blocks it for the game servers within seconds; its data is kept and you can still change it in the panel.
      </Alert>

      <div className="card">
        <div className="card-head">
          <span className="card-title">
            <Activity size={15} /> What works now
          </span>
          {status.data ? (
            <span className={`badge ${notWorking === 0 ? 'badge-ok' : notWorking === items.length ? 'badge-danger' : 'badge-warn'}`}>
              {notWorking === 0 ? 'Everything works' : `${notWorking} of ${items.length} unavailable`}
            </span>
          ) : null}
          <div className="spacer" />
          <IconBtn title="Check again" onClick={status.reload} disabled={status.loading}>
            <RefreshCw size={13} />
          </IconBtn>
        </div>
        {status.error ? (
          <ErrorState error={status.error} retry={status.reload} />
        ) : !status.data ? (
          <LoadingState label="Checking…" />
        ) : (
          <TableWrap>
            <table className="table">
              <thead>
                <tr>
                  <SortTh label="Feature" k="feature" text state={sort} onSort={onSort} />
                  <SortTh label="State" k="state" text state={sort} onSort={onSort} />
                  <SortTh label="Reason" k="reason" text state={sort} onSort={onSort} />
                  <SortTh label="Turned off by" k="by" text state={sort} onSort={onSort} />
                  <SortTh label="Since" k="since" state={sort} onSort={onSort} />
                  {can.manage ? <th className="actions" /> : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.feature}>
                    <td>
                      <div className="cell-strong">{FEATURE[r.feature].label}</div>
                      <div className="list-meta">{FEATURE[r.feature].about}</div>
                    </td>
                    <td>
                      <span className={`badge ${BADGE[r.state]}`}>{LABEL[r.state]}</span>
                    </td>
                    <td>{r.reason ?? <span className="list-meta">—</span>}</td>
                    <td>{r.disabledBy ?? <span className="list-meta">—</span>}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.disabledAt ? <TimeCell iso={r.disabledAt} /> : <span className="list-meta">—</span>}</td>
                    {can.manage ? (
                      <td className="actions">
                        {r.state === 'off' ? (
                          <button className="btn btn-sm" onClick={() => void turnOn(r.feature)} disabled={busy !== null}>
                            {busy === r.feature ? <Spinner size={13} /> : <Power size={13} />}
                            Turn on
                          </button>
                        ) : (
                          <button className="btn btn-sm" onClick={() => setTurningOff(r.feature)} disabled={busy !== null}>
                            <PowerOff size={13} />
                            Turn off
                          </button>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </div>

      <CollapsibleCard title="How to use it in the game" actions={<CopyButton value={usage} />}>
        <div className="hint">
          Uses the Roblox package (Client tab). If the API does not answer at all, every feature reads as unavailable until it comes back.
        </div>
        <Luau code={usage} />
      </CollapsibleCard>

      {turningOff ? (
        <TurnOffDialog
          gameId={gameId}
          feature={turningOff}
          onClose={() => setTurningOff(null)}
          onDone={() => {
            toast.success(`${FEATURE[turningOff].label} turned off.`);
            setTurningOff(null);
            status.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function TurnOffDialog({ gameId, feature, onClose, onDone }: { gameId: string; feature: GameFeature; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await api.setFeature(gameId, feature, { enabled: false, reason: reason.trim() || null });
    onDone();
  });
  return (
    <FormDialog title={`Turn off ${FEATURE[feature].label}?`} submitLabel="Turn off" danger busy={busy} error={error} onSubmit={submit} onClose={onClose}>
      <p>
        Every live server of this game gets <code className="mono">FEATURE_DISABLED</code> when it uses {FEATURE[feature].label}, until you turn it back on.
        Servers using <code className="mono">watchStatus</code> notice it within about a minute.
      </p>
      <div className="field">
        <label className="label" htmlFor="off-reason">
          Reason (optional)
        </label>
        <input
          id="off-reason"
          className="input"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Fixing prices"
          maxLength={200}
          disabled={busy}
          autoComplete="off"
        />
        <span className="hint">The game servers receive this text.</span>
      </div>
    </FormDialog>
  );
}
