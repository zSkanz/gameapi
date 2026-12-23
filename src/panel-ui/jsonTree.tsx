import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, Copy, Plus, Trash2, Undo2 } from 'lucide-react';
import {
  blankLike,
  cloneNode,
  convertNode,
  editBranch,
  freeName,
  isBranch,
  searchTree,
  type JsonBranch,
  type JsonField,
  type JsonKind,
  type JsonNode,
  type TreeProblem,
} from './jsonDoc';
import { IconBtn, Pager, SearchInput } from './ui';

/** Fields drawn at once per container: a config can hold thousands, and each is several inputs. */
const PAGE = 50;
/** Containers bigger than this start closed. */
const OPEN_MAX = 12;
const SEARCH_FROM = 12;

const KIND_LABEL: Record<JsonKind, string> = {
  string: 'text',
  number: 'number',
  boolean: 'true/false',
  object: 'object',
  array: 'list',
  null: 'null',
};
// null is offered only where it already is: a game reads it as "nothing there".
const KINDS: JsonKind[] = ['string', 'number', 'boolean', 'object', 'array'];

const count = (n: JsonBranch) => {
  const what = n.kind === 'array' ? 'item' : 'field';
  return `${n.fields.length} ${what}${n.fields.length === 1 ? '' : 's'}`;
};

const countAll = (n: JsonNode): number => (isBranch(n) ? n.fields.reduce((sum, f) => sum + 1 + countAll(f.node), 0) : 0);

/** The value as rows of name, type and value: nothing typed here can break the JSON's syntax. */
export function JsonTree({
  root,
  problems,
  jump,
  onChange,
  onUndo,
  disabled,
}: {
  root: JsonNode;
  problems: TreeProblem[];
  /** Goes up each time the first problem should be brought into view. */
  jump: number;
  /** Edits with the same `tag` in a row are one undo step. */
  onChange: (next: JsonNode, tag?: string) => void;
  onUndo: (() => void) | null;
  disabled?: boolean;
}) {
  const [toggled, setToggled] = useState<ReadonlyMap<number, boolean>>(new Map());
  const [pages, setPages] = useState<ReadonlyMap<number, number>>(new Map());
  const [query, setQuery] = useState('');
  const [focus, setFocus] = useState<{ id: number; on: 'name' | 'value' } | null>(null);
  const body = useRef<HTMLDivElement>(null);

  // Only when the search itself changes: renaming a match must not make its row vanish mid-word.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const search = useMemo(() => (query.trim() ? searchTree(root, query) : null), [query]);
  const searchable = useMemo(() => countAll(root) >= SEARCH_FROM, [root]);
  const wrong = useMemo(() => new Map([...problems].reverse().map((p) => [p.id, p])), [problems]);

  const setOpen = (ids: number[], open: boolean) => setToggled((m) => new Map([...m, ...ids.map((id) => [id, open] as const)]));
  const setPage = (id: number, offset: number) => setPages((m) => new Map(m).set(id, offset));

  useEffect(() => {
    const p = problems[0];
    if (jump === 0 || !p) return;
    setQuery('');
    setOpen(p.path, true);
    // Each container on the way must also be on the page that holds the next one.
    let at: JsonNode = root;
    for (const next of [...p.path, p.id]) {
      if (!isBranch(at)) break;
      const index: number = at.fields.findIndex((f) => f.node.id === next);
      if (index < 0) break;
      setPage(at.id, Math.floor(index / PAGE) * PAGE);
      at = at.fields[index]!.node;
    }
    setFocus({ id: p.id, on: p.on });
    // Only a new jump moves the view, never the problem list changing under someone typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump]);

  useEffect(() => {
    if (!focus) return;
    const row = body.current?.querySelector(`[data-row="${focus.id}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    const target =
      row.querySelector<HTMLElement>(focus.on === 'name' ? '.jt-name' : '.jt-value') ?? row.querySelector<HTMLElement>('.jt-value');
    target?.focus();
    setFocus(null);
  }, [focus]);

  if (!isBranch(root)) return null;

  const edit = (branch: JsonBranch, fn: (fields: JsonField[]) => JsonField[], tag?: string) =>
    onChange(editBranch(root, branch.id, (b) => ({ ...b, fields: fn(b.fields) })), tag);

  const setNode = (branch: JsonBranch, id: number, node: JsonNode, tag?: string) =>
    edit(branch, (fields) => fields.map((f) => (f.node.id === id ? { ...f, node } : f)), tag);

  function insert(branch: JsonBranch, index: number, field: JsonField) {
    edit(branch, (fields) => [...fields.slice(0, index), field, ...fields.slice(index)]);
    setQuery('');
    setOpen([branch.id, field.node.id], true);
    setPage(branch.id, Math.floor(index / PAGE) * PAGE);
    setFocus({ id: field.node.id, on: branch.kind === 'object' ? 'name' : 'value' });
  }

  function move(branch: JsonBranch, index: number, by: 1 | -1) {
    edit(branch, (fields) => {
      const next = [...fields];
      [next[index], next[index + by]] = [next[index + by]!, next[index]!];
      return next;
    });
    setPage(branch.id, Math.floor((index + by) / PAGE) * PAGE);
  }

  // Inside a form, Enter would save the config half-way through typing it.
  const noSubmit = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) e.preventDefault();
  };

  function renderValue(branch: JsonBranch, node: JsonNode, label: string, isOpen: boolean) {
    const tag = `value ${node.id}`;
    const bad = wrong.get(node.id)?.on === 'value' ? ' input-error' : '';
    switch (node.kind) {
      case 'string':
        return (
          <textarea
            className={`input jt-text jt-value${bad}`}
            aria-label={`Value of ${label}`}
            rows={Math.min(6, Math.max(node.text.split('\n').length, Math.ceil(node.text.length / 42)))}
            value={node.text}
            placeholder="empty text"
            title="Shift+Enter for a new line"
            onKeyDown={noSubmit}
            onChange={(e) => setNode(branch, node.id, { ...node, text: e.target.value }, tag)}
            spellCheck={false}
            disabled={disabled}
          />
        );
      case 'number':
        return (
          <input
            className={`input input-num jt-value${bad}`}
            aria-label={`Value of ${label}`}
            inputMode="decimal"
            value={node.raw}
            onKeyDown={noSubmit}
            onChange={(e) => setNode(branch, node.id, { ...node, raw: e.target.value.trim() }, tag)}
            autoComplete="off"
            disabled={disabled}
          />
        );
      case 'boolean':
        return (
          <select
            className="select jt-value"
            aria-label={`Value of ${label}`}
            value={String(node.on)}
            onChange={(e) => setNode(branch, node.id, { ...node, on: e.target.value === 'true' })}
            disabled={disabled}
          >
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        );
      case 'null':
        return <span className="jt-count jt-value">nothing (the game reads nil)</span>;
      default:
        return (
          <button type="button" className="jt-count jt-value" onClick={() => setOpen([node.id], !isOpen)}>
            {count(node)}
          </button>
        );
    }
  }

  function renderRow(branch: JsonBranch, field: JsonField, index: number, depth: number) {
    const { node } = field;
    const inList = branch.kind === 'array';
    const label = inList ? `item ${index + 1}` : field.name || 'unnamed field';
    const problem = wrong.get(node.id);
    // What was clicked wins; a search opens the way to its matches; otherwise small ones start open.
    const isOpen =
      isBranch(node) && (toggled.get(node.id) ?? (search ? search.open.has(node.id) : depth === 0 && branch.fields.length <= 4 && node.fields.length <= OPEN_MAX));
    return (
      <div key={node.id}>
        <div className="jt-row" data-row={node.id}>
          {isBranch(node) ? (
            <button
              type="button"
              className="btn btn-sm btn-icon btn-ghost jt-toggle"
              aria-expanded={isOpen}
              aria-label={`${isOpen ? 'Close' : 'Open'} ${label}`}
              onClick={() => setOpen([node.id], !isOpen)}
            >
              <ChevronRight size={14} />
            </button>
          ) : (
            <span />
          )}
          {inList ? (
            <span className="jt-index">{index + 1}</span>
          ) : (
            <input
              className={`input mono jt-name${problem?.on === 'name' ? ' input-error' : ''}`}
              aria-label={`Name of ${label}`}
              value={field.name}
              placeholder="name"
              onKeyDown={noSubmit}
              onChange={(e) => {
                const name = e.target.value;
                edit(branch, (fields) => fields.map((f) => (f.node.id === node.id ? { ...f, name } : f)), `name ${node.id}`);
              }}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
            />
          )}
          <select
            className="select"
            aria-label={`Type of ${label}`}
            value={node.kind}
            onChange={(e) => {
              setNode(branch, node.id, convertNode(node, e.target.value as JsonKind));
              setOpen([node.id], true);
            }}
            disabled={disabled}
          >
            {(node.kind === 'null' ? [...KINDS, 'null' as const] : KINDS).map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
          {renderValue(branch, node, label, isOpen)}
          <div className="jt-tools">
            {inList ? (
              <>
                <IconBtn title={`Move ${label} up`} onClick={() => move(branch, index, -1)} disabled={disabled || index === 0}>
                  <ArrowUp size={13} />
                </IconBtn>
                <IconBtn title={`Move ${label} down`} onClick={() => move(branch, index, 1)} disabled={disabled || index === branch.fields.length - 1}>
                  <ArrowDown size={13} />
                </IconBtn>
              </>
            ) : null}
            <IconBtn
              title={`Duplicate ${label}`}
              onClick={() => insert(branch, index + 1, { name: freeName(branch, field.name), nameAt: -1, node: cloneNode(node) })}
              disabled={disabled}
            >
              <Copy size={13} />
            </IconBtn>
            <IconBtn title={`Remove ${label}`} danger onClick={() => edit(branch, (fields) => fields.filter((f) => f.node.id !== node.id))} disabled={disabled}>
              <Trash2 size={13} />
            </IconBtn>
          </div>
          {problem ? <div className="jt-error">{problem.message}</div> : null}
        </div>
        {isOpen && isBranch(node) ? renderFields(node, depth + 1) : null}
      </div>
    );
  }

  function renderFields(branch: JsonBranch, depth: number) {
    const rows = branch.fields.map((field, index) => ({ field, index })).filter(({ field }) => !search || search.shown.has(field.node.id));
    // A removal or a search can leave the page past the end.
    const offset = Math.min(pages.get(branch.id) ?? 0, Math.max(0, Math.ceil(rows.length / PAGE) - 1) * PAGE);
    const last = branch.fields.at(-1)?.node;
    return (
      <div className="jt-fields">
        {branch.fields.length === 0 ? <div className="hint jt-empty">Empty {KIND_LABEL[branch.kind]}.</div> : null}
        {rows.slice(offset, offset + PAGE).map(({ field, index }) => renderRow(branch, field, index, depth))}
        {rows.length > PAGE ? <Pager total={rows.length} limit={PAGE} offset={offset} onOffset={(n) => setPage(branch.id, n)} /> : null}
        <button
          type="button"
          className="btn btn-sm jt-add"
          onClick={() => insert(branch, branch.fields.length, { name: '', nameAt: -1, node: blankLike(last) })}
          title={last?.kind === 'object' ? 'Starts with the same fields as the last one' : undefined}
          disabled={disabled}
        >
          <Plus size={13} />
          {branch.kind === 'array' ? 'Add item' : 'Add field'}
        </button>
      </div>
    );
  }

  return (
    <div className="jt">
      <div className="jt-bar">
        <select
          className="select"
          style={{ width: 'auto' }}
          aria-label="Type of the whole value"
          value={root.kind}
          onChange={(e) => onChange(convertNode(root, e.target.value as JsonKind))}
          disabled={disabled}
        >
          <option value="object">object</option>
          <option value="array">list</option>
        </select>
        <span className="hint">{count(root)}</span>
        {searchable ? <SearchInput value={query} onChange={setQuery} placeholder="Find a name or value…" /> : <div className="spacer" />}
        {search ? <span className="hint">{search.hits === 0 ? 'No match' : `${search.hits} found`}</span> : null}
        <button type="button" className="btn btn-sm" onClick={onUndo ?? undefined} disabled={disabled || !onUndo}>
          <Undo2 size={13} />
          Undo
        </button>
      </div>
      <div className="jt-body" ref={body}>
        {renderFields(root, 0)}
      </div>
    </div>
  );
}
