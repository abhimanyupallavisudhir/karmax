import type { TaskRecord, TaskView } from '../domain/types.js';
import type { ErrorReportInput } from './error-reports.js';

/**
 * No task run reaches Temporal's history limit (wiki features/history-guard).
 *
 * Temporal terminates a run whose history reaches 51,200 events or 50 MB, and
 * termination runs nothing in the workflow (#367). A task workflow keeps its
 * own history small: it continues as new at its boundaries (the top of Do, a
 * Do turn's wait for room or credit) past 2,000 events or 4 MB, and its waits
 * record only what happens (their polls back off). This is the net under all
 * of that, for every stage and every loop, present or future: the reconcile
 * sweep describes each running task run every minute, and one past
 * `RENEW_AT` of either limit is renewed from its stored state — a new run of
 * the same stage, exactly as a person's move through "Waiting for human
 * input" and back would — once it is quiet (no agent turn), or at
 * `RENEW_ANYWAY_AT` whatever it is doing (a running turn resumes its
 * session). A run Temporal terminated anyway is recovered at once, as Retry
 * would, instead of waiting for a person. Either failing is an error report.
 *
 * Found by #1902 (2027-01-01): seven runs of two CEO tasks and one of News
 * Platform #6 were ended at the limit, each by a wait loop recording the time
 * passing (a stage retried every 5 minutes while out of credits; a pull
 * request reread every 5 minutes), and a Review-stage wait had reached 75%.
 */
export const TEMPORAL_HISTORY_LIMIT = { events: 51_200, bytes: 50 * 1024 * 1024 } as const;
/** Renew a quiet run past this share of either limit. */
export const RENEW_AT = 0.5;
/** Renew a run past this share whatever it is doing: the last 25% is still
 * eight hours of the fastest growth seen (38 MB a day), sweeps a minute apart. */
export const RENEW_ANYWAY_AT = 0.75;

/** A renewal that failed is tried again after this long: longer than a
 * renewal may take (its read of the run, `RENEW_READ_TIMEOUT_MS` in the
 * platform), so no two apps' sweeps renew one run at once. */
export const RENEW_RETRY_MS = 15 * 60_000;
/** A task renewed less than this long ago is not renewed again: its new run
 * starts with what it carries (its conversation, loaded page by page), and if
 * that alone is past `RENEW_AT` another new run would be no smaller. The
 * fastest growth seen (38 MB a day) takes ~16 hours from a new run to half the limit. */
export const RENEW_MIN_INTERVAL_MS = 6 * 3_600_000;

export interface RunHistory { runId: string; events: number; bytes: number }

/** The larger of a run's shares of Temporal's two limits. */
export function historyShare(run: Pick<RunHistory, 'events' | 'bytes'>): number {
  return Math.max(run.events / TEMPORAL_HISTORY_LIMIT.events, run.bytes / TEMPORAL_HISTORY_LIMIT.bytes);
}

/** Temporal's termination reasons at the limit ("Workflow history size exceeds
 * limit.", "Workflow history count exceeds limit."), as reconcile records them. */
export function endedAtHistoryLimit(reason: string | undefined): boolean {
  return !!reason && /history (?:size|count) exceeds limit/i.test(reason);
}

/** No agent of the task is in a turn: renewing it interrupts nothing. */
export function quiet(view: Pick<TaskView, 'status' | 'agentTurn' | 'participants'>): boolean {
  return view.status !== 'active' && !view.agentTurn
    && !view.participants?.some((participant) => participant.turn || participant.state === 'running');
}

export interface HistoryGuardDeps {
  kvGet(key: string): Promise<string | undefined>;
  kvSet(key: string, value: string): Promise<void>;
  appendEvent(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }): Promise<unknown>;
  /** Replace run `runId` of the task by a new run of the same stage, from its
   * stored state; false when there was nothing to renew (it continued as new, or ended, meanwhile). */
  renew(taskId: string, runId: string): Promise<boolean>;
  /** Start a task whose run Temporal terminated again from its stored state (Retry). */
  recover(taskId: string): Promise<void>;
  report(input: ErrorReportInput): void;
  now?: () => number;
}

export const historyRenewalKey = (taskId: string, runId: string) => `history-renewal:${taskId}:${runId}`;
export const lastRenewalKey = (taskId: string) => `history-renewal-last:${taskId}`;
export const historyRecoveryKey = (taskId: string, runId: string) => `history-recovery:${taskId}:${runId}`;

export class HistoryGuard {
  constructor(private readonly deps: HistoryGuardDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Renewals under way, by task: one may wait minutes for its run's replay. */
  private readonly renewals = new Map<string, Promise<boolean>>();

  /** Every renewal under way has ended. */
  async idle(): Promise<void> {
    while (this.renewals.size) await Promise.allSettled(this.renewals.values());
  }

  /** A running task run, as the sweep described it. Returns whether it was
   * renewed; with `wait: false`, whether it is the guard's (a renewal of it
   * started or is under way), without waiting for the renewal: reading a run
   * that is not in the worker's cache waits for it to replay its history,
   * which for a run this large takes up to a minute (tavya-error
   * 22d2103d3d140e3e), and the sweep has every other task to see to. */
  async observe(task: Pick<TaskRecord, 'id' | 'projectId'>, view: TaskView, run: RunHistory,
    options: { wait?: boolean } = {}): Promise<boolean> {
    if (this.renewals.has(task.id)) return options.wait === false || (await this.renewals.get(task.id)!);
    const share = historyShare(run);
    if (share < RENEW_AT || (share < RENEW_ANYWAY_AT && !quiet(view))) return false;
    // A renewal that failed (the run too slow to answer while it replays, say)
    // is reported and tried again after RENEW_RETRY_MS, not every minute.
    const key = historyRenewalKey(task.id, run.runId);
    const tried = Number((await this.deps.kvGet(key)) ?? 0);
    if (tried && this.now() - tried < RENEW_RETRY_MS) return false;
    await this.deps.kvSet(key, String(this.now()));
    const payload = { runId: run.runId, events: run.events, bytes: run.bytes, share: Math.round(share * 1000) / 1000, stage: view.stage,
      status: view.status, limitEvents: TEMPORAL_HISTORY_LIMIT.events, limitBytes: TEMPORAL_HISTORY_LIMIT.bytes };
    const renewed = Number((await this.deps.kvGet(lastRenewalKey(task.id))) ?? 0);
    if (renewed && this.now() - renewed < RENEW_MIN_INTERVAL_MS) {
      this.deps.report({ kind: 'sweep', where: 'history guard: a new run would be no smaller', taskId: task.id, projectId: task.projectId,
        error: new Error(`Run ${run.runId} is at ${Math.round(share * 100)}% of Temporal's history limit (${run.events} events, `
          + `${Math.round(run.bytes / 1048576)} MB) within ${Math.round((this.now() - renewed) / 60_000)} minutes of being renewed: `
          + 'what it starts with is too large to carry, so starting it again would not help'), detail: payload });
      return false;
    }
    const renewal = this.renew(task, view, run, share, payload).finally(() => this.renewals.delete(task.id));
    this.renewals.set(task.id, renewal);
    return options.wait === false || renewal;
  }

  private async renew(task: Pick<TaskRecord, 'id' | 'projectId'>, view: TaskView, run: RunHistory, share: number,
    payload: Record<string, unknown>): Promise<boolean> {
    try {
      if (!(await this.deps.renew(task.id, run.runId))) return false;
      await this.deps.kvSet(lastRenewalKey(task.id), String(this.now()));
      await this.deps.appendEvent({ taskId: task.id, type: 'workflow.history-renewed', ts: this.now(), payload });
      console.warn(`[karmax] ${task.id}: renewed run ${run.runId} at ${run.events} events / ${Math.round(run.bytes / 1048576)} MB (${view.stage}, ${view.status})`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.deps.appendEvent({ taskId: task.id, type: 'workflow.history-renewal-failed', ts: this.now(),
        payload: { ...payload, error: message.slice(0, 800) } }).catch(() => undefined);
      this.deps.report({ kind: 'sweep', where: 'history guard: renew a run near its history limit', taskId: task.id, projectId: task.projectId,
        error: new Error(`Could not renew run ${run.runId} at ${Math.round(share * 100)}% of Temporal's history limit (${run.events} events, `
          + `${Math.round(run.bytes / 1048576)} MB, ${view.stage}): ${message}`), detail: payload });
      return false;
    }
  }

  /** A run Temporal terminated at its history limit; its failure is settled. Returns whether it was recovered. */
  async terminated(task: Pick<TaskRecord, 'id' | 'projectId'>, view: TaskView, runId: string): Promise<boolean> {
    const key = historyRecoveryKey(task.id, runId);
    if (await this.deps.kvGet(key)) return false;
    await this.deps.kvSet(key, String(this.now()));
    const payload = { runId, stage: (view.state?.failedFrom as string | undefined) ?? view.stage, error: view.error };
    try {
      await this.deps.recover(task.id);
      await this.deps.appendEvent({ taskId: task.id, type: 'workflow.history-recovered', ts: this.now(), payload });
      console.warn(`[karmax] ${task.id}: recovered after Temporal ended run ${runId} at its history limit`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.deps.appendEvent({ taskId: task.id, type: 'workflow.history-recovery-failed', ts: this.now(),
        payload: { ...payload, error: message.slice(0, 800) } }).catch(() => undefined);
      this.deps.report({ kind: 'sweep', where: 'history guard: recover a run ended at its history limit', taskId: task.id, projectId: task.projectId,
        error: new Error(`Temporal ended run ${runId} at its history limit and tavya could not start the task again: ${message}`), detail: payload });
      return false;
    }
  }
}
