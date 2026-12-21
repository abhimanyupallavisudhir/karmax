import { describe, expect, it } from 'vitest';
import { markdownCodeRanges } from '../src/wiki/wiki.js';

// markdownCodeRanges looked through every code range for every character of a
// text (and again for every backtick), so a long prompt with many indented
// lines held the worker's event loop ~2.4 s each turn on tavya.io (2026-12-20,
// #1666, 27 times in 3.5 h). It is linear now, with the very same ranges: the
// version before is kept below as the reference.

/** The implementation before #1666, verbatim. */
function referenceRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const fenced: Array<[number, number]> = [];
  const indented: Array<[number, number]> = [];
  let open: { char: '`' | '~'; length: number; start: number } | undefined;
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const end = newline < 0 ? text.length : newline + 1;
    const line = text.slice(offset, newline < 0 ? text.length : newline).replace(/\r$/, '');
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})[\t ]*$/.exec(line);
      if (close && close[1]![0] === open.char && close[1]!.length >= open.length) {
        fenced.push([open.start, end]);
        open = undefined;
      }
    } else {
      const begin = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (begin && (begin[1]![0] !== '`' || !begin[2]!.includes('`'))) {
        open = { char: begin[1]![0] as '`' | '~', length: begin[1]!.length, start: offset };
      } else if (/^(?: {4}|\t)/.test(line)) indented.push([offset, end]);
    }
    offset = end;
  }
  if (open) fenced.push([open.start, text.length]);
  ranges.push(...fenced, ...indented);

  const blockAt = (at: number) => ranges.find(([start, end]) => at >= start && at < end);
  for (let i = 0; i < text.length;) {
    const block = blockAt(i);
    if (block) {
      const range = block;
      i = range[1];
      continue;
    }
    if (text[i] !== '`') { i++; continue; }
    let length = 1;
    while (text[i + length] === '`') length++;
    const boundary = ranges.filter(([start]) => start > i).reduce((min, [start]) => Math.min(min, start), text.length);
    let close = i + length;
    while (close < boundary) {
      close = text.indexOf('`'.repeat(length), close);
      if (close < 0 || close >= boundary) { close = -1; break; }
      const exact = text[close - 1] !== '`' && text[close + length] !== '`';
      if (exact) break;
      close += length;
    }
    if (close >= 0 && close < text.length) {
      ranges.push([i, close + length]);
      i = close + length;
    } else {
      i += length;
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** A deterministic pseudo-random generator (mulberry32). */
function random(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ['`', '``', '```', '````', '~~~', 'a', ' x ', '\n', '\n    code', '\n\t', '\n```\n', '\n~~~~\n', '\r\n', '[[proj:a/b]]', '\\`', ' ', 'word'];

describe('markdownCodeRanges', () => {
  it('finds the same ranges as before on thousands of random Markdown texts', () => {
    const next = random(1666);
    for (let n = 0; n < 5_000; n++) {
      const parts: string[] = [];
      const count = Math.floor(next() * 60);
      for (let k = 0; k < count; k++) parts.push(PIECES[Math.floor(next() * PIECES.length)]!);
      const text = parts.join('');
      expect(markdownCodeRanges(text), JSON.stringify(text)).toEqual(referenceRanges(text));
    }
  });

  it('takes linear time on a long text full of indented lines and stray backticks', () => {
    const lines: string[] = [];
    for (let k = 0; k < 40_000; k++) lines.push(k % 3 === 0 ? `    indented ${k}` : k % 7 === 0 ? 'a stray ` here' : `text with \`code ${k}\` and [[proj:p${k}]]`);
    const text = lines.join('\n');
    const started = performance.now();
    const ranges = markdownCodeRanges(text);
    const ms = performance.now() - started;
    expect(ranges.length).toBeGreaterThan(30_000);
    // The version before took seconds here.
    expect(ms).toBeLessThan(500);
  });
});
