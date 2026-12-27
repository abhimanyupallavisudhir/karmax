import { newId } from '../util/id.js';
import { ValidationError, NotFoundError, CapabilityError } from './errors.js';
import {
  OWN_AGENT, PERSON_SECTIONS, STATUS_GROUP_MAX, STATUS_NOTE_MAX, STATUS_NOW_MAX, STATUS_SECTION_LABELS, TODO_ITEMS_MAX, mergedNotice, openTodos, seenState, seeable,
  sectionOwner, sortTodos, sourceMessage, statusLine, statusReplyTarget, statusSection, statusTask, statusWaitsOn, TASK_END_ACTOR, todoBody, todoClosed, todoNoticeText, todoTitle, validTodoId, workStatus,
  type SeenMark, type StatusAttachment, type StatusNow, type StatusSection, type TodoActor, type TodoChange, type TodoItem, type TodoItemView, type TodoList, type TodoRoute, type TodoRow,
  type WorkStatus, ARTIFACTS_SECTION,
} from '../domain/todos.js';
import { artifactKey, isArtifactAction, type ArtifactChanges } from '../store/review-artifacts.js';
import { askOpen, conversationAsks, requestAsks, withDismissals, type AskClosures, type AskDismissals, type RequestRecord, type TodoAsk } from '../domain/task-asks.js';
import type { ChildTaskSummary, ReviewAction, TaskView } from '../domain/types.js';
import { MAIN_AGENT } from '../domain/participants.js';

/**
 * A task's to-do list (wiki features/task-status), behind the API's checks:
 * KarmaxApi authorizes the caller and names it as a {@link TodoActor}; this
 * keeps the rules — who may edit what, what the agent is told, and when a
 * tick wakes it. The store is the only state: no workflow is involved.
 */

export interface TodoStore {
  todoRows(taskId: string, opts?: { deleted?: boolean }): Promise<TodoRow[]>;
  orderTodos(taskId: string, order: (live: TodoRow[]) => string[]): Promise<TodoRow[]>;
  statusSeenMarks(taskId: string, userId: string): Promise<Map<string, SeenMark>>;
  setStatusSeen(taskId: string, userId: string, itemIds: readonly string[], mark: SeenMark | undefined): Promise<void>;
  followStatusItem(taskId: string, userId: string, itemId: string, at: number): Promise<void>;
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
/** The agent's "Now" line (wiki features/task-status § Now). */
export const statusNowKey = (taskId: string) => `status-now:${taskId}`;

/** `text` is the title's name from before bodies (agents mid-session, older CLIs); `owner` the
 *  section's from before sections (you → Needs you, agent → Agent's work); `waits_on` the tool's spelling. */
export interface TodoInput {
  id?: unknown; title?: unknown; text?: unknown; body?: unknown; owner?: unknown; section?: unknown; done?: unknown;
  status?: unknown; group?: unknown; note?: unknown; waitsOn?: unknown; waits_on?: unknown;
  /** Agent's work: the task that does it, as a task id (the API resolves `#12`). */
  task?: unknown;
  /** What the agent attaches (§ Attachments), checked and with files saved by the API; null or [] removes them. */
  attachments?: unknown;
}

/** What the list reads besides its rows: the task as it is now. */
export type TodoTaskView = Partial<Pick<TaskView, 'shipments' | 'subTaskSummaries' | 'messages' | 'waitingFor' | 'status' | 'stage'>>;

/** The task's state as the "Now" line records it: an agent's line stands while it lasts. */
export function statusState(view: Partial<Pick<TaskView, 'stage' | 'status' | 'waitingFor'>> | undefined): string {
  return `${view?.stage ?? ''}/${view?.status ?? ''}/${view?.waitingFor?.kind ?? ''}`;
}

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
  /** The task's own start of the rule that questions stay open until answered (conversationAsks `openFrom`), if moved. */
  openFrom?: number;
  /** The tasks whose messages answer its questions: those it reports to (its parent, the task that created it). */
  answeringTasks?: string[];
  /** While the agent Responder answers the main agent's question: how the main agent's other open questions read (waiting on it). */
  responderAnswers?: { mayDecide: false; waitingOn: string };
  /** The current wait's question: whether this reader is whom it asks. */
  question?: { mayDecide: boolean; waitingOn?: string };
  /** The Review: named reviewers are asked (a confirmation policy), and whom it waits on.
   * `mayDecide`: while it waits on people, whether the reader may Confirm it (the engine's `confirmation` rule);
   * `asMaintainer`: only as a maintainer of its project, the Review waiting on others (#1704). */
  review?: { named?: boolean; waitingOn?: string; mayDecide?: boolean; asMaintainer?: true };
  /** A question's Not now, for a reader who may put it aside. */
  notNowRoute?: (itemId: string) => TodoRoute;
  /** The task's Artifacts (§ Artifacts): its review info's actions, each open file named by
   *  its saved copy, and when each last changed (recordArtifactChanges). */
  artifacts?: { actions: ReviewAction[]; changes: ArtifactChanges };
}

/** An artifact as a row of the card: read-only, its own seen marks (§ Artifacts). */
type ArtifactRow = Omit<TodoItem, 'section'> & { section: typeof ARTIFACTS_SECTION; action: ReviewAction & { index: number } };

/**
 * The task's Artifacts as rows of its card, one per Review action that opens
 * or runs something, in the Review's order, each with its `index` there. One
 * never recorded as changed (from before records) reads as seen by everyone.
 */
export function artifactRows(artifacts: TodoAskContext['artifacts']): ArtifactRow[] {
  if (!artifacts) return [];
  return artifacts.actions.flatMap((action, index) => {
    if (!isArtifactAction(action)) return [];
    const key = artifactKey(action);
    const at = artifacts.changes[key]?.at ?? 0;
    return [{ id: `${ARTIFACT_ID_PREFIX}${key}`, title: action.label || action.target || action.command || 'Artifact', section: ARTIFACTS_SECTION,
      owner: 'agent' as const, done: false, createdBy: 'system:artifacts', createdAt: at, updatedAt: at, changedAt: at,
      ...(at ? {} : { seenAllAt: 0 }), action: { ...action, index } }];
  });
}
const ARTIFACT_ID_PREFIX = 'artifact:';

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

const PATCHABLE = new Set(['title', 'text', 'body', 'owner', 'section', 'done', 'status', 'group', 'note', 'waitsOn', 'waits_on', 'task', 'attachments']);

/** An item's fields as a change names them: undefined leaves one as it is, null clears it. */
interface ItemChange {
  title?: string; body?: string | null; section?: StatusSection; status?: WorkStatus; done?: boolean;
  group?: string | null; note?: string | null; waitsOn?: string | null; task?: string | null;
  attachments?: StatusAttachment[] | null;
}

/** Attachments as the API hands them over (checked, files saved), or null to remove them. */
function readAttachments(raw: unknown): StatusAttachment[] | null {
  if (raw === null || (Array.isArray(raw) && !raw.length)) return null;
  if (!Array.isArray(raw) || !raw.every((entry) => entry && typeof entry === 'object' && ['open', 'run'].includes((entry as StatusAttachment).kind)))
    throw new ValidationError('attachments must be a list of open and run actions');
  return raw as StatusAttachment[];
}

/** Two lists of attachments say the same: same actions, same saved copies, same order. */
const sameAttachments = (a: StatusAttachment[] | undefined, b: StatusAttachment[] | undefined) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** Where the console links the task that does an item: its number and page. */
/** The task doing an item, as the card's task (`cardTaskId`) names it: its number, its address, and `label` (`#12`, or `site#12` in another project). */
export type TodoTaskLinker = (taskId: string, cardTaskId: string) => Promise<{ num?: number; path?: string; label?: string } | undefined>;

/** What a seen mark did: the ids it wrote, and those it left as they were (wiki features/task-status § One click). */
export interface SeenResult { marked: string[]; alreadySeen: string[]; alreadyGone: string[] }

export class TaskTodos {
  constructor(private readonly store: TodoStore, private readonly now: () => number = Date.now, private readonly linkTask?: TodoTaskLinker,
    /** Told after each write: a step opened or closed changes what the task needs (src/platform/task-needs.ts). */
    private readonly onWrite?: (taskId: string) => unknown) {}

  /** A name for an actor: the person's, "Agent", or "Task #N". */
  async label(actor: TodoActor | undefined): Promise<string | undefined> {
    if (!actor) return undefined;
    if (actor === OWN_AGENT) return 'Agent';
    if (actor === TASK_END_ACTOR) return 'tavya';
    if (actor.startsWith('user:')) return (await this.store.userDisplayName(actor.slice(5))) || 'Someone';
    if (actor.startsWith('task:')) {
      const num = (await this.store.getTask(actor.slice(5)).catch(() => undefined))?.num;
      return `Task ${num != null ? `#${num}` : actor.slice(5)}`;
    }
    return undefined;
  }

  private async view(cardTaskId: string, item: TodoItem, caller?: TodoCaller, read?: { marks?: Map<string, SeenMark>; messages?: TodoTaskView['messages'] }): Promise<TodoItemView> {
    const { id, title, body, section, owner, status, group, note, waitsOn, task, attachments, position, done, doneBy, doneAt, createdBy, createdAt, updatedAt, changedAt, sourceAt, seenAllAt } = item;
    const createdByLabel = await this.label(createdBy);
    const doneByLabel = await this.label(doneBy);
    const seen = seenState(item, read?.marks?.get(id), this.now());
    const from = read?.messages ? sourceMessage(sourceAt, read.messages) : undefined;
    const taskLink = task && this.linkTask ? await this.linkTask(task, cardTaskId).catch(() => undefined) : undefined;
    // A task it waits on, named by id (another project's): how the card names it.
    const waitsOnLink = waitsOn?.startsWith('task_') && this.linkTask ? await this.linkTask(waitsOn, cardTaskId).catch(() => undefined) : undefined;
    return { id, title, ...(body ? { body } : {}), section, owner, ...(status ? { status } : {}), ...(group ? { group } : {}), ...(note ? { note } : {}),
      ...(waitsOn ? { waitsOn } : {}), ...(waitsOnLink ? { waitsOnLink } : {}), ...(task ? { task } : {}), ...(taskLink ? { taskLink } : {}), ...(attachments?.length ? { attachments } : {}),
      ...(position != null ? { position } : {}), done,
      ...(doneBy ? { doneBy } : {}), ...(doneAt ? { doneAt } : {}), createdBy, createdAt, updatedAt, changedAt,
      ...(sourceAt != null ? { sourceAt } : {}), ...(seenAllAt != null ? { seenAllAt } : {}),
      ...(createdByLabel ? { createdByLabel } : {}), ...(doneByLabel ? { doneByLabel } : {}),
      ...(caller && sameAuthor(createdBy, caller.actor) ? { mine: true } : {}),
      ...(read?.marks ? { ...(seen.unseen ? { unseen: true } : {}), ...(seen.updated ? { updated: true } : {}), ...(seen.seenAt != null ? { seenAt: seen.seenAt } : {}),
        ...(seen.putAway ? { putAway: true } : {}), ...(seen.archived ? { archived: true } : {}) } : {}),
      ...(from ? { from } : {}) };
  }

  /**
   * The list as `caller` reads it: its own items and, first among the "You"
   * ones, what the task waits on from people — each form or question its
   * agents asked, each request (Allow, Connect, vault, repository, spend),
   * and a Review waiting on this reader — read from those asks themselves
   * (wiki features/task-status § Derived "You" items). `reviewsForYou`: the
   * task and its pull requests' records (several-branch tasks, SPEC §11.1)
   * whose Review waits on this person now — the same live review ask that
   * lists it in their For me. `path`: the task's console page, where each
   * derived item is acted on.
   */
  async list(taskId: string, caller?: TodoCaller, view?: TodoTaskView, asked: TodoAskContext = {}): Promise<TodoList> {
    const rows = sortTodos(await this.store.todoRows(taskId));
    // Seen is per person: a reader who is one reads their own marks (wiki features/task-status § Seen).
    const marks = caller?.userId ? await this.store.statusSeenMarks(taskId, caller.userId).catch(() => new Map<string, SeenMark>()) : undefined;
    const items = await Promise.all(rows.map((row) => this.view(taskId, row, caller, { ...(marks ? { marks } : {}), ...(view?.messages ? { messages: view.messages } : {}) })));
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
      const updatedAt = ask.withdrawn?.at ?? ask.replaced?.at ?? ask.dismissed?.at ?? ask.doneAt ?? ask.createdAt;
      return { ...ask, open: askOpen(ask), section: 'you', owner: 'you', createdBy: 'system:asks', updatedAt, changedAt: updatedAt,
        ...(doneByLabel ? { doneByLabel } : {}), ...(dismissed ? { dismissed } : {}), ...(withdrawn ? { withdrawn } : {}), ...(asked.path ? { path: asked.path } : {}) };
    }));
    const you = (closed: boolean) => items.filter((item) => item.section === 'you' && todoClosed(item) === closed);
    const closed = (item: TodoItemView) => !askOpen(item);
    const askedOpen = derived.filter((item) => !closed(item));
    const now = await this.readNow(taskId);
    const artifacts = artifactRows(asked.artifacts).map((row) => this.artifactView(row, marks?.get(row.id), !!marks));
    const unseen = [...items, ...artifacts].filter((item) => item.unseen).length;
    return { items: [...artifacts, ...askedOpen, ...you(false), ...derived.filter(closed), ...you(true), ...items.filter((item) => item.section !== 'you')], reviewsForYou,
      ...(now ? { now } : {}), ...(marks ? { unseen } : {}) };
  }

  /**
   * An artifact as a reader sees it: seen per person, and new to them again
   * whenever the agent changed it since they marked it — an artifact they
   * looked at that changed is one they have not seen (§ Artifacts).
   */
  private artifactView(row: ArtifactRow, mark: SeenMark | undefined, read: boolean): TodoItemView {
    if (!read) return row;
    const seen = seenState(row, mark, this.now());
    const fresh = seen.unseen || seen.updated;
    return { ...row, ...(fresh ? { unseen: true } : { seenAt: seen.seenAt! }), ...(seen.archived && !fresh ? { archived: true } : {}) };
  }

  /** One item of the card as `caller` reads it, as it is now. */
  async item(taskId: string, id: string, caller?: TodoCaller): Promise<TodoItemView> {
    const row = (await this.store.todoRows(taskId)).find((candidate) => candidate.id === id);
    if (!row) throw new NotFoundError(`no Status item ${id} on task ${taskId}`);
    return this.view(taskId, row, caller);
  }

  /** The agent's "Now" line, if it set one. */
  async readNow(taskId: string): Promise<StatusNow | undefined> {
    const raw = await this.store.kvGet(statusNowKey(taskId)).catch(() => undefined);
    try {
      const value = raw ? JSON.parse(raw) as Partial<StatusNow> : undefined;
      return value && typeof value.text === 'string' && value.text ? { text: value.text, at: Number(value.at) || 0, state: String(value.state ?? '') } : undefined;
    } catch { return undefined; }
  }

  /**
   * Set (or, with '' / null, clear) the card's "Now" line: what the agent is
   * doing, waiting on or blocked on, in a line. It stands while the task stays
   * in the state it was written in (`state`); after that the card says the
   * state itself (wiki features/task-status § Now).
   */
  async setNow(taskId: string, projectId: string, caller: TodoCaller, raw: unknown, state: string): Promise<StatusNow | undefined> {
    const text = this.field(() => statusLine(raw, 'now', STATUS_NOW_MAX));
    const now = text ? { text, at: this.now(), state } : undefined;
    for (let attempt = 0; attempt < 12; attempt++) {
      const previous = await this.store.kvGet(statusNowKey(taskId));
      if (await this.store.kvCompareAndSet(statusNowKey(taskId), previous, now ? JSON.stringify(now) : undefined)) break;
    }
    await this.store.appendAudit({ principalId: caller.principal, action: 'todo.now', scopeKey: `project:${projectId}`,
      detail: { taskId, text: text ?? null, by: caller.actor } });
    return now;
  }

  /**
   * Mark items seen (or, `seen` false, new again) for one person: Answers,
   * Info, and the agent's work once finished. Seen is per person, so it
   * needs one; nothing else changes and nobody is told.
   */
  async markSeen(taskId: string, caller: TodoCaller, raw: unknown, seen = true, artifacts?: TodoAskContext['artifacts']): Promise<SeenResult> {
    if (!caller.userId) throw new ValidationError('only a person marks items seen: seen is per person');
    if (!Array.isArray(raw) || !raw.length || !raw.every((id) => typeof id === 'string')) throw new ValidationError('ids must be a list of item ids');
    const ids = [...new Set(raw as string[])];
    // The task's Artifacts are seen as its items are (§ Artifacts), each by its own marks.
    const rows = new Map<string, Pick<TodoRow, 'title' | 'status' | 'changedAt' | 'seenAllAt'> & { section: TodoItemView['section'] }>([
      ...(await this.store.todoRows(taskId)).map((row) => [row.id, row] as const),
      ...artifactRows(artifacts).map((row) => [row.id, row] as const)]);
    const marks = await this.store.statusSeenMarks(taskId, caller.userId);
    const now = this.now();
    // A mark is idempotent (wiki features/task-status § One click): an item
    // gone meanwhile (the agent deleted it) or already marked so is not an error,
    // and nothing is written for it — a second click, a retry, or a stale
    // card's ✓ all succeed.
    const alreadyGone: string[] = [];
    const alreadySeen: string[] = [];
    const write: string[] = [];
    for (const id of ids) {
      const row = rows.get(id);
      if (!row) { alreadyGone.push(id); continue; }
      if (seen && !seeable(row)) throw new ValidationError(row.section === 'you'
        ? `"${row.title}" needs you: it is done or not, never just seen`
        : `"${row.title}" is not finished yet: only done (or dropped) work is marked seen`);
      const mark = marks.get(id);
      const state = seenState(row, mark, now);
      // Seen already, unchanged since, and not followed (a ✓ on a followed item ends following).
      if (seen && !state.unseen && !state.updated && !mark?.follow) { alreadySeen.push(id); continue; }
      write.push(id);
    }
    if (write.length) await this.store.setStatusSeen(taskId, caller.userId, write, seen ? { at: now } : undefined);
    return { marked: write, alreadySeen, alreadyGone };
  }

  /**
   * A person's message replied to an item of the card (its quote names it,
   * statusReplyTarget): they follow it from now on — its changes are news to
   * them again until they mark it once more (wiki features/task-status § Seen).
   * Needs-you steps are done or not for everyone: nothing to follow.
   */
  async followReply(taskId: string, userId: string, text: unknown, at: number): Promise<string | undefined> {
    const target = statusReplyTarget(text);
    if (!target || target.section === 'you') return undefined;
    const row = (await this.store.todoRows(taskId)).find((candidate) => candidate.id === target.id);
    if (!row || row.deletedAt || row.section === 'you') return undefined;
    await this.store.followStatusItem(taskId, userId, row.id, at);
    return row.id;
  }

  /**
   * Dismiss an item of the card's own (wiki features/task-status § Dismiss):
   * a Needs-you step is put aside for everyone (shared, like its tick) and
   * the agent is told; anything else is put away for this person only — it
   * goes to their Archive and stays there when it changes, unless they
   * follow it (they replied to it since). Open work is not put away: it shows
   * while it is open.
   */
  async dismissItem(taskId: string, projectId: string, caller: TodoCaller, id: string,
    withdrawn?: { reason: string }): Promise<{ shared: boolean; item?: TodoItemView; alreadyGone?: true }> {
    const current = (await this.store.todoRows(taskId)).find((row) => row.id === id);
    // Gone meanwhile (deleted by whoever added it): nothing left to put away, which is what was asked.
    if (!current) return { shared: false, alreadyGone: true };
    if (current.section !== 'you') {
      if (!caller.userId) throw new ValidationError('only a person puts an item away: it is put away for them alone');
      if (!seeable(current)) throw new ValidationError(`"${current.title}" is not finished yet: only done (or dropped) work is put away`);
      await this.store.setStatusSeen(taskId, caller.userId, [id], { at: this.now(), putAway: true });
      return { shared: false, item: await this.view(taskId, current, caller, { marks: await this.store.statusSeenMarks(taskId, caller.userId) }) };
    }
    const now = this.now();
    let changed = false;
    let gone = false;
    const row = await this.store.changeTodo(taskId, id, (step) => {
      if (!step || step.deletedAt) { gone = true; return null; }
      if (todoClosed(step)) return null;
      changed = true;
      // Withdrawn by an agent (withdraw_ask): dropped, saying why.
      const note = withdrawn ? [...`Withdrawn: ${withdrawn.reason}`].slice(0, STATUS_NOTE_MAX).join('') : undefined;
      const next: TodoRow = { ...step, status: 'dropped', updatedAt: now, changedAt: now, doneBy: caller.actor, doneAt: now, ...(note ? { note } : {}) };
      if (caller.actor !== OWN_AGENT) {
        const notice = mergedNotice(step.notice, 'dismissed');
        if (notice && notice !== 'drop') { next.notice = notice; next.noticeBy = caller.actor; }
      }
      return next;
    });
    if (gone) return { shared: true, alreadyGone: true };
    if (changed && row) await this.audit(caller, projectId, withdrawn ? 'todo.withdrawn' : 'todo.dismissed', taskId, row);
    return { shared: true, item: await this.view(taskId, row ?? current, caller) };
  }

  /** What the task waits on from people, as it is now (read-only items). */
  private async asks(taskId: string, view: TodoTaskView | undefined, reviewsForYou: string[], asked: TodoAskContext): Promise<TodoAsk[]> {
    const requests = requestAsks(asked.requests ?? []);
    const questions = (view?.messages || view?.waitingFor
      ? conversationAsks({ messages: view.messages ?? [], waitingFor: view.waitingFor, status: view.status ?? 'active' },
        { requestsOpen: requests.some((ask) => !ask.done && !ask.dismissed), ...(asked.closures ? { closed: asked.closures } : {}),
          ...(asked.openFrom !== undefined ? { openFrom: asked.openFrom } : {}), ...(asked.answeringTasks ? { answeringTasks: asked.answeringTasks } : {}) }) : [])
      .map(({ asker, people: _people, ...ask }): TodoAsk => {
        if (!askOpen(ask)) return ask;
        // The wait's own question: whom it waits on. The main agent's other
        // questions, while its agent Responder answers it: the Responder's (#1391).
        const decision = ask.wait ? asked.question : asked.responderAnswers && asker === MAIN_AGENT ? asked.responderAnswers : undefined;
        return { ...ask, ...(decision ? { mayDecide: decision.mayDecide, ...(decision.waitingOn ? { waitingOn: decision.waitingOn } : {}) } : {}),
          ...(asked.notNowRoute && decision?.mayDecide !== false ? { dismiss: 'not-now' as const, dismissRoute: asked.notNowRoute(ask.id) } : {}) };
      });
    const checkout = (id: string) => view?.shipments?.find((shipment) => shipment.childTaskId === id)?.checkout
      ?? view?.subTaskSummaries?.find((child) => child.id === id)?.pullRequest?.checkout;
    const reviewKind = asked.review?.named ? 'review-named' as const : 'review' as const;
    const reviews: TodoAsk[] = reviewsForYou.map((id) => ({ id: `review:${id}`, kind: reviewKind, done: false, createdAt: Number.MAX_SAFE_INTEGER,
      mayDecide: true, title: id === taskId ? 'Review and confirm' : `Review and confirm ${checkout(id) ?? 'the pull request'}`, requestId: id }));
    // A Review waiting on someone else: listed for the reader as whom it waits on — and, for a
    // maintainer of its project, theirs to confirm too, though not asked of them (#1704).
    if (!reviews.length && asked.review?.waitingOn && view?.stage === 'review' && !['done', 'cancelled', 'failed'].includes(view.status ?? ''))
      reviews.push({ id: `review:${taskId}`, kind: reviewKind, done: false, createdAt: Number.MAX_SAFE_INTEGER,
        mayDecide: !!asked.review.asMaintainer, ...(asked.review.asMaintainer ? { asMaintainer: true as const } : {}),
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
      if (missing) throw new NotFoundError(`no Status item ${missing} on task ${taskId}`);
      return [...ids, ...sortTodos(live).map((row) => row.id).filter((id) => !ids.includes(id))];
    });
    await this.store.appendAudit({ principalId: caller.principal, action: 'todo.reordered', scopeKey: `project:${projectId}`,
      detail: { taskId, order: ids, by: caller.actor } });
    return Promise.all(sortTodos(rows).map((row) => this.view(taskId, row, caller)));
  }

  /** What an add or update says, read and checked (the same rules either way). */
  private readChange(input: TodoInput, caller: TodoCaller): ItemChange {
    const rawTitle = input.title ?? input.text;
    const rawSection = input.section ?? input.owner;
    const change: ItemChange = {
      ...(rawTitle !== undefined ? { title: this.field(() => todoTitle(rawTitle)) } : {}),
      ...(input.body !== undefined ? { body: this.field(() => todoBody(input.body) ?? null) } : {}),
      ...(rawSection !== undefined ? { section: this.field(() => statusSection(rawSection)) } : {}),
      ...(input.status !== undefined && input.status !== null ? { status: this.field(() => workStatus(input.status)) } : {}),
      ...(input.group !== undefined ? { group: this.field(() => statusLine(input.group, 'group', STATUS_GROUP_MAX) ?? null) } : {}),
      ...(input.note !== undefined ? { note: this.field(() => statusLine(input.note, 'note', STATUS_NOTE_MAX) ?? null) } : {}),
      ...((input.waitsOn ?? input.waits_on) !== undefined ? { waitsOn: this.field(() => statusWaitsOn(input.waitsOn ?? input.waits_on) ?? null) } : {}),
      ...(input.task !== undefined ? { task: this.field(() => statusTask(input.task) ?? null) } : {}),
      ...(input.attachments !== undefined ? { attachments: readAttachments(input.attachments) } : {}),
    };
    // Evidence on the card is the task's own agents' (§ Attachments): people write in the conversation.
    if (change.attachments !== undefined && caller.actor !== OWN_AGENT)
      throw new CapabilityError('only the task\'s own agents attach to its Status items');
    if (change.task && !change.task.startsWith('task_')) throw new ValidationError(`task ${change.task}: name the task by its id (the API resolves a number)`);
    if (input.done !== undefined) {
      if (typeof input.done !== 'boolean') throw new ValidationError('done must be true or false');
      change.done = input.done;
    }
    if (change.section === 'answers' && caller.userId)
      throw new ValidationError('Answers are the agent\'s answers to your questions: ask in a message, or add it to Info or Agent\'s work');
    return change;
  }

  /** The row a change makes of `current` (or of a new item), section rules applied. */
  private applied(current: TodoRow, change: ItemChange): TodoRow {
    const next: TodoRow = { ...current, ...(change.title !== undefined ? { title: change.title } : {}) };
    if (change.section) { next.section = change.section; next.owner = sectionOwner(change.section); }
    for (const key of ['body', 'group', 'note', 'waitsOn', 'task'] as const) {
      const value = change[key];
      if (value === undefined) continue;
      if (value) next[key] = value; else delete next[key];
    }
    // Said again, attachments replace the earlier ones whole, as a body does.
    if (change.attachments !== undefined) {
      if (change.attachments) next.attachments = change.attachments; else delete next.attachments;
    }
    if (next.section === 'work') {
      // A status says whether it is done; a bare done/undone moves it to Done / back to Working.
      const status = change.status ?? (change.done === true ? 'done' : change.done === false && next.status === 'done' ? 'working' : next.status ?? 'todo');
      next.status = status;
      next.done = status === 'done';
    } else if (next.section === 'you') {
      if (change.status && change.status !== 'dropped') throw new ValidationError('a Needs-you step is ticked (done) or dismissed, not given a work status');
      if (change.status === 'dropped') next.status = 'dropped';
      else if (change.done !== undefined) { next.done = change.done; if (change.done) delete next.status; }
      else if (next.status && next.status !== 'dropped') delete next.status;
    } else {
      if (change.status || change.done) throw new ValidationError(`${STATUS_SECTION_LABELS[next.section]} items have no status: people mark them seen`);
      delete next.status;
      next.done = false;
    }
    if (next.section !== 'info') delete next.group;
    if (next.section !== 'work') delete next.task;
    if (next.section !== 'work' && next.status !== 'dropped') { delete next.note; delete next.waitsOn; }
    if (next.status !== 'blocked') delete next.waitsOn;
    if (next.section === 'work' && next.status === 'blocked' && !next.note && !next.waitsOn)
      throw new ValidationError(`"${next.title}" is blocked: say on what — waits_on (a Needs-you item's id, or a task: #12) and/or a one-line note`);
    if (next.section === 'work' && next.status === 'dropped' && !next.note)
      throw new ValidationError(`"${next.title}" is dropped: give the reason in note (one line)`);
    if (next.section === 'work' && !['blocked', 'dropped'].includes(next.status ?? '')) delete next.note;
    return next;
  }

  /**
   * Add an item, or — given the id of one that exists — update it: an agent
   * names its items, so saying the same one again never duplicates it.
   */
  async add(taskId: string, projectId: string, caller: TodoCaller, input: TodoInput): Promise<TodoChangeResult> {
    if (typeof input.id === 'string' && isAskId(input.id)) throw this.askRefusal(input.id);
    if (input.id !== undefined && !validTodoId(input.id))
      throw new ValidationError('id must be 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit');
    const change = this.readChange(input, caller);
    if (change.title === undefined) throw new ValidationError('title must not be empty');
    const id = (input.id as string | undefined) ?? newId('td');
    let created = false, unchanged = false;
    let before: TodoRow[] = [];
    let previous: TodoRow | undefined;
    const now = this.now();
    const row = await this.store.changeTodo(taskId, id, (current, live) => {
      before = live;
      previous = current && !current.deletedAt ? current : undefined;
      if (current?.deletedAt && !sameAuthor(current.createdBy, caller.actor)) throw new ValidationError(`id ${id} was used by another item: pick another`);
      if (previous) {
        this.assertMayEdit(previous, caller, change);
        const next = this.changed(previous, caller, now, change);
        this.assertAgentYouItem(next, caller);
        unchanged = next === previous;
        return unchanged ? null : next;
      }
      if (live.length >= TODO_ITEMS_MAX) throw new ValidationError(`a Status card holds at most ${TODO_ITEMS_MAX} items: delete some first (finished ones the person has seen are safe to delete)`);
      created = true;
      const section = change.section ?? 'work';
      if (caller.userId && !PERSON_SECTIONS.includes(section)) throw new ValidationError(`people add to ${PERSON_SECTIONS.map((name) => STATUS_SECTION_LABELS[name]).join(', ')}`);
      // (An id used again after its item was deleted starts afresh.)
      const notice = caller.actor === OWN_AGENT ? undefined : 'added' as const;
      // A new item goes to the end of its group.
      const position = Math.max(0, ...live.map((row) => row.position ?? 0)) + 1;
      const base: TodoRow = { id, title: change.title!, section, owner: sectionOwner(section), position, done: false,
        createdBy: caller.actor, createdAt: now, updatedAt: now, changedAt: now, ...(caller.actor === OWN_AGENT ? { sourceAt: now } : {}),
        ...(notice ? { notice, noticeBy: caller.actor } : {}) };
      const fresh = this.applied(base, { ...change, section });
      if (fresh.done || fresh.status === 'dropped') { fresh.doneBy = caller.actor; fresh.doneAt = now; }
      this.assertAgentYouItem(fresh, caller);
      return fresh;
    });
    if (!unchanged) await this.audit(caller, projectId, created ? 'todo.added' : 'todo.updated', taskId, row!);
    return { item: await this.view(taskId, row!, caller), created, ...(lastYouTicked(caller, before, previous, row) ? { lastYouTicked: true } : {}) };
  }

  /** Change an item: its status or tick (anyone who may message the task),
   *  or its words and section (only whoever made it). */
  async update(taskId: string, projectId: string, caller: TodoCaller, id: string, patch: TodoInput & Record<string, unknown>): Promise<TodoChangeResult> {
    if (isAskId(id)) throw this.askRefusal(id);
    const unknown = Object.keys(patch).filter((key) => !PATCHABLE.has(key));
    if (unknown.length) throw new ValidationError(`cannot change ${unknown.join(', ')}: only title, body, section, status, done, group, note, waits_on, task and attachments`);
    const change = this.readChange(patch, caller);
    let before: TodoRow[] = [];
    let previous: TodoRow | undefined;
    let unchanged = false;
    const now = this.now();
    const row = await this.store.changeTodo(taskId, id, (current, live) => {
      before = live;
      if (!current || current.deletedAt) throw new NotFoundError(`no Status item ${id} on task ${taskId}`);
      previous = current;
      this.assertMayEdit(current, caller, change);
      const next = this.changed(current, caller, now, change);
      if (change.title !== undefined || change.body !== undefined || change.section) this.assertAgentYouItem(next, caller);
      unchanged = next === current;
      return unchanged ? null : next;
    });
    if (!unchanged) await this.audit(caller, projectId, todoClosed(row!) && !todoClosed(previous!) && row!.done ? 'todo.ticked'
      : !row!.done && previous!.done ? 'todo.unticked' : 'todo.updated', taskId, row!);
    return { item: await this.view(taskId, row!, caller), ...(lastYouTicked(caller, before, previous, row) ? { lastYouTicked: true } : {}) };
  }

  /** Delete an item: only whoever made it. */
  async remove(taskId: string, projectId: string, caller: TodoCaller, id: string): Promise<{ alreadyGone?: true }> {
    if (isAskId(id)) throw this.askRefusal(id);
    let removed: TodoRow | undefined;
    let gone = false;
    await this.store.changeTodo(taskId, id, (current) => {
      // An id that never was (a typo) is refused; one deleted already (a second
      // delete, a retry) is done, and said so (wiki features/task-status § One click).
      if (!current) throw new NotFoundError(`no Status item ${id} on task ${taskId}`);
      if (current.deletedAt) { gone = true; return null; }
      if (!sameAuthor(current.createdBy, caller.actor))
        throw new CapabilityError(`only whoever added "${current.title}" may delete it; tick it off instead`);
      removed = current;
      // The agent's own, or a person's the agent never heard of: nothing to tell,
      // and the row stays only as a quiet tombstone until the agent's next turn
      // begins (takeTodoNotices), so a repeat of this delete is known for one.
      const notice = caller.actor === OWN_AGENT ? undefined : mergedNotice(current.notice, 'deleted');
      const { notice: _notice, noticeBy: _noticeBy, ...rest } = current;
      const told = notice && notice !== 'drop' ? { notice, noticeBy: caller.actor } : { attachments: undefined };
      return { ...rest, deletedAt: this.now(), updatedAt: this.now(), ...told };
    });
    if (removed) await this.audit(caller, projectId, 'todo.deleted', taskId, removed);
    return gone ? { alreadyGone: true } : {};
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
    return `Ticked off "${item.title}": nothing else on the Status card waits on me.${others ? `\n\n${others}` : ''}`;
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
   * how (wiki features/task-status § Asking): input in tavya is asked for with
   * a form, and is listed by itself. A person's own items are theirs to word.
   */
  private assertAgentYouItem(item: TodoRow, caller: TodoCaller): void {
    if (caller.userId || item.section !== 'you' || todoClosed(item) || item.body) return;
    throw new ValidationError(`"${item.title}": a Needs-you item is only for a step a person must take outside tavya, and needs a body saying how to do it. `
      + 'To ask for input (a choice, a value, a secret, a decision), ask with a form in your message (or pause with needs_input): '
      + 'the question is listed under Needs you by itself and ticks when answered.');
  }

  /** Ticking and a status are anyone's; the words, the section and the sub-section are the maker's (sameAuthor). */
  private assertMayEdit(current: TodoRow, caller: TodoCaller, change: ItemChange): void {
    const edits = (change.title !== undefined && change.title !== current.title) || (change.section !== undefined && change.section !== current.section)
      || (change.body !== undefined && (change.body ?? undefined) !== current.body)
      || (change.group !== undefined && (change.group ?? undefined) !== current.group)
      || (change.attachments !== undefined && !sameAttachments(change.attachments ?? undefined, current.attachments));
    if (edits && !sameAuthor(current.createdBy, caller.actor))
      throw new CapabilityError(`only whoever added "${current.title}" may edit it; change its status, or add an item of your own`);
  }

  private changed(current: TodoRow, caller: TodoCaller, now: number, change: ItemChange): TodoRow {
    const next = this.applied(current, change);
    const closedBefore = todoClosed(current), closedNow = todoClosed(next);
    if (closedNow && !closedBefore) { next.doneBy = caller.actor; next.doneAt = now; }
    else if (!closedNow && closedBefore) { delete next.doneBy; delete next.doneAt; }
    const seen = (row: TodoRow) => JSON.stringify([row.title, row.body ?? '', row.section, row.status ?? '', row.group ?? '', row.note ?? '', row.waitsOn ?? '', row.task ?? '', row.done,
      row.attachments ?? []]);
    let what: TodoChange | undefined;
    if (next.done !== current.done) what = next.done ? 'ticked' : 'unticked';
    else if (seen(next) !== seen(current)) what = 'edited';
    if (!what) return current;
    next.updatedAt = now;
    // What a reader sees changed: seen before, it is new to them again ("Updated").
    next.changedAt = now;
    if (caller.actor === OWN_AGENT) next.sourceAt = now;
    // The agent's own changes are no news to it: they leave what was there.
    if (caller.actor !== OWN_AGENT) {
      const notice = mergedNotice(current.notice, what);
      if (!notice || notice === 'drop') { delete next.notice; delete next.noticeBy; }
      else { next.notice = notice; next.noticeBy = caller.actor; }
    }
    return next;
  }

  private async audit(caller: TodoCaller, projectId: string, action: string, taskId: string, item: TodoItem): Promise<void> {
    // Not awaited: the write never waits for the task's needs; a read right after waits for it (TaskNeedsWatch.settled).
    void Promise.resolve().then(() => this.onWrite?.(taskId)).catch(() => undefined);
    await this.store.appendAudit({ principalId: caller.principal, action, scopeKey: `project:${projectId}`,
      detail: { taskId, itemId: item.id, title: item.title, ...(item.body ? { body: item.body } : {}), section: item.section, owner: item.owner,
        ...(item.status ? { status: item.status } : {}), ...(item.note ? { note: item.note } : {}), ...(item.task ? { task: item.task } : {}),
        ...(item.attachments?.length ? { attachments: item.attachments.map(({ kind, label, target, command, artifact }) => ({ kind, label, ...(target ? { target } : {}),
          ...(command ? { command } : {}), ...(artifact ? { artifact } : {}) })) } : {}), done: item.done, by: caller.actor } });
  }
}

/**
 * Whether `actor` may change the words of an item `maker` added (wiki
 * features/task-status § Who edits what): a person's words are theirs alone;
 * an item no person wrote — the task's agents', another task's agent's (its
 * creator's, or a fork of it working elsewhere: #1601's Responder, a fork of
 * the CEO, could not update the CEO's own item), tavya's — is any agent's to
 * keep current. People never rewrite an agent's item: they add their own.
 */
export function sameAuthor(maker: TodoActor, actor: TodoActor): boolean {
  const person = (who: TodoActor) => who.startsWith('user:');
  return maker === actor || (!person(maker) && !person(actor));
}

/**
 * Whether a person just ticked the last open "you" item. Only that wakes the
 * agent (wiki features/task-status § Agent awareness): it asked for those steps
 * because something it does next depends on them, and the person is done.
 */
function lastYouTicked(caller: TodoCaller, before: readonly TodoRow[], previous: TodoRow | undefined, row: TodoRow | undefined): boolean {
  if (!caller.userId || caller.actor === OWN_AGENT || !previous || previous.done || !row?.done || row.section !== 'you') return false;
  return !openTodos(before.map((item) => (item.id === row.id ? row : item)), 'you').length;
}

function parseLines(raw: string | undefined): string[] {
  try { const value = raw ? JSON.parse(raw) : []; return Array.isArray(value) ? value.map(String) : []; } catch { return []; }
}
