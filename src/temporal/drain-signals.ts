import { AsyncLocalStorage } from 'node:async_hooks';
import { ApplicationFailure } from '@temporalio/common';

/**
 * The deploy drain as a worker's activities see it (wiki planned/deploy-drain).
 * At a deploy the old app's worker stops polling and keeps its running
 * activities while the new release serves everything else:
 *
 * - **hand-over** (the drain starts): an activity that loses nothing by
 *   starting again — a watch on jobs, an agent turn still waiting for a slot,
 *   a login or compute — stops at once and runs again on the new worker;
 * - **end** (the drain's deadline, or the old app stopped for good): every
 *   activity still running stops, an agent turn after stopping its harness.
 *
 * Either way the activity fails with a retryable `DeployDrainEnded` that asks
 * Temporal to retry within a second, so the retry starts on the new worker at
 * once instead of after a heartbeat timeout; the retried attempt finds its
 * cause recorded as `deploy` (src/activities/attempt-process.ts).
 *
 * Each worker has its own drain (`makeWorker` runs every activity in its
 * scope): a process can hold a draining worker and a serving one at once.
 */
export const DEPLOY_DRAIN_FAILURE = 'DeployDrainEnded';

function failure(message: string): ApplicationFailure {
  return ApplicationFailure.create({ message, type: DEPLOY_DRAIN_FAILURE, nonRetryable: false, nextRetryDelay: '1 second' });
}

export class WorkerDrain {
  readonly handover = new AbortController();
  readonly ended = new AbortController();
  /** The drain started: hand over what can start again elsewhere. */
  begin(): void {
    if (!this.handover.signal.aborted)
      this.handover.abort(failure('A new release of tavya took over this work (deploy); it runs again there.'));
  }
  /** The drain ended: stop everything still running. */
  end(): void {
    this.begin();
    if (!this.ended.signal.aborted)
      this.ended.abort(failure('tavya was updated to a new release; this work stopped at the end of the old release\'s drain and runs again on the new one.'));
  }
  get state(): 'serving' | 'handing-over' | 'ended' {
    return this.ended.signal.aborted ? 'ended' : this.handover.signal.aborted ? 'handing-over' : 'serving';
  }
}

const current = new AsyncLocalStorage<WorkerDrain>();
/** Outside any worker (a direct unit test): a drain that never starts. */
const none = new WorkerDrain();

/** Run `work` as an activity of the worker whose drain is `drain`. */
export function inWorkerDrain<T>(drain: WorkerDrain, work: () => T): T { return current.run(drain, work); }

export interface ActivityDrain {
  /** Aborts, with the failure to throw as its reason, when this activity must stop for the drain. */
  readonly signal: AbortSignal;
  /** From now on the activity drains: it keeps running at hand-over and stops only at the end. */
  draining(): void;
}

/**
 * This activity's part in its worker's drain. `restartable` work (a watch, a
 * turn not yet running its harness) stops at hand-over until it calls
 * `draining()`; the rest only at the end.
 */
export function activityDrain(restartable: boolean): ActivityDrain {
  const drain = current.getStore() ?? none;
  const stop = new AbortController();
  let drains = !restartable;
  const onHandover = () => { if (!drains) stop.abort(drain.handover.signal.reason); };
  const onEnd = () => stop.abort(drain.ended.signal.reason);
  if (drain.ended.signal.aborted) onEnd();
  else if (drain.handover.signal.aborted) onHandover();
  if (!stop.signal.aborted) {
    drain.handover.signal.addEventListener('abort', onHandover, { once: true });
    drain.ended.signal.addEventListener('abort', onEnd, { once: true });
    stop.signal.addEventListener('abort', () => {
      drain.handover.signal.removeEventListener('abort', onHandover);
      drain.ended.signal.removeEventListener('abort', onEnd);
    }, { once: true });
  }
  return { signal: stop.signal, draining() { drains = true; } };
}

/** Whether `error` is (or was caused by) a drain's failure. */
export function isDrainFailure(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as { cause?: unknown }).cause, depth++)
    if (cause instanceof ApplicationFailure && cause.type === DEPLOY_DRAIN_FAILURE) return true;
  return false;
}
