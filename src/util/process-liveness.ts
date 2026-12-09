import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { paths } from '../config/paths.js';
import { processStartTick } from './processes.js';

/**
 * Is the process that wrote a record on the shared data volume still alive?
 *
 * A pid names a process only inside its pid namespace. Two containers mounting
 * one data volume (an app draining beside its successor during a deploy, wiki
 * planned/deploy-drain) see each other's records but not each other's
 * processes: `kill(pid, 0)` and `/proc/<pid>` answer about a stranger or
 * nobody, and `/proc/locks` lists only the reader's namespace's locks. So a
 * record names its owner's namespace, and the owner holds a lock on an anchor
 * file (`state/instances/live/<ns>-<pid>-<start>.lock`) for its whole life: the
 * kernel releases it when the process dies, and a lock means the same thing in
 * every namespace on one host. A record of this namespace is judged by pid and
 * start tick as before; one of another by its anchor; one without a namespace
 * (written before this existed) by pid as before.
 */

/** This process's pid namespace (`/proc/self/ns/pid` → its inode), undefined off Linux. */
export function pidNamespace(): string | undefined {
  if (namespace !== null) return namespace;
  try { namespace = /\[(\d+)\]/.exec(fs.readlinkSync('/proc/self/ns/pid'))?.[1]; }
  catch { namespace = undefined; }
  return namespace;
}
let namespace: string | undefined | null = null;

const liveDir = (home?: string) => path.join(paths(home).state, 'instances', 'live');
const anchorName = (ns: string, pid: number, start: string) => `${ns}-${pid}-${start}.lock`;

/** Who wrote a record: its pid, start tick and, once this process holds its anchor, namespace. */
export interface ProcessOwner { owner: number; ownerStart?: string; ownerNs?: string }

let anchor: { home: string; fd: number } | undefined;
let anchorFailed = false;

/** Lock `fd` without waiting: 0 taken, 73 held by another, anything else no answer. */
function flockNow(fd: number): number | null {
  const result = spawnSync('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5_000,
  });
  return result.error ? null : result.status;
}

/** Hold this process's anchor (once; kept until exit). False when it cannot be
 * held (not Linux, no flock): records then name no namespace, as before. */
export function holdProcessAnchor(home = paths().home): boolean {
  if (anchor) return true;
  if (anchorFailed || process.platform !== 'linux') return false;
  const ns = pidNamespace();
  const start = processStartTick(process.pid);
  if (!ns || !start) { anchorFailed = true; return false; }
  try {
    fs.mkdirSync(liveDir(home), { recursive: true });
    // Readable by every process of the installation, which probes it; it holds nothing secret.
    const fd = fs.openSync(path.join(liveDir(home), anchorName(ns, process.pid, start)), 'a', 0o644);
    if (flockNow(fd) !== 0) { fs.closeSync(fd); anchorFailed = true; return false; }
    anchor = { home, fd };
    return true;
  } catch {
    anchorFailed = true;
    return false;
  }
}

/** This process as a record's owner: with its namespace when its anchor is held. */
export function thisProcessOwner(): ProcessOwner {
  const ownerStart = processStartTick(process.pid);
  const ns = holdProcessAnchor() ? pidNamespace() : undefined;
  return { owner: process.pid, ...(ownerStart ? { ownerStart } : {}), ...(ns ? { ownerNs: ns } : {}) };
}

/** Whether a record's owner lives in another pid namespace than this process. */
export function foreignOwner(record: Pick<ProcessOwner, 'ownerNs'>): boolean {
  return !!record.ownerNs && record.ownerNs !== pidNamespace();
}

const LIVE_CACHE_MS = 5_000;
const probed = new Map<string, { live: boolean; at: number }>();

/** Is the anchor `name` held? A free one belongs to a dead process: it is removed. */
function anchorHeld(name: string, home?: string): boolean {
  const cached = probed.get(name);
  if (cached && (!cached.live || Date.now() - cached.at < LIVE_CACHE_MS)) return cached.live;
  const file = path.join(liveDir(home), name);
  let fd: number;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) {
    // Gone: its owner died and a prober removed it. Unreadable: say alive.
    const live = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    probed.set(name, { live, at: Date.now() });
    return live;
  }
  try {
    const status = flockNow(fd);
    // No answer from the helper: say alive, the answer that never takes a live process's work.
    const live = status !== 0;
    if (status === 0) fs.rmSync(file, { force: true });
    if (probed.size > 10_000) probed.clear();
    probed.set(name, { live, at: Date.now() });
    return live;
  } finally { fs.closeSync(fd); }
}

/** Is the owner of a record in another namespace alive? By its exact anchor when
 * the record has its start tick, else by any anchor of that pid there. */
function foreignOwnerAlive(record: ProcessOwner, home?: string): boolean {
  if (record.ownerStart) return anchorHeld(anchorName(record.ownerNs!, record.owner, record.ownerStart), home);
  let names: string[];
  try { names = fs.readdirSync(liveDir(home)); } catch { return false; }
  return names.filter((name) => name.startsWith(`${record.ownerNs}-${record.owner}-`)).some((name) => anchorHeld(name, home));
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Is a record's owner alive? Another namespace's: by its anchor. This one's (or
 * a record without a namespace): the pid is live and, when the record has one,
 * has the same start tick; a tick that cannot be read counts as live, the side
 * that never takes a live process's work.
 */
export function ownerAlive(record: ProcessOwner, home?: string): boolean {
  if (foreignOwner(record)) return foreignOwnerAlive(record, home);
  if (!record.owner || record.owner <= 1 || !pidAlive(record.owner)) return false;
  if (!record.ownerStart) return true;
  const now = processStartTick(record.owner);
  return now === undefined || now === record.ownerStart;
}

/** Does a live process of another pid namespace use this data home? Then its
 * locks are not in this process's `/proc/locks`. Answers from a 5 s cache. */
export function foreignProcessesLive(home?: string): boolean {
  const ns = pidNamespace();
  let names: string[];
  try { names = fs.readdirSync(liveDir(home)); } catch { return false; }
  return names.some((name) => name.endsWith('.lock') && !name.startsWith(`${ns}-`) && anchorHeld(name, home));
}

/** Tests only: forget the cached namespace, anchor and probes. */
export function resetProcessLivenessForTests(): void {
  if (anchor) { try { fs.closeSync(anchor.fd); } catch { /* closed */ } }
  anchor = undefined; anchorFailed = false; namespace = null; probed.clear();
}
