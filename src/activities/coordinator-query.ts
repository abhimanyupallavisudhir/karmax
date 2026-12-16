import { Context } from '@temporalio/activity';
import { ServiceError, isGrpcServiceError } from '@temporalio/client';

/** gRPC FAILED_PRECONDITION: "Unable to query workflow due to Workflow Task in
 * failed state" — the workflow's last workflow task failed or timed out and its
 * retry has not completed yet. */
const FAILED_PRECONDITION = 9;
/** gRPC DEADLINE_EXCEEDED: the query reached a workflow too busy to answer it in time. */
const DEADLINE_EXCEEDED = 4;

/**
 * Does this query error say the workflow cannot answer *yet*?
 *
 * A coordinator answers queries only between workflow tasks. While one is being
 * retried (it timed out replaying a long history after a restart, or the worker
 * died holding it) Temporal refuses every query at once with
 * FAILED_PRECONDITION, and a busy one lets them time out. Both pass when the
 * workflow task next completes. A missing workflow (`WorkflowNotFoundError`) or
 * an unknown query is a different answer and is never waited on.
 */
export function coordinatorCannotAnswerYet(error: unknown): boolean {
  if (!(error instanceof ServiceError)) return false;
  const cause = error.cause;
  return isGrpcServiceError(cause) && (cause.code === FAILED_PRECONDITION || cause.code === DEADLINE_EXCEEDED);
}

/** Time this activity attempt may spend waiting, keeping `marginMs` for its
 * own work; `fallbackMs` outside an activity. */
function attemptBudgetMs(fallbackMs: number, marginMs: number): number {
  let info: ReturnType<typeof Context.current>['info'];
  try { info = Context.current().info; } catch { return fallbackMs; }
  if (!info.startToCloseTimeoutMs) return fallbackMs;
  // Measured from when the attempt was scheduled: never later than its start.
  return Math.max(0, info.currentAttemptScheduledTimestampMs + info.startToCloseTimeoutMs - marginMs - Date.now());
}

async function pause(ms: number): Promise<void> {
  let context: Context | undefined;
  try { context = Context.current(); } catch { /* outside an activity */ }
  // An activity's own sleep ends early, rejecting, when the activity is cancelled.
  if (context) await context.sleep(ms);
  else await new Promise((resolve) => setTimeout(resolve, ms));
}

export interface CoordinatorQueryOptions {
  /** How long to wait for an answer in all; default the rest of this activity
   * attempt less `marginMs`, or 20 s outside an activity. */
  budgetMs?: number;
  marginMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Ask a coordinator something, waiting out the moments it cannot answer.
 *
 * Callers used to fail on the first such refusal, and a workflow's bounded
 * retries (five attempts, ~15 s) then made a coordinator's minute of replay
 * after a deploy into a task stopped for a person (tavya-error
 * 96e3847f19e1b000: `prepareAgentTurn` → `accountPoolSize` → "Workflow Task in
 * failed state"). Waiting inside the attempt gives each retry the attempt's
 * whole start-to-close instead of milliseconds; a coordinator that stays
 * unable to answer (one wedged by nondeterminism) still fails the attempt, so
 * the bounded retries still end in an error people can see.
 */
export async function queryCoordinator<T>(query: () => Promise<T>, options: CoordinatorQueryOptions = {}): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? pause;
  const deadline = now() + (options.budgetMs ?? attemptBudgetMs(20_000, options.marginMs ?? 5_000));
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    try {
      return await query();
    } catch (error) {
      const left = deadline - now();
      if (!coordinatorCannotAnswerYet(error) || left <= 0) throw error;
      await sleep(Math.min(delay, left));
    }
  }
}
