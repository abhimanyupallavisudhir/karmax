#!/usr/bin/env node
// One session of a file-session ACP harness (Kimi Code, Antigravity), as one
// JSON document the host keeps (acp-harnesses.ts `sessionFiles`). Runs in a
// cloud sandbox with no dependencies, and in tavya's own tests.
//
//   export <home> <session> <spec.json> <out>   exit 3: the home holds none of it
//   import <home> <session> <spec.json> <file>  never replaces a session the home holds
//
// <spec.json> is `{ paths, pattern }`: the session's paths relative to <home>
// (files or directories, at most one `*` segment each) and the pattern every
// file of it matches, which an import also checks: a document is data from
// another sandbox, never a list of places to write.
import fs from 'node:fs';
import path from 'node:path';

const FORMAT = 'karmax-acp-session-files/1';
const [command, home, session, specJson, file] = process.argv.slice(2);
if (!command || !home || !session || !specJson || !file) {
  process.stderr.write('usage: acp-session-files.mjs export|import <home> <session> <spec.json> <file>\n');
  process.exit(2);
}
const spec = JSON.parse(specJson);
const pattern = new RegExp(spec.pattern);

/** A spec path with its `*` segment expanded, relative to the home. */
function expand(relative) {
  const parts = relative.split('/');
  const star = parts.indexOf('*');
  if (star < 0) return [relative];
  let names = [];
  try { names = fs.readdirSync(path.join(home, ...parts.slice(0, star))); } catch { return []; }
  return names.filter((name) => !name.startsWith('.')).map((name) => [...parts.slice(0, star), name, ...parts.slice(star + 1)].join('/'));
}

/** Every regular file at or under a home-relative path (links are not followed). */
function walk(relative, out) {
  let stat;
  try { stat = fs.lstatSync(path.join(home, relative)); } catch { return; }
  if (stat.isFile()) { out.push(relative); return; }
  if (!stat.isDirectory()) return;
  for (const name of fs.readdirSync(path.join(home, relative))) walk(`${relative}/${name}`, out);
}

const present = () => spec.paths.flatMap(expand).filter((relative) => {
  try { fs.lstatSync(path.join(home, relative)); return true; } catch { return false; }
});

if (command === 'export') {
  const files = [];
  for (const relative of spec.paths.flatMap(expand)) walk(relative, files);
  const kept = files.filter((relative) => pattern.test(relative));
  if (!kept.length) process.exit(3);
  const document = { format: FORMAT, session, files: Object.fromEntries(kept.sort()
    .map((relative) => [relative, fs.readFileSync(path.join(home, relative)).toString('base64')])) };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(document), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
} else if (command === 'import') {
  // A sandbox that still holds the session (newer than the host's copy, after
  // an interrupted turn) keeps it.
  if (present().length) process.exit(0);
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (document.format !== FORMAT || document.session !== session) throw new Error('not an export of this session');
  for (const [relative, data] of Object.entries(document.files ?? {})) {
    if (typeof data !== 'string' || !pattern.test(relative) || relative.split('/').includes('..') || path.isAbsolute(relative))
      throw new Error(`not a file of this session: ${relative}`);
  }
  for (const [relative, data] of Object.entries(document.files)) {
    const target = path.join(home, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, Buffer.from(data, 'base64'), { mode: 0o600 });
  }
} else {
  process.stderr.write(`unknown command ${command}\n`);
  process.exit(2);
}
