import { Link } from 'react-router-dom';
import { ArrowRight, Boxes, FolderKanban, KeyRound, Package, Plus, Users } from 'lucide-react';
import { api } from '../api';
import { useAuth } from '../auth';
import { useAsync } from '../useAsync';
import { EmptyState, ErrorState, LoadingState, PageHeader, StatCard, num } from '../ui';
import { AuditList } from './AuditLog';

/** Landing page: what exists, what changed lately, and the shortest path to the common jobs. */
export function Overview() {
  const { session, canReadAudit } = useAuth();
  const projects = useAsync((signal) => api.listProjects(signal), []);
  const games = useAsync((signal) => api.listGames({ limit: 200, offset: 0 }, signal), []);
  const audit = useAsync(
    (signal) => (canReadAudit ? api.globalAudit({ limit: 8, offset: 0 }, signal) : Promise.resolve(null)),
    [canReadAudit],
  );

  const gameItems = games.data?.items ?? [];
  const totals = gameItems.reduce(
    (t, g) => ({ stock: t.stock + g.stockKeys, serial: t.serial + g.serialKeys, funnels: t.funnels + g.funnels }),
    { stock: 0, serial: 0, funnels: 0 },
  );
  const projectItems = projects.data?.items ?? [];
  const members = projectItems.reduce((n, p) => n + p.counts.members, 0);
  const keys = projectItems.reduce((n, p) => n + p.counts.apiKeys, 0);
  const name = session?.username.split('@')[0] ?? '';

  return (
    <div className="page">
      <PageHeader
        title="Overview"
        sub={`Welcome back${name ? `, ${name}` : ''}. Your projects, games and what changed lately.`}
        actions={
          projects.data?.canCreateProject ? (
            <Link className="btn btn-primary" to="/projects?new=1">
              <Plus size={14} />
              New project
            </Link>
          ) : null
        }
      />

      <div className="stats">
        <StatCard label="Projects" value={projects.data ? num(projectItems.length) : '…'} icon={<FolderKanban size={15} />} />
        <StatCard
          label="Games"
          value={games.data ? num(games.data.total) : '…'}
          icon={<Boxes size={15} />}
         
        />
        <StatCard
          label="Stock and serial keys"
          value={games.data ? num(totals.stock + totals.serial) : '…'}
          hint={games.data ? `${num(totals.stock)} stock, ${num(totals.serial)} serial` : undefined}
          icon={<Package size={15} />}
        />
        <StatCard
          label="People with access"
          value={projects.data ? num(members) : '…'}
          hint={projects.data ? `${num(keys)} active project keys` : undefined}
          icon={<Users size={15} />}
        />
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-head">
            <span className="card-title">Games</span>
            <div className="spacer" />
            <Link to="/games" className="btn btn-ghost btn-sm">
              View all
              <ArrowRight size={13} />
            </Link>
          </div>
          {games.loading ? (
            <LoadingState />
          ) : games.error ? (
            <ErrorState error={games.error} retry={games.reload} />
          ) : gameItems.length === 0 ? (
            <EmptyState title="No games yet" msg="Create a project, then register a game in it." />
          ) : (
            <div className="list">
              {gameItems.slice(0, 8).map((g) => (
                <Link key={g.gameId} to={`/games/${encodeURIComponent(g.gameId)}`} className="list-item">
                  <span className={`dot ${g.status === 'active' ? 'dot-ok' : 'dot-warn'}`} />
                  <div className="list-main">
                    <div className="list-title">{g.name}</div>
                    <div className="list-meta">
                      <span className="mono">{g.gameId}</span> · {g.projectName}
                    </div>
                  </div>
                  <div className="list-meta num" style={{ textAlign: 'right' }}>
                    {num(g.stockKeys)} stock
                    <br />
                    {num(g.activeKeys)} keys
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>

        <div className="side-panel">
          <div className="card">
            <div className="card-head">
              <span className="card-title">Projects</span>
              <div className="spacer" />
              <Link to="/projects" className="btn btn-ghost btn-sm">
                Manage
                <ArrowRight size={13} />
              </Link>
            </div>
            {projects.loading ? (
              <LoadingState />
            ) : projects.error ? (
              <ErrorState error={projects.error} retry={projects.reload} />
            ) : projectItems.length === 0 ? (
              <EmptyState title="No projects" msg="You have not been added to a project yet." />
            ) : (
              <div className="list">
                {projectItems.slice(0, 6).map((p) => (
                  <Link key={p.projectId} to={`/projects/${encodeURIComponent(p.projectId)}`} className="list-item">
                    <span className="tile-icon" style={{ width: 30, height: 30, fontSize: 12 }}>
                      {p.name.charAt(0)}
                    </span>
                    <div className="list-main">
                      <div className="list-title">{p.name}</div>
                      <div className="list-meta">
                        {num(p.counts.games)} {p.counts.games === 1 ? 'game' : 'games'} · {num(p.counts.members)} {p.counts.members === 1 ? 'person' : 'people'}
                      </div>
                    </div>
                    {p.status !== 'active' ? <span className="badge badge-warn">{p.status}</span> : null}
                  </Link>
                ))}
              </div>
            )}
          </div>

          {canReadAudit ? (
            <div className="card">
              <div className="card-head">
                <span className="card-title">Recent activity</span>
                <div className="spacer" />
                <Link to="/audit" className="btn btn-ghost btn-sm">
                  Audit log
                  <ArrowRight size={13} />
                </Link>
              </div>
              {audit.loading ? (
                <LoadingState />
              ) : audit.error ? (
                <ErrorState error={audit.error} retry={audit.reload} />
              ) : !audit.data || audit.data.items.length === 0 ? (
                <EmptyState title="Nothing yet" msg="Changes to projects, people, roles and keys show up here." />
              ) : (
                <AuditList items={audit.data.items} compact />
              )}
            </div>
          ) : (
            <div className="card">
              <div className="card-head">
                <span className="card-title">Shortcuts</span>
              </div>
              <div className="list">
                <a className="list-item" href="/docs" target="_blank" rel="noreferrer">
                  <KeyRound size={15} style={{ color: 'var(--accent)' }} />
                  <div className="list-main">
                    <div className="list-title">API reference</div>
                    <div className="list-meta">Every endpoint your game servers can call.</div>
                  </div>
                </a>
                <Link className="list-item" to="/roblox">
                  <Users size={15} style={{ color: 'var(--accent)' }} />
                  <div className="list-main">
                    <div className="list-title">Roblox lookup</div>
                    <div className="list-meta">Find a player, group or experience.</div>
                  </div>
                </Link>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
