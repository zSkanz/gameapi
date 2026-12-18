import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  BookOpen,
  Boxes,
  FolderKanban,
  Globe,
  LayoutDashboard,
  Layers,
  LogOut,
  Menu,
  ScrollText,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from './auth';
import { RoleBadge, useToast } from './ui';

function Item({ to, icon, children }: { to: string; icon: ReactNode; children: ReactNode }) {
  return (
    <NavLink to={to} className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}>
      {icon}
      <span>{children}</span>
    </NavLink>
  );
}

export function Shell() {
  const { session, canManageUsers, canReadAudit, signOut } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const location = useLocation();

  // A tap on a link closes the mobile drawer.
  useEffect(() => setOpen(false), [location.pathname]);

  return (
    <div className={`shell${open ? ' nav-open' : ''}`}>
      <header className="topbar">
        <button className="btn btn-ghost btn-icon" aria-label="Open menu" onClick={() => setOpen(true)}>
          <Menu size={18} />
        </button>
        <div className="brand brand-sm">
          <span className="brand-mark" aria-hidden>
            <Layers size={13} />
          </span>
          GameApi
        </div>
      </header>

      <div className="scrim" onClick={() => setOpen(false)} aria-hidden />

      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <Layers size={14} />
          </span>
          <div className="brand-text">
            GameApi
            <span className="brand-sub">Control panel</span>
          </div>
          <button className="btn btn-ghost btn-icon sidebar-close" aria-label="Close menu" onClick={() => setOpen(false)}>
            <X size={16} />
          </button>
        </div>

        <nav className="nav">
          <Item to="/overview" icon={<LayoutDashboard size={16} />}>
            Overview
          </Item>

          <div className="nav-label">Workspace</div>
          <Item to="/projects" icon={<FolderKanban size={16} />}>
            Projects
          </Item>
          <Item to="/games" icon={<Boxes size={16} />}>
            Games
          </Item>

          {canManageUsers || canReadAudit ? <div className="nav-label">Administration</div> : null}
          {/* Cosmetic: every admin route is gated on the server too. */}
          {canManageUsers ? (
            <Item to="/accounts" icon={<Users size={16} />}>
              Accounts
            </Item>
          ) : null}
          {canReadAudit ? (
            <Item to="/audit" icon={<ScrollText size={16} />}>
              Audit log
            </Item>
          ) : null}

          <div className="nav-label">Tools</div>
          <Item to="/roblox" icon={<Globe size={16} />}>
            Roblox lookup
          </Item>
          <a className="nav-item" href="/docs" target="_blank" rel="noreferrer">
            <BookOpen size={16} />
            <span>API reference</span>
          </a>
        </nav>

        <div className="sidebar-foot">
          <NavLink to="/account" className={({ isActive }) => `who${isActive ? ' active' : ''}`} title="My account">
            <span className="avatar" aria-hidden>
              {session?.username.charAt(0)}
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="who-name">{session?.username}</div>
              <div style={{ marginTop: 2 }}>{session ? <RoleBadge role={session.role} /> : null}</div>
            </div>
          </NavLink>
          <button
            className="nav-item nav-button"
            onClick={() => {
              void signOut().catch((e) => toast.error(e));
            }}
          >
            <LogOut size={16} />
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}
