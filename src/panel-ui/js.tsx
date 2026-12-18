/**
 * JavaScript highlighting for the Scripts tab's editor. Same approach as luau.tsx and json.tsx:
 * one regex, lossless tokens (they join back into the input exactly), no editor library.
 */
export interface JsToken {
  text: string;
  cls: 'tok-c' | 'tok-s' | 'tok-n' | 'tok-k' | 'tok-b' | null;
}

const JS_RE = new RegExp(
  [
    String.raw`(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))`, // 1 comment (block comment open while typing)
    String.raw`("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|` + '`(?:\\\\.|[^`\\\\])*`?)', // 2 string / template
    String.raw`(\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)`, // 3 number
    String.raw`\b(const|let|var|function|return|if|else|for|while|do|break|continue|throw|try|catch|finally|new|typeof|instanceof|in|of|async|await|true|false|null|undefined|this|class|switch|case|default)\b`, // 4 keyword
    String.raw`\b(route|fail|kv|api|http|console|JSON|Math|Date|Object|Array|String|Number|Promise)\b`, // 5 script globals
  ].join('|'),
  'g',
);
const CLASSES: JsToken['cls'][] = ['tok-c', 'tok-s', 'tok-n', 'tok-k', 'tok-b'];

export function tokenizeJs(code: string): JsToken[] {
  const out: JsToken[] = [];
  let last = 0;
  for (const m of code.matchAll(JS_RE)) {
    const at = m.index;
    if (m[0].length === 0) continue;
    if (at > last) out.push({ text: code.slice(last, at), cls: null });
    const group = m.findIndex((g, i) => i > 0 && g !== undefined) - 1;
    out.push({ text: m[0], cls: CLASSES[group] ?? null });
    last = at + m[0].length;
  }
  if (last < code.length) out.push({ text: code.slice(last), cls: null });
  return out;
}
