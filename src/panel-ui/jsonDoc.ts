/**
 * The JSON behind the config editor: a tree the visual mode edits, a parser that explains what is
 * wrong in words, and the way back to text.
 *
 * Why not JSON.parse: it stops at the first mistake with a message that differs per browser, it
 * cannot offer a repair, and it silently keeps only the last of two equal names — in a config,
 * that is a reward or a price disappearing without a word.
 *
 * Numbers are kept as the text that was typed, so "1." half-way through typing is a state the tree
 * can hold, and names live in a list rather than an object, so two rows may collide while one of
 * them is being renamed without either losing its value.
 */

export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

interface Base {
  id: number;
  /** Offset in the text it was read from; -1 for something made in the visual mode. */
  at: number;
}
/** `name` is unused ('') inside an array. */
export interface JsonField {
  name: string;
  nameAt: number;
  node: JsonNode;
}
export interface JsonBranch extends Base {
  kind: 'object' | 'array';
  fields: JsonField[];
}
export type JsonLeaf = Base &
  ({ kind: 'string'; text: string } | { kind: 'number'; raw: string } | { kind: 'boolean'; on: boolean } | { kind: 'null' });
export type JsonNode = JsonBranch | JsonLeaf;

export const isBranch = (n: JsonNode): n is JsonBranch => n.kind === 'object' || n.kind === 'array';

export interface JsonIssue {
  message: string;
  at: number;
}

export interface JsonParse {
  /** null when the text is too broken to understand. */
  root: JsonNode | null;
  /** Everything a strict JSON reader would refuse, in order. Empty = valid syntax. */
  issues: JsonIssue[];
}

let lastId = 0;
const newId = () => ++lastId;

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const WORDS: Record<string, 'true' | 'false' | 'null'> = {
  true: 'true', True: 'true', TRUE: 'true',
  false: 'false', False: 'false', FALSE: 'false',
  null: 'null', nil: 'null', None: 'null', undefined: 'null',
};
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
/** Far past the 32 levels the API accepts; it only keeps the recursion below from overflowing. */
const MAX_DEPTH = 200;

class Unreadable extends Error {}

/** Reads JSON, and also near-JSON (comments, single quotes, stray commas…), noting every liberty taken. */
export function parseJson(text: string): JsonParse {
  const issues: JsonIssue[] = [];
  let i = 0;

  const note = (message: string, at = i) => void issues.push({ message, at });
  function fail(message: string, at = i): never {
    note(message, at);
    throw new Unreadable();
  }

  function space() {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\n' || c === '\t' || c === '\r') i++;
      else if (c !== undefined && /[\s\u200b\ufeff]/.test(c)) {
        note('There is an invisible character here, probably from a copy and paste.');
        i++;
      } else if (text.startsWith('//', i) || text.startsWith('--', i)) {
        note('JSON has no comments.');
        const end = text.indexOf('\n', i);
        i = end < 0 ? text.length : end;
      } else if (text.startsWith('/*', i)) {
        note('JSON has no comments.');
        const end = text.indexOf('*/', i + 2);
        i = end < 0 ? text.length : end + 2;
      } else return;
    }
  }

  function quoted(): string {
    const start = i;
    const open = text[i]!;
    const closes = open === '"' ? '"' : open === "'" ? "'" : '“”"';
    if (open !== '"') note('Use straight double quotes: "like this".');
    i++;
    let out = '';
    for (;;) {
      const c = text[i];
      if (c === undefined || c === '\n') fail('This text is missing its closing quote.', start);
      if (closes.includes(c)) {
        i++;
        return out;
      }
      if (c === '\\') {
        const next = text[i + 1] ?? '';
        if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
          i += 6;
        } else if (Object.hasOwn(ESCAPES, next)) {
          out += ESCAPES[next];
          i += 2;
        } else {
          note('To write a backslash, type it twice: \\\\');
          out += '\\';
          i++;
        }
        continue;
      }
      if (c < ' ') note('There is a tab or control character inside this text. Write a tab as \\t');
      out += c;
      i++;
    }
  }

  function word(): string {
    const m = /^[\p{L}_$][\p{L}\p{N}_$-]*/u.exec(text.slice(i, i + 200));
    return m ? m[0] : '';
  }

  function branch(kind: 'object' | 'array', depth: number): JsonBranch {
    const start = i;
    const [open, close, wrong] = kind === 'object' ? ['{', '}', ']'] : ['[', ']', '}'];
    if (depth > MAX_DEPTH) fail('This is nested too deep.');
    const node: JsonBranch = { id: newId(), at: start, kind, fields: [] };
    i++;
    let comma = -1; // a comma still waiting for what comes after it
    for (;;) {
      space();
      const c = text[i];
      if (c === close || c === undefined) {
        if (comma >= 0) note(`Remove this comma: nothing comes after it.`, comma);
        if (c === undefined) note(`This ${open} is never closed. Add a ${close} at the end.`, start);
        else i++;
        return node;
      }
      if (c === ',') {
        note('There is an extra comma here.');
        i++;
        continue;
      }
      if (c === wrong) fail(`Expected ${close} here, not ${wrong}.`);

      let name = '';
      const nameAt = i;
      if (kind === 'object') {
        if (/["'“”]/.test(c)) name = quoted();
        else {
          name = word() || (/^\d+/.exec(text.slice(i, i + 40))?.[0] ?? '');
          if (!name) fail(c === '{' || c === '[' ? 'This needs a name before it, like "name": …' : 'Expected a name in double quotes here.');
          i += name.length;
          note(`Put the name in double quotes: "${name}"`, nameAt);
        }
        space();
        if (text[i] === '=') note('Use : between the name and the value, not =');
        else if (text[i] !== ':') {
          if (/^\d+$/.test(name) && text[nameAt] !== '"') {
            issues.pop();
            fail('Decimals use a point, not a comma: 1.5', nameAt);
          }
          fail(`Missing : after "${name}".`, nameAt);
        }
        i++;
        space();
        if (text[i] === undefined || /[,}\]]/.test(text[i]!)) fail(`"${name}" has no value.`, nameAt);
      }
      node.fields.push({ name, nameAt, node: value(depth + 1) });
      comma = -1;

      const end = i;
      space();
      const after = text[i];
      if (after === ',' || after === ';') {
        if (after === ';') note('Separate with a comma, not a semicolon.');
        comma = i++;
      } else if (after !== undefined && after !== close && after !== wrong) {
        note('Missing a comma here.', end);
      }
    }
  }

  function value(depth: number): JsonNode {
    const at = i;
    const c = text[i];
    if (c === '{') return branch('object', depth);
    if (c === '[') return branch('array', depth);
    if (c !== undefined && /["'“”]/.test(c)) return { id: newId(), at, kind: 'string', text: quoted() };
    const digits = /^[-+.\d][\w.+-]*/.exec(text.slice(i, i + 400))?.[0];
    if (digits) {
      let raw = digits;
      if (!NUMBER.test(raw)) {
        raw = raw.replace(/^\+/, '').replace(/^(-?)0+(?=\d)/, '$1').replace(/^(-?)\./, '$10.').replace(/\.$/, '');
        if (!NUMBER.test(raw)) fail(`"${digits}" is not a number. If it is text, put it in double quotes.`);
        note(`Write this number as ${raw}`);
      }
      i += digits.length;
      return { id: newId(), at, kind: 'number', raw };
    }
    const w = word();
    if (w && Object.hasOwn(WORDS, w)) {
      const is = WORDS[w]!;
      if (w !== is) note(`Write ${is}, not ${w}`);
      i += w.length;
      return is === 'null' ? { id: newId(), at, kind: 'null' } : { id: newId(), at, kind: 'boolean', on: is === 'true' };
    }
    if (w) fail(`Put this text in double quotes: "${w}"`);
    fail('Expected a value here.');
  }

  try {
    space();
    if (i >= text.length) fail('Enter a JSON object or array.', 0);
    const root = value(0);
    space();
    if (text[i] === ',' || text[i] === ';') {
      note('There is an extra comma here.');
      i++;
      space();
    }
    if (i < text.length) fail('The JSON already ended before this. Remove it, or check for a bracket closed too early.');
    return { root, issues };
  } catch (err) {
    if (err instanceof Unreadable) return { root: null, issues };
    throw err;
  }
}

/** Same layout as JSON.stringify(value, null, 2). Never throws: a half-typed number is written as typed. */
export function treeToText(node: JsonNode, indent = ''): string {
  switch (node.kind) {
    case 'string':
      return JSON.stringify(node.text);
    case 'number':
      return node.raw;
    case 'boolean':
      return String(node.on);
    case 'null':
      return 'null';
    default: {
      const [open, close] = node.kind === 'object' ? '{}' : '[]';
      if (node.fields.length === 0) return `${open}${close}`;
      const inner = `${indent}  `;
      const rows = node.fields.map(
        (f) => inner + (node.kind === 'object' ? `${JSON.stringify(f.name)}: ` : '') + treeToText(f.node, inner),
      );
      return `${open}\n${rows.join(',\n')}\n${indent}${close}`;
    }
  }
}

export interface TreeProblem extends JsonIssue {
  id: number;
  /** Which half of the row is wrong. */
  on: 'name' | 'value';
  /** Containers to open to see it, outermost first. */
  path: number[];
  /** The same place in words: `swords › [2] › price`. */
  where: string;
}

/** What is wrong with the values themselves, once the syntax is fine. */
export function checkTree(root: JsonNode): TreeProblem[] {
  const out: TreeProblem[] = [];
  if (!isBranch(root)) {
    out.push({ id: root.id, on: 'value', at: root.at, path: [], where: '', message: 'JSON must be an object {…} or an array […].' });
    return out;
  }
  const walk = (parent: JsonBranch, path: number[], trail: string[]) => {
    const seen = new Set<string>();
    parent.fields.forEach((f, index) => {
      const { node } = f;
      const here = [...trail, parent.kind === 'array' ? `[${index + 1}]` : f.name || '(no name)'];
      const add = (on: 'name' | 'value', at: number, message: string) =>
        out.push({ id: node.id, on, at, path, where: here.join(' › '), message });
      if (parent.kind === 'object') {
        if (f.name === '') add('name', f.nameAt, 'Give this a name.');
        else if (seen.has(f.name)) add('name', f.nameAt, `"${f.name}" appears twice here. Only one would be kept.`);
        seen.add(f.name);
      }
      if (node.kind === 'number') {
        const n = Number(node.raw);
        if (node.raw.trim() === '') add('value', node.at, 'Enter a number.');
        else if (!NUMBER.test(node.raw)) add('value', node.at, /^-?\d+,\d+$/.test(node.raw) ? 'Decimals use a point: 1.5' : 'This is not a number.');
        else if (!Number.isFinite(n) || (/^-?\d+$/.test(node.raw) && !Number.isSafeInteger(n) && String(n) !== node.raw)) {
          add('value', node.at, 'This number is too big and would be rounded. Make it text to keep every digit.');
        }
      } else if (isBranch(node)) walk(node, [...path, node.id], here);
    });
  };
  walk(root, [], []);
  return out;
}

/** 1-based, the way editors count. */
export function lineAndColumn(text: string, at: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, at));
  return { line: before.split('\n').length, column: before.length - before.lastIndexOf('\n') };
}

// ---- edits: each returns a new tree and shares every branch it did not touch ----

/** Rebuilds the branch `id` wherever it is. */
export function editBranch(root: JsonNode, id: number, edit: (b: JsonBranch) => JsonNode): JsonNode {
  if (!isBranch(root)) return root;
  if (root.id === id) return edit(root);
  let changed = false;
  const fields = root.fields.map((f) => {
    if (!isBranch(f.node)) return f;
    const node = editBranch(f.node, id, edit);
    if (node === f.node) return f;
    changed = true;
    return { ...f, node };
  });
  return changed ? { ...root, fields } : root;
}

export function emptyNode(kind: JsonKind): JsonNode {
  const base = { id: newId(), at: -1 };
  switch (kind) {
    case 'object':
    case 'array':
      return { ...base, kind, fields: [] };
    case 'string':
      return { ...base, kind, text: '' };
    case 'number':
      return { ...base, kind, raw: '' };
    case 'boolean':
      return { ...base, kind, on: true };
    case 'null':
      return { ...base, kind };
  }
}

/** A copy with ids of its own. */
export function cloneNode(node: JsonNode): JsonNode {
  if (!isBranch(node)) return { ...node, id: newId(), at: -1 };
  return { ...node, id: newId(), at: -1, fields: node.fields.map((f) => ({ ...f, nameAt: -1, node: cloneNode(f.node) })) };
}

/**
 * What "Add" puts next to `sibling`: the same fields, not filled in. Numbers come out blank, which
 * is a problem until typed, because a 0 nobody chose is a free item or a code that expired in 1970.
 */
export function blankLike(sibling: JsonNode | undefined): JsonNode {
  if (!sibling) return emptyNode('string');
  if (sibling.kind !== 'object') return emptyNode(sibling.kind);
  return {
    id: newId(),
    at: -1,
    kind: 'object',
    fields: sibling.fields.map((f) => ({ name: f.name, nameAt: -1, node: blankLike(f.node) })),
  };
}

/** Changes a value's type, keeping whatever of it still makes sense. */
export function convertNode(node: JsonNode, kind: JsonKind): JsonNode {
  if (node.kind === kind) return node;
  const next = { ...emptyNode(kind), id: node.id } as JsonNode;
  if (isBranch(node)) {
    if (isBranch(next)) next.fields = node.fields.map((f, i) => ({ ...f, name: kind === 'array' ? '' : f.name || String(i + 1) }));
    return next;
  }
  const text = node.kind === 'string' ? node.text : node.kind === 'number' ? node.raw : node.kind === 'boolean' ? String(node.on) : '';
  if (next.kind === 'string') next.text = text;
  else if (next.kind === 'number') next.raw = NUMBER.test(text.trim()) ? text.trim() : '';
  else if (next.kind === 'boolean') next.on = text !== 'false';
  return next;
}

/** `sword` → `sword-2`, `tier9` → `tier10`, or the next one free. */
export function freeName(branch: JsonBranch, name: string): string {
  const taken = new Set(branch.fields.map((f) => f.name));
  if (!name || !taken.has(name)) return name;
  const [, stem, digits] = /^(.*?)(\d{1,9})?$/s.exec(name)!;
  for (let n = digits ? Number(digits) + 1 : 2; ; n++) {
    const candidate = digits ? `${stem}${n}` : `${stem}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Ids to show for a search: every match, and the containers leading to it (those also in `open`). */
export function searchTree(root: JsonNode, query: string): { shown: Set<number>; open: Set<number>; hits: number } {
  const needle = query.trim().toLowerCase();
  const shown = new Set<number>();
  const open = new Set<number>();
  let hits = 0;
  const reveal = (n: JsonNode) => {
    shown.add(n.id);
    if (isBranch(n)) n.fields.forEach((f) => reveal(f.node));
  };
  const visit = (n: JsonNode): boolean => {
    if (!isBranch(n)) return false;
    let any = false;
    for (const f of n.fields) {
      const inside = visit(f.node);
      const own =
        f.name.toLowerCase().includes(needle) ||
        (f.node.kind === 'string' && f.node.text.toLowerCase().includes(needle)) ||
        (f.node.kind === 'number' && f.node.raw === needle);
      if (own) {
        hits++;
        // A match shows everything in it: whoever looks for "sword" wants its fields too.
        reveal(f.node);
      }
      if (inside) open.add(f.node.id);
      if (own || inside) {
        shown.add(f.node.id);
        any = true;
      }
    }
    return any;
  };
  visit(root);
  return { shown, open, hits };
}
