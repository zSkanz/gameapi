import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Search,
  Sun,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from './auth';
import { CommandPalette, type PaletteEntry } from './palette';
import { getTheme, readPref, setTheme, writePref, type ThemeChoice } from './theme';
import { useToast } from './ui';

const RAIL_KEY = 'gapi.sidebar';
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

function Item({ to, icon, children }: { to: string; icon: ReactNode; children: string }) {
  return (
    <NavLink to={to} title={children} className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}>
      {icon}
      <span>{children}</span>
    </NavLink>
  );
}

const THEMES: { id: ThemeChoice; label: string; icon: ReactNode }[] = [
  { id: 'light', label: 'Light theme', icon: <Sun size={14} /> },
  { id: 'dark', label: 'Dark theme', icon: <Moon size={14} /> },
  { id: 'system', label: 'Same theme as this device', icon: <Monitor size={14} /> },
];

function ThemePicker() {
  const [theme, setChoice] = useState(getTheme);
  return (
    <div className="theme-picker" role="group" aria-label="Theme">
      {THEMES.map((t) => (
        <button
          key={t.id}
          type="button"
          title={t.label}
          aria-label={t.label}
          aria-pressed={theme === t.id}
          onClick={() => {
            setTheme(t.id);
            setChoice(t.id);
          }}
        >
          {t.icon}
        </button>
      ))}
    </div>
  );
}

export function Shell() {
  const { session, canManageUsers, canReadAudit, signOut } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [rail, setRail] = useState(() => readPref(RAIL_KEY) === 'rail');
  const [palette, setPalette] = useState(false);
  const location = useLocation();
  const main = useRef<HTMLElement>(null);

  // A tap on a link closes the mobile drawer, and a new page starts at its top.
  useEffect(() => {
    setOpen(false);
    main.current?.scrollTo(0, 0);
  }, [location.pathname]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        // Another dialog may hold unsaved input or a key shown once: never jump away from it.
        if (document.querySelector('dialog[open]:not(.palette)')) return;
        e.preventDefault();
        setPalette((v) => !v);
      } else if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function toggleRail() {
    setRail(!rail);
    writePref(RAIL_KEY, rail ? 'full' : 'rail');
  }

  const pages = useMemo<PaletteEntry[]>(
    () => [
      { to: '/overview', label: 'Overview', hint: 'Page', icon: <LayoutDashboard size={15} /> },
      { to: '/projects', label: 'Projects', hint: 'Page', icon: <FolderKanban size={15} /> },
      { to: '/games', label: 'Games', hint: 'Page', icon: <Boxes size={15} /> },
      ...(canManageUsers ? [{ to: '/accounts', label: 'Accounts', hint: 'Page', icon: <Users size={15} /> }] : []),
      ...(canReadAudit ? [{ to: '/audit', label: 'Audit log', hint: 'Page', icon: <ScrollText size={15} /> }] : []),
      { to: '/roblox', label: 'Roblox lookup', hint: 'Page', icon: <Globe size={15} /> },
      { to: '/account', label: 'My account', hint: 'Page', icon: <UserRound size={15} /> },
    ],
    [canManageUsers, canReadAudit],
  );
  const inGame = /^\/games\/([^/]+)/.exec(location.pathname)?.[1];

  return (
    <div className={`shell${open ? ' nav-open' : ''}${rail ? ' shell-rail' : ''}`}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <header className="topbar">
        <button className="btn btn-ghost btn-icon" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(true)}>
          <Menu size={18} />
        </button>
        <div className="brand brand-sm">
          <span className="brand-mark" aria-hidden>
            <Layers size={13} />
          </span>
          GameApi
        </div>
        <div className="spacer" />
        <button className="btn btn-ghost btn-icon" aria-label="Go to…" onClick={() => setPalette(true)}>
          <Search size={17} />
        </button>
      </header>

      <div className="scrim" onClick={() => setOpen(false)} aria-hidden />

      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <Layers size={15} />
          </span>
          <div className="brand-text">
            GameApi
            <span className="brand-sub">Control panel</span>
          </div>
          <button className="btn btn-ghost btn-icon sidebar-close" aria-label="Close menu" onClick={() => setOpen(false)}>
            <X size={16} />
          </button>
        </div>

        <button type="button" className="nav-search" title="Go to…" onClick={() => setPalette(true)}>
          <Search size={15} />
          <span>Go to…</span>
          <kbd>{isMac ? '⌘ K' : 'Ctrl K'}</kbd>
        </button>

        <nav className="nav" aria-label="Main">
          <Item to="/overview" icon={<LayoutDashboard size={16} />}>
            Overview
          </Item>
          <Item to="/projects" icon={<FolderKanban size={16} />}>
            Projects
          </Item>
          <Item to="/games" icon={<Boxes size={16} />}>
            Games
          </Item>

          {canManageUsers || canReadAudit ? (
            <div className="nav-label">
              <span>Administration</span>
            </div>
          ) : null}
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

          <div className="nav-label">
            <span>Tools</span>
          </div>
          <Item to="/roblox" icon={<Globe size={16} />}>
            Roblox lookup
          </Item>
          <a className="nav-item" href="/docs" target="_blank" rel="noreferrer" title="API reference">
            <BookOpen size={16} />
            <span>API reference</span>
          </a>
        </nav>

        <div className="sidebar-foot">
          <NavLink to="/account" className={({ isActive }) => `who${isActive ? ' active' : ''}`} title="My account">
            <span className="avatar" aria-hidden>
              {session?.username.charAt(0)}
            </span>
            <div className="who-text">
              <div className="who-name">{session?.username}</div>
              <div className="who-role">{session?.role}</div>
            </div>
          </NavLink>
          <button
            type="button"
            className="nav-item nav-button"
            title="Sign out"
            onClick={() => {
              void signOut().catch((e) => toast.error(e));
            }}
          >
            <LogOut size={16} />
            <span>Sign out</span>
          </button>
          <div className="sidebar-tools">
            <ThemePicker />
            <button
              type="button"
              className="rail-toggle"
              onClick={toggleRail}
              title={rail ? 'Expand the menu' : 'Collapse the menu'}
              aria-label={rail ? 'Expand the menu' : 'Collapse the menu'}
            >
              {rail ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            </button>
          </div>
        </div>
      </aside>

      <main className="main" id="main" tabIndex={-1} ref={main}>
        <Outlet />
      </main>

      {palette ? (
        <CommandPalette pages={pages} currentGame={inGame ? decodeURIComponent(inGame) : null} onClose={() => setPalette(false)} />
      ) : null}
    </div>
  );
}
