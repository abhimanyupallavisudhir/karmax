/**
 * "What agents did as you" (wiki features/simple-permissions § What agents did
 * as you): what agents did with a person's identity — a site of their own
 * browser, a vault item or an app account borrowed (its first use per task), a
 * write through one of their app accounts, a payment with their card — and
 * what was approved automatically for them ("Approve all I hold").
 *
 * Writing never slows the action: `record` only queues the row (and returns
 * its id at once); a timer writes the queue in one transaction (`FLUSH_MS`),
 * and every read flushes first. A row still queued when the process dies is
 * lost (at most `FLUSH_MS` of rows; shutdown flushes). A write that fails
 * drops nothing: its rows go back to the queue and are retried (backing off to
 * 30 s).
 */
import crypto from 'node:crypto';
import type { AgentActionRow, Store } from '../store/db.js';

/** Rows are kept 90 days. */
export const ACTIONS_KEPT_MS = 90 * 24 * 3600_000;
/** How long a recorded row may wait in memory before it is written. */
export const FLUSH_MS = 250;
const QUEUE_MAX = 500;
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;

export interface AgentActionInput {
  personId: string; taskId?: string; organizationId?: string;
  /** `site` (their browser), `vault`, `app`, `payment`, `lending` (an automatic approval). */
  surface: string; place?: string; what: string;
  amount?: { minor: number; currency: string };
  /** `lent`: what they lent; `approval`: a person's (or their Authorizer's) answer; `automatic`: Approve all I hold. */
  via: 'lent' | 'approval' | 'automatic';
  by?: string; at?: number;
}
/** A row as the API and Profile → Access show it. */
export type AgentAction = Omit<AgentActionRow, 'undo' | 'fresh' | 'rootId' | 'recipients' | 'undone' | 'undoneBy'>;

export type AgentActionStore = Pick<Store, 'appendAgentActions' | 'agentActions' | 'pruneAgentActions'>;

export class AgentActions {
  private queue: AgentActionRow[] = [];
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private seq = 0;
  private failures = 0;
  private retry: NodeJS.Timeout | undefined;
  private warned = 0;
  private closed = false;

  constructor(private store: AgentActionStore, private options: { now?: () => number; retryMs?: number } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }
  /** Ids sort by time, then by order recorded (the cursor's tie-break). */
  private id(at: number) {
    this.seq = (this.seq + 1) % 1_679_616;
    return `aa_${at.toString(36).padStart(9, '0')}${this.seq.toString(36).padStart(4, '0')}${crypto.randomBytes(3).toString('hex')}`;
  }

  /** Queue one row; its id at once. Written within FLUSH_MS (or sooner, by a read or a full queue). */
  record(input: AgentActionInput): string {
    const at = input.at ?? this.now();
    const row: AgentActionRow = { id: this.id(at), personId: input.personId, at, ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.organizationId ? { organizationId: input.organizationId } : {}), surface: input.surface,
      ...(input.place ? { place: input.place.slice(0, 300) } : {}), what: input.what.replace(/\s+/g, ' ').trim().slice(0, 300),
      ...(input.amount ? { amount: input.amount } : {}), via: input.via, ...(input.by ? { by: input.by } : {}) };
    this.queue.push(row);
    if (this.queue.length >= QUEUE_MAX) void this.flush();
    else if (!this.timer) { this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, FLUSH_MS); this.timer.unref?.(); }
    return row.id;
  }

  /** Write everything queued now (one transaction); a failed write keeps its rows for the next. */
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.writing = this.writing.then(async () => {
      const rows = this.queue.splice(0);
      if (!rows.length) return;
      try {
        await this.store.appendAgentActions(rows);
        this.failures = 0;
      } catch (error) {
        this.queue.unshift(...rows);
        this.failures++;
        if (Date.now() - this.warned > 10_000) {
          this.warned = Date.now();
          console.error(`[agent-actions] ${this.queue.length} rows not written yet: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!this.retry && !this.closed) {
          const delay = Math.min((this.options.retryMs ?? RETRY_MS) * 2 ** (this.failures - 1), RETRY_MAX_MS);
          this.retry = setTimeout(() => { this.retry = undefined; void this.flush(); }, delay);
          this.retry.unref?.();
        }
      }
    });
    return this.writing;
  }

  /** Shutdown: write what is left, once. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    await this.flush();
  }

  /** One page of a person's log, newest first; `cursor` is the previous page's `next`. */
  async list(personId: string, filter: { task?: string; organizationId?: string; surface?: string; since?: number; cursor?: string; limit?: number } = {}):
    Promise<{ actions: AgentAction[]; next?: string }> {
    await this.flush();
    const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
    const before = cursorOf(filter.cursor);
    const rows = await this.store.agentActions(personId, { ...(filter.task ? { taskId: filter.task } : {}), ...(filter.organizationId ? { organizationId: filter.organizationId } : {}),
      ...(filter.surface ? { surface: filter.surface } : {}), ...(filter.since !== undefined ? { since: filter.since } : {}), ...(before ? { before } : {}), limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { actions: page.map(view), ...(rows.length > limit && last ? { next: Buffer.from(`${last.at}:${last.id}`).toString('base64url') } : {}) };
  }

  /** Retention: rows older than ACTIONS_KEPT_MS go; how many. */
  async prune(): Promise<number> {
    await this.flush();
    return this.store.pruneAgentActions(this.now() - ACTIONS_KEPT_MS);
  }
}

function view(row: AgentActionRow): AgentAction {
  const { undo: _undo, fresh: _fresh, rootId: _root, recipients: _recipients, undone: _undone, undoneBy: _undoneBy, ...rest } = row as AgentActionRow & Record<string, unknown>;
  return rest as AgentAction;
}

function cursorOf(cursor?: string): { at: number; id: string } | undefined {
  if (!cursor) return undefined;
  const text = Buffer.from(cursor, 'base64url').toString();
  const colon = text.indexOf(':');
  const at = Number(text.slice(0, colon));
  return colon > 0 && Number.isFinite(at) ? { at, id: text.slice(colon + 1) } : undefined;
}

/** The one log of this store (the gateway's): every surface records into it. */
const byStore = new WeakMap<object, AgentActions>();
export function agentActionsFor(store: AgentActionStore): AgentActions {
  let actions = byStore.get(store);
  if (!actions) { actions = new AgentActions(store); byStore.set(store, actions); }
  return actions;
}

/**
 * Record `input` once per `key` (e.g. a task's first use of a lent site): a kv claim makes it once across
 * processes. Never fails the caller.
 */
export async function recordOnce(store: AgentActionStore & Pick<Store, 'kvClaim'>, key: string, input: AgentActionInput): Promise<void> {
  try {
    if (!(await store.kvClaim(key, String(Date.now())))) return;
    agentActionsFor(store).record(input);
  } catch (error) {
    console.warn('[agent-actions] could not log:', error instanceof Error ? error.message : String(error));
  }
}
