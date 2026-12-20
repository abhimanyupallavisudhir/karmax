import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context as activityContext } from '@temporalio/activity';
import { acquireFileLock, FileLockTimeout } from '../util/file-lock.js';
import { probeLock } from '../util/lock-probe.js';
import { holdProcessAnchor, ownerAlive, pidNamespace, thisProcessOwner, type ProcessOwner } from '../util/process-liveness.js';

/** How long an operation on a world waits while another process runs one on
 * it (waking or parking its machine, scanning a large resource: minutes). An
 * activity waits as the in-process lock does, heartbeating and cancellable, up
 * to `activityMs`; anything else (a console request) answers busy after
 * `requestMs`. Each wait is in `roundMs` slices. */
export const WORLD_OPERATION_WAIT = { activityMs: 20 * 60_000, requestMs: 30_000, roundMs: 10_000 };

/** Another operation held the world for the whole wait: infrastructure that
 * clears by itself, never the task's or the agent's error. */
export class WorldBusy extends Error {
  readonly status = 503;
  constructor(waitedMs: number, options?: { cause?: unknown }) {
    super(`This task's computer was busy with another operation (starting, saving or parking it) for ${
      waitedMs >= 120_000 ? `${Math.round(waitedMs / 60_000)} minutes` : `${Math.round(waitedMs / 1000)} seconds`}`, options);
    this.name = 'WorldBusy';
  }
}

/** The running activity's cancellation and heartbeat, when there is one. */
function ambientActivity(): { signal: AbortSignal; heartbeat: () => void } | undefined {
  try {
    const context = activityContext.current();
    return { signal: context.cancellationSignal, heartbeat: () => context.heartbeat({ waitingFor: 'world-operation' }) };
  } catch {
    return undefined;
  }
}

/** Shared by a supervised same-host gateway/worker group. Separate lock inodes
 * let an accessor pin itself before waiting for a world transition, and release
 * its pin while holding the transition lock, without reversing lock order.
 *
 * Taking a lock forks a `flock` helper, which costs a process with a large heap
 * milliseconds of CPU: at 96 tenants it was a third of the activity worker's
 * core (2026-10 load test). So a process holds one shared access lock per world
 * however many of its accessors pin it, and `hasAccess` asks the lock through
 * one long-lived probe helper (src/util/lock-probe.ts), never /proc/locks: in a
 * container that lists none of these locks (their `flock` helpers have exited),
 * nor any of another container's.
 */
export class SharedWorldCoordination {
  private access = new Map<string, { holders: number; labels: Map<string, number>; lock: Promise<() => void> }>();

  constructor(private directory: string) {
    if (process.platform !== 'linux') throw new Error('shared world coordination requires Linux');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    // So a process of another pid namespace knows its /proc/locks cannot see ours.
    holdProcessAnchor();
  }

  private filename(worldId: string, kind: 'operation' | 'access'): string {
    return path.join(this.directory, `${this.hash(worldId)}.${kind}.lock`);
  }

  async operation<T>(worldId: string, work: () => Promise<T>): Promise<T> {
    const activity = ambientActivity();
    const limit = activity ? WORLD_OPERATION_WAIT.activityMs : WORLD_OPERATION_WAIT.requestMs;
    const started = Date.now();
    let release: (() => void) | undefined;
    for (;;) {
      activity?.signal.throwIfAborted();
      const left = limit - (Date.now() - started);
      if (left <= 0) throw new WorldBusy(Date.now() - started);
      try {
        release = await acquireFileLock(this.filename(worldId, 'operation'), { waitMs: Math.min(WORLD_OPERATION_WAIT.roundMs, left) });
        break;
      } catch (error) {
        if (!(error instanceof FileLockTimeout)) throw error;
        activity?.heartbeat();
      }
    }
    try { return await work(); }
    finally { release!(); }
  }

  /** Pin `worldId` until the returned release: a shared lock this process
   * takes for its first holder and drops after its last. */
  async holdAccess(worldId: string, holder = 'unnamed'): Promise<() => void> {
    let entry = this.access.get(worldId);
    if (!entry) {
      const created = { holders: 0, labels: new Map<string, number>(),
        lock: acquireFileLock(this.filename(worldId, 'access'), { shared: true }).then((release) => release!) };
      created.lock.catch(() => { if (this.access.get(worldId) === created) this.access.delete(worldId); });
      this.access.set(worldId, entry = created);
    }
    const held = entry;
    held.holders++;
    let release: () => void;
    try { release = await held.lock; }
    catch (error) { held.holders--; throw error; }
    held.labels.set(holder, (held.labels.get(holder) ?? 0) + 1);
    this.writeHolders(worldId, held.labels);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (held.labels.get(holder) ?? 1) - 1;
      if (left > 0) held.labels.set(holder, left); else held.labels.delete(holder);
      if (--held.holders > 0) { this.writeHolders(worldId, held.labels); return; }
      if (this.access.get(worldId) === held) this.access.delete(worldId);
      this.writeHolders(worldId, new Map());
      release();
    };
  }

  /** Who holds `worldId`'s access, in any process: each process that holds it
   * says so in `holders/<world>.<process>.json` while it does (tavya#1599: a
   * park in the worker could not tell which gateway request held a world).
   * A file whose process is gone is removed here, when it is read: a process
   * that dies holding a world leaves its file until someone asks who holds
   * that world (its lock went with it). Never throws: labels are evidence,
   * never a decision. */
  accessHolders(worldId: string): string[] {
    const prefix = `${this.hash(worldId)}.`;
    let names: string[];
    try { names = fs.readdirSync(this.holdersDirectory).filter((name) => name.startsWith(prefix) && name.endsWith('.json')); }
    catch { return []; }
    const found: string[] = [];
    for (const name of names) {
      const file = path.join(this.holdersDirectory, name);
      try {
        const record = JSON.parse(fs.readFileSync(file, 'utf8')) as { owner: ProcessOwner; labels: string[] };
        if (!ownerAlive(record.owner)) { fs.rmSync(file, { force: true }); continue; }
        for (const label of record.labels) found.push(`${label} (pid ${record.owner.owner})`);
      } catch { /* half-written or just removed */ }
    }
    return found;
  }

  private get holdersDirectory(): string { return path.join(this.directory, 'holders'); }

  private hash(worldId: string): string { return crypto.createHash('sha256').update(worldId).digest('hex'); }

  /** This process's holders of `worldId`, written whole (temporary file, then
   * rename), or removed when there are none. A failure only loses the label. */
  private writeHolders(worldId: string, labels: Map<string, number>): void {
    const file = path.join(this.holdersDirectory, `${this.hash(worldId)}.${pidNamespace() ?? 'host'}-${process.pid}.json`);
    try {
      if (!labels.size) { fs.rmSync(file, { force: true }); return; }
      // An owner another container cannot judge (no namespace, no anchor)
      // would read as dead there and be removed: write no label instead.
      let owner: ProcessOwner;
      try { owner = thisProcessOwner(); } catch { return; }
      fs.mkdirSync(this.holdersDirectory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ owner, labels: [...labels.keys()] }), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch { /* evidence only */ }
  }

  /** Whether any process pins `worldId`: a lock on its access file. */
  hasAccess(worldId: string): Promise<boolean> {
    return this.locked(this.filename(worldId, 'access'));
  }

  /** Whether any process runs an operation on `worldId` (or waits for one). */
  hasOperation(worldId: string): Promise<boolean> {
    return this.locked(this.filename(worldId, 'operation'));
  }

  /** Whether any process holds a lock on `filename`, in any pid namespace.
   * No answer from the probe counts as held, the safe answer. */
  private async locked(filename: string): Promise<boolean> {
    const state = await probeLock(filename);
    return state === 'held' || state === 'unknown';
  }
}
