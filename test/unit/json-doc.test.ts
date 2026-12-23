import { describe, it, expect } from 'vitest';
import {
  blankLike,
  checkTree,
  cloneNode,
  convertNode,
  editBranch,
  freeName,
  isBranch,
  lineAndColumn,
  parseJson,
  searchTree,
  treeToText,
  type JsonBranch,
} from '../../src/panel-ui/jsonDoc';

const tree = (text: string) => parseJson(text).root as JsonBranch;
const strict = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

const VALID = [
  '{}', '[]', ' [ ] ', '{"a":{"b":[1,-2.5e3,true,false,null,"x"]},"":0}', '["\\u00e9\\n\\"\\\\/\\/"]',
  '{"__proto__":1,"constructor":{}}', '"text"', '12', 'null', '[0,-0,1E+2]', '{"ação":"é"}', '[[[[]]]]',
];

describe('parseJson agrees with JSON.parse', () => {
  it('reads valid JSON to the same value, laid out like JSON.stringify', () => {
    for (const text of VALID) {
      const { root, issues } = parseJson(text);
      expect(issues, text).toEqual([]);
      expect(JSON.parse(treeToText(root!)), text).toEqual(JSON.parse(text));
    }
    const v = { a: [1, { b: 'x\ny' }], c: {}, d: [], e: null };
    expect(treeToText(tree(JSON.stringify(v)))).toBe(JSON.stringify(v, null, 2));
  });

  // The editor lets a value be saved on this parser's word alone, so it must never be more lenient.
  it('flags exactly the texts JSON.parse refuses, over random damage, and its repairs are valid', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const bits = ['{', '}', '[', ']', ',', ':', '"', "'", '\\', '0', '1', '.', '-', 'e', ' ', '\n', '\t', 'true', 'x', '//', '\u00a0', ';', '='];
    for (let k = 0; k < 40_000; k++) {
      let text = VALID[rnd(VALID.length)]!;
      for (let e = rnd(3); e >= 0; e--) {
        const at = rnd(text.length + 1);
        text = text.slice(0, at) + (rnd(3) ? bits[rnd(bits.length)]! : '') + text.slice(at + rnd(3));
      }
      const { root, issues } = parseJson(text);
      expect(issues.length === 0, JSON.stringify(text)).toBe(strict(text));
      if (root) expect(strict(treeToText(root)), JSON.stringify(text)).toBe(true);
      else expect(issues.length).toBeGreaterThan(0);
    }
  });
});

describe('repairs', () => {
  const fixed = (text: string) => {
    const { root, issues } = parseJson(text);
    expect(issues.length, text).toBeGreaterThan(0);
    return root && JSON.parse(treeToText(root));
  };

  it('understands the usual mistakes', () => {
    expect(fixed('{"a": 1,}')).toEqual({ a: 1 });
    expect(fixed('{"a": 1 "b": 2}')).toEqual({ a: 1, b: 2 });
    expect(fixed("{'a': 'x'}")).toEqual({ a: 'x' });
    expect(fixed('{“a”: “x”}')).toEqual({ a: 'x' });
    expect(fixed('{coins: 500, on: True}')).toEqual({ coins: 500, on: true });
    expect(fixed('{coins = 500; item = "x"}')).toEqual({ coins: 500, item: 'x' });
    expect(fixed('{"a": 1, // price\n "b": 2 /* x */}')).toEqual({ a: 1, b: 2 });
    expect(fixed('{"a": {"b": 1')).toEqual({ a: { b: 1 } });
    expect(fixed('[.5, 007, +3, 1.]')).toEqual([0.5, 7, 3, 1]);
  });

  it('does not guess when the meaning is unclear', () => {
    for (const text of ['{"a": }', '{"a" 1}', '{"a": sword}', '{"a": "x}', '{"a": 1]', '{} {}', '{"a": 1,5}']) {
      expect(parseJson(text).root, text).toBeNull();
    }
    expect(parseJson('{"price": 1,5}').issues[0]!.message).toMatch(/point, not a comma/);
  });

  it('points at the line the mistake is on', () => {
    const text = '{\n  "a": 1\n  "b": 2\n}';
    expect(lineAndColumn(text, parseJson(text).issues[0]!.at)).toEqual({ line: 2, column: 9 });
  });
});

describe('checkTree', () => {
  it('finds what valid syntax still gets wrong', () => {
    expect(checkTree(tree('{"a":1,"b":{"x":1,"x":2}}'))).toMatchObject([{ on: 'name', where: 'b › x' }]);
    expect(checkTree(tree('[1e999, 12345678901234567891]')).map((p) => p.where)).toEqual(['[1]', '[2]']);
    expect(checkTree(tree('"text"'))[0]!.message).toMatch(/object/);
    // Same name in different objects, and a number JSON itself printed, are fine.
    expect(checkTree(tree('{"a":{"x":1},"b":{"x":1},"n":[9007199254740991, 1798761600, 100000000000000000000]}'))).toEqual([]);
  });
});

describe('edits', () => {
  it('a new sibling has the same fields, with numbers left to fill in', () => {
    const next = blankLike(tree('{"coins":500,"item":"x","tags":["a"],"extra":{"n":1}}'));
    expect(treeToText(next).replace(/\s+/g, '')).toBe('{"coins":,"item":"","tags":[],"extra":{"n":}}');
    expect(checkTree(next).map((p) => p.where)).toEqual(['coins', 'extra › n']);
  });

  it('changes only the branch asked for', () => {
    const root = tree('{"a":{"x":1},"b":{"y":2}}');
    const [a, b] = root.fields;
    const next = editBranch(root, b!.node.id, (n) => ({ ...n, fields: [] })) as JsonBranch;
    expect(JSON.parse(treeToText(next))).toEqual({ a: { x: 1 }, b: {} });
    expect(next.fields[0]).toBe(a);
  });

  it('a type change keeps what still makes sense', () => {
    const [n, s, o] = tree('["12", 7, {"a":1}]').fields.map((f) => f.node);
    expect(convertNode(n!, 'number')).toMatchObject({ raw: '12' });
    expect(convertNode(s!, 'string')).toMatchObject({ text: '7' });
    const list = convertNode(o!, 'array');
    expect(treeToText(list).replace(/\s/g, '')).toBe('[1]');
    expect(treeToText(convertNode(list, 'object')).replace(/\s/g, '')).toBe('{"1":1}');
  });

  it('copies get new ids and a free name', () => {
    const root = tree('{"sword":{"p":1},"sword-2":1,"tier9":1,"10":1}');
    expect(cloneNode(root).id).not.toBe(root.id);
    expect(freeName(root, 'sword')).toBe('sword-3');
    expect(freeName(root, 'tier9')).toBe('tier10');
    expect(freeName(root, 'sword-2')).toBe('sword-3');
    expect(freeName(root, 'new')).toBe('new');
  });

  it('search shows a match with its contents and the way to it', () => {
    const root = tree('{"swords":{"fire":{"price":1},"ice":{"price":2}},"pets":{"cat":{"price":3}}}');
    const swords = root.fields[0]!.node as JsonBranch;
    const fire = swords.fields[0]!.node as JsonBranch;
    const r = searchTree(root, 'FIRE');
    expect(r.hits).toBe(1);
    expect([...r.shown].sort()).toEqual([swords.id, fire.id, fire.fields[0]!.node.id].sort());
    expect([...r.open]).toEqual([swords.id]);
    expect(isBranch(root)).toBe(true);
  });
});
