import crypto from 'node:crypto';
import path from 'node:path';
import type { World } from '../world/types.js';
import { CodexHistoryError, type CodexHistoryFile, validCodexSessionId } from './codex-history.js';

// Comparison and publication must happen in the destination filesystem under
// one lock, not across several host ↔ sandbox requests. Staging is undiscoverable.
// Histories grow without bound (past 512 MiB: tavya-error eb9924d765011385), so
// every file is streamed: compared, copied and digested a chunk at a time, never
// held whole. Two modes:
// - publish <staged> <session> <name>: add a staged copy of one rollout;
// - reconcile <session>: settle every copy of the session's whole lineage in
//   place, its bytes never leaving the sandbox. Every rollout of the lineage is
//   validated before anything is moved.
export const REMOTE_CODEX_PUBLISH = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [home, mode, ...rest] = process.argv.slice(1);
const CHUNK = 1 << 20;
const lockFile = path.join(home, '.karmax-history-publish.sqlite');
const publication = new (require('node:sqlite').DatabaseSync)(lockFile);
fs.chmodSync(lockFile, 384);
publication.exec('PRAGMA busy_timeout = 15000');
publication.exec('BEGIN IMMEDIATE');
const staging = path.join(home, '.karmax-history-staging');
const temporary = () => { fs.mkdirSync(staging, {recursive:true, mode:448}); return path.join(staging, crypto.randomUUID() + '.tmp'); };
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,160}$/.test(id);
function sizeOf(file) { return fs.statSync(file).size; }
// Whether the first bytes of long are exactly short.
function isPrefix(short, long) {
  const length = sizeOf(short);
  if (length > sizeOf(long)) return false;
  const a = fs.openSync(short, 'r'), b = fs.openSync(long, 'r');
  const x = Buffer.alloc(CHUNK), y = Buffer.alloc(CHUNK);
  try {
    for (let offset = 0; offset < length;) {
      const want = Math.min(CHUNK, length - offset);
      if (fs.readSync(a, x, 0, want, offset) !== want || fs.readSync(b, y, 0, want, offset) !== want) return false;
      if (!x.subarray(0, want).equals(y.subarray(0, want))) return false;
      offset += want;
    }
    return true;
  } finally { fs.closeSync(a); fs.closeSync(b); }
}
function digest(file) {
  const hash = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(CHUNK);
  try { for (let read; (read = fs.readSync(fd, buffer, 0, CHUNK, null)) > 0;) hash.update(buffer.subarray(0, read)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
// The physical history this rollout continues (session_meta.history_base), if any.
function historyBase(file) {
  const fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(CHUNK), parts = [];
  try {
    for (let offset = 0, read; (read = fs.readSync(fd, buffer, 0, CHUNK, offset)) > 0; offset += read) {
      const end = buffer.subarray(0, read).indexOf(10);
      parts.push(Buffer.from(buffer.subarray(0, end < 0 ? read : end)));
      if (end >= 0) break;
    }
  } finally { fs.closeSync(fd); }
  let record;
  try { record = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return undefined; }
  const base = record && record.type === 'session_meta' && record.payload ? record.payload.history_base : undefined;
  if (base == null) return undefined;
  if (!validId(base.thread_id)) throw Error('invalid history_base thread_id');
  return base.thread_id;
}
function copiesOf(session) {
  const copies = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, {withFileTypes:true})) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (e.isFile() && e.name.endsWith(session + '.jsonl')) copies.push({file, size:sizeOf(file)});
    }
  }
  walk(path.join(home, 'sessions')); walk(path.join(home, 'archived_sessions'));
  return copies.sort((a,b) => b.size-a.size || a.file.localeCompare(b.file));
}
// The longest copy, once every other is proven an exact prefix of it.
function select(candidates, session) {
  if (!candidates.length) throw Error('missing source rollout ' + session);
  const all = [...candidates].sort((a,b) => b.size-a.size || a.file.localeCompare(b.file));
  for (const other of all.slice(1)) if (!isPrefix(other.file, all[0].file))
    throw Error('conflicting Codex copies for ' + session + ': histories diverge; preserving both');
  return all[0];
}
function indexedRollout(session) {
  let indexed, uncertain = false;
  for (const database of fs.readdirSync(home).filter(n => /^state_\d+\.sqlite$/.test(n)).sort().reverse()) {
    let db;
    try {
      db = new (require('node:sqlite').DatabaseSync)(path.join(home, database), {readOnly:true});
      const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(session);
      if (row) {
        const file = path.resolve(row.rollout_path);
        if ((file.startsWith(path.join(path.resolve(home), 'sessions') + path.sep)
          || file.startsWith(path.join(path.resolve(home), 'archived_sessions') + path.sep))
          && path.basename(file).endsWith(session + '.jsonl')) { indexed = file; break; }
        uncertain = true;
      }
    } catch { uncertain = true; }
    finally { if (db) db.close(); }
  }
  return {indexed, uncertain};
}
function place(from, to) { const temp = temporary(); fs.copyFileSync(from, temp); fs.chmodSync(temp, 384); fs.renameSync(temp, to); }
// Keep the path Codex may have indexed, holding the kept bytes; preserve every
// other copy outside discovery.
function publish(session, kept, copies, name) {
  const {indexed, uncertain} = indexedRollout(session);
  const destination = indexed || copies[0]?.file || path.join(home, 'sessions', 'forked', name);
  fs.mkdirSync(path.dirname(destination), {recursive:true, mode:448});
  const current = copies.find(c => c.file === destination);
  if (kept.file !== destination && !(current && current.size === kept.size && isPrefix(current.file, kept.file))) place(kept.file, destination);
  for (const other of copies) if (other.file !== destination) {
    const backup = path.join(home, '.karmax-history-backups', digest(other.file), path.basename(other.file));
    fs.mkdirSync(path.dirname(backup), {recursive:true, mode:448});
    if (!fs.existsSync(backup)) place(other.file, backup);
    if (uncertain && !indexed) place(destination, other.file);
    else fs.unlinkSync(other.file);
  }
}
try {
  if (mode === 'publish') {
    const [staged, session, name] = rest;
    const copies = copiesOf(session);
    const kept = select([...copies, {file:staged, size:sizeOf(staged)}], session);
    publish(session, kept, copies, name);
    fs.unlinkSync(staged);
  } else if (mode === 'reconcile') {
    const [session] = rest;
    const plan = [], seen = new Set();
    for (let current = session; current;) {
      if (seen.has(current)) throw Error('cyclic lineage for ' + session);
      seen.add(current);
      const copies = copiesOf(current);
      if (!copies.length && current === session) break;
      const kept = select(copies, current);
      plan.push({session:current, kept, copies});
      current = historyBase(kept.file);
    }
    for (const entry of plan) publish(entry.session, entry.kept, entry.copies, path.basename(entry.kept.file));
  } else throw Error('unknown mode ' + mode);
} finally { publication.exec('ROLLBACK'); publication.close(); }
`;

const remoteNode = (home: { runtimeBin?: string }) => home.runtimeBin ? path.posix.join(home.runtimeBin, 'node') : 'node';

export async function publishRemoteCodexHistory(world: World, home: { relative: string; absolute: string; runtimeBin?: string },
  incoming: CodexHistoryFile, session: string): Promise<void> {
  if (!validCodexSessionId(session)) throw new CodexHistoryError('invalid session identity');
  if (!world.writeFileBuffer) throw new CodexHistoryError('sandbox cannot receive native history');
  const staged = `${home.relative}/.karmax-history-staging/${crypto.randomUUID()}`;
  await world.writeFileBuffer(staged, incoming.content);
  const result = await world.exec(remoteNode(home), ['-e', REMOTE_CODEX_PUBLISH, home.absolute, 'publish',
    path.posix.join(world.handle.root, staged), session, path.posix.basename(incoming.file)]);
  if (result.code !== 0) throw new CodexHistoryError(`could not publish ${session}: ${result.stderr || result.stdout}`);
}

/** Repair stale aliases of a session's whole lineage where they are: in the
 * sandbox. Rollouts are append-only, so a shorter copy goes (into a backup)
 * only once proven an exact byte prefix of the copy kept; divergent copies are
 * all kept, and nothing moves until the whole lineage is proven. No history
 * byte crosses to the host, whatever its size. */
export async function reconcileRemoteCodexLineage(world: World, home: { absolute: string; runtimeBin?: string },
  session: string): Promise<void> {
  if (!validCodexSessionId(session)) throw new CodexHistoryError('invalid session identity');
  const result = await world.exec(remoteNode(home), ['-e', REMOTE_CODEX_PUBLISH, home.absolute, 'reconcile', session]);
  if (result.code !== 0) throw new CodexHistoryError(`could not reconcile ${session}: ${result.stderr || result.stdout}`);
}
