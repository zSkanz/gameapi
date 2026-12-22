import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Boxes, FolderKanban, Search } from 'lucide-react';
import { api } from './api';
import { gameSections } from './gameSections';
import { useAsync } from './useAsync';
import { Spinner } from './ui';

export interface PaletteEntry {
  to: string;
  label: string;
  hint: string;
  icon: ReactNode;
}

const MAX_RESULTS = 40;

/** Accents and case never decide a match. */
const plain = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

/**
 * Jump anywhere: pages, projects, games and the sections of a game. Every typed word must appear
 * somewhere in the entry, so "horizon rap" finds the RAP section of New Horizon.
 */
export function CommandPalette({ pages, currentGame, onClose }: { pages: PaletteEntry[]; currentGame: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [index, setIndex] = useState(0);
  const games = useAsync((signal) => api.listGames({ limit: 200, offset: 0 }, signal), []);
  const projects = useAsync((signal) => api.listProjects(signal), []);

  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);

  const entries = useMemo<PaletteEntry[]>(() => {
    const all = games.data?.items ?? [];
    const sectionsOf = (g: (typeof all)[number]) =>
      gameSections(g).flatMap((group) =>
        group.items.map((s) => ({ to: `/games/${encodeURIComponent(g.gameId)}/${s.to}`, label: s.label, hint: g.name, icon: s.icon })),
      );
    const here = all.filter((g) => g.gameId === currentGame);
    const others = all.filter((g) => g.gameId !== currentGame);
    return [
      ...here.flatMap(sectionsOf),
      ...all.map((g) => ({ to: `/games/${encodeURIComponent(g.gameId)}`, label: g.name, hint: `Game in ${g.projectName}`, icon: <Boxes size={15} /> })),
      ...pages,
      ...(projects.data?.items ?? []).map((p) => ({
        to: `/projects/${encodeURIComponent(p.projectId)}`,
        label: p.name,
        hint: 'Project',
        icon: <FolderKanban size={15} />,
      })),
      // Sections of the other games only show up once something is typed.
      ...(q.trim() ? others.flatMap(sectionsOf) : []),
    ];
  }, [games.data, projects.data, pages, currentGame, q]);

  const results = useMemo(() => {
    const words = plain(q).split(/\s+/).filter(Boolean);
    const match = (e: PaletteEntry) => {
      const text = plain(`${e.label} ${e.hint}`);
      return words.every((w) => text.includes(w));
    };
    return entries.filter(match).slice(0, MAX_RESULTS);
  }, [entries, q]);
  const active = Math.min(index, Math.max(0, results.length - 1));

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, results]);

  function go(e: PaletteEntry | undefined) {
    if (!e) return;
    onClose();
    navigate(e.to);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length) setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(results[active]);
    }
  }

  return (
    <dialog
      ref={ref}
      className="palette"
      aria-label="Go to"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="palette-input">
        <Search size={16} aria-hidden />
        <input
          autoFocus
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setIndex(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Go to a game, section or page…"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={results.length ? `palette-${active}` : undefined}
          aria-label="Go to a game, section or page"
          autoComplete="off"
          spellCheck={false}
        />
        {games.loading || projects.loading ? <Spinner size={14} /> : <kbd>Esc</kbd>}
      </div>
      <ul className="palette-list" id="palette-list" role="listbox" aria-label="Results" ref={listRef}>
        {results.map((e, i) => (
          <li
            key={`${e.to} ${e.label}`}
            id={`palette-${i}`}
            role="option"
            aria-selected={i === active}
            className="palette-item"
            onPointerMove={() => setIndex(i)}
            onClick={() => go(e)}
          >
            {e.icon}
            <span className="palette-label">{e.label}</span>
            <span className="palette-hint">{e.hint}</span>
          </li>
        ))}
      </ul>
      {results.length === 0 && !games.loading ? <div className="palette-empty">Nothing matches “{q.trim()}”.</div> : null}
    </dialog>
  );
}
