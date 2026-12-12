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
 *   that long, so nothing still works under it.
 */

/** restic's own constants. */
const LOCK_SETTLE_MS = 200;
export const REFRESH_MS = 5 * 60_000;
export const STALE_MS = 30 * 60_000;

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
export async function withLock<T>(repository: NativeRepository, work: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const lock = await acquire(repository, options);
  try { return await work(); }
  finally { await lock.release(); }
}

export interface HeldLock { release(): Promise<void>; readonly name: string }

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
  for (;;) {
    if (await conflicting(repository, exclusive, undefined, now)) {
      if (now() + delay > deadline) throw new RepositoryLocked();
      await sleep(delay); delay = Math.min(delay * 2, 60_000);
      continue;
    }
    const name = await write(repository, exclusive, now);
    const settled = settling?.().then((value) => ({ value }), (error: unknown) => ({ error }));
    await sleep(LOCK_SETTLE_MS);
    const conflict = await conflicting(repository, exclusive, name, now).catch(async (error) => {
      await settled;
      await repository.backend.unlock!(name).catch(() => undefined);
      throw error;
    });
    const read = await settled;
    if (conflict) {
      await repository.backend.unlock(name);
      if (now() + delay > deadline) throw new RepositoryLocked();
      await sleep(delay); delay = Math.min(delay * 2, 60_000);
      continue;
    }
    if (read && 'error' in read) { await repository.backend.unlock(name); throw read.error; }
    return Object.assign(hold(repository, name, exclusive, now), read ? { settled: read.value } : {});
  }
}

function hold(repository: NativeRepository, first: string, exclusive: boolean, now: () => number): HeldLock {
  let name = first;
  let refreshing = Promise.resolve();
  const timer = setInterval(() => {
    refreshing = refreshing.then(async () => {
      const next = await write(repository, exclusive, now);
      const old = name;
      name = next;
      await repository.backend.unlock!(old);
    }).catch((error) => console.warn(`native restic lock: not refreshed: ${error instanceof Error ? error.message : String(error)}`));
  }, REFRESH_MS);
  timer.unref?.();
  return {
    get name() { return name; },
    async release() {
      clearInterval(timer);
      await refreshing;
      await repository.backend.unlock!(name);
    },
  };
}

async function write(repository: NativeRepository, exclusive: boolean, now: () => number): Promise<string> {
  const info = os.userInfo();
  const lock: LockFile = { time: new Date(now()).toISOString(), exclusive, hostname: os.hostname(), username: info.username,
    pid: process.pid, uid: Math.max(0, info.uid), gid: Math.max(0, info.gid) };
  const data = unpackedFile(repository, lock);
  const name = sha256(data);
  await repository.backend.write!('locks', name, data);
  return name;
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
