import { newId } from '../util/id.js';
import { ValidationError, NotFoundError, CapabilityError } from './errors.js';
import {
  OWN_AGENT, TODO_ITEMS_MAX, mergedNotice, openTodos, sortTodos, todoBody, todoNoticeText, todoOwner, todoTitle, validTodoId,
  type TodoActor, type TodoChange, type TodoItem, type TodoItemView, type TodoList, type TodoOwner, type TodoRoute, type TodoRow,
} from '../domain/todos.js';
import { askOpen, conversationAsks, requestAsks, withDismissals, type AskClosures, type AskDismissals, type RequestRecord, type TodoAsk } from '../domain/task-asks.js';
import type { ChildTaskSummary, TaskView } from '../domain/types.js';

/**
 * A task's to-do list (wiki features/task-todos), behind the API's checks:
 * KarmaxApi authorizes the caller and names it as a {@link TodoActor}; this
 * keeps the rules — who may edit what, what the agent is told, and when a
 * tick wakes it. The store is the only state: no workflow is involved.
 */

export interface TodoStore {
  todoRows(taskId: string, opts?: { deleted?: boolean }): Promise<TodoRow[]>;
  orderTodos(taskId: string, order: (live: TodoRow[]) => string[]): Promise<TodoRow[]>;
  changeTodo(taskId: string, id: string, change: (current: TodoRow | undefined, live: TodoRow[]) => TodoRow | undefined | null): Promise<TodoRow | undefined>;
  takeTodoNotices(taskId: string): Promise<TodoRow[]>;
  reviewAsksFor(userId: string, taskIds: string[]): Promise<string[]>;
  userDisplayName(userId: string): Promise<string | undefined>;
  getTask(taskId: string): Promise<{ num?: number } | undefined>;
  childTaskSummaries(parentTaskId: string): Promise<ChildTaskSummary[]>;
  appendAudit(entry: { principalId: string; action: string; scopeKey?: string; detail?: Record<string, unknown> }): Promise<number> | number;
  kvGet(key: string): Promise<string | undefined>;
  kvCompareAndSet(key: string, expected: string | undefined, next: string | undefined): Promise<boolean>;
}

/** What the agent is told of its asks people put aside, until its next turn reads it. */
const askNoticesKey = (taskId: string) => `todo-ask-notices:${taskId}`;

/** `text` is the title's name from before bodies (agents mid-session, older CLIs). */
export interface TodoInput { id?: unknown; title?: unknown; text?: unknown; body?: unknown; owner?: unknown; done?: unknown }

/** What the list reads besides its rows: the task as it is now. */
export type TodoTaskView = Partial<Pick<TaskView, 'shipments' | 'subTaskSummaries' | 'messages' | 'waitingFor' | 'status' | 'stage'>>;

/**
 * What the list reads of the task's asks besides its view, for one reader
 * (KarmaxApi.todoAsks): its requests (src/platform/task-asks.ts) with the
 * reader's part in each, questions put aside, and who decides its wait and its
 * Review (task #1093's rule).
 */
export interface TodoAskContext {
  /** The task's console page, where a derived item is acted on. */
  path?: string;
  requests?: RequestRecord[];
  dismissals?: AskDismissals;
  /** Questions their asker withdrew or replaced (kv `todo-asks-closed:<task>`). */
  closures?: AskClosures;
  /** The current wait's question: whether this reader is whom it asks. */
  question?: { mayDecide: boolean; waitingOn?: string };
  /** The Review: named reviewers decide it (a confirmation policy), and whom it waits on when not on the reader.
   * `mayDecide`: while it waits on people, whether the reader may Confirm it (the engine's `confirmation` rule). */
  review?: { named?: boolean; waitingOn?: string; mayDecide?: boolean };
  /** A question's Not now, for a reader who may put it aside. */
  notNowRoute?: (itemId: string) => TodoRoute;
}

/** A derived item's id: a request's kind and id, a form's message — never a list item's (those have no ":"). */
const isAskId = (id: string) => id.includes(':');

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

const PATCHABLE = new Set(['title', 'text', 'body', 'owner', 'done']);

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
    const { id, title, body, owner, position, done, doneBy, doneAt, createdBy, createdAt, updatedAt } = item;
    const createdByLabel = await this.label(createdBy);
    const doneByLabel = await this.label(doneBy);
    return { id, title, ...(body ? { body } : {}), owner, ...(position != null ? { position } : {}), done,
      ...(doneBy ? { doneBy } : {}), ...(doneAt ? { doneAt } : {}), createdBy, createdAt, updatedAt,
      ...(createdByLabel ? { createdByLabel } : {}), ...(doneByLabel ? { doneByLabel } : {}),
      ...(caller && caller.actor === createdBy ? { mine: true } : {}) };
  }

  /**
   * The list as `caller` reads it: its own items and, first among the "You"
   * ones, what the task waits on from people — each form or question its
   * agents asked, each request (Allow, Connect, vault, repository, spend),
   * and a Review waiting on this reader — read from those asks themselves
   * (wiki features/task-todos § Derived "You" items). `reviewsForYou`: the
   * task and its pull requests' records (several-branch tasks, SPEC §11.1)
   * whose Review waits on this person now — the same live review ask that
   * lists it in their For me. `path`: the task's console page, where each
   * derived item is acted on.
   */
  async list(taskId: string, caller?: TodoCaller, view?: TodoTaskView, asked: TodoAskContext = {}): Promise<TodoList> {
    const rows = sortTodos(await this.store.todoRows(taskId));
    const items = await Promise.all(rows.map((row) => this.view(row, caller)));
    let reviewsForYou: string[] = [];
    if (caller?.userId && view) {
      const children = view.subTaskSummaries ?? [];
      const candidates = [taskId, ...(view.shipments ?? []).map((shipment) => shipment.childTaskId),
        ...children.filter((child) => child.pullRequest).map((child) => child.id)];
      reviewsForYou = await this.store.reviewAsksFor(caller.userId, candidates);
    }
    // Asked to review, but not among those its wait now names (shown = works): it is someone else's.
    if (asked.review?.mayDecide === false) reviewsForYou = reviewsForYou.filter((id) => id !== taskId);
    const asks = await this.asks(taskId, view, reviewsForYou, asked);
    const derived = await Promise.all(asks.map(async (ask): Promise<TodoItemView> => {
      const doneByLabel = ask.doneByLabel ?? await this.label(ask.doneBy);
      const dismissed = ask.dismissed && { ...ask.dismissed, byLabel: ask.dismissed.byLabel ?? await this.label(ask.dismissed.by) };
      const withdrawnByLabel = ask.withdrawn && (ask.withdrawn.byLabel ?? await this.label(ask.withdrawn.by as TodoActor));
      const withdrawn = ask.withdrawn && { ...ask.withdrawn, ...(withdrawnByLabel ? { byLabel: withdrawnByLabel } : {}) };
      return { ...ask, owner: 'you', createdBy: 'system:asks',
        updatedAt: ask.withdrawn?.at ?? ask.replaced?.at ?? ask.dismissed?.at ?? ask.doneAt ?? ask.createdAt,
        ...(doneByLabel ? { doneByLabel } : {}), ...(dismissed ? { dismissed } : {}), ...(withdrawn ? { withdrawn } : {}), ...(asked.path ? { path: asked.path } : {}) };
    }));
    const you = (done: boolean) => items.filter((item) => item.owner === 'you' && item.done === done);
    const closed = (item: TodoItemView) => !askOpen(item);
    const askedOpen = derived.filter((item) => !closed(item));
    return { items: [...askedOpen, ...you(false), ...derived.filter(closed), ...you(true), ...items.filter((item) => item.owner === 'agent')], reviewsForYou };
  }

  /** What the task waits on from people, as it is now (read-only items). */
  private async asks(taskId: string, view: TodoTaskView | undefined, reviewsForYou: string[], asked: TodoAskContext): Promise<TodoAsk[]> {
    const requests = requestAsks(asked.requests ?? []);
    const questions = (view?.messages || view?.waitingFor
      ? conversationAsks({ messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' },
        { requestsOpen: requests.some((ask) => !ask.done), ...(asked.closures ? { closed: asked.closures } : {}) }) : [])
      .map((ask): TodoAsk => {
        if (!askOpen(ask)) return ask;
        const decision = ask.wait ? asked.question : undefined;
        return { ...ask, ...(decision ? { mayDecide: decision.mayDecide, ...(decision.waitingOn ? { waitingOn: decision.waitingOn } : {}) } : {}),
          ...(asked.notNowRoute && decision?.mayDecide !== false ? { dismiss: 'not-now' as const, dismissRoute: asked.notNowRoute(ask.id) } : {}) };
      });
    const checkout = (id: string) => view?.shipments?.find((shipment) => shipment.childTaskId === id)?.checkout
      ?? view?.subTaskSummaries?.find((child) => child.id === id)?.pullRequest?.checkout;
    const reviewKind = asked.review?.named ? 'review-named' as const : 'review' as const;
    const reviews: TodoAsk[] = reviewsForYou.map((id) => ({ id: `review:${id}`, kind: reviewKind, done: false, createdAt: Number.MAX_SAFE_INTEGER,
      mayDecide: true, title: id === taskId ? 'Review and confirm' : `Review and confirm ${checkout(id) ?? 'the pull request'}`, requestId: id }));
    // A Review waiting on someone else: listed for the reader as whom it waits on.
    if (!reviews.length && asked.review?.waitingOn && view?.stage === 'review' && !['done', 'cancelled', 'failed'].includes(view.status ?? ''))
      reviews.push({ id: `review:${taskId}`, kind: reviewKind, done: false, createdAt: Number.MAX_SAFE_INTEGER, mayDecide: false,
        waitingOn: asked.review.waitingOn, title: 'Review and confirm', requestId: taskId });
    // Oldest ask first; a Review, the last step, last.
    return withDismissals([...questions, ...requests].sort((a, b) => a.createdAt - b.createdAt).concat(reviews)
      .map((ask) => (ask.createdAt === Number.MAX_SAFE_INTEGER ? { ...ask, createdAt: this.now() } : ask)), asked.dismissals ?? {});
  }

  /**
   * Put items in this order (people drag them): the listed ids first, in the
   * order given, then the rest as they were. Anyone who may tick may reorder.
   */
  async order(taskId: string, projectId: string, caller: TodoCaller, raw: unknown): Promise<TodoItemView[]> {
    if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string') || !raw.length)
      throw new ValidationError('ids must be a list of the items\' ids, in their new order');
    const ids = raw as string[];
    if (new Set(ids).size !== ids.length) throw new ValidationError('ids lists an item twice');
    const asked = ids.find(isAskId);
    if (asked) throw new ValidationError(`${asked} is a request of the task, not an item of its list: it keeps its place`);
    const rows = await this.store.orderTodos(taskId, (live) => {
      const known = new Set(live.map((row) => row.id));
      const missing = ids.find((id) => !known.has(id));
      if (missing) throw new NotFoundError(`no to-do item ${missing} on task ${taskId}`);
      return [...ids, ...sortTodos(live).map((row) => row.id).filter((id) => !ids.includes(id))];
    });
    await this.store.appendAudit({ principalId: caller.principal, action: 'todo.reordered', scopeKey: `project:${projectId}`,
      detail: { taskId, order: ids, by: caller.actor } });
    return Promise.all(sortTodos(rows).map((row) => this.view(row, caller)));
  }

  /**
   * Add an item, or — given the id of one that exists — update it: an agent
   * names its items, so saying the same one again never duplicates it.
   */
  async add(taskId: string, projectId: string, caller: TodoCaller, input: TodoInput): Promise<TodoChangeResult> {
    if (typeof input.id === 'string' && isAskId(input.id)) throw this.askRefusal(input.id);
    if (input.id !== undefined && !validTodoId(input.id))
      throw new ValidationError('id must be 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit');
    const title = this.field(() => todoTitle(input.title ?? input.text));
    const body = input.body === undefined ? undefined : this.field(() => todoBody(input.body) ?? null);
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
        const change = { title, ...(body !== undefined ? { body } : {}), ...(owner ? { owner } : {}) };
        this.assertMayEdit(previous, caller, change);
        const next = this.changed(previous, caller, now, { ...change, ...(input.done !== undefined ? { done: input.done as boolean } : {}) });
        this.assertAgentYouItem(next, caller);
        unchanged = next === previous;
        return unchanged ? null : next;
      }
      if (live.length >= TODO_ITEMS_MAX) throw new ValidationError(`a to-do list holds at most ${TODO_ITEMS_MAX} items: tick or delete some first`);
      created = true;
      const done = input.done === true;
      // (An id used again after its item was deleted starts afresh.)
      const notice = caller.actor === OWN_AGENT ? undefined : 'added' as const;
      // A new item goes to the end of its group.
      const position = Math.max(0, ...live.map((row) => row.position ?? 0)) + 1;
      const fresh: TodoRow = { id, title, ...(body ? { body } : {}), owner: owner ?? 'agent', position, done,
        ...(done ? { doneBy: caller.actor, doneAt: now } : {}), createdBy: caller.actor, createdAt: now, updatedAt: now,
        ...(notice ? { notice, noticeBy: caller.actor } : {}) };
      this.assertAgentYouItem(fresh, caller);
      return fresh;
    });
    if (!unchanged) await this.audit(caller, projectId, created ? 'todo.added' : 'todo.updated', taskId, row!);
    return { item: await this.view(row!, caller), created, ...(lastYouTicked(caller, before, previous, row) ? { lastYouTicked: true } : {}) };
  }

  /** Change an item: tick or untick it (anyone who may message the task),
   *  or edit its text or owner (only whoever made it). */
  async update(taskId: string, projectId: string, caller: TodoCaller, id: string, patch: TodoInput & Record<string, unknown>): Promise<TodoChangeResult> {
    if (isAskId(id)) throw this.askRefusal(id);
    const unknown = Object.keys(patch).filter((key) => !PATCHABLE.has(key));
    if (unknown.length) throw new ValidationError(`cannot change ${unknown.join(', ')}: only title, body, owner and done`);
    const rawTitle = patch.title ?? patch.text;
    const title = rawTitle === undefined ? undefined : this.field(() => todoTitle(rawTitle));
    const body = patch.body === undefined ? undefined : this.field(() => todoBody(patch.body) ?? null);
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
      const change = { ...(title !== undefined ? { title } : {}), ...(body !== undefined ? { body } : {}), ...(owner ? { owner } : {}) };
      this.assertMayEdit(current, caller, change);
      const next = this.changed(current, caller, now, { ...change, ...(patch.done !== undefined ? { done: patch.done as boolean } : {}) });
      if (title !== undefined || body !== undefined || owner) this.assertAgentYouItem(next, caller);
      unchanged = next === current;
      return unchanged ? null : next;
    });
    if (!unchanged) await this.audit(caller, projectId, patch.done === true && !previous!.done ? 'todo.ticked'
      : patch.done === false && previous!.done ? 'todo.unticked' : 'todo.updated', taskId, row!);
    return { item: await this.view(row!, caller), ...(lastYouTicked(caller, before, previous, row) ? { lastYouTicked: true } : {}) };
  }

  /** Delete an item: only whoever made it. */
  async remove(taskId: string, projectId: string, caller: TodoCaller, id: string): Promise<void> {
    if (isAskId(id)) throw this.askRefusal(id);
    let removed: TodoRow | undefined;
    await this.store.changeTodo(taskId, id, (current) => {
      if (!current || current.deletedAt) throw new NotFoundError(`no to-do item ${id} on task ${taskId}`);
      if (current.createdBy !== caller.actor)
        throw new CapabilityError(`only whoever added "${current.title}" may delete it; tick it off instead`);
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
    const asks = await this.takeAskNotices(taskId);
    const list = rows.length ? todoNoticeText(await Promise.all(rows.map(async (row) => ({ ...row, byLabel: await this.label(row.noticeBy) })))) : undefined;
    return [list, ...asks].filter(Boolean).join('\n') || undefined;
  }

  /** Tell the agent, on its next turn, that a person put one of its asks aside. */
  async addAskNotice(taskId: string, line: string): Promise<void> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const raw = await this.store.kvGet(askNoticesKey(taskId));
      const lines = parseLines(raw);
      if (await this.store.kvCompareAndSet(askNoticesKey(taskId), raw, JSON.stringify([...lines, line].slice(-20)))) return;
    }
  }

  private async takeAskNotices(taskId: string): Promise<string[]> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const raw = await this.store.kvGet(askNoticesKey(taskId));
      if (raw === undefined) return [];
      if (await this.store.kvCompareAndSet(askNoticesKey(taskId), raw, undefined)) return parseLines(raw);
    }
    return [];
  }

  /**
   * What a person ticking the last open "you" item tells the agent now, in a
   * message from them: that, and whatever else people changed meanwhile (so
   * its next turn's note does not say it again).
   */
  async wakeMessage(taskId: string, item: Pick<TodoItem, 'id' | 'title'>): Promise<string> {
    const rows = (await this.store.takeTodoNotices(taskId)).filter((row) => row.id !== item.id);
    const others = rows.length
      ? todoNoticeText(await Promise.all(rows.map(async (row) => ({ ...row, byLabel: await this.label(row.noticeBy) })))) : undefined;
    return `Ticked off "${item.title}": nothing else on the to-do list waits on me.${others ? `\n\n${others}` : ''}`;
  }

  private field<T>(read: () => T): T {
    try { return read(); } catch (error) { throw new ValidationError(error instanceof Error ? error.message : String(error)); }
  }

  /** A derived item is answered where it was asked, never through the list. */
  private askRefusal(id: string): ValidationError {
    return new ValidationError(`${id} is something the task waits on (a question or request), not an item of its list: `
      + 'answer it where it was asked (the item\'s path), and it ticks itself');
  }

  /**
   * An agent's "you" item is a step a person takes outside tavya, so it says
   * how (wiki features/task-todos § Asking): input in tavya is asked for with
   * a form, and is listed by itself. A person's own items are theirs to word.
   */
  private assertAgentYouItem(item: TodoRow, caller: TodoCaller): void {
    if (caller.userId || item.owner !== 'you' || item.done || item.body) return;
    throw new ValidationError(`"${item.title}": a "you" item is only for a step a person must take outside tavya, and needs a body saying how to do it. `
      + 'To ask for input (a choice, a value, a secret, a decision), ask with a form in your message (or pause with needs_input): '
      + 'the question is listed under "You" by itself and ticks when answered.');
  }

  /** Ticking is anyone's; the words and whose item it is are its maker's. */
  private assertMayEdit(current: TodoRow, caller: TodoCaller, change: { title?: string; body?: string | null; owner?: TodoOwner }): void {
    const edits = (change.title !== undefined && change.title !== current.title) || (change.owner !== undefined && change.owner !== current.owner)
      || (change.body !== undefined && (change.body ?? undefined) !== current.body);
    if (edits && current.createdBy !== caller.actor)
      throw new CapabilityError(`only whoever added "${current.title}" may edit it; tick it off, or add an item of your own`);
  }

  private changed(current: TodoRow, caller: TodoCaller, now: number, change: { title?: string; body?: string | null; owner?: TodoOwner; done?: boolean }): TodoRow {
    const next: TodoRow = { ...current, ...(change.title !== undefined ? { title: change.title } : {}), ...(change.owner ? { owner: change.owner } : {}) };
    if (change.body !== undefined) { if (change.body) next.body = change.body; else delete next.body; }
    let what: TodoChange | undefined;
    if (change.done !== undefined && change.done !== current.done) {
      next.done = change.done;
      if (change.done) { next.doneBy = caller.actor; next.doneAt = now; } else { delete next.doneBy; delete next.doneAt; }
      what = change.done ? 'ticked' : 'unticked';
    } else if (next.title !== current.title || next.owner !== current.owner || next.body !== current.body) what = 'edited';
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
      detail: { taskId, itemId: item.id, title: item.title, ...(item.body ? { body: item.body } : {}), owner: item.owner, done: item.done, by: caller.actor } });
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

function parseLines(raw: string | undefined): string[] {
  try { const value = raw ? JSON.parse(raw) : []; return Array.isArray(value) ? value.map(String) : []; } catch { return []; }
}
