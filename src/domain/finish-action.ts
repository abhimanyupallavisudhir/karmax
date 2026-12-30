/**
 * Finish: the action that ends a task's Review (wiki features/task-status). It
 * lands the task's pull requests, or accepts a report with nothing to land, and
 * ends the task. Its signal keeps the name it had when it was called Confirm
 * (`confirm`); only what people and agents read changed.
 *
 * Pure (no Node imports): the workflow sandbox declares it, the API reads it.
 */
export const FINISH_LABEL = 'Finish';

/** What pressing Finish does, as its hover (and tap) tip says it. */
export function finishTip(proposal: {
  /** A report with nothing proposed (or a task with no repository): nothing lands. */
  nothingToLand: boolean;
  /** The work lands through GitHub pull requests. */
  pullRequests: boolean;
  /** How many of them are open, waiting for this Finish. */
  openPrs: number;
}): string {
  if (proposal.nothingToLand) return 'End the task';
  if (!proposal.pullRequests) return 'Approve and merge the changes';
  return `Approve and merge the ${proposal.openPrs > 1 ? 'PRs' : 'PR'}`;
}
