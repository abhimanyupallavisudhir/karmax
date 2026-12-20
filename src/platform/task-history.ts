import type { PrincipalRef } from '../domain/types.js';
import { ValidationError, NotFoundError } from './errors.js';
import type { Store } from '../store/db.js';
import { HISTORY_WINDOW_MAX, findTaskSteps, historyEntry, historyStepsBehind, indexTaskHistory, readTaskHistory, searchTaskHistory,
  type HistoryEntry, type HistoryKind, type HistoryTask, type Scrubbing, type StepFindHit } from '../store/task-history.js';

/**
 * search_history / read_history (wiki features/history-search): a task's whole
 * history — its conversation and its agents' steps, every attempt, and the part
 * of a fork's sources it inherited — searched and read from the index in
 * src/store/task-history.ts. Whoever may read a task's conversation may read
 * this; KarmaxApi decides which tasks a scope holds. Every text answered is
 * scrubbed of the secrets of the tasks it came from, once more.
 */

/** A task of a scope: the task asked about, an attempt of it, or a fork's source up to `until`. */
export interface HistoryScopeTask extends HistoryTask { num?: number; attempt?: number; creator?: string }
export interface HistoryScope { named: string; tasks: HistoryScopeTask[] }

/** About what one answer of read_history holds, in characters. */
export const HISTORY_ANSWER_MAX = 60_000;
/** The least of an entry shown before it is cut: the answer's share of each of the most entries a read returns. */
const ENTRY_MIN = Math.floor(HISTORY_ANSWER_MAX / HISTORY_WINDOW_MAX);
const MARKS = /[«»]/g;

export interface HistoryHitView { ref: string; taskId: string; num?: number; attempt?: number; ts: number; kind: HistoryKind; who: string; snippet: string }
export interface HistoryEntryView { ref: string; taskId: string; ts: number; kind: HistoryKind; who: string; text: string }

export const principalName = (who?: PrincipalRef): string | undefined => !who ? undefined
  : who.kind === 'user' ? `user:${who.userId}` : who.kind === 'team' ? `team:${who.teamId}`
  : who.kind === 'avatar' ? `avatar:${who.avatarId}` : `task:${who.taskId}`;

/** A moment as the API takes it: epoch milliseconds or an ISO date. */
export function historyTime(value: string | null | undefined, name: string): number | undefined {
  if (value == null || value === '') return undefined;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) throw new ValidationError(`${name} must be a date (ISO) or epoch milliseconds`);
  return ms;
}

export class TaskHistoryService {
  constructor(private deps: { store: Store; secrets(taskIds: string[]): Promise<Scrubbing> }) {}

  /** Bring each task's index up to date, scrubbed with that task's own secrets. */
  private async index(scope: HistoryScope): Promise<Scrubbing> {
    for (const task of scope.tasks)
      await indexTaskHistory(this.deps.store, task.taskId, await this.deps.secrets([task.taskId]), { creator: task.creator });
    return this.deps.secrets(scope.tasks.map((task) => task.taskId));
  }

  /** A ref as answered: bare for the task asked about, else `<taskId>:<ref>`. */
  private publicRef(scope: HistoryScope, taskId: string, ref: string): string {
    return taskId === scope.named ? ref : `${taskId}:${ref}`;
  }

  private parseRef(scope: HistoryScope, ref: string): { taskId: string; ref: string } {
    const named = ref.match(/^([^:]+):([me]:.+)$/);
    if (named && named[1] !== 'm' && named[1] !== 'e') return { taskId: named[1]!, ref: named[2]! };
    if (!/^[me]:./.test(ref)) throw new ValidationError(`${ref} is not a history ref: refs look like m:<message id> or e:<seq>, as search_history answers them`);
    return { taskId: scope.named, ref };
  }

  async search(scope: HistoryScope, input: { query: string; kind?: HistoryKind; limit?: number }):
    Promise<{ hits: HistoryHitView[]; total: number }> {
    const query = input.query.trim();
    if (!query) throw new ValidationError('Say what to search for (q).');
    const scrubbing = await this.index(scope);
    const { hits, total } = await searchTaskHistory(this.deps.store, scope.tasks, query, { kind: input.kind, limit: input.limit });
    const of = new Map(scope.tasks.map((task) => [task.taskId, task]));
    return { total, hits: hits.map((hit) => {
      const task = of.get(hit.taskId);
      // A highlight inside a secret would hide it from the scrubber: such a snippet loses its highlights.
      const plain = hit.snippet.replace(MARKS, '');
      const scrubbed = scrubbing.scrub(plain);
      return { ref: this.publicRef(scope, hit.taskId, hit.ref), taskId: hit.taskId,
        ...(task?.num != null ? { num: task.num } : {}), ...(task?.attempt ? { attempt: task.attempt } : {}),
        ts: hit.ts, kind: hit.kind, who: scrubbing.scrub(hit.who), snippet: scrubbed === plain ? hit.snippet : scrubbed };
    }) };
  }

  /** Bringing a task's steps into the index, once at a time per task: finds typed in a row share it. */
  private stepIndexing = new Map<string, Promise<unknown>>();

  /**
   * Find in one task's steps (wiki features/conversation-find): the console's
   * find bar with Tool calls and/or Reasoning ticked. Only steps new since the
   * last find are indexed (and only then are its secrets read); the
   * conversation is the console's to search.
   */
  async findSteps(taskId: string, input: { query: string; words: boolean; tools: boolean }): Promise<{ hits: StepFindHit[]; more: boolean }> {
    if (!input.query.trim()) throw new ValidationError('Say what to find (q).');
    if (await historyStepsBehind(this.deps.store, taskId)) {
      let indexing = this.stepIndexing.get(taskId);
      if (!indexing) {
        indexing = (async () => indexTaskHistory(this.deps.store, taskId, await this.deps.secrets([taskId]), { conversation: false }))()
          .finally(() => this.stepIndexing.delete(taskId));
        this.stepIndexing.set(taskId, indexing);
      }
      await indexing;
    }
    return findTaskSteps(this.deps.store, taskId, input.query, { words: input.words, tools: input.tools });
  }

  async read(scope: HistoryScope, input: { around?: string; before?: number; after?: number; from?: number; to?: number; last?: number;
    limit?: number; ref?: string; offset?: number; kind?: HistoryKind }): Promise<{ entries: HistoryEntryView[]; more: { before: boolean; after: boolean } }> {
    const scrubbing = await this.index(scope);
    const view = (entry: HistoryEntry): HistoryEntryView => ({ ref: this.publicRef(scope, entry.taskId, entry.ref), taskId: entry.taskId,
      ts: entry.ts, kind: entry.kind, who: scrubbing.scrub(entry.who), text: scrubbing.scrub(entry.text) });
    if (input.ref) {
      const at = this.parseRef(scope, input.ref);
      const entry = await historyEntry(this.deps.store, scope.tasks, at.taskId, at.ref);
      if (!entry) throw new NotFoundError(`No entry ${input.ref} in this task's history`);
      const whole = view(entry);
      const offset = Math.max(0, Math.floor(input.offset ?? 0));
      const rest = whole.text.length - offset - HISTORY_ANSWER_MAX;
      return { entries: [{ ...whole, text: whole.text.slice(offset, offset + HISTORY_ANSWER_MAX)
        + (rest > 0 ? `\n[… ${rest} more characters; read on with ref=${whole.ref} offset=${offset + HISTORY_ANSWER_MAX}]` : '') }],
      more: { before: false, after: false } };
    }
    const window = input.around ? { around: this.parseRef(scope, input.around), before: input.before, after: input.after }
      : input.from !== undefined || input.to !== undefined ? { from: input.from, to: input.to, limit: input.limit }
      : { last: input.last ?? 20 };
    const read = await readTaskHistory(this.deps.store, scope.tasks, window, input.kind);
    if (!read.found) throw new NotFoundError(`No entry ${input.around} in this task's history`);
    const entries = read.entries.map(view);
    // Bounded: each entry gets its share of the answer, and says how to read the rest.
    const share = Math.max(ENTRY_MIN, Math.floor(HISTORY_ANSWER_MAX / Math.max(1, entries.length)));
    return { more: read.more, entries: entries.map((entry) => entry.text.length <= share ? entry : { ...entry,
      text: `${entry.text.slice(0, share)}\n[… ${entry.text.length - share} more characters; read on with ref=${entry.ref} offset=${share}]` }) };
  }
}
