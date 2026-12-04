import type { SubTaskAction } from './types.js';

/**
 * The answers a sub-task waiting for its parent can act on now. Any other
 * answer only set a flag nothing read: the child kept waiting, and the parent,
 * having answered, stopped waiting for it, so both stood still for good. With
 * the child not waiting for its parent, an answer waits for its next stop and
 * every one is accepted (undefined).
 */
export function applicableSubTaskActions(view: {
  stage: string; status: string; waitingFor?: { kind: string; reviewerTask?: string }; reviewerTask?: string; actions?: Array<{ name: string }>;
}): SubTaskAction[] | undefined {
  // A task of its own waiting for its live reviewer (ConfirmLayer.live), or
  // reviewed by a fork of it while the live reviewer may still decide.
  if ((view.waitingFor?.kind === 'confirm' && view.waitingFor.reviewerTask) || view.reviewerTask) return ['confirm', 'comment', 'cancel'];
  if (view.waitingFor?.kind !== 'parent') return undefined;
  const offered = new Set((view.actions ?? []).map((action) => action.name));
  if (view.stage === 'escalated' || view.status === 'blocked') return ['retry', 'comment', 'cancel',
    ...(offered.has('confirm') ? ['confirm' as const] : []), ...(offered.has('openPr') ? ['open_pr' as const] : []),
    ...(offered.has('keepOwnResources') ? ['keep_own' as const] : [])];
  if (view.stage === 'review') return ['confirm', 'comment', 'cancel'];
  // A landing hold (LANDING_HOLD_TO_AGENT): land again, guidance, or cancel.
  if (view.stage === 'merge') return ['retry', 'confirm', 'comment', 'cancel'];
  if (view.stage === 'do') return ['open_pr', 'confirm', 'comment', 'cancel'];
  return undefined;
}

/** Whether `reviewer` may decide this task's Review — or its landing hold —
 * with respond_to_sub_task: it is the live reviewer the Review waits on, or
 * whose fork reviews it while nothing has decided yet (ConfirmLayer.live), or
 * the agent that created it, asked to decide why it can't land. */
export function reviewedBy(view: { waitingFor?: { reviewerTask?: string }; reviewerTask?: string } | undefined, reviewer: string): boolean {
  return !!view && (view.waitingFor?.reviewerTask === reviewer || view.reviewerTask === reviewer);
}
