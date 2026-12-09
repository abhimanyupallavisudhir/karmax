import { ApplicationFailure } from '@temporalio/common';

/**
 * The deploy drain as this worker process's activities see it (wiki
 * planned/deploy-drain). At a deploy the old app stops polling and keeps its
 * running activities while the new release serves everything else:
 *
 * - **hand-over** (the drain starts): an activity that loses nothing by
 *   starting again — a watch on jobs, an agent turn still waiting for a slot,
 *   a login or compute — stops at once and runs again on the new worker;
 * - **end** (the drain's deadline, or the old app stopped for good): every
 *   activity still running stops, an agent turn after stopping its harness.
 *
 * Either way the activity fails with a retryable `DeployDrainEnded` that asks
 * Temporal to retry within a second, so the retry starts on the new worker at
 * once instead of after a heartbeat timeout. The retried attempt finds its
 * cause recorded as `deploy` (src/activities/attempt-process.ts).
 */
export const DEPLOY_DRAIN_FAILURE = 'DeployDrainEnded';

let handover = new AbortController();
let ended = new AbortController();

function failure(message: string): ApplicationFailure {
  return ApplicationFailure.create({ message, type: DEPLOY_DRAIN_FAILURE, nonRetryable: false, nextRetryDelay: '1 second' });
}

/** The drain started: hand over what can start again elsewhere. */
export function beginActivityHandover(): void {
  if (!handover.signal.aborted)
    handover.abort(failure('A new release of tavya took over this work (deploy); it runs again there.'));
}

/** The drain ended: stop everything still running. */
export function endActivityDrain(): void {
  beginActivityHandover();
  if (!ended.signal.aborted)
    ended.abort(failure('tavya was updated to a new release; this work stopped at the end of the old release\'s drain and runs again on the new one.'));
}

export const drainState = (): 'serving' | 'handing-over' | 'ended' =>
  ended.signal.aborted ? 'ended' : handover.signal.aborted ? 'handing-over' : 'serving';

export interface ActivityDrain {
  /** Aborts, with the failure to throw as its reason, when this activity must stop for the drain. */
  readonly signal: AbortSignal;
  /** From now on the activity drains: it keeps running at hand-over and stops only at the end. */
  draining(): void;
}

/**
 * This activity's part in a drain. `restartable` work (a watch, a turn not yet
 * running its harness) stops at hand-over until it calls `draining()`; the
 * rest only at the end.
 */
export function activityDrain(restartable: boolean): ActivityDrain {
  const stop = new AbortController();
  let drains = !restartable;
  const onHandover = () => { if (!drains) stop.abort(handover.signal.reason); };
  const onEnd = () => stop.abort(ended.signal.reason);
  if (ended.signal.aborted) onEnd();
  else if (handover.signal.aborted) onHandover();
  if (!stop.signal.aborted) {
    handover.signal.addEventListener('abort', onHandover, { once: true });
    ended.signal.addEventListener('abort', onEnd, { once: true });
    stop.signal.addEventListener('abort', () => {
      handover.signal.removeEventListener('abort', onHandover);
      ended.signal.removeEventListener('abort', onEnd);
    }, { once: true });
  }
  return { signal: stop.signal, draining() { drains = true; } };
}

/** Whether `error` is (or was caused by) the drain's own failure. */
export function isDrainFailure(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as { cause?: unknown }).cause, depth++)
    if (cause instanceof ApplicationFailure && cause.type === DEPLOY_DRAIN_FAILURE) return true;
  return false;
}

/** Tests only: a fresh drain (activities already watching keep the old one). */
export function resetDrainForTests(): void {
  handover = new AbortController();
  ended = new AbortController();
}
