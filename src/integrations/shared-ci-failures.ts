// A CI failure pull requests share with their target (master red, or several
// branches failing the same way): someone must be fixing it, and it is one
// repair, not one per waiting pull request (wiki
// reviews/2026-10-12-github-landing GL-7).
//
// The repair is the project's own "Repair GitHub workflow" series, started by
// its `github.workflow.failed` trigger. A failed run of the target usually
// started it already: landing finds that run by the event's key, which is the
// webhook's own. When nothing did (the failure is on other branches only, a
// newer run superseded the failed one, the trigger is off), landing asks for it
// here and `SharedCiRepairs` records the same event.
//
// Landing runs in the activity worker, which has no platform API, so the ask is
// a durable row both processes read. What became of it is never copied: it is
// the event's claims, as for any other event.
import crypto from 'node:crypto';
import { normalizeTriggers, projectEventMatchesTrigger } from '../domain/triggers.js';
import type { ProjectEvent } from '../domain/project-events.js';
import type { Repository, TaskRecord } from '../domain/types.js';
import type { TriggerScheduler } from '../platform/trigger-scheduler.js';
import type { Store } from '../store/db.js';
import type { GithubActionsRun } from './github-actions.js';
import type { GithubProjectWebhookEvent } from './github-app.js';
import { recoverySeriesKey, workflowFailureKey, type GithubEvents } from './github-events.js';

/** How long a shared failure may last before people are told, while its repair is at work. */
export const SHARED_FAILURE_NOTICE_AFTER_MS = 4 * 60 * 60_000;
/** Bookkeeping of failures long over. */
const FORGET_AFTER_MS = 60 * 24 * 60 * 60_000;

const PREFIX = 'ci-shared:';
const FAILURE = `${PREFIX}failure:`;
const TOLD = `${PREFIX}told:`;
const ASK = `${PREFIX}ask:`;
const askKey = (projectId: string, eventKey: string) => `${ASK}${projectId}:${eventKey}`;
const hash = (...parts: string[]) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const parse = <T>(value: string | undefined): T | undefined => {
  try { return value ? JSON.parse(value) as T : undefined; } catch { return undefined; }
};

/** The first pull request to wait on a failure, and the event its repair answers. */
interface FailureRow { at: number; projectId: string; eventKey: string }
interface AskRow { at: number; state: 'asked' | 'handled'; event: GithubProjectWebhookEvent }

export interface SharedFailure {
  repository: Pick<Repository, 'id' | 'owner' | 'name' | 'defaultBranch'>;
  /** The waiting task's project: the first one's has the repair. */
  projectId: string;
  /** The branch that needs the fix. */
  branch: string;
  /** The last run of this workflow that passed on `branch` (0: none). It
   * separates this failure from the same one after the branch was green again. */
  lastPassedRunId: number;
  signatures: readonly string[];
  /** The failed run: the branch's own (`onBranch`), else a pull request's. */
  run: GithubActionsRun;
  onBranch: boolean;
  /** What failed, in plain words. */
  failure: string;
  /** Other branches that fail the same way. */
  branches?: readonly string[];
}

/** Whether someone is fixing it. `none`: no repair task could be started. */
export type SharedRepair =
  | { state: 'starting' }
  | { state: 'working' | 'finished'; taskId: string }
  | { state: 'none'; reason?: string };

const failureId = (failure: SharedFailure) => hash(failure.repository.id, failure.branch, String(failure.run.workflowId),
  String(failure.lastPassedRunId), ...[...new Set(failure.signatures)].sort());

function failureEvent(failure: SharedFailure, projectId: string): GithubProjectWebhookEvent {
  const { run, repository } = failure;
  return {
    projectId, type: 'github.workflow.failed',
    payload: {
      repository: `${repository.owner}/${repository.name}`, repositoryId: repository.id,
      workflow: run.name, runId: run.id, attempt: run.attempt, conclusion: String(run.conclusion ?? 'failure').toLowerCase(),
      headSha: run.headSha, branch: failure.branch, url: run.url, source: 'landing',
      // A failure seen on pull requests only has no run of the branch to be named by.
      ...(failure.onBranch ? {} : { incidentKey: `shared:${failureId(failure)}` }),
      evidence: {
        failure: failure.failure, signatures: failure.signatures.slice(0, 20),
        ...(failure.branches?.length ? { branches: failure.branches.slice(0, 10) } : {}),
        seen: failure.onBranch
          ? `${failure.branch}'s latest run fails this way, and so do pull requests that did not cause it; they wait for the fix on ${failure.branch}.`
          : `Pull requests on several branches fail this way without having caused it. The run named here is one of them: ${failure.branch}'s own latest run may have passed before this began. They wait for the fix on ${failure.branch}.`,
      },
    },
  };
}

const finished = (task: TaskRecord) => ['done', 'failed', 'cancelled'].includes(task.lastView?.status ?? '');
const startsOn = (task: TaskRecord, event: ProjectEvent) => normalizeTriggers(task.params)
  .some((trigger) => trigger.kind === 'event' && projectEventMatchesTrigger(trigger, event));

/** What became of the event `eventKey`; undefined when nobody took it or was asked to. */
async function repairOf(store: Store, projectId: string, eventKey: string): Promise<SharedRepair | undefined> {
  const ask = parse<AskRow>(await store.kvGet(askKey(projectId, eventKey)));
  const event = await store.projectEventByKey(projectId, 'github', eventKey);
  const runs: TaskRecord[] = [];
  let pending = false;
  let refused: string | undefined;
  for (const claim of event ? await store.listProjectEventClaims(event.id) : []) {
    const run = claim.runId ? await store.taskMetadata(claim.runId) : undefined;
    const taker = await store.taskMetadata(claim.taskId);
    // A task that only follows the event (a co-ordinator) does not repair it.
    if (taker ? !startsOn(taker, event!) : run?.params?.runOf !== claim.taskId) continue;
    if (run) runs.push(run);
    else if (claim.state === 'pending' || claim.state === 'deferred') pending = true;
    else refused ??= claim.reason;
  }
  const working = runs.find((run) => !finished(run));
  if (working) return { state: 'working', taskId: working.id };
  if (pending || ask?.state === 'asked') return { state: 'starting' };
  if (runs.length) return { state: 'finished', taskId: runs.at(-1)!.id };
  return ask ? { state: 'none', ...(refused ? { reason: refused } : {}) } : undefined;
}

/**
 * Make sure one task is repairing a failure that pull requests wait on, and say
 * which. Every waiting pull request calls this on each look; only the first
 * asks. `since`: when the first of them began to wait.
 */
export async function ensureSharedRepair(store: Store, failure: SharedFailure, now = Date.now()):
Promise<{ repair: SharedRepair; since: number }> {
  const key = `${FAILURE}${failureId(failure)}`;
  const own = failureEvent(failure, failure.projectId);
  const eventKey = workflowFailureKey(own.payload);
  await store.kvClaim(key, JSON.stringify({ at: now, projectId: failure.projectId, eventKey } satisfies FailureRow));
  const stored = await store.kvGet(key);
  let row = parse<FailureRow>(stored) ?? { at: now, projectId: failure.projectId, eventKey };
  // The series works on the default branch; another one is its people's.
  if (failure.branch !== failure.repository.defaultBranch)
    return { since: row.at, repair: { state: 'none', reason: `repair tasks only work on ${failure.repository.defaultBranch}` } };

  let repair = await repairOf(store, row.projectId, row.eventKey);
  // Its repair ended and the branch failed again since: that run's repair is
  // the one to wait for. The webhook starts it, except for a run a newer
  // commit superseded; then it is asked for here. A run from before the repair
  // ended says nothing about it.
  if ((repair?.state === 'finished' || repair?.state === 'none') && failure.onBranch && eventKey !== row.eventKey) {
    let next = await repairOf(store, row.projectId, eventKey);
    const endedAt = repair.state === 'finished' ? (await store.taskMetadata(repair.taskId))?.statusChangedAt : undefined;
    const failedSince = endedAt !== undefined && Date.parse(failure.run.createdAt) > endedAt;
    if (next || failedSince) {
      const moved: FailureRow = { ...row, eventKey };
      if (!(await store.kvCompareAndSet(key, stored, JSON.stringify(moved)))) {
        row = parse<FailureRow>(await store.kvGet(key)) ?? moved;
        next = await repairOf(store, row.projectId, row.eventKey);
      } else row = moved;
      repair = next;
    }
  }
  if (!repair) {
    // Only ever this look's own event: another look's was asked for by it.
    const event = failureEvent(failure, row.projectId);
    if (workflowFailureKey(event.payload) === row.eventKey)
      await store.kvClaim(askKey(row.projectId, row.eventKey), JSON.stringify({ at: now, state: 'asked', event } satisfies AskRow));
    repair = { state: 'starting' };
  }
  return { repair, since: row.at };
}

/** Whether people must hear of it now: nobody could be put on it, or it has
 * lasted too long. True once per repository and failure, whichever pull
 * requests show it and in whatever combination. */
export async function claimSharedFailureNotice(store: Store, failure: SharedFailure,
  state: { repair: SharedRepair; since: number }, now = Date.now()): Promise<boolean> {
  if (state.repair.state !== 'none' && now - state.since < SHARED_FAILURE_NOTICE_AFTER_MS) return false;
  let fresh = false;
  for (const signature of new Set(failure.signatures)) {
    const key = `${TOLD}${hash(failure.repository.id, failure.branch, String(failure.lastPassedRunId), signature)}`;
    if (await store.kvClaim(key, JSON.stringify({ at: now }))) fresh = true;
  }
  return fresh;
}

/** Whether this task, or one it is a sub-task of, is the repair of this
 * workflow. Its pull request never waits for the target: it is the fix. */
export async function repairsWorkflow(store: Store, task: TaskRecord, repository: string, workflow: string): Promise<boolean> {
  let current: TaskRecord | undefined = task;
  for (let depth = 0; current && depth < 10; depth++) {
    const trigger = current.params?.trigger as { type?: string; payload?: Record<string, unknown> } | undefined;
    if (trigger?.type === 'github.workflow.failed' && trigger.payload?.workflow === workflow
      && String(trigger.payload?.repository ?? '').toLowerCase() === repository.toLowerCase()) return true;
    current = current.parentTaskId ? await store.taskMetadata(current.parentTaskId) : undefined;
  }
  return false;
}

/**
 * The main process's half: records the event each ask names and sees that it
 * reaches a task that starts on it. Idempotent, so a crash repeats it harmlessly.
 */
export class SharedCiRepairs {
  constructor(private deps: {
    store: Store;
    github: Pick<GithubEvents, 'recordFailures'>;
    scheduler: Pick<TriggerScheduler, 'offerProjectEventTo'>;
    now?: () => number;
  }) {}

  async run(): Promise<void> {
    const now = this.deps.now?.() ?? Date.now();
    for (const { key, value } of await this.deps.store.kvEntries(PREFIX)) {
      const row = parse<{ at: number }>(value);
      if (!row || now - row.at > FORGET_AFTER_MS) { await this.deps.store.kvDelete(key); continue; }
      if (!key.startsWith(ASK) || (row as AskRow).state !== 'asked') continue;
      try {
        if (await this.start((row as AskRow).event))
          await this.deps.store.kvCompareAndSet(key, value, JSON.stringify({ ...row, state: 'handled' }));
      } catch (error) {
        console.warn('[karmax] could not start the repair of a shared CI failure:', error instanceof Error ? error.message : error);
      }
    }
  }

  /** False: try again on the next run. */
  private async start(failure: GithubProjectWebhookEvent): Promise<boolean> {
    const { store, github, scheduler } = this.deps;
    const { projectId } = failure;
    if (!(await store.getProject(projectId))) return true;
    const key = workflowFailureKey(failure.payload);
    // The webhook may have recorded it meanwhile (a repeat would be counted as another failure).
    if (!(await store.projectEventByKey(projectId, 'github', key))) await github.recordFailures([failure]);
    const event = await store.projectEventByKey(projectId, 'github', key);
    if (!event) return true;
    let takers = (await store.listArmedTasks()).filter((task) => task.projectId === projectId && startsOn(task, event));
    if (!takers.length) {
      // Its trigger is off: the project's own repair series still runs for this
      // one failure, with its prompt, agents and permissions. A series that was
      // deleted (or archived) stays gone, and people are told instead.
      const series = await store.taskMetadata((await store.kvGet(recoverySeriesKey(projectId))) ?? '');
      takers = series?.projectId === projectId && series.params?.repeatable && !series.params.archived ? [series] : [];
    }
    for (const taker of takers) if (!(await scheduler.offerProjectEventTo(taker, event))) return false;
    return true;
  }
}
