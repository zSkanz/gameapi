import { Link, Navigate, NavLink, Outlet, useOutletContext, useParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { api, type GameCapabilities } from '../api';
import { useAsync } from '../useAsync';
import { EmptyState, ErrorState, LoadingState, TimeCell, num } from '../ui';

export function GameDetail() {
  const { gameId = '' } = useParams();

  const game = useAsync((signal) => api.getGame(gameId, signal), [gameId]);

  // `&& !game.data` is load-bearing, not a nicety. Every tab calls reloadGame() after a
  // mutation, which flips loading back to true — and swapping the whole page for a spinner
  // unmounts the <Outlet/>, taking the active tab's state with it. KeysTab holds the one and
  // only copy of a newly minted API key in that state, so a bare `if (game.loading)` destroyed
  // the secret before its modal could ever render. Keep showing the data we already have.
  if (game.loading && !game.data) return <div className="page"><LoadingState /></div>;
  if (game.error) return <div className="page"><ErrorState error={game.error} retry={game.reload} /></div>;
  if (!game.data) {
    return (
      <div className="page">
        <EmptyState
          title="No such game"
          msg={`Nothing is registered under "${gameId}".`}
          action={
            <Link className="btn btn-sm" to="/games">
              Back to games
            </Link>
          }
        />
      </div>
    );
  }

  const g = game.data;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Link to="/games">Games</Link>
            <ChevronRight size={12} />
            <Link to={`/projects/${encodeURIComponent(g.projectId)}`}>{g.projectName}</Link>
          </div>
          <h1 className="page-title">{g.name}</h1>
          <div className="row" style={{ marginTop: 4 }}>
            <span className="mono" style={{ color: 'var(--fg-subtle)' }}>
              {g.gameId}
            </span>
            <span className={`badge badge-${g.status === 'active' ? 'ok' : 'muted'}`}>{g.status}</span>
            <span className="badge badge-muted" title="Project">{g.projectName}</span>
          </div>
        </div>
      </div>

      <div className="stats">
        <div className="stat">
          <div className="stat-label">Stock keys</div>
          <div className="stat-value">{num(g.stockKeys)}</div>
        </div>
        <div className="stat">
          <div className="stat-label">Serials</div>
          <div className="stat-value">{num(g.serialKeys)}</div>
        </div>
        <div className="stat">
          <div className="stat-label">Active keys</div>
          <div className="stat-value">
            {num(g.activeKeys)}
            <span style={{ fontSize: 'var(--text-sm)', color: 'var(--fg-subtle)', fontWeight: 500 }}>
              {' '}
              / {num(g.maxKeys)}
            </span>
          </div>
        </div>
        <div className="stat">
          <div className="stat-label">Created</div>
          <div className="stat-value" style={{ fontSize: 'var(--text-lg)' }}>
            <TimeCell iso={g.createdAt} />
          </div>
        </div>
      </div>

      <nav className="tabs">
        {/* Tabs follow the person's role in the game's project; the server enforces the same. */}
        {g.can.stock ? <Tab to="stock" label="Stock" count={g.stockKeys} /> : null}
        {g.can.serial ? <Tab to="serial" label="Serials" count={g.serialKeys} /> : null}
        {g.can.keys ? <Tab to="keys" label="API keys" count={g.activeKeys} /> : null}
        <Tab to="status" label="Status" />
        {g.can.groups ? <Tab to="groups" label="Groups" /> : null}
        {g.can.rap ? <Tab to="rap" label="RAP" /> : null}
        {g.can.images ? <Tab to="images" label="Images" /> : null}
        {g.can.scripts ? <Tab to="scripts" label="Scripts" /> : null}
        {g.can.manage ? <Tab to="discord" label="Discord bot" /> : null}
        {g.can.funnel ? <Tab to="funnels" label="Funnels" count={g.funnels} /> : null}
        <Tab to="webhook" label="Discord log" />
        {g.can.relay ? <Tab to="relay" label="Webhook relay" /> : null}
        {g.can.config ? <Tab to="config" label="Config" count={g.configs} /> : null}
        <Tab to="roblox" label="Roblox" />
        <Tab to="client" label="Client" />
        {g.can.purge ? <Tab to="reset" label="Reset data" /> : null}
      </nav>

      {/* Tabs reload the header when they mutate counts (create/delete). */}
      <Outlet context={{ gameId, reloadGame: game.reload, can: g.can } satisfies GameContext} />
    </div>
  );
}

function Tab({ to, label, count }: { to: string; label: string; count?: number }) {
  return (
    <NavLink to={to} className={({ isActive }) => `tab${isActive ? ' active' : ''}`}>
      {label}
      {count === undefined ? null : <span className="tab-count">{count.toLocaleString()}</span>}
    </NavLink>
  );
}

export interface GameContext {
  gameId: string;
  reloadGame: () => void;
  can: GameCapabilities;
}

/** The game's landing tab: the first one the person's role can open. */
export function GameIndexRedirect() {
  const { can } = useOutletContext<GameContext>();
  const to = can.stock ? 'stock' : can.serial ? 'serial' : can.groups ? 'groups' : can.rap ? 'rap' : can.images ? 'images' : can.funnel ? 'funnels' : can.config ? 'config' : 'roblox';
  return <Navigate to={to} replace />;
}
