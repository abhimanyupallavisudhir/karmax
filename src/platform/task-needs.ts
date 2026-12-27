import type { Store } from '../store/db.js';
import type { KarmaxEvent, TaskNeeds } from '../domain/types.js';
import { DEFAULT_URGENCY, urgencyRank } from '../domain/types.js';
import { DECISION_KIND_NAMES } from '../domain/decision-kinds.js';
import type { RequestRecord } from '../domain/task-asks.js';
import { activeHold, readRequestHold, requestHoldKey } from '../domain/authorizer-hold.js';
import { taskRequests, type TaskRequestsOptions } from './task-asks.js';

/**
 * What a task waits on from people, one answer for every place that says it
 * (wiki features/task-status § One label): the task list's rows, the task
 * page's header, the organization's approval counts, and whether a person's
 * For me still lists the task for a request.
 *
 * It is read from the requests' own records (`taskRequests`, the Status card's
 * Needs-you source), never from the events that announced or closed them: an
 * organization card's approval recorded no closing event, and #1566 stayed
 * "Needs you: approval" in For me for good while its page said it was waiting
 * on a timer. Reading every request table per row would be slow, so it is
 * written when a request opens or closes (`TaskNeedsWatch`), as `task_needs`,
 * and every list reads that one small table.
 */

/** A task that is done or cancelled waits on nobody: its requests are settled with it (SETTLES_REQUESTS). */
const SETTLED = new Set(['done', 'cancelled']);

/**
 * A task's open requests: the one "still asks someone" rule, for its label,
 * its Status card, the agent's wait (openTaskRequests) and For me. Open is the
 * request's own record saying so (pending and not put off; a spend waiting on
 * approval or funding; an app connection requested or connecting; an MCP
 * question unanswered and not expired…), whatever events were recorded.
 * `strict` fails on a failed read rather than reading it as none.
 */
export async function openRequests(store: Store, organizationId: string, taskId: string,
  options: TaskRequestsOptions = { lean: true }): Promise<RequestRecord[]> {
  return (await taskRequests(store, organizationId, taskId, undefined, undefined, { lean: true, ...options }))
    .filter((request) => request.state === 'open');
}

/** Order kinds as the catalogue lists them (src/domain/decision-kinds.ts), a step last. */
function orderKinds(kinds: Iterable<string>): string[] {
  const set = new Set(kinds);
  return [...DECISION_KIND_NAMES.filter((kind) => set.has(kind)), ...(set.has('step') ? ['step'] : [])];
}

/**
 * What `taskId` needs from people now (undefined: nothing), and its open
 * requests. Every read must succeed: a failed one throws, never reads as
 * "nothing open" (that would clear the task's label and its For me rows).
 */
export async function computeTaskNeeds(store: Store, taskId: string): Promise<{ needs?: TaskNeeds; scope?: { projectId: string; organizationId: string }; open: RequestRecord[] }> {
  const task = await store.taskMetadataAsync(taskId);
  if (!task) return { open: [] };
  const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const scope = { projectId: task.projectId, organizationId };
  if (SETTLED.has(String(task.lastView?.status ?? ''))) return { scope, open: [] };
  const requests = await openRequests(store, organizationId, taskId, { strict: true });
  const steps = await store.openStatusStepCount(taskId);
  // A question or form its agent asked that people must answer now (Store.unreachedAsk: the ask that
  // For you lists for them), whatever the task waits on meanwhile: a timed ask whose minutes passed,
  // or one asked before the agent paused on a timer, still needs them (the owner, 2026-12-27: such
  // tasks read "Waiting until …" while they waited for him).
  const question = !!(await store.unreachedAsk(taskId, { questionsOnly: true }));
  if (!requests.length && !steps && !question) return { scope, open: [] };
  const urgencies = requests.length ? await store.requestUrgencies(taskId) : new Map<string, number>();
  const asking = requests.filter((request) => !request.step);
  const urgency = Math.max(
    ...requests.map((request) => urgencies.get(request.id) ?? urgencyRank(DEFAULT_URGENCY['approval-requested'])),
    // A Status card's step and a question ask no louder than normal; a request, as it was asked.
    ...(steps || question ? [urgencyRank('normal')] : []));
  // Authorizer first: the requests people are not told of yet, while their Authorizer decides.
  const holds = await Promise.all(asking.map(async (request) => activeHold(readRequestHold(await store.kvGet(requestHoldKey(taskId, request.id))))));
  const until = holds.flatMap((hold) => hold ? [hold.until] : []);
  return { scope, open: requests, needs: { kinds: orderKinds([...asking.map((request) => request.kind), ...(steps || asking.length < requests.length ? ['step'] : []),
    ...(question ? ['question'] : [])]),
    open: asking.length, urgency, ...(until.length ? { held: until.length, heldUntil: Math.min(...until) } : {}) } };
}

/**
 * What a reader who may not act on a task learns of its needs: that it needs
 * someone (and how loudly), never which kinds of request (a spend, a vault
 * item…) nor how many.
 */
export function coarseNeeds(needs: TaskNeeds): TaskNeeds {
  return { kinds: needs.open ? [] : needs.kinds.filter((kind) => kind === 'question' || kind === 'step'), open: needs.open ? 1 : 0, urgency: needs.urgency };
}

/** The event types after which a task's requests or steps may have opened or closed (its questions: Store.onAsksMayChange). */
const NEEDS_EVENT = /\.approval-(?:requested|resolved|dismissed)$|^connection\.(?:requested|resolved|updated|dismissed)$|^mcp\.elicitation-(?:requested|resolved|dismissed)$|^spend\.|^review\.updated$|^status\.updated$|^ask\.(?:dismissed|withdrawn|unreached)$|^task\.(?:cancelled|deleted)$|^avatar\.decision-(?:called|missing)$/;
export function affectsNeeds(event: Pick<KarmaxEvent, 'type' | 'payload'>): boolean {
  if (event.type === 'view.updated') return SETTLED.has(String((event.payload as Record<string, unknown> | undefined)?.status ?? ''));
  return NEEDS_EVENT.test(event.type);
}

/** One task's write: whether its needs changed, how many approval rows it dropped, its organization. */
export interface NeedsWrite { changed: boolean; dropped: number; organizationId?: string }

/** Retries after a failed read: 5 s, 30 s, 2 min, then every 10 min until a read succeeds or a newer change reads it. */
const RETRY_MS = [5_000, 30_000, 120_000, 600_000];

/** How long a read waits for needs writes already under way before it serves what is stored. */
export const SETTLE_WAIT_MS = 200;

/**
 * Keeps `task_needs` current: on each event that may open or close a request
 * (and each Status card write: `refresh`), it reads the task's requests again,
 * writes what it needs, and drops the approval rows of people's For me that no
 * open request stands behind. One read per task at a time (repair included);
 * events that arrive meanwhile make one more. A failed read writes nothing and
 * drops nothing: it is retried.
 */
export class TaskNeedsWatch {
  private running = new Map<string, Promise<NeedsWrite>>();
  private again = new Set<string>();
  private retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Failed reads in a row, per task: how long its next retry waits. */
  private failures = new Map<string, number>();
  /** Each task's organization as last read: which runs an organization's list waits for. */
  private organizations = new Map<string, string>();
  private listeners = new Set<(taskId: string, scope: { projectId: string; organizationId: string }) => void>();
  private closed = false;

  constructor(private readonly store: Store, private readonly options: { retryMs?: readonly number[] } = {}) {}

  /** Told when a task's needs changed (the gateway's change notice: open pages read it again). */
  onChange(listener: (taskId: string, scope: { projectId: string; organizationId: string }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  note(event: Pick<KarmaxEvent, 'type' | 'payload' | 'taskId'>): void {
    if (event.taskId && affectsNeeds(event)) void this.refresh(event.taskId).catch(() => { /* retried (refresh) */ });
  }

  /**
   * Read `taskId`'s needs again now; resolves once they are written, with what
   * every pass of this run wrote. A read that fails rejects, and is retried later.
   */
  refresh(taskId: string): Promise<NeedsWrite> {
    const current = this.running.get(taskId);
    if (current) { this.again.add(taskId); return current; }
    const pending = this.retries.get(taskId);
    if (pending) { clearTimeout(pending); this.retries.delete(taskId); }
    const run = (async () => {
      const total: NeedsWrite = { changed: false, dropped: 0 };
      try {
        do {
          this.again.delete(taskId);
          const one = await this.apply(taskId);
          total.changed ||= one.changed; total.dropped += one.dropped;
          if (one.organizationId) total.organizationId = one.organizationId;
        } while (this.again.has(taskId));
        this.failures.delete(taskId);
        return total;
      } catch (error) {
        this.again.delete(taskId);
        const attempt = (this.failures.get(taskId) ?? 0) + 1;
        this.failures.set(taskId, attempt);
        this.retryLater(taskId, attempt, error);
        throw error;
      } finally { this.running.delete(taskId); }
    })();
    this.running.set(taskId, run);
    return run;
  }

  private retryLater(taskId: string, attempt: number, error: unknown): void {
    if (this.closed) return;
    const steps = this.options.retryMs ?? RETRY_MS;
    const delay = steps[Math.min(attempt - 1, steps.length - 1)]!;
    console.warn(`  • Task needs of ${taskId} not read (retried in ${Math.round(delay / 1000)} s): ${error instanceof Error ? error.message : String(error)}`);
    const timer = setTimeout(() => {
      if (this.retries.get(taskId) !== timer) return;
      this.retries.delete(taskId);
      void this.refresh(taskId).catch(() => { /* retried again, later */ });
    }, delay);
    timer.unref?.();
    this.retries.set(taskId, timer);
  }

  /** Stop retrying (shutdown, tests). */
  close(): void {
    this.closed = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  /**
   * Waits, at most `waitMs`, for the writes under way for `taskIds` (or, given
   * an organization, its tasks'), so a page read right after a request is made
   * or decided shows it: read-your-writes without making events wait for their
   * write, and without a list read ever waiting on a stream of changes.
   */
  async settled(scope: Iterable<string> | { organizationId: string }, waitMs = SETTLE_WAIT_MS): Promise<void> {
    const ids = Symbol.iterator in Object(scope) ? new Set(scope as Iterable<string>) : undefined;
    const organizationId = ids ? undefined : (scope as { organizationId: string }).organizationId;
    const runs = [...this.running].filter(([taskId]) => ids ? ids.has(taskId)
      : (this.organizations.get(taskId) ?? organizationId) === organizationId).map(([, run]) => run);
    if (!runs.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(runs), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
  }

  /**
   * Write one task's needs and drop the approval rows no open request stands
   * behind. Not serialised: call it through `refresh`.
   */
  private async apply(taskId: string): Promise<NeedsWrite> {
    // Only rows seen before the records are read may be dropped by this pass (Store.dischargeClosedRequestRows).
    const seen = await this.store.approvalRowsOf(taskId);
    const { needs, scope, open } = await computeTaskNeeds(this.store, taskId);
    if (!scope) {
      // Deleted: nothing of it should ask anyone.
      const changed = await this.store.setTaskNeeds(taskId, { projectId: '', organizationId: '' }, undefined);
      this.organizations.delete(taskId);
      return { changed, dropped: await this.store.dischargeClosedRequestRows(taskId, [], seen) };
    }
    this.organizations.set(taskId, scope.organizationId);
    const changed = await this.store.setTaskNeeds(taskId, scope, needs);
    const dropped = await this.store.dischargeClosedRequestRows(taskId, open.filter((request) => !request.step).map((request) => request.id), seen);
    if (changed || dropped) for (const listener of this.listeners) {
      try { listener(taskId, scope); } catch { /* a listener's failure is its own */ }
    }
    return { changed, dropped, organizationId: scope.organizationId };
  }

  /**
   * Boot: read again every task that has needs, an approval row, an open
   * Status step, or an approval ask in the last 60 days, so rows an older build
   * left (a request closed with no event, as #1566's) go, and every list says
   * the same as its records. Each through `refresh`, so it never overwrites a
   * newer live write. Returns, per organization, how many tasks' needs it
   * rewrote and how many approval rows it dropped.
   */
  async repair(now = Date.now()): Promise<Record<string, { tasks: number; rowsDropped: number }>> {
    const out: Record<string, { tasks: number; rowsDropped: number }> = {};
    for (const taskId of await this.store.taskNeedsCandidates(now - 60 * 86_400_000)) {
      const result = await this.refresh(taskId).catch(() => undefined);
      if (!result || (!result.changed && !result.dropped)) continue;
      const entry = out[result.organizationId ?? '(deleted)'] ??= { tasks: 0, rowsDropped: 0 };
      if (result.changed) entry.tasks += 1;
      entry.rowsDropped += result.dropped;
    }
    return out;
  }
}
