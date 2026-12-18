import { phase } from '../../util/phases.js';
import crypto from 'node:crypto';
import os from 'node:os';
import { decrypt } from './crypto.js';
import { RepositoryFileMissing } from './backend.js';
import { unpacked } from './format.js';
import { repositoryKey, type NativeRepository } from './repository.js';
import { unpackedFile } from './writer.js';
import { sha256 } from './crypto.js';

/**
 * restic's lock protocol (restic/internal/restic/lock.go), followed by the
 * native writer so it is safe beside a world's `restic backup` (another
 * shared lock) and an upkeep `restic prune` (exclusive), as the CEO required
 * (wiki planned/files-drive § Decided, condition 1):
 *
 * - a shared lock may be taken while no exclusive one is held, an exclusive
 *   one while no lock at all is;
 * - check, write the lock file, wait LOCK_SETTLE_MS, check again (ignoring
 *   its own): a lock written meanwhile by another means one of them backs
 *   off — here, always this one, which removes its file and tries again;
 * - a held lock is rewritten every REFRESH_MS (a new file with a new time,
 *   then the old one removed), and one not rewritten for STALE_MS is a
 *   process that died: restic itself gives up a lock it could not refresh for
 *   that long, so nothing still works under it;
 * - so a holder whose lock was last written ABORT_MS ago (refreshes failing,
 *   or the process suspended) stops (`check()` throws RepositoryLockLost):
 *   a prune may soon count the lock as stale, so nothing more may be written
 *   that names what the lock protected. restic cancels its own work at the
 *   same point (its `refreshabilityTimeout`).
 *
 * A lock names this process's own instance as its host ({@link lockHostname}),
 * never the host's bare name — wiki planned/files-drive § Locks across app
 * instances.
 */

/** restic's own constants. */
const LOCK_SETTLE_MS = 200;
export const REFRESH_MS = 5 * 60_000;
export const STALE_MS = 30 * 60_000;
/** A lock not rewritten for this long is given up (restic: STALE_MS less 1.5 refresh intervals, 22.5 minutes). */
export const ABORT_MS = STALE_MS - REFRESH_MS * 3 / 2;

/** Our lock was not refreshed in time: what was written under it may no longer be protected. */
export class RepositoryLockLost extends Error {
  constructor() { super('the repository lock could not be kept (the storage stopped answering): nothing was saved, try again'); this.name = 'RepositoryLockLost'; }
}

/** This process, as its lock files name their host: the host's name and an
 * id of its own. restic 0.19.1 calls a lock stale when it names restic's own
 * hostname and a pid it cannot signal (only in `restic unlock`, which then
 * deletes it); two app instances on one host (a deploy drain's old and new
 * containers, each its own pid namespace) may share the hostname, and the
 * other's pid always looks dead, or is someone else's (restic sends it SIGHUP
 * to find out). A name no restic process has is never matched, so a native
 * lock is judged by its time alone (STALE_MS), as this writer judges others. */
const INSTANCE = crypto.randomBytes(6).toString('hex');
export function lockHostname(): string { return `${os.hostname()}~tavya-${INSTANCE}`; }

/** What a lock file holds (restic's `Lock`). */
interface LockFile { time: string; exclusive: boolean; hostname: string; username: string; pid: number; uid: number; gid: number }

/** The repository is locked by another, and stayed locked as long as we waited. */
export class RepositoryLocked extends Error {
  constructor() { super('the repository is busy (another save or upkeep holds it): try again'); this.name = 'RepositoryLocked'; }
}

export interface LockOptions {
  exclusive?: boolean;
  /** How long to wait for a conflicting lock to go (restic's `--retry-lock`). */
  waitMs?: number;
  /** Time, for tests. */
  now?: () => number;
}

/** Run `work` holding a lock of the repository; the lock goes when it ends. */
export async function withLock<T>(repository: NativeRepository, work: (lock: HeldLock) => Promise<T>, options: LockOptions = {}): Promise<T> {
  const lock = await acquire(repository, options);
  try {
    const result = await work(lock);
    lock.check();
    return result;
  } finally { await lock.release(); }
}

export interface HeldLock {
  release(): Promise<void>;
  readonly name: string;
  /** Throw RepositoryLockLost once the lock went ABORT_MS without being written. */
  check(): void;
  /** Write the lock anew (the timer does, every REFRESH_MS). */
  refresh(): Promise<void>;
}

/** Take a lock. `settling` (reads only) runs while the lock settles: it is
 * kept only if no conflicting lock showed up meanwhile, and then reads what
 * the lock protects (a prune that started would be seen by the re-check, and
 * one that ended did so before). A small write spends restic's settle wait
 * reading instead of waiting. */
export async function acquire(repository: NativeRepository, options?: LockOptions): Promise<HeldLock>;
export async function acquire<T>(repository: NativeRepository, options: LockOptions | undefined,
  settling: () => Promise<T>): Promise<HeldLock & { settled: T }>;
export async function acquire<T>(repository: NativeRepository, options: LockOptions = {},
  settling?: () => Promise<T>): Promise<HeldLock & { settled?: T }> {
  const now = options.now ?? Date.now;
  const exclusive = options.exclusive ?? false;
  const deadline = now() + (options.waitMs ?? 0);
  if (!repository.backend.unlock) throw new Error('this repository cannot be locked here');
  let delay = 1_000;
  const atomic = repository.backend.lockIfFree;
  // Where every lock file is added through one database (tavya's repository server), the look and the add are one
  // step: no lock can come between them, so there is nothing to settle (task #1579). A lock restic adds after ours
  // still finds ours when it looks again after its own wait, as it would with restic's protocol on both sides.
  while (atomic) {
    const written = now();
    const { name, data } = lockFile(repository, exclusive, written);
    if (!(await phase('lock.atomic', () => atomic.call(repository.backend, name, data,
      (locks) => locks.some((lock) => lock.name !== name && blocks(repository, lock, exclusive, now)))))) {
      if (now() + delay > deadline) throw new RepositoryLocked();
      await sleep(delay); delay = Math.min(delay * 2, 60_000);
      continue;
    }
    if (!settling) return hold(repository, name, written, exclusive, now);
    let value: T;
    try { value = await phase('lock.settled-reads', settling); }
    catch (error) { await repository.backend.unlock(name).catch(() => undefined); throw error; }
    return Object.assign(hold(repository, name, written, exclusive, now), { settled: value });
  }
  for (;;) {
    if (await phase('lock.check', () => conflicting(repository, exclusive, undefined, now))) {
      if (now() + delay > deadline) throw new RepositoryLocked();
      await sleep(delay); delay = Math.min(delay * 2, 60_000);
      continue;
    }
    const written = now();
    const name = await phase('lock.write', () => write(repository, exclusive, () => written));
    const settled = settling?.().then((value) => ({ value }), (error: unknown) => ({ error }));
    await phase('lock.settle', () => sleep(LOCK_SETTLE_MS));
    const conflict = await phase('lock.recheck', () => conflicting(repository, exclusive, name, now)).catch(async (error) => {
      await settled;
      await repository.backend.unlock!(name).catch(() => undefined);
      throw error;
    });
    const read = await phase('lock.settled-reads', async () => settled);
    if (conflict) {
      await repository.backend.unlock(name);
      if (now() + delay > deadline) throw new RepositoryLocked();
      await sleep(delay); delay = Math.min(delay * 2, 60_000);
      continue;
    }
    if (read && 'error' in read) { await repository.backend.unlock(name); throw read.error; }
    return Object.assign(hold(repository, name, written, exclusive, now), read ? { settled: read.value } : {});
  }
}

function hold(repository: NativeRepository, first: string, written: number, exclusive: boolean, now: () => number): HeldLock {
  let name = first;
  /** The time in the newest lock file: what a prune judges it by. */
  let refreshedAt = written;
  let lost = false;
  let refreshing = Promise.resolve();
  const check = () => {
    if (!lost && now() - refreshedAt > ABORT_MS) lost = true;
    if (lost) throw new RepositoryLockLost();
  };
  const refresh = () => {
    refreshing = refreshing.then(async () => {
      if (lost) return;
      const at = now();
      const next = await write(repository, exclusive, () => at);
      const old = name;
      name = next;
      // Too late counts as not at all: a prune may already have gone by it.
      if (at - refreshedAt > ABORT_MS) lost = true;
      else refreshedAt = at;
      await repository.backend.unlock!(old);
    }).catch((error) => console.warn(`native restic lock: not refreshed: ${error instanceof Error ? error.message : String(error)}`));
    return refreshing;
  };
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  timer.unref?.();
  return {
    get name() { return name; },
    check,
    refresh,
    async release() {
      clearInterval(timer);
      await refreshing;
      await repository.backend.unlock!(name);
    },
  };
}

/** A lock file's stored bytes and name. */
function lockFile(repository: NativeRepository, exclusive: boolean, at: number): { name: string; data: Buffer } {
  const info = os.userInfo();
  const lock: LockFile = { time: new Date(at).toISOString(), exclusive, hostname: lockHostname(), username: info.username,
    pid: process.pid, uid: Math.max(0, info.uid), gid: Math.max(0, info.gid) };
  const data = unpackedFile(repository, lock);
  return { name: sha256(data), data };
}

async function write(repository: NativeRepository, exclusive: boolean, now: () => number): Promise<string> {
  const { name, data } = lockFile(repository, exclusive, now());
  await repository.backend.write!('locks', name, data);
  return name;
}

/** Whether a lock file there stops this lock (as {@link conflicting} judges
 * one): a live one, exclusive or wanted so; one that cannot be read counts as
 * live, unless it was added longer than STALE_MS ago. */
function blocks(repository: NativeRepository, lock: { data?: Buffer; createdAt: number }, exclusive: boolean, now: () => number): boolean {
  let file: LockFile | undefined;
  try {
    const plain = lock.data && decrypt(repositoryKey(repository), lock.data);
    if (plain) file = JSON.parse(unpacked(plain).toString('utf8')) as LockFile;
  } catch { file = undefined; }
  const at = file ? Date.parse(file.time) : lock.createdAt;
  if (Number.isFinite(at) && now() - at > STALE_MS) return false;
  return exclusive || !file || file.exclusive;
}

/** Whether a lock other than `mine` stops this one: any live lock for an
 * exclusive one, a live exclusive lock for a shared one. A lock that cannot
 * be read counts as held (restic cannot tell either), unless it is gone. */
async function conflicting(repository: NativeRepository, exclusive: boolean, mine: string | undefined, now: () => number): Promise<boolean> {
  for (const name of await repository.backend.list('locks')) {
    if (name === mine) continue;
    let lock: LockFile;
    try {
      const plain = decrypt(repositoryKey(repository), await repository.backend.read('locks', name));
      if (!plain) return true;
      lock = JSON.parse(unpacked(plain).toString('utf8')) as LockFile;
    } catch (error) {
      if (error instanceof RepositoryFileMissing) continue;
      return true;
    }
    const at = Date.parse(lock.time);
    if (Number.isFinite(at) && now() - at > STALE_MS) continue;
    if (exclusive || lock.exclusive) return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
