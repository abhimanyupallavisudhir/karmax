import path from 'node:path';
import type { World } from './types.js';
import { isDiskFullMessage } from './disk.js';

/**
 * Room on a world's disk for data tavya writes into it: bringing newer or a
 * sub-task's data in, and fetching a part of data held in parts so that a copy
 * can be saved (wiki features/resource-storage § Bounded). Whatever cannot fit
 * is refused before a byte is written: a full disk also stops the world from
 * being saved, parked or used by its agent (pramana #227; pramana #345,
 * tavya-error 17ae45333697ebd9, where a save filled a 70 GB disk with one
 * part's database and every later step failed on "mkdir: No space left").
 */

/** Room left free on a world's disk after writing data into it. */
export const SYNC_HEADROOM_BYTES = 1024 ** 3;

/** Too little disk for data tavya would write into a world: nothing was
 * written, and retrying cannot help until there is more room. */
export class SyncNoRoomError extends Error {
  /** `doing`: what needed the room, e.g. "bringing in 50 GB". */
  constructor(label: string, readonly neededBytes: number, readonly freeBytes: number, doing = `bringing in ${size(neededBytes)}`) {
    super(`${label}: ${doing} needs more room than the ${size(freeBytes)} free on this computer's disk. `
      + 'Nothing was written; give the task a bigger disk, or free space.');
    this.name = 'SyncNoRoomError';
  }
}

export function size(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 10 ? `${Math.round(gb)} GB` : gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Whether a failure writing data into a world would only recur on retry: no room on the disk. */
export function syncCannotRetry(error: unknown): boolean {
  return error instanceof SyncNoRoomError || isDiskFullMessage(error instanceof Error ? error.message : String(error));
}

/** Free bytes on the filesystem that holds, or will hold, `target`
 * (world-absolute: its nearest folder that exists); NaN when the world cannot say. */
export async function freeBytes(world: World, target: string): Promise<number> {
  for (let at = target; ; at = path.posix.dirname(at)) {
    const result = await world.exec('df', ['-Pk', '--', at], { cwd: world.handle.root, timeoutMs: 60_000 }).catch(() => undefined);
    if (!result) return NaN;
    if (result.code === 0) return Number(result.stdout.trim().split('\n').pop()?.split(/\s+/)[3]) * 1024;
    if (at === path.posix.dirname(at)) return NaN;
  }
}

/** Refuse, before writing anything, `bytes` that would leave less than
 * {@link SYNC_HEADROOM_BYTES} free where `place` is. */
export async function ensureRoom(place: { world: World; path: string; file?: boolean }, bytes: number, doing?: string): Promise<void> {
  if (!(bytes > 0)) return;
  const free = await freeBytes(place.world, place.path);
  if (Number.isFinite(free) && bytes + SYNC_HEADROOM_BYTES > free)
    throw new SyncNoRoomError(path.posix.basename(place.path), bytes, free, doing);
}
