import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { paths } from '../config/paths.js';
import { reportError } from '../platform/error-reports.js';
import { probeLock } from './lock-probe.js';
import { processStartTick } from './processes.js';

/**
 * Is the process that wrote a record on the shared data volume still alive?
 *
 * A pid names a process only inside its pid namespace. Two containers mounting
 * one data volume (an app draining beside its successor during a deploy, wiki
 * planned/deploy-drain) see each other's records but not each other's
 * processes: `kill(pid, 0)` and `/proc/<pid>` answer about a stranger or
 * nobody. So a record names its owner's namespace, and the owner holds a lock
 * on an anchor file (`state/instances/live/<ns>-<pid>-<start>.lock`) for its
 * whole life: the kernel releases it when the process dies, and a lock means
 * the same thing in every namespace on one host. A record of this namespace is
 * judged by pid and start tick as before; one of another by its anchor.
 *
 * An anchor never exists unlocked under its name: it is locked under a
 * temporary name and renamed into place. So an anchor found free, or gone, has
 * a dead owner for good (its name, with the start tick, is never reused), and
 * a prober may remove it and remember that. A process writes a record naming
 * its namespace only once its anchor is in place (`thisProcessOwner`), and one
 * that cannot hold it starts nothing such a record would describe.
 */

/** These rules, as a number. Two releases on one data volume (an app draining
 * beside its successor) must follow the same ones, or each takes the other's
 * records for orphans: the image carries it (`io.tavya.liveness`,
 * deploy/Dockerfile), and deploy/karmax drains only between equal ones. Raise
 * it with any change to how a record names its owner or how an owner is judged. */
export const LIVENESS_PROTOCOL = 1;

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
const ANCHOR = /^(\d+)-(\d+)-(\d+)\.lock$/;

/** Who wrote a record: its pid, start tick and, on Linux, namespace. */
export interface ProcessOwner { owner: number; ownerStart?: string; ownerNs?: string }

/** This process could not hold its anchor, so it must not start work that
 * writes a record another container judges by it. Retryable: the next attempt
 * tries again (on this process, after `ANCHOR_RETRY_MS`, or on another). */
export class ProcessAnchorUnavailable extends Error {
  constructor(cause?: unknown) {
    super(`this process could not hold its liveness anchor${cause instanceof Error ? `: ${cause.message}` : ''}`, { cause });
    this.name = 'ProcessAnchorUnavailable';
  }
}

const ANCHOR_RETRY_MS = 10_000;
let anchor: { home: string; fd: number; file: string } | undefined;
let lastFailure: { at: number; error: unknown } | undefined;

/** Lock `fd` without waiting, by a `flock` helper that exits at once (the lock
 * stays with the descriptor): 0 taken, 73 held by another, else no answer. */
function flockNow(fd: number): number | null {
  const result = spawnSync('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5_000,
  });
  return result.error ? null : result.status;
}

/** Tests only: run between creating the anchor and locking it. */
let afterCreate: ((tmp: string) => void) | undefined;
export function onAnchorCreatedForTests(hook: typeof afterCreate): void { afterCreate = hook; }

/** Hold this process's anchor (kept until exit). Not Linux: there is no
 * namespace to name, nothing to hold, false. A failure is logged and reported,
 * and tried again after `ANCHOR_RETRY_MS`. */
export function holdProcessAnchor(home = paths().home): boolean {
  if (anchor) return true;
  const ns = process.platform === 'linux' ? pidNamespace() : undefined;
  if (!ns) return false;
  if (lastFailure && Date.now() - lastFailure.at < ANCHOR_RETRY_MS) return false;
  const start = processStartTick(process.pid);
  const dir = liveDir(home);
  const file = path.join(dir, anchorName(ns, process.pid, start ?? '0'));
  const tmp = path.join(dir, `.${process.pid}-${crypto.randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    if (!start) throw new Error('its start time cannot be read');
    fs.mkdirSync(dir, { recursive: true });
    // Readable by every process of the installation, which probes it; it holds nothing secret.
    fd = fs.openSync(tmp, 'wx', 0o644);
    afterCreate?.(tmp);
    const status = flockNow(fd);
    if (status !== 0) throw new Error(status === null ? 'flock did not run' : `flock exited ${status}`);
    // Only now does it carry the name probers read: never found there unlocked.
    fs.renameSync(tmp, file);
    anchor = { home, fd, file };
    lastFailure = undefined;
    return true;
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* never made */ }
    lastFailure = { at: Date.now(), error };
    console.error(`  ✗ ${new ProcessAnchorUnavailable(error).message}; agent turns wait until it can`);
    reportError({ kind: 'sweep', error: new ProcessAnchorUnavailable(error), where: 'process liveness anchor', detail: { file } });
    return false;
  }
}

/** This process as a record's owner. On Linux it names this namespace and
 * requires the anchor: throws `ProcessAnchorUnavailable` when it is not held. */
export function thisProcessOwner(): ProcessOwner {
  const ownerStart = processStartTick(process.pid);
  const ns = process.platform === 'linux' ? pidNamespace() : undefined;
  if (ns && !holdProcessAnchor()) throw new ProcessAnchorUnavailable(lastFailure?.error);
  return { owner: process.pid, ...(ownerStart ? { ownerStart } : {}), ...(ns ? { ownerNs: ns } : {}) };
}

/** Whether a record's owner lives in another pid namespace than this process. */
export function foreignOwner(record: Pick<ProcessOwner, 'ownerNs'>): boolean {
  return !!record.ownerNs && record.ownerNs !== pidNamespace();
}

const LIVE_CACHE_MS = 5_000;
/** Anchor name → what its last probe said. A dead answer is final. */
const probed = new Map<string, { live: boolean; at: number }>();
const probing = new Map<string, Promise<boolean>>();

/** Probe the anchor `name` now: held or no answer, alive; free or gone, dead (removed). */
function probeAnchor(name: string, home?: string): Promise<boolean> {
  const running = probing.get(name);
  if (running) return running;
  const file = path.join(liveDir(home), name);
  const probe = probeLock(file).then((state) => {
    const live = state === 'held' || state === 'unknown';
    if (state === 'free') fs.rmSync(file, { force: true });
    if (probed.size > 10_000) probed.clear();
    probed.set(name, { live, at: Date.now() });
    return live;
  }).finally(() => probing.delete(name));
  probing.set(name, probe);
  return probe;
}

/** The last answer for anchor `name`, probing again in the background when it
 * is older than `LIVE_CACHE_MS`. Never probed: alive until a probe says. */
function anchorLive(name: string, home?: string): boolean {
  const known = probed.get(name);
  if (known && (!known.live || Date.now() - known.at < LIVE_CACHE_MS)) return known.live;
  void probeAnchor(name, home);
  return known?.live ?? true;
}

/** Anchor names that may belong to `record`'s owner, or undefined when the
 * directory cannot be read. */
function ownerAnchors(record: ProcessOwner, home?: string): string[] | undefined {
  if (record.ownerStart) return [anchorName(record.ownerNs!, record.owner, record.ownerStart)];
  try { return fs.readdirSync(liveDir(home)).filter((name) => name.startsWith(`${record.ownerNs}-${record.owner}-`) && ANCHOR.test(name)); }
  catch { return undefined; }
}

/** Is the owner of a record in another namespace alive? By its exact anchor
 * when the record has its start tick, else by any anchor of that pid there.
 * An anchor directory that cannot be read: alive. */
function foreignOwnerAlive(record: ProcessOwner, home?: string): boolean {
  const names = ownerAnchors(record, home);
  if (!names) return true;
  return names.some((name) => anchorLive(name, home));
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Is a record's owner alive? Another namespace's: by its anchor, from the last
 * probe (refreshed in the background; one never probed counts as alive until
 * it has been: await `probeForeignAnchors` first for a fresh answer). This
 * one's (or a record without a namespace): the pid is live and, when the
 * record has one, has the same start tick; a tick that cannot be read counts
 * as live, the side that never takes a live process's work.
 */
export function ownerAlive(record: ProcessOwner, home?: string): boolean {
  if (foreignOwner(record)) return foreignOwnerAlive(record, home);
  if (!record.owner || record.owner <= 1 || !pidAlive(record.owner)) return false;
  if (!record.ownerStart) return true;
  const now = processStartTick(record.owner);
  return now === undefined || now === record.ownerStart;
}

/** Does a process of another pid namespace use this data home (an app
 * draining beside this one)? From the last probes, refreshed in the
 * background; an anchor never probed counts as live. An anchor directory that
 * cannot be read: live, as in `ownerAlive` (unsure is busy, so no caller runs
 * work a draining app may still be doing); one never made: no other process. */
export function foreignProcessesLive(home?: string): boolean {
  const ns = pidNamespace();
  let names: string[];
  try { names = fs.readdirSync(liveDir(home)); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  return names.some((name) => ANCHOR.test(name) && !name.startsWith(`${ns}-`) && anchorLive(name, home));
}

/** Probe every other namespace's anchor now, so the next `ownerAlive` answers
 * from fresh probes; and remove temporary anchors left by a process that died
 * before renaming its own (older than a minute and unlocked). */
export async function probeForeignAnchors(home?: string): Promise<void> {
  const ns = pidNamespace();
  let names: string[];
  try { names = fs.readdirSync(liveDir(home)); } catch { return; }
  await Promise.all(names.map(async (name) => {
    if (ANCHOR.test(name) && !name.startsWith(`${ns}-`)) await probeAnchor(name, home);
    else if (name.endsWith('.tmp')) {
      const file = path.join(liveDir(home), name);
      try { if (Date.now() - fs.statSync(file).mtimeMs < 60_000) return; } catch { return; }
      if ((await probeLock(file)) === 'free') fs.rmSync(file, { force: true });
    }
  }));
}

/** Tests only: forget the cached namespace, anchor and probes. */
export function resetProcessLivenessForTests(): void {
  // As if this process had exited: its anchor unlocked, and gone so no later test finds it.
  if (anchor) { try { fs.closeSync(anchor.fd); } catch { /* closed */ } fs.rmSync(anchor.file, { force: true }); }
  anchor = undefined; lastFailure = undefined; namespace = null; probed.clear(); probing.clear(); afterCreate = undefined;
}
