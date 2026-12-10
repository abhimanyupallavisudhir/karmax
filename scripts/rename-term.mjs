#!/usr/bin/env node
// Rename a product word in the text people and agents read (task #1316:
// "Avatār" → "authorized agent"; task #1364: → "Authorizer"). It changes prose only — the word as spelled
// in the product — never code identifiers, routes, API values or kv keys, which
// keep their old spelling as compatibility aliases (wiki features/avatars).
//
//   node scripts/rename-term.mjs --from 'authorized agent' --to Authorizer [--dry] <file|dir>…
//
// The new word is written as given (a name like "Authorizer" stays capitalized);
// a lower-case one is written so mid-sentence and capitalized where a
// sentence or a label starts (after . ? ! or a line break, an opening quote or
// tag, a bullet, ✦, ·, |, a heading's #). "a"/"an" before it follow its first
// sound. Review the diff afterwards: the rules are heuristics, and a sentence
// may read better rephrased. The next rename is the same command with --from
// set to this one's --to.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const dry = args.includes('--dry') ? (args.splice(args.indexOf('--dry'), 1), true) : false;
const from = opt('from'), fromPlural = opt('from-plural') ?? `${from}s`;
const to = opt('to'), toPlural = opt('to-plural') ?? `${to}s`;
if (!from || !to || !args.length) {
  console.error('usage: rename-term.mjs --from <word> [--from-plural <words>] --to <word> [--to-plural <words>] [--dry] <paths…>');
  process.exit(2);
}

const TEXT = new Set(['.ts', '.mts', '.js', '.mjs', '.cjs', '.md', '.html', '.css', '.json', '.txt', '.yml', '.yaml', '.sh', '.py', '.swift', '.kt', '.xml', '']);
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// First letter either case; the rest as written ("Avatār", "authorized agent").
const loose = (w) => `[${w[0].toUpperCase()}${w[0].toLowerCase()}]${esc(w.slice(1)).replace(/ /g, '[ \\t]+')}`;
const WORD = new RegExp(`(?<![\\p{L}\\p{N}_-])(${loose(fromPlural)}|${loose(from)})(?![\\p{L}\\p{N}_-])`, 'gu');
const upper = (s) => s[0].toUpperCase() + s.slice(1);

/** Whether the word at `at` starts a sentence or a label. */
function startsSentence(text, at) {
  let i = at - 1;
  for (;;) {
    while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i--;
    if (i < 0) return true;
    if (text[i] === '\n') {
      // A wrapped comment or paragraph continues the sentence above, unless that
      // line ended one; a blank line, a bullet or a heading starts afresh.
      const lineStart = text.lastIndexOf('\n', i - 1) + 1;
      const prev = text.slice(lineStart, i);
      if (!prev.trim() || /^\s*(\/\/+|\*|#+)?\s*$/.test(prev)) return true;
      i--;
      continue;
    }
    // A comment marker, bullet or heading at the start of this line: look past it.
    const lineStart = text.lastIndexOf('\n', i) + 1;
    const before = text.slice(lineStart, i + 1);
    if (/^\s*(\/\/+|\/\*+|\*|#+|[-*+]|\d+\.)$/.test(before)) {
      if (/^\s*(#+|[-*+]|\d+\.)$/.test(before) && !/^\s*\*$/.test(before)) return true;
      i = lineStart - 1;
      if (i < 0) return true;
      continue;
    }
    const c = text[i];
    if ('.?!'.includes(c)) return true;
    if (c === 'n' && text[i - 1] === '\\') return true; // "…\nWord" in a string
    if ('\'"`‘“>✦•·|'.includes(c)) return true;
    return false;
  }
}

function rewrite(text) {
  let changed = 0;
  let out = text.replace(WORD, (match, _w, at) => {
    const plural = new RegExp(`^${loose(fromPlural)}$`, 'u').test(match);
    let word = plural ? toPlural : to;
    if (startsSentence(text, at)) word = upper(word);
    changed++;
    return word;
  });
  // a/an before the new word follows its first sound.
  const vowel = /^[aeiou]/i.test(to);
  const article = new RegExp(`(?<![\\p{L}])(a|an|A|An)([ \\t]+)(${loose(to)}|${loose(toPlural)})(?![\\p{L}])`, 'gu');
  out = out.replace(article, (m, a, space, w) => {
    const want = vowel ? (a[0] === 'A' ? 'An' : 'an') : (a[0] === 'A' ? 'A' : 'a');
    return `${want}${space}${w}`;
  });
  return { out, changed };
}

let files = 0, total = 0;
function visit(path) {
  const st = statSync(path);
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) if (!SKIP.has(name)) visit(join(path, name));
    return;
  }
  if (!TEXT.has(extname(path))) return;
  const text = readFileSync(path, 'utf8');
  const { out, changed } = rewrite(text);
  if (!changed) return;
  files++; total += changed;
  console.log(`${String(changed).padStart(4)}  ${path}`);
  if (!dry) writeFileSync(path, out);
}
for (const path of args) visit(path);
console.log(`${total} in ${files} files${dry ? ' (dry run)' : ''}`);
