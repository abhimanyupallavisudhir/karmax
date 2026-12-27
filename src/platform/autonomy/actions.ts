/**
 * "What agents did as you" (wiki features/autonomy § What agents did as you):
 * every consequential action an agent took for a person without asking —
 * decide()'s allow of any row but Read on an outward action, whatever the
 * surface — and every change an agent made to the person's settings (a
 * tightening: agents never loosen, features/autonomy § Decisions 6).
 *
 * Writing never slows decide(): `record` only queues the row (and returns its
 * id at once); a timer writes the queue in one transaction (`FLUSH_MS`), and
 * every read flushes first, so a reader always sees what was recorded. A row
 * still queued when the process dies is lost (at most `FLUSH_MS` of actions;
 * shutdown flushes). A write that fails drops nothing: its rows go back to the
 * queue and are retried (backing off to 30 s). What is not yet written is
 * bounded (`PENDING_MAX`): past it, decide() waits for room (`room`, at most
 * `ROOM_WAIT_MS`), and it says so loudly; it never drops a row.
 *
 * Undo: a settings change is undone through the tables (`AutonomyTables.undo`:
 * only if nothing changed since, and a loosening undo only by the person). An
 * action elsewhere is undone only where its surface names an inverse once it
 * ran (`undoable`) and registered who carries it out (`onUndo`): nothing is
 * pretended — without both the row says it can't be undone here.
 */
import crypto from 'node:crypto';
import type { AgentActionRow, Store } from '../../store/db.js';
import type { Row } from '../../domain/autonomy.js';
import { ValidationError } from '../errors.js';
import type { AutonomyTables } from './tables.js';

/** Rows are kept 90 days: long enough to notice and look back over a quarter's bill or a month's mail, short enough that the log stays a recent record, not an archive of the person's life. */
export const ACTIONS_KEPT_MS = 90 * 24 * 3600_000;
/** How long a recorded row may wait in memory before it is written (one transaction for all of them). */
export const FLUSH_MS = 250;
const QUEUE_MAX = 500;
/** Rows not yet written (queued or being written) past which decide() waits for the writes to catch up. */
export const PENDING_MAX = 10_000;
/** The longest decide() waits for room; then the action goes on, its row kept beyond the bound (never dropped). */
export const ROOM_WAIT_MS = 10_000;
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** How an action is reversed: a settings version, or an app's inverse its surface named. */
export type UndoHook =
  | { kind: 'settings'; version: number }
  | { kind: 'app'; connection: string; tool: string; args: Record<string, unknown>; label?: string };
/** Who carries out an inverse of one kind (`app`: the gateway's connection tools, phase 2). */
export type UndoExecutor = (row: AgentActionRow & { undo: UndoHook }, by: string) => Promise<void>;

export interface AgentActionInput {
  personId: string; taskId?: string; organizationId?: string;
  /** The root of the task's tree (the burst brake counts the tree as one). */
  rootId?: string;
  surface: string; row?: Row; place?: string; what: string;
  amount?: { minor: number; currency: string }; recipients?: string[];
  /** How many of `recipients` were new to the person's agents (the burst brake). */
  fresh?: number;
  /** `approval`: a person's (or their Authorizer's) answer granted it where the table asks (Autonomy.used). */
  via: 'table' | 'exception' | 'intent' | 'sharing' | 'settings' | 'approval';
  by?: string; undo?: UndoHook; at?: number;
}

/** A row as the API and Profile → Autonomy show it. */
export interface AgentAction extends Omit<AgentActionRow, 'undo' | 'fresh'> {
  undo?: { kind: string; label?: string };
  /** Undo can be pressed now (an inverse is named and someone carries it out, and it was not undone). */
  undoable: boolean;
}

const MAX_RECIPIENTS = 50;
export const normalizeRecipients = (recipients: readonly unknown[] | undefined): string[] =>
  [...new Set((recipients ?? []).filter((r): r is string => typeof r === 'string' && !!r.trim()).map((r) => r.trim().toLowerCase().slice(0, 200)))].slice(0, MAX_RECIPIENTS);

export class AgentActions {
  private queue: AgentActionRow[] = [];
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  /** Rows taken from the queue whose write has not finished: still counted, so no reader waits on a write. */
  private inflight: AgentActionRow[] = [];
  private executors = new Map<string, UndoExecutor>();
  private seq = 0;
  private failures = 0;
  private retry: NodeJS.Timeout | undefined;
  private warned = 0;
  private closed = false;

  constructor(private store: Pick<Store, 'appendAgentActions' | 'agentActions' | 'agentAction' | 'setAgentActionUndo' | 'markAgentActionUndone'
    | 'clearAgentActionUndone' | 'pruneAgentActions' | 'agentActionsWindow' | 'knownAgentRecipients'>,
    private options: { now?: () => number; tables?: AutonomyTables; pendingMax?: number; retryMs?: number } = {}) {}

  /** Rows recorded and not yet written. */
  get pending(): number { return this.queue.length + this.inflight.length; }
  /** The writes are behind by the bound: decide() waits for room. */
  get full(): boolean { return this.pending >= (this.options.pendingMax ?? PENDING_MAX); }

  /** Wait (at most ROOM_WAIT_MS) until the writes are under the bound again. */
  async room(): Promise<void> {
    const until = Date.now() + ROOM_WAIT_MS;
    while (this.full && Date.now() < until) {
      this.loud(`decide() waits for room: ${this.pending} agent actions are not yet written`);
      void this.flush();
      await Promise.race([this.writing, new Promise((resolve) => setTimeout(resolve, this.options.retryMs ?? RETRY_MS))]);
    }
    if (this.full) this.loud(`${this.pending} agent actions are still not written after ${ROOM_WAIT_MS / 1000} s: kept in memory, going on`);
  }

  /** Said at most every 10 s (a stalled database would say it on every action). */
  private loud(text: string) {
    if (Date.now() - this.warned < 10_000) return;
    this.warned = Date.now();
    console.error(`[autonomy] ${text}`);
  }

  private now() { return this.options.now?.() ?? Date.now(); }

  /** Ids sort by time, then by order recorded (the cursor's tie-break). */
  private id(at: number) {
    this.seq = (this.seq + 1) % 1_679_616;
    return `aa_${at.toString(36).padStart(9, '0')}${this.seq.toString(36).padStart(4, '0')}${crypto.randomBytes(3).toString('hex')}`;
  }

  /** Queue one row; its id at once. Written within FLUSH_MS (or sooner, by a read or a full queue). */
  record(input: AgentActionInput): string {
    const at = input.at ?? this.now();
    const recipients = normalizeRecipients(input.recipients);
    const row: AgentActionRow = { id: this.id(at), personId: input.personId, at, ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.rootId ? { rootId: input.rootId } : {}),
      ...(input.organizationId ? { organizationId: input.organizationId } : {}), surface: input.surface, ...(input.row ? { row: input.row } : {}),
      ...(input.place ? { place: input.place.slice(0, 300) } : {}), what: input.what.replace(/\s+/g, ' ').trim().slice(0, 300),
      ...(input.amount ? { amount: input.amount } : {}), ...(recipients.length ? { recipients } : {}), ...(input.fresh ? { fresh: input.fresh } : {}),
      via: input.via, ...(input.by ? { by: input.by } : {}), ...(input.undo ? { undo: input.undo as Record<string, unknown> } : {}) };
    this.queue.push(row);
    if (this.queue.length >= QUEUE_MAX) void this.flush();
    else if (!this.timer) { this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, FLUSH_MS); this.timer.unref?.(); }
    return row.id;
  }

  /** Write what is queued (in order; one write at a time). */
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const rows = this.queue.splice(0);
    this.inflight.push(...rows);
    this.writing = this.writing.then(async () => {
      try {
        if (rows.length) await this.store.appendAgentActions(rows);
        this.failures = 0;
      } catch (error) {
        // Nothing is dropped: back to the front of the queue (older than whatever came since), retried with a back-off.
        this.queue.unshift(...rows);
        this.failures++;
        this.loud(`could not write ${rows.length} agent actions (${this.pending} waiting; retrying): ${error instanceof Error ? error.message : String(error)}`);
        if (!this.retry && !this.closed) {
          const delay = Math.min((this.options.retryMs ?? RETRY_MS) * 2 ** (this.failures - 1), RETRY_MAX_MS);
          this.retry = setTimeout(() => { this.retry = undefined; void this.flush(); }, delay);
          this.retry.unref?.();
        }
      } finally {
        if (rows.length) { const done = new Set(rows); this.inflight = this.inflight.filter((row) => !done.has(row)); }
      }
    });
    return this.writing;
  }

  /** Shutdown: write what is left, once (no retry after it: the store is closing). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    await this.flush();
  }

  /** Register who carries out inverses of one kind (`app`). */
  onUndo(kind: string, executor: UndoExecutor): () => void {
    this.executors.set(kind, executor);
    return () => { if (this.executors.get(kind) === executor) this.executors.delete(kind); };
  }

  /** The surface names how a logged action is reversed, once it ran (e.g. the sent message's id). */
  async undoable(id: string, undo: UndoHook): Promise<void> {
    const queued = this.queue.find((row) => row.id === id);
    if (queued) { queued.undo = undo as Record<string, unknown>; return; }
    await this.flush();
    await this.store.setAgentActionUndo(id, undo);
  }

  private view(row: AgentActionRow): AgentAction {
    const { undo, fresh: _fresh, ...rest } = row;
    const hook = undo as UndoHook | undefined;
    const can = !!hook && !row.undone && (hook.kind === 'settings' ? !!this.options.tables : this.executors.has(hook.kind));
    return { ...rest, ...(hook ? { undo: { kind: hook.kind, ...(hook.kind === 'app' && hook.label ? { label: hook.label } : {}) } } : {}), undoable: can };
  }

  /** One page of a person's log, newest first; `cursor` is the previous page's `next`. */
  async list(personId: string, filter: { task?: string; organizationId?: string; surface?: string; row?: string; since?: number; cursor?: string; limit?: number } = {}):
    Promise<{ actions: AgentAction[]; next?: string }> {
    await this.flush();
    const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
    const before = cursorOf(filter.cursor);
    const rows = await this.store.agentActions(personId, { ...(filter.task ? { taskId: filter.task } : {}), ...(filter.organizationId ? { organizationId: filter.organizationId } : {}), ...(filter.surface ? { surface: filter.surface } : {}),
      ...(filter.row ? { row: filter.row } : {}), ...(filter.since !== undefined ? { since: filter.since } : {}), ...(before ? { before } : {}), limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { actions: page.map((row) => this.view(row)), ...(rows.length > limit && last ? { next: Buffer.from(`${last.at}:${last.id}`).toString('base64url') } : {}) };
  }

  async get(personId: string, id: string): Promise<AgentAction | undefined> {
    await this.flush();
    const row = await this.store.agentAction(personId, id);
    return row ? this.view(row) : undefined;
  }

  /**
   * Undo one of a person's logged actions: a settings change through the tables (refused if the
   * table changed since, or if it would loosen and `mayLoosen` is false), an app action through
   * its surface's inverse. Claimed once (two clicks undo it once).
   */
  async undo(personId: string, id: string, who: { by: string; mayLoosen: boolean }): Promise<AgentAction> {
    await this.flush();
    const row = await this.store.agentAction(personId, id);
    if (!row) throw new ValidationError('No such action of yours');
    if (row.undone) throw new ValidationError('This was already undone');
    const hook = row.undo as UndoHook | undefined;
    const executor = hook && hook.kind !== 'settings' ? this.executors.get(hook.kind) : undefined;
    if (!hook || (hook.kind === 'settings' ? !this.options.tables : !executor)) throw new ValidationError('This can’t be undone here: the site or app offers no way back');
    if (hook.kind === 'settings') {
      // The tables refuse (and nothing is marked) when it changed since, or when this undo would loosen and who may not.
      await this.options.tables!.undo({ kind: 'user', id: personId }, hook.version, who);
      await this.store.markAgentActionUndone(personId, id, who.by, this.now());
    } else {
      if (!(await this.store.markAgentActionUndone(personId, id, who.by, this.now()))) throw new ValidationError('This was already undone');
      try { await executor!({ ...row, undo: hook }, who.by); }
      catch (error) { await this.store.clearAgentActionUndone(personId, id); throw error; }
    }
    return this.view((await this.store.agentAction(personId, id))!);
  }

  /** Retention: rows older than ACTIONS_KEPT_MS go; how many. */
  async prune(): Promise<number> {
    await this.flush();
    return this.store.pruneAgentActions(this.now() - ACTIONS_KEPT_MS);
  }

  /**
   * The burst brake's view of one task tree's recent actions (by its root), written or queued: the queue is read first, then
   * every write under way is awaited, then the store (a row moves from the queue to a write, never back).
   */
  async window(personId: string, root: string, since: number): Promise<Array<{ at: number; fresh: number; recipients?: string[] }>> {
    // Not yet written (queued, or being written) first, then the table: a row is in one or the other, never neither.
    const queued = [...this.queue, ...this.inflight].filter((row) => row.personId === personId && row.rootId === root && row.at >= since && row.surface !== 'settings');
    // More than the brake's threshold is all it needs to know (a tree with its brake off may have thousands).
    const written = await this.store.agentActionsWindow(personId, root, since, 200);
    const ids = new Set(written.map((row) => row.id));
    return [...written, ...queued.filter((row) => !ids.has(row.id)).map((row) => ({ id: row.id, at: row.at, fresh: row.fresh ?? 0, ...(row.recipients ? { recipients: row.recipients } : {}) }))];
  }

  /** Which of `recipients` the person's agents already wrote to (written or queued). */
  async known(personId: string, recipients: string[]): Promise<Set<string>> {
    if (!recipients.length) return new Set();
    const out = new Set<string>();
    for (const row of [...this.queue, ...this.inflight]) if (row.personId === personId) for (const r of row.recipients ?? []) if (recipients.includes(r)) out.add(r);
    for (const r of await this.store.knownAgentRecipients(personId, recipients)) out.add(r);
    return out;
  }
}

function cursorOf(cursor?: string): { at: number; id: string } | undefined {
  if (!cursor) return undefined;
  const text = Buffer.from(cursor, 'base64url').toString();
  const colon = text.indexOf(':');
  const at = Number(text.slice(0, colon));
  return colon > 0 && Number.isFinite(at) ? { at, id: text.slice(colon + 1) } : undefined;
}
