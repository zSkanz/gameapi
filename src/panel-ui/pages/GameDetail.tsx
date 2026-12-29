import { Link, Navigate, NavLink, Outlet, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { api, type Game, type GameCapabilities } from '../api';
import { gameSections, type GameSectionGroup } from '../gameSections';
import { useAsync } from '../useAsync';
import { CopyButton, EmptyState, ErrorState, LoadingState, TimeCell, num, useTitle } from '../ui';

export function GameDetail() {
  const { gameId = '' } = useParams();

  const game = useAsync((signal) => api.getGame(gameId, signal), [gameId]);
  const g = game.data;

  // Checking the data we hold is load-bearing, not a nicety. Every tab calls reloadGame() after a
  // mutation, which flips loading back to true — and swapping the whole page for a spinner
  // unmounts the <Outlet/>, taking the active tab's state with it. KeysTab holds the one and only
  // copy of a newly minted API key in that state, so a bare `if (game.loading)` destroyed the
  // secret before its modal could ever render. Keep showing the data we already have — unless it
  // is another game's, which happens when you jump straight from one game to another.
  if (game.loading && (!g || g.gameId !== gameId)) return <div className="page"><LoadingState /></div>;
  if (game.error) return <div className="page"><ErrorState error={game.error} retry={game.reload} /></div>;
  if (!g) {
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

  // Keyed by game, so no section ever carries a search, a page or an open dialog into another one.
  return <GamePage key={g.gameId} game={g} reloadGame={game.reload} />;
}

function GamePage({ game: g, reloadGame }: { game: Game; reloadGame: () => void }) {
  const groups = gameSections(g);
  const slug = useLocation().pathname.split('/')[3] ?? '';
  const current = groups.flatMap((group) => group.items).find((s) => s.to === slug);
  useTitle(current ? `${current.label} · ${g.name}` : g.name);

  return (
    <div className="page">
      <header>
        <div className="eyebrow">
          <Link to="/games">Games</Link>
          <ChevronRight size={12} aria-hidden />
          <Link to={`/projects/${encodeURIComponent(g.projectId)}`}>{g.projectName}</Link>
        </div>
        <div className="row row-wrap">
          <h1 className="page-title">{g.name}</h1>
          <span className={`badge badge-${g.status === 'active' ? 'ok' : 'muted'}`}>{g.status}</span>
        </div>
        <div className="meta-line">
          <span className="meta-id">
            <span className="mono">{g.gameId}</span>
            <CopyButton value={g.gameId} label="Copy game id" iconOnly />
          </span>
          <span>
            {num(g.activeKeys)} of {num(g.maxKeys)} API keys
          </span>
          <span>
            Created <TimeCell iso={g.createdAt} />
          </span>
        </div>
      </header>

      <div className="game-layout">
        <SectionNav groups={groups} />
        <SectionPicker groups={groups} current={current?.to ?? ''} />
        <div className="game-main">
          {/* Tabs reload the header when they mutate counts (create/delete). */}
          <Outlet context={{ gameId: g.gameId, reloadGame, can: g.can } satisfies GameContext} />
        </div>
      </div>
    </div>
  );
}

/** Wide screens: every section in view at once, beside the content. */
function SectionNav({ groups }: { groups: GameSectionGroup[] }) {
  return (
    <nav className="section-nav" aria-label="Game sections">
      {groups.map((group) => (
        <div key={group.label} className="section-group">
          <div className="section-label">{group.label}</div>
          {group.items.map((s) => (
            <NavLink key={s.to} to={s.to} className={({ isActive }) => `section-link${isActive ? ' active' : ''}${s.danger ? ' danger' : ''}`}>
              {s.icon}
              <span>{s.label}</span>
              {s.count === undefined ? null : <span className="section-count">{num(s.count)}</span>}
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  );
}

/** Narrow screens: the same list in the device's own picker, which no phone can crop. */
function SectionPicker({ groups, current }: { groups: GameSectionGroup[]; current: string }) {
  const navigate = useNavigate();
  return (
    <div className="section-picker">
      <label className="label" htmlFor="game-section">
        Section
      </label>
      <select id="game-section" className="select" value={current} onChange={(e) => navigate(e.target.value)}>
        {current ? null : <option value="" />}
        {groups.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.items.map((s) => (
              <option key={s.to} value={s.to}>
                {s.label}
                {s.count === undefined ? '' : ` (${num(s.count)})`}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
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
  const to = can.stock ? 'stock' : can.serial ? 'serial' : can.groups ? 'groups' : can.rap ? 'rap' : can.images ? 'images' : can.codes ? 'codes' : can.funnel ? 'funnels' : can.events ? 'events' : can.config ? 'config' : 'roblox';
  return <Navigate to={to} replace />;
}
