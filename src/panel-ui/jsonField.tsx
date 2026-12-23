import { useEffect, useMemo, useRef, useState } from 'react';
import { JsonEditor } from './json';
import { checkTree, emptyNode, isBranch, lineAndColumn, parseJson, treeToText, type JsonNode } from './jsonDoc';
import { JsonTree } from './jsonTree';

type Mode = 'visual' | 'text';
const MODE_KEY = 'gameapi.jsonMode';
const UNDO_STEPS = 100;

function savedMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === 'text' ? 'text' : 'visual';
  } catch {
    return 'visual';
  }
}

/**
 * One JSON value being edited in either of two modes. The mode on screen owns the value — the tree
 * in visual, the text in text — and switching converts it, so half a megabyte is not rewritten and
 * re-read on every keystroke.
 */
export function useJsonDoc(initial: string) {
  const [state, setState] = useState(() => open(initial, savedMode()));
  // The last typing target, so a word typed is one undo step and not one per letter.
  const lastTag = useRef<string | undefined>(undefined);
  const { mode, text, tree } = state;

  const parsed = useMemo(() => (mode === 'text' ? parseJson(text) : null), [mode, text]);
  const problems = useMemo(() => {
    if (mode === 'visual') return checkTree(tree);
    return parsed!.root && parsed!.issues.length === 0 ? checkTree(parsed!.root) : [];
  }, [mode, tree, parsed]);
  const issue = parsed?.issues[0] ?? problems[0] ?? null;

  return {
    mode,
    text,
    tree,
    problems,
    issue,
    problem: issue ? issue.message : null,
    /** The text, repaired — or null when nothing needs repair, or it takes a person to decide. */
    repaired: parsed && parsed.issues.length > 0 && parsed.root ? parsed.root : null,
    canShowVisual: mode === 'visual' || text.trim() === '' || (parsed!.issues.length === 0 && isBranch(parsed!.root!)),
    canUndo: state.past.length > 0,
    edited: state.edited,
    isEmpty: mode === 'visual' ? isBranch(tree) && tree.fields.length === 0 : text.trim() === '',
    toText: () => (mode === 'visual' ? treeToText(tree) : text),
    setText: (next: string) => setState((s) => ({ ...s, text: next, edited: true })),
    setTree: (next: JsonNode, tag?: string) => {
      const same = tag !== undefined && tag === lastTag.current;
      lastTag.current = tag;
      setState((s) => ({ ...s, tree: next, edited: true, past: same ? s.past : [...s.past, s.tree].slice(-UNDO_STEPS) }));
    },
    undo: () => {
      lastTag.current = undefined;
      setState((s) => (s.past.length === 0 ? s : { ...s, tree: s.past.at(-1)!, past: s.past.slice(0, -1) }));
    },
    setMode: (next: Mode) => {
      if (next === mode) return;
      try {
        localStorage.setItem(MODE_KEY, next);
      } catch {
        // Private browsing: the choice lasts as long as the dialog.
      }
      lastTag.current = undefined;
      setState((s) => ({ ...open(s.mode === 'visual' ? treeToText(s.tree) : s.text, next), edited: s.edited }));
    },
    /** Starts over from a text of another config type. */
    load: (next: string) => {
      lastTag.current = undefined;
      setState((s) => ({ ...open(next, savedMode()), edited: s.edited }));
    },
  };
}
export type JsonDoc = ReturnType<typeof useJsonDoc>;

/** Text that cannot be shown as fields opens as text, whatever was asked. */
function open(text: string, wanted: Mode) {
  const past: JsonNode[] = [];
  const blank = { mode: wanted, text: '', tree: emptyNode('object'), past, edited: false };
  if (text.trim() === '') return blank;
  if (wanted === 'text') return { ...blank, text };
  const { root, issues } = parseJson(text);
  if (!root || issues.length > 0 || !isBranch(root)) return { ...blank, mode: 'text' as Mode, text };
  return { ...blank, tree: root };
}

export function JsonField({ id, doc, disabled }: { id: string; doc: JsonDoc; disabled?: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [jump, setJump] = useState(0);
  const { mode, issue } = doc;
  const place = mode === 'text' && issue && doc.text.trim() !== '' ? lineAndColumn(doc.text, issue.at) : null;

  function goToText() {
    const ta = input.current;
    if (!ta || !issue || !place) return;
    ta.focus();
    ta.setSelectionRange(issue.at, Math.min(issue.at + 1, ta.value.length));
    // Selecting does not scroll in every browser: put the line a third of the way down.
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight);
    ta.scrollTop = (place.line - 1) * lineHeight - ta.clientHeight / 3;
  }

  // Switching to a mode where something is already wrong should not need a second click to find it.
  useEffect(() => setJump(0), [mode]);

  const others = mode === 'visual' ? doc.problems.length - 1 : 0;
  const where = mode === 'visual' ? doc.problems[0]?.where : undefined;

  return (
    <>
      <div className="row row-wrap">
        <span className="label">Value</span>
        <div className="spacer" />
        {mode === 'text' ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => doc.setText(treeToText(parseJson(doc.text).root!))}
            disabled={disabled || doc.problem !== null}
          >
            Format
          </button>
        ) : null}
        <div className="seg" role="group" aria-label="Editor mode">
          <button
            type="button"
            className="seg-btn"
            aria-pressed={mode === 'visual'}
            onClick={() => doc.setMode('visual')}
            disabled={disabled || !doc.canShowVisual}
            title={doc.canShowVisual ? undefined : 'Fix the JSON first, then it can be shown as fields.'}
          >
            Visual
          </button>
          <button type="button" className="seg-btn" aria-pressed={mode === 'text'} onClick={() => doc.setMode('text')} disabled={disabled}>
            Text
          </button>
        </div>
      </div>

      {mode === 'visual' ? (
        <JsonTree
          root={doc.tree}
          problems={doc.problems}
          jump={jump}
          onChange={doc.setTree}
          onUndo={doc.canUndo ? doc.undo : null}
          disabled={disabled}
        />
      ) : (
        <JsonEditor
          id={id}
          value={doc.text}
          onChange={doc.setText}
          placeholder={'{\n  "sword": 120,\n  "shield": 80\n}'}
          disabled={disabled}
          errorLine={place?.line ?? null}
          inputRef={input}
        />
      )}

      {issue && (mode === 'visual' || place) ? (
        <div className="json-problem">
          <span role="status">
            {place ? `Line ${place.line}, column ${place.column}: ` : where ? `${where}: ` : ''}
            {issue.message}
            {others > 0 ? ` (and ${others} more)` : ''}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => (mode === 'text' ? goToText() : setJump((n) => n + 1))}>
            Show me
          </button>
          {doc.repaired ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => doc.setText(treeToText(doc.repaired!))} disabled={disabled}>
              Fix it for me
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
