import type { Store } from '../store/db.js';
import type { KarmaxEvent, TaskNeeds } from '../domain/types.js';
import { DEFAULT_URGENCY, urgencyRank } from '../domain/types.js';
import { DECISION_KIND_NAMES } from '../domain/decision-kinds.js';
import type { RequestRecord } from '../domain/task-asks.js';
import { taskRequests } from './task-asks.js';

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
 * A task's open requests: the one "still asks someone" rule. Open is the
 * request's own record saying so (pending and not ignored; a spend waiting on
 * approval or funding; an app connection requested or connecting; an MCP
 * question unanswered…), whatever events were recorded.
 */
export async function openRequests(store: Store, organizationId: string, taskId: string): Promise<RequestRecord[]> {
  return (await taskRequests(store, organizationId, taskId)).filter((request) => request.state === 'open');
}

/** Order kinds as the catalogue lists them (src/domain/decision-kinds.ts), a step last. */
function orderKinds(kinds: Iterable<string>): string[] {
  const set = new Set(kinds);
  return [...DECISION_KIND_NAMES.filter((kind) => set.has(kind)), ...(set.has('step') ? ['step'] : [])];
}

/** What `taskId` needs from people now, or undefined for nothing. */
export async function computeTaskNeeds(store: Store, taskId: string): Promise<{ needs?: TaskNeeds; scope?: { projectId: string; organizationId: string } }> {
  const task = await store.taskMetadataAsync(taskId).catch(() => undefined);
  if (!task) return {};
  const organizationId = (await store.getProject(task.projectId).catch(() => undefined))?.organizationId ?? 'org_personal';
  const scope = { projectId: task.projectId, organizationId };
  if (SETTLED.has(String(task.lastView?.status ?? ''))) return { scope };
  const requests = await openRequests(store, organizationId, taskId);
  const steps = await store.openStatusStepCount(taskId).catch(() => 0);
  if (!requests.length && !steps) return { scope };
  const urgencies = requests.length ? await store.requestUrgencies(taskId).catch(() => new Map<string, number>()) : new Map<string, number>();
  const asking = requests.filter((request) => !request.step);
  const urgency = Math.max(
    ...requests.map((request) => urgencies.get(request.id) ?? urgencyRank(DEFAULT_URGENCY['approval-requested'])),
    // A Status card's step asks no louder than normal; a request, as it was asked.
    ...(steps ? [urgencyRank('normal')] : []));
  return { scope, needs: { kinds: orderKinds([...asking.map((request) => request.kind), ...(steps || asking.length < requests.length ? ['step'] : [])]),
    open: asking.length, urgency } };
}

/** The event types after which a task's requests or steps may have opened or closed. */
const NEEDS_EVENT = /\.approval-(?:requested|resolved|dismissed)$|^connection\.(?:requested|resolved|updated|dismissed)$|^mcp\.elicitation-(?:requested|resolved|dismissed)$|^spend\.|^review\.updated$|^status\.updated$|^ask\.(?:dismissed|withdrawn)$|^task\.(?:cancelled|deleted)$/;
export function affectsNeeds(event: Pick<KarmaxEvent, 'type' | 'payload'>): boolean {
  if (event.type === 'view.updated') return SETTLED.has(String((event.payload as Record<string, unknown> | undefined)?.status ?? ''));
  return NEEDS_EVENT.test(event.type);
}

/**
 * Keeps `task_needs` current: on each event that may open or close a request
 * (and each Status card write: `refresh`), it reads the task's requests again,
 * writes what it needs, and drops its approval rows from people's For me once
 * nothing asks them. One read per task at a time; events that arrive meanwhile
 * make one more.
 */
export class TaskNeedsWatch {
  private running = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private listeners = new Set<(taskId: string, scope: { projectId: string; organizationId: string }) => void>();

  constructor(private readonly store: Store) {}

  /** Told when a task's needs changed (the gateway's change notice: open pages read it again). */
  onChange(listener: (taskId: string, scope: { projectId: string; organizationId: string }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  note(event: Pick<KarmaxEvent, 'type' | 'payload' | 'taskId'>): void {
    if (event.taskId && affectsNeeds(event)) void this.refresh(event.taskId).catch((error) =>
      console.warn(`  • Task needs of ${event.taskId} not read (the next change reads them): ${error instanceof Error ? error.message : String(error)}`));
  }

  /** Read `taskId`'s needs again now; resolves once they are written. */
  refresh(taskId: string): Promise<void> {
    const current = this.running.get(taskId);
    if (current) { this.again.add(taskId); return current; }
    const run = (async () => {
      try {
        do {
          this.again.delete(taskId);
          await this.apply(taskId);
        } while (this.again.has(taskId));
      } finally { this.running.delete(taskId); }
    })();
    this.running.set(taskId, run);
    return run;
  }

  /**
   * Resolves once the reads under way for `taskIds` (all of them when none are
   * given) are written, so a page read right after a request is made or decided
   * shows it: read-your-writes without making every event wait for its write.
   */
  async settled(taskIds?: Iterable<string>): Promise<void> {
    const runs = taskIds ? [...taskIds].map((id) => this.running.get(id)).filter((run): run is Promise<void> => !!run) : [...this.running.values()];
    if (runs.length) await Promise.allSettled(runs);
  }

  /** Write one task's needs; returns how many approval rows it dropped. */
  async apply(taskId: string): Promise<{ changed: boolean; dropped: number; organizationId?: string }> {
    const { needs, scope } = await computeTaskNeeds(this.store, taskId);
    if (!scope) {
      // Deleted: nothing of it should ask anyone.
      const changed = await this.store.setTaskNeeds(taskId, { projectId: '', organizationId: '' }, undefined);
      return { changed, dropped: await this.store.dischargeClosedRequestRows(taskId) };
    }
    const changed = await this.store.setTaskNeeds(taskId, scope, needs);
    const dropped = await this.store.dischargeClosedRequestRows(taskId);
    if (changed || dropped) for (const listener of this.listeners) {
      try { listener(taskId, scope); } catch { /* a listener's failure is its own */ }
    }
    return { changed, dropped, organizationId: scope.organizationId };
  }

  /**
   * Boot: read again every task that has needs, an approval row, or an approval
   * ask in the last 60 days, so rows an older build left (a request closed with
   * no event, as #1566's) go, and every list says the same as its records.
   * Returns, per organization, how many tasks' needs it rewrote and how many
   * approval rows it dropped.
   */
  async repair(now = Date.now()): Promise<Record<string, { tasks: number; rowsDropped: number }>> {
    const out: Record<string, { tasks: number; rowsDropped: number }> = {};
    for (const taskId of await this.store.taskNeedsCandidates(now - 60 * 86_400_000)) {
      const result = await this.apply(taskId).catch(() => undefined);
      if (!result || (!result.changed && !result.dropped)) continue;
      const entry = out[result.organizationId ?? '(deleted)'] ??= { tasks: 0, rowsDropped: 0 };
      if (result.changed) entry.tasks += 1;
      entry.rowsDropped += result.dropped;
    }
    return out;
  }
}
