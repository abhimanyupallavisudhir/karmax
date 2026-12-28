import type { RepositoryPruneState } from '../store/repository-prunes.js';

/**
 * When a resource repository is pruned (task #1677). A prune costs the same
 * whatever it frees: restic reads every tree of every snapshot and holds the
 * repository's exclusive lock throughout (saves and Files writes wait). On
 * tavya.io, 7–21 Dec 2026, Pramāṇa's 163 GB repository was pruned 105 times,
 * ~25 min each, and 44 of those freed under 1 MB. So garbage is recorded as it
 * appears (src/store/repository-prunes.ts) and a prune runs when:
 *
 * - a person or the quota policy asked for the space (Delete older versions,
 *   over quota): now (unless a prune of it just failed or was stopped: below);
 * - otherwise at most once a day, counted from the last prune that finished,
 *   and only when the estimate is worth it (`max(1 GiB, 2%)` of what the
 *   repository stores) or the oldest garbage has waited a week (the estimate
 *   misses garbage it cannot see: a snapshot without a summary, data a
 *   forgotten version shared with one forgotten later);
 * - a prune that never finished (a deploy stopped it, restic failed) is tried
 *   again an hour after it started, not at the next boot; after three in a row,
 *   a day after the last. A requested one too: the request waits.
 */
export const PRUNE_POLICY = {
  /** Least time from one finished prune to the next (unless asked for). */
  floorMs: 24 * 3_600_000,
  /** Garbage this old is pruned whatever its estimate. */
  oldestMs: 7 * 24 * 3_600_000,
  /** An estimate this large is worth a prune: the larger of the two. */
  minBytes: 2 ** 30,
  share: 0.02,
  /** A prune that never finished is tried again this long after it started… */
  retryMs: 3_600_000,
  /** …this many times in a row; then after `floorMs`. */
  retries: 3,
} as const;

/** The rule that made a prune due, as each prune's record names it
 * (src/store/repository-prunes.ts): asked for, the estimate reached the
 * threshold (`worthBytes`), or the oldest garbage is a week old. */
export type PruneReason = 'requested' | 'threshold' | 'week';

export interface PruneDecision {
  due: boolean;
  /** Why it is due. */
  reason?: PruneReason;
  /** Why not: nothing to prune, the daily floor, an unfinished prune's backoff, not worth it yet. */
  waiting?: 'nothing' | 'floor' | 'retry' | 'small';
}

/** The estimate at which a repository storing `storedBytes` is worth a prune. */
export function worthBytes(storedBytes: number): number {
  return Math.max(PRUNE_POLICY.minBytes, Math.ceil(PRUNE_POLICY.share * Math.max(0, storedBytes)));
}

export function pruneDecision(state: RepositoryPruneState | undefined, now: number, storedBytes: number): PruneDecision {
  if (!state || state.markedAt === undefined) return { due: false, waiting: 'nothing' };
  const unfinished = state.startedAt !== undefined && (state.endedAt === undefined || state.startedAt > state.endedAt);
  if (unfinished) {
    // Asked for or not: one that keeps failing, or a deploy stopped, is not
    // started again at once (the request stays until a prune finishes).
    // This one included (startRepositoryPrune counts it when the next starts).
    const inARow = state.interruptions + 1;
    const wait = inARow >= PRUNE_POLICY.retries ? PRUNE_POLICY.floorMs : PRUNE_POLICY.retryMs;
    if (now - state.startedAt! < wait) return { due: false, waiting: 'retry' };
  }
  // Asked for: now, whatever the schedule says.
  if (state.requestedAt !== undefined) return { due: true, reason: 'requested' };
  if (state.endedAt !== undefined && now - state.endedAt < PRUNE_POLICY.floorMs) return { due: false, waiting: 'floor' };
  if (state.estimateBytes >= worthBytes(storedBytes)) return { due: true, reason: 'threshold' };
  if (now - state.markedAt >= PRUNE_POLICY.oldestMs) return { due: true, reason: 'week' };
  return { due: false, waiting: 'small' };
}
