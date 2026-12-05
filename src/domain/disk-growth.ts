/**
 * Out of disk, handled without a person (wiki features/computers § Out of
 * disk). When a task's disk fills, tavya works out how much disk it needs from
 * what filled it, gives it that in one step on a computer the task may use, and
 * the task continues by itself. A person is asked only when no computer the
 * task may use is big enough (pramana#231: a full 213 GB disk went to a person
 * twice, and the button they had offered the account's 1024 GB ceiling, which
 * the account had no room left for).
 *
 * Pure: the activity measures, this decides.
 */

const GIB = 2 ** 30;
/** Never less work room than this beside the data. */
const MIN_WORK_GB = 5;
/** A step is at least this much bigger than the disk that filled. */
const MIN_STEP_GB = 10;
/** Disks are asked for in whole tens of GB. */
const ROUND_GB = 10;

/**
 * The disk a task needs after filling `totalGb`: the project's data once (it
 * does not grow by itself: it is restored, at `dataBytes`) and twice the rest,
 * the work beside it (checkouts, dependencies, builds) that did grow until the
 * disk was full; at least 10 GB more than before, in tens of GB. Without data
 * this is twice the disk, as Auto sizes a project's next task after one filled
 * (domain/auto-size.ts).
 */
export function outgrownDiskGb(totalGb: number, dataBytes = 0): number {
  const dataGb = Math.min(Math.max(0, dataBytes) / GIB, totalGb);
  const work = Math.max(totalGb - dataGb, MIN_WORK_GB);
  const need = Math.max(dataGb + 2 * work, totalGb + MIN_STEP_GB);
  return Math.ceil(need / ROUND_GB) * ROUND_GB;
}

export type DiskGrowth =
  /** Grow the disk where it is (a VM's volume grows under a running machine). */
  | { kind: 'in-place'; diskGb: number; neededGb: number }
  /** Give the task this disk; its world moves to a computer that has it at its next park. */
  | { kind: 'move'; diskGb: number; neededGb: number }
  /** No computer the task may use is bigger: a person decides. */
  | { kind: 'ask'; neededGb: number; maxGb: number };

/**
 * Where a task that needs `neededGb` gets it, given the disk it has
 * (`currentGb`, the machine's), whether its provider grows a disk in place,
 * the most its own account gives (`accountMaxGb`) and, on provider "Any", the
 * most any account it may use gives (`anyMaxGb`). One step big enough: in place
 * when its account allows it all, else a move when "Any" finds a computer that
 * does; only when nothing allows it all, the most there is, if that is bigger.
 */
export function planDiskGrowth(input: { currentGb: number; neededGb: number; inPlace: boolean;
  accountMaxGb?: number; any: boolean; anyMaxGb?: number }): DiskGrowth {
  const { currentGb, neededGb } = input;
  const here = Math.min(neededGb, input.accountMaxGb ?? neededGb);
  const anywhere = input.any ? Math.min(neededGb, Math.max(input.anyMaxGb ?? neededGb, here)) : here;
  if (input.inPlace && here >= neededGb) return { kind: 'in-place', diskGb: neededGb, neededGb };
  if (anywhere >= neededGb) return { kind: 'move', diskGb: neededGb, neededGb };
  // Nothing allows it all: the most there is, when that is meaningfully more.
  const best = Math.max(here, anywhere);
  if (best > currentGb) {
    if (input.inPlace && here === best) return { kind: 'in-place', diskGb: best, neededGb };
    return { kind: 'move', diskGb: best, neededGb };
  }
  return { kind: 'ask', neededGb, maxGb: Math.max(best, currentGb) };
}

/** The task card's one line about it (the conversation and the wait). */
export function diskGrowthLine(growth: Exclude<DiskGrowth, { kind: 'ask' }>, fromGb: number): string {
  const short = growth.diskGb < growth.neededGb ? ` (${growth.diskGb} GB, the most there is)` : '';
  return growth.kind === 'in-place'
    ? `Moved to a bigger disk: needed ~${growth.neededGb} GB${short}, up from ${fromGb} GB, grown in place`
    : `Moving to a bigger computer: needed ~${growth.neededGb} GB${short}, up from ${fromGb} GB`;
}
