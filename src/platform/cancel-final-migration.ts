import type { Store } from '../store/db.js';
import type { TaskView } from '../domain/types.js';

/**
 * A cancel is final (karmax#1737). Before it was, a run that had accepted a
 * cancel could still end `failed`: the Setup it stopped failed with a plain
 * error ("provisioning the Agent37 machine failed: CANCELLED", xatra#21), or
 * the clean-up after it timed out (pramana#276/#277). Such a task's view says
 * both: `status: failed` and `state.cancelled: true`, which the run publishes
 * only once it has accepted a cancel. This settles those, once, as the fixed
 * run would have: cancelled, without the failure it never had.
 *
 * Narrow on purpose: a lifecycle replacement (which also sets `cancelled`) and
 * a task past its point of no return are left alone. It records no lifecycle
 * event, so nobody is told again about a task that ended days ago.
 *
 * What it changed is kept at `CANCEL_FINAL_MIGRATION_KEY` and logged.
 */
export const CANCEL_FINAL_MIGRATION_KEY = 'migration:cancel-is-final:v1';

export interface CancelFinalMigrationReport {
  at: number;
  settled: string[];
  failures: string[];
}

/** A view that failed only because of a cancel the run had already accepted. */
export function failedByItsCancel(view: TaskView | undefined): view is TaskView {
  return !!view && view.status === 'failed' && view.state?.cancelled === true
    && !view.state?.lifecycleReplacement && !view.pointOfNoReturnPassed;
}

export function settledAsCancelled(view: TaskView): TaskView {
  const { failedFrom, ...state } = view.state ?? {};
  return { ...view, stage: 'cancelled', status: 'cancelled', error: undefined, waitingFor: undefined, actions: [],
    state: { ...state, cancelled: true, ...(failedFrom && !state.cancelledFrom ? { cancelledFrom: failedFrom } : {}) } };
}

export async function settleCancelledFailures(store: Store): Promise<CancelFinalMigrationReport | undefined> {
  if (await store.kvGet(CANCEL_FINAL_MIGRATION_KEY)) return undefined;
  // A cheap prefilter on the stored JSON; the exact test is failedByItsCancel.
  const rows = (await store.db.prepare(`SELECT id FROM tasks WHERE lastView LIKE '%"status":"failed"%' AND lastView LIKE '%"cancelled":true%'`)
    .all()) as Array<{ id: string }>;
  const report: CancelFinalMigrationReport = { at: Date.now(), settled: [], failures: [] };
  for (const { id } of rows) {
    try {
      const view = (await store.getTask(id))?.lastView;
      if (!failedByItsCancel(view)) continue;
      // Status only: the stored conversation is left exactly as it is.
      const { messages: _messages, transcripts: _transcripts, ...status } = settledAsCancelled(view);
      (await store.saveView(id, status as TaskView, undefined, undefined, undefined, { lifecycleEvent: false }));
      report.settled.push(id);
    } catch (error) {
      report.failures.push(`${id}: ${(error as Error).message}`);
    }
  }
  if (!report.failures.length) await store.kvSet(CANCEL_FINAL_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
