import { describe, expect, it } from 'vitest';
import { JsonScanner, type JsonPath } from '../src/util/json-scan.js';

// The streaming JSON checker that session exports are verified with
// (src/util/json-scan.ts): it must accept exactly what JSON.parse accepts,
// however the bytes are split, and report the values near the root.

function scan(text: string | Buffer, splits: number[] = []): boolean {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const scanner = new JsonScanner();
  try {
    let at = 0;
    for (const split of [...splits, bytes.length]) { scanner.write(bytes.subarray(at, split)); at = split; }
    scanner.end();
    return true;
  } catch { return false; }
}

const parses = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };

const VALID = [
  '{}', '[]', '0', '-0', '1.5e+10', '-12.25E-3', '"x"', 'true', 'false', 'null', ' \n\t{ "a" : [1, 2, {"b": null}] } \r\n',
  '"\\u00e9\\n\\"\\\\\\/\\b\\f\\r\\t"', '"é 中文 😀"', '{"a":{"a":{"a":[[[]]]}}}', '[1,"2",true,false,null,{},[]]', '{"":""}',
];
const INVALID = [
  '', ' ', '{', '}', '[', ']', '[1,]', '{"a":1,}', '{a:1}', "{'a':1}", '01', '1.', '.5', '+1', '1e', '--1', '0x10', 'tru', 'nul',
  'True', '"abc', '"\\x"', '"\\u12G4"', '"a\nb"', '"\t"', '{"a" 1}', '{"a":}', '[1 2]', '{} {}', '1 2', 'NaN', 'Infinity', '[,]',
  '{"a":1}x', '"\\u12"', '[1}', '{"a":1]',
];

describe('JsonScanner', () => {
  it('accepts exactly what JSON.parse accepts, split at every byte', () => {
    for (const text of [...VALID, ...INVALID]) {
      const expected = parses(text);
      expect([text, scan(text)]).toEqual([text, expected]);
      const length = Buffer.byteLength(text);
      for (let split = 0; split <= length; split++) expect([text, split, scan(text, [split])]).toEqual([text, split, expected]);
    }
  });

  it('agrees with JSON.parse on random documents and their mutations', () => {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const value = (depth: number): unknown => {
      const r = random();
      if (depth > 3 || r < 0.3) return [1, -2.5e3, 'a"b\\c\u0001é', true, false, null][Math.floor(random() * 6)];
      if (r < 0.65) return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(random() * 4) }, (_, i) => [`k${i} `, value(depth + 1)]));
    };
    for (let n = 0; n < 300; n++) {
      const text = JSON.stringify(value(0), null, n % 2 ? 1 : undefined);
      expect(scan(text, [Math.floor(random() * text.length)])).toBe(true);
      const at = Math.floor(random() * text.length);
      const mutated = text.slice(0, at) + '{}[],:"\\x1'[Math.floor(random() * 11)] + text.slice(at + 1);
      expect([mutated, scan(mutated, [Math.floor(random() * mutated.length)])]).toEqual([mutated, parses(mutated)]);
    }
  });

  it('reports values near the root and decodes only the strings asked for', () => {
    const seen: Array<[JsonPath, string, string | undefined]> = [];
    const scanner = new JsonScanner({
      maxDepth: 2,
      capture: (path) => path.at(-1) === 'id',
      value: (path, kind, text) => seen.push([path, kind, text]),
    });
    const doc = Buffer.from(JSON.stringify({ info: { id: 'ses_é', title: 'not decoded' }, messages: [{ id: 'm1', deep: { id: 'x' } }] }));
    for (const byte of doc) scanner.write(Buffer.from([byte]));
    scanner.end();
    expect(seen).toEqual([
      [[], 'object', undefined],
      [['info'], 'object', undefined],
      [['info', 'id'], 'string', 'ses_é'],
      [['info', 'title'], 'string', undefined],
      [['messages'], 'array', undefined],
      [['messages', 0], 'object', undefined],
    ]);
  });

  it('bounds what it keeps: a long string is not decoded, deep nesting is refused', () => {
    const seen: Array<string | undefined> = [];
    const scanner = new JsonScanner({ maxDepth: 1, capture: () => true, value: (_p, kind, text) => { if (kind === 'string') seen.push(text); } },
      { maxString: 8 });
    scanner.write(Buffer.from('["short", "longer than eight"]'));
    scanner.end();
    expect(seen).toEqual(['short', undefined]);
    expect(() => { const deep = new JsonScanner(undefined, { maxDepth: 10 }); deep.write(Buffer.from('['.repeat(11))); }).toThrow(/nested too deep/);
  });
});
