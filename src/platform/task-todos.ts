import { newId } from '../util/id.js';
import { ValidationError, NotFoundError, CapabilityError } from './errors.js';
import {
  OWN_AGENT, TODO_ITEMS_MAX, mergedNotice, openTodos, sortTodos, todoNoticeText, todoOwner, todoText, validTodoId,
  type TodoActor, type TodoChange, type TodoItem, type TodoItemView, type TodoList, type TodoOwner, type TodoRow,
} from '../domain/todos.js';
import type { ChildTaskSummary, TaskView } from '../domain/types.js';

/**
 * A task's to-do list (wiki features/task-todos), behind the API's checks:
 * KarmaxApi authorizes the caller and names it as a {@link TodoActor}; this
 * keeps the rules — who may edit what, what the agent is told, and when a
 * tick wakes it. The store is the only state: no workflow is involved.
 */

export interface TodoStore {
  todoRows(taskId: string, opts?: { deleted?: boolean }): Promise<TodoRow[]>;
  changeTodo(taskId: string, id: string, change: (current: TodoRow | undefined, live: TodoRow[]) => TodoRow | undefined | null): Promise<TodoRow | undefined>;
  takeTodoNotices(taskId: string): Promise<TodoRow[]>;
  reviewAsksFor(userId: string, taskIds: string[]): Promise<string[]>;
  userDisplayName(userId: string): Promise<string | undefined>;
  getTask(taskId: string): Promise<{ num?: number } | undefined>;
  childTaskSummaries(parentTaskId: string): Promise<ChildTaskSummary[]>;
  appendAudit(entry: { principalId: string; action: string; scopeKey?: string; detail?: Record<string, unknown> }): Promise<number> | number;
}

export interface TodoInput { id?: unknown; text?: unknown; owner?: unknown; done?: unknown }

/** Whoever is making a change, as the list records it. */
export interface TodoCaller {
  actor: TodoActor;
  /** For the audit log. */
  principal: string;
  /** The person it is, if it is one: whose Reviews `reviewsForYou` reads. */
  userId?: string;
}

/** What a change did, for the API to act on. */
export interface TodoChangeResult {
  item: TodoItemView;
  created?: boolean;
  /** A person ticked the last open "you" item: the agent may be told now ({@link TaskTodos.wakeMessage}). */
  lastYouTicked?: boolean;
}

const PATCHABLE = new Set(['text', 'owner', 'done']);

export class TaskTodos {
  constructor(private readonly store: TodoStore, private readonly now: () => number = Date.now) {}

  /** A name for an actor: the person's, "Agent", or "Task #N". */
  async label(actor: TodoActor | undefined): Promise<string | undefined> {
    if (!actor) return undefined;
    if (actor === OWN_AGENT) return 'Agent';
    if (actor.startsWith('user:')) return (await this.store.userDisplayName(actor.slice(5))) || 'Someone';
    if (actor.startsWith('task:')) {
      const num = (await this.store.getTask(actor.slice(5)).catch(() => undefined))?.num;
      return `Task ${num != null ? `#${num}` : actor.slice(5)}`;
    }
    return undefined;
  }

  private async view(item: TodoItem, caller?: TodoCaller): Promise<TodoItemView> {
    const { id, text, owner, done, doneBy, doneAt, createdBy, createdAt, updatedAt } = item;
    const createdByLabel = await this.label(createdBy);
    const doneByLabel = await this.label(doneBy);
    return { id, text, owner, done, ...(doneBy ? { doneBy } : {}), ...(doneAt ? { doneAt } : {}), createdBy, createdAt, updatedAt,
      ...(createdByLabel ? { createdByLabel } : {}), ...(doneByLabel ? { doneByLabel } : {}),
      ...(caller && caller.actor === createdBy ? { mine: true } : {}) };
  }

  /**
   * The list as `caller` reads it. `reviewsForYou`: the task and its pull
   * requests' records (several-branch tasks, SPEC §11.1) whose Review waits on
   * this person now — the same live review ask that lists it in their For me.
   */
  async list(taskId: string, caller?: TodoCaller, view?: Pick<TaskView, 'shipments' | 'subTaskSummaries'>): Promise<TodoList> {
    const rows = sortTodos(await this.store.todoRows(taskId));
    const items = await Promise.all(rows.map((row) => this.view(row, caller)));
    let reviewsForYou: string[] = [];
    if (caller?.userId) {
      const children = view?.subTaskSummaries ?? (await this.store.childTaskSummaries(taskId).catch(() => []));
      const candidates = [taskId, ...(view?.shipments ?? []).map((shipment) => shipment.childTaskId),
        ...children.filter((child) => child.pullRequest).map((child) => child.id)];
      reviewsForYou = await this.store.reviewAsksFor(caller.userId, candidates);
    }
    return { items, reviewsForYou };
  }

  /**
   * Add an item, or — given the id of one that exists — update it: an agent
   * names its items, so saying the same one again never duplicates it.
   */
  async add(taskId: string, projectId: string, caller: TodoCaller, input: TodoInput): Promise<TodoChangeResult> {
    if (input.id !== undefined && !validTodoId(input.id))
      throw new ValidationError('id must be 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit');
    const text = this.field(() => todoText(input.text));
    const owner = input.owner === undefined ? undefined : this.field(() => todoOwner(input.owner));
    if (input.done !== undefined && typeof input.done !== 'boolean') throw new ValidationError('done must be true or false');
    const id = (input.id as string | undefined) ?? newId('td');
    let created = false, unchanged = false;
    let before: TodoRow[] = [];
    let previous: TodoRow | undefined;
    const now = this.now();
    const row = await this.store.changeTodo(taskId, id, (current, live) => {
      before = live;
      previous = current && !current.deletedAt ? current : undefined;
      if (current?.deletedAt && current.createdBy !== caller.actor) throw new ValidationError(`id ${id} was used by another item: pick another`);
      if (previous) {
        this.assertMayEdit(previous, caller, { text, ...(owner ? { owner } : {}) });
        const next = this.changed(previous, caller, now, { text, ...(owner ? { owner } : {}), ...(input.done !== undefined ? { done: input.done as boolean } : {}) });
        unchanged = next === previous;
        return unchanged ? null : next;
      }
      if (live.length >= TODO_ITEMS_MAX) throw new ValidationError(`a to-do list holds at most ${TODO_ITEMS_MAX} items: tick or delete some first`);
      created = true;
      const done = input.done === true;
      // (An id used again after its item was deleted starts afresh.)
      const notice = caller.actor === OWN_AGENT ? undefined : 'added' as const;
      return { id, text, owner: owner ?? 'agent', done,
        ...(done ? { doneBy: caller.actor, doneAt: now } : {}), createdBy: caller.actor, createdAt: now, updatedAt: now,
        ...(notice ? { notice, noticeBy: caller.actor } : {}) };
    });
    if (!unchanged) await this.audit(caller, projectId, created ? 'todo.added' : 'todo.updated', taskId, row!);
    return { item: await this.view(row!, caller), created, ...(lastYouTicked(caller, before, previous, row) ? { lastYouTicked: true } : {}) };
  }

  /** Change an item: tick or untick it (anyone who may message the task),
   *  or edit its text or owner (only whoever made it). */
  async update(taskId: string, projectId: string, caller: TodoCaller, id: string, patch: TodoInput & Record<string, unknown>): Promise<TodoChangeResult> {
    const unknown = Object.keys(patch).filter((key) => !PATCHABLE.has(key));
    if (unknown.length) throw new ValidationError(`cannot change ${unknown.join(', ')}: only text, owner and done`);
    const text = patch.text === undefined ? undefined : this.field(() => todoText(patch.text));
    const owner = patch.owner === undefined ? undefined : this.field(() => todoOwner(patch.owner));
    if (patch.done !== undefined && typeof patch.done !== 'boolean') throw new ValidationError('done must be true or false');
    let before: TodoRow[] = [];
    let previous: TodoRow | undefined;
    let unchanged = false;
    const now = this.now();
    const row = await this.store.changeTodo(taskId, id, (current, live) => {
      before = live;
      if (!current || current.deletedAt) throw new NotFoundError(`no to-do item ${id} on task ${taskId}`);
      previous = current;
      this.assertMayEdit(current, caller, { ...(text !== undefined ? { text } : {}), ...(owner ? { owner } : {}) });
      const next = this.changed(current, caller, now, { ...(text !== undefined ? { text } : {}), ...(owner ? { owner } : {}),
        ...(patch.done !== undefined ? { done: patch.done as boolean } : {}) });
      unchanged = next === current;
      return unchanged ? null : next;
    });
    if (!unchanged) await this.audit(caller, projectId, patch.done === true && !previous!.done ? 'todo.ticked'
      : patch.done === false && previous!.done ? 'todo.unticked' : 'todo.updated', taskId, row!);
    return { item: await this.view(row!, caller), ...(lastYouTicked(caller, before, previous, row) ? { lastYouTicked: true } : {}) };
  }

  /** Delete an item: only whoever made it. */
  async remove(taskId: string, projectId: string, caller: TodoCaller, id: string): Promise<void> {
    let removed: TodoRow | undefined;
    await this.store.changeTodo(taskId, id, (current) => {
      if (!current || current.deletedAt) throw new NotFoundError(`no to-do item ${id} on task ${taskId}`);
      if (current.createdBy !== caller.actor)
        throw new CapabilityError(`only whoever added "${current.text}" may delete it; tick it off instead`);
      removed = current;
      // The agent's own, or a person's the agent never heard of: nothing to tell.
      const notice = caller.actor === OWN_AGENT ? undefined : mergedNotice(current.notice, 'deleted');
      if (!notice || notice === 'drop') return undefined;
      return { ...current, deletedAt: this.now(), updatedAt: this.now(), notice, noticeBy: caller.actor };
    });
    if (removed) await this.audit(caller, projectId, 'todo.deleted', taskId, removed);
  }

  /** The agent's quiet note: what people changed since it was last told, cleared as it is read. */
  async takeNotice(taskId: string): Promise<string | undefined> {
    const rows = await this.store.takeTodoNotices(taskId);
    if (!rows.length) return undefined;
    return todoNoticeText(await Promise.all(rows.map(async (row) => ({ ...row, byLabel: await this.label(row.noticeBy) }))));
  }

  /**
   * What a person ticking the last open "you" item tells the agent now, in a
   * message from them: that, and whatever else people changed meanwhile (so
   * its next turn's note does not say it again).
   */
  async wakeMessage(taskId: string, item: Pick<TodoItem, 'id' | 'text'>): Promise<string> {
    const rows = (await this.store.takeTodoNotices(taskId)).filter((row) => row.id !== item.id);
    const others = rows.length
      ? todoNoticeText(await Promise.all(rows.map(async (row) => ({ ...row, byLabel: await this.label(row.noticeBy) })))) : undefined;
    return `Ticked off "${item.text}": nothing else on the to-do list waits on me.${others ? `\n\n${others}` : ''}`;
  }

  private field<T>(read: () => T): T {
    try { return read(); } catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
  }

  /** Ticking is anyone's; the words and whose item it is are its maker's. */
  private assertMayEdit(current: TodoRow, caller: TodoCaller, change: { text?: string; owner?: TodoOwner }): void {
    const edits = (change.text !== undefined && change.text !== current.text) || (change.owner !== undefined && change.owner !== current.owner);
    if (edits && current.createdBy !== caller.actor)
      throw new CapabilityError(`only whoever added "${current.text}" may edit it; tick it off, or add an item of your own`);
  }

  private changed(current: TodoRow, caller: TodoCaller, now: number, change: { text?: string; owner?: TodoOwner; done?: boolean }): TodoRow {
    const next: TodoRow = { ...current, ...(change.text !== undefined ? { text: change.text } : {}), ...(change.owner ? { owner: change.owner } : {}) };
    let what: TodoChange | undefined;
    if (change.done !== undefined && change.done !== current.done) {
      next.done = change.done;
      if (change.done) { next.doneBy = caller.actor; next.doneAt = now; } else { delete next.doneBy; delete next.doneAt; }
      what = change.done ? 'ticked' : 'unticked';
    } else if (next.text !== current.text || next.owner !== current.owner) what = 'edited';
    if (!what) return current;
    next.updatedAt = now;
    // The agent's own changes are no news to it: they leave what was there.
    if (caller.actor !== OWN_AGENT) {
      const notice = mergedNotice(current.notice, what);
      if (!notice || notice === 'drop') { delete next.notice; delete next.noticeBy; }
      else { next.notice = notice; next.noticeBy = caller.actor; }
    }
    return next;
  }

  private async audit(caller: TodoCaller, projectId: string, action: string, taskId: string, item: TodoItem): Promise<void> {
    await this.store.appendAudit({ principalId: caller.principal, action, scopeKey: `project:${projectId}`,
      detail: { taskId, itemId: item.id, text: item.text, owner: item.owner, done: item.done, by: caller.actor } });
  }
}

/**
 * Whether a person just ticked the last open "you" item. Only that wakes the
 * agent (wiki features/task-todos § Agent awareness): it asked for those steps
 * because something it does next depends on them, and the person is done.
 */
function lastYouTicked(caller: TodoCaller, before: readonly TodoRow[], previous: TodoRow | undefined, row: TodoRow | undefined): boolean {
  if (!caller.userId || caller.actor === OWN_AGENT || !previous || previous.done || !row?.done || row.owner !== 'you') return false;
  return !openTodos(before.map((item) => (item.id === row.id ? row : item)), 'you').length;
}
