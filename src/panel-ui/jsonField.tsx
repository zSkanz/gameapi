import { useEffect, useMemo, useRef, useState } from 'react';
import { JsonEditor } from './json';
import { checkTree, emptyNode, isBranch, lineAndColumn, parseJson, treeToText, type JsonIssue, type JsonNode } from './jsonDoc';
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

/** The text as JSON: what is wrong first, and the repaired text when it can be guessed. */
export function checkText(text: string) {
  const { root, issues } = parseJson(text);
  const issue = issues[0] ?? (root ? checkTree(root)[0] : undefined) ?? null;
  return { issue, repaired: issues.length > 0 && root ? root : null };
}

export const formatJson = (text: string) => treeToText(parseJson(text).root!);

/** The text editor, with the line that is wrong marked and the way to it below. */
export function JsonText({
  id,
  text,
  issue,
  repaired,
  onChange,
  placeholder,
  rows,
  minHeight,
  disabled,
}: {
  id: string;
  text: string;
  issue: JsonIssue | null;
  repaired: JsonNode | null;
  onChange: (text: string) => void;
  placeholder: string;
  rows?: number;
  minHeight?: string;
  disabled?: boolean;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const place = issue && text.trim() !== '' ? lineAndColumn(text, issue.at) : null;

  function goToText() {
    const ta = input.current;
    if (!ta || !issue || !place) return;
    ta.focus();
    ta.setSelectionRange(issue.at, Math.min(issue.at + 1, ta.value.length));
    // Selecting does not scroll in every browser: put the line a third of the way down.
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight);
    ta.scrollTop = (place.line - 1) * lineHeight - ta.clientHeight / 3;
  }

  return (
    <>
      <JsonEditor id={id} value={text} onChange={onChange} placeholder={placeholder} rows={rows} minHeight={minHeight} disabled={disabled} errorLine={place?.line ?? null} inputRef={input} />
      {issue && place ? (
        <div className="json-problem">
          <span role="status">
            Line {place.line}, column {place.column}: {issue.message}
          </span>
          <button type="button" className="btn btn-sm" onClick={goToText}>
            Show me
          </button>
          {repaired ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => onChange(treeToText(repaired))} disabled={disabled}>
              Fix it for me
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function JsonField({ id, doc, disabled }: { id: string; doc: JsonDoc; disabled?: boolean }) {
  const [jump, setJump] = useState(0);
  const { mode, issue } = doc;

  // Switching to a mode where something is already wrong should not need a second click to find it.
  useEffect(() => setJump(0), [mode]);

  const others = doc.problems.length - 1;
  const where = doc.problems[0]?.where;

  return (
    <>
      <div className="row row-wrap">
        <span className="label">Value</span>
        <div className="spacer" />
        {mode === 'text' ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => doc.setText(formatJson(doc.text))}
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
        <JsonText
          id={id}
          text={doc.text}
          issue={issue}
          repaired={doc.repaired}
          onChange={doc.setText}
          placeholder={'{\n  "sword": 120,\n  "shield": 80\n}'}
          disabled={disabled}
        />
      )}

      {issue && mode === 'visual' ? (
        <div className="json-problem">
          <span role="status">
            {where ? `${where}: ` : ''}
            {issue.message}
            {others > 0 ? ` (and ${others} more)` : ''}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => setJump((n) => n + 1)}>
            Show me
          </button>
        </div>
      ) : null}
    </>
  );
}
