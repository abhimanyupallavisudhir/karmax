import type { Store } from '../store/db.js';

/**
 * Free computer as a standing request (POST /api/tasks/:id/release-computer,
 * wiki features/computers § Free computer). Freeing a running world saves it
 * first, and a save takes as long as the world's files take to read: 88
 * minutes for an Agent37 world holding 9.2 GB of untracked files
 * (tavya-error 9b2585d1a9b1b931, 2026-12-23). Done inside the request, it was
 * refused as busy while the task's own park held the world, and timed out at
 * the gateway otherwise, so the machine was never freed. The request is now
 * recorded here and carried out in the background until it is done, lapses
 * (the task works again, its world changed) or fails for good.
 */
export const releaseRequestKey = (taskId: string) => `world-release:${taskId}`;
export const RELEASE_REQUEST_PREFIX = 'world-release:';

export interface ReleaseRequest {
  /** The world generation it frees: a newer one (the task woke and was restored) is not what the person freed. */
  generation: number;
  /** When it was asked. */
  at: number;
}

export async function releaseRequested(store: Pick<Store, 'kvGet'>, taskId: string): Promise<ReleaseRequest | undefined> {
  const raw = await store.kvGet(releaseRequestKey(taskId)).catch(() => undefined);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ReleaseRequest>;
    return Number.isSafeInteger(parsed.generation) && Number.isFinite(parsed.at)
      ? { generation: parsed.generation!, at: parsed.at! } : undefined;
  } catch { return undefined; }
}

/** Free computer does not apply (any more): the task has no such task, works,
 * or holds no computer. A standing request lapses quietly. */
export class ReleaseNotApplicable extends Error {
  constructor(message: string) { super(message); this.name = 'ReleaseNotApplicable'; }
}

/** Something uses the computer (a terminal, a preview, a job, a lease): freed
 * once it is idle. */
export class ComputerInUse extends Error {
  constructor() {
    super('something is using this computer (a terminal, a preview or a job); it is freed when that ends');
    this.name = 'ComputerInUse';
  }
}
