/**
 * A task's Status card (wiki features/task-status; it began as the to-do
 * list, so its code keeps the `todo` names): the one durable summary of what
 * the people the task works for need to know now, because what matters keeps
 * getting buried in the agent's messages. Four sections: **Needs you** (steps
 * a person takes outside tavya, beside every ask the task makes, derived),
 * **Answers** (the person's questions and their current answer), **Info**
 * (plans, designs, trade-offs) and **Agent's work** (one user-facing item per
 * thing asked for, with a status). Each item is a short title and an optional
 * markdown body, updated in place. Pure: the store keeps rows, the API
 * decides who may change what.
 *
 * It lives in the database, not in workflow state: people edit it while the
 * workflow is parked, finished or replaying, and no workflow reads it, so it
 * needs no signal, query or `patched()` branch, and every workflow kind gets
 * it at once (wiki features/task-status § Where it lives).
 */

import type { DecisionKind } from './decision-kinds.js';
import type { AskAttachment, ReviewAction } from './types.js';

/** What an agent attaches to an item or an ask (wiki features/task-status § Attachments): see AskAttachment. */
export type StatusAttachment = AskAttachment;

/** `you`: whoever the task waits on (normally its creator). `agent`: its agents.
 *  Kept for callers from before sections: `you` is the Needs-you section, `agent` every other. */
export type TodoOwner = 'you' | 'agent';
export const TODO_OWNERS: readonly TodoOwner[] = ['you', 'agent'];

/** The card's sections, in reading order. */
export type StatusSection = 'you' | 'answers' | 'info' | 'work';
export const STATUS_SECTIONS: readonly StatusSection[] = ['you', 'answers', 'info', 'work'];
export const STATUS_SECTION_LABELS: Record<StatusSection, string> = { you: 'Needs you', answers: 'Answers', info: 'Info', work: "Agent's work" };
/** The read-only section above Needs you: the task's review info, one item per action (§ Artifacts). */
export const ARTIFACTS_SECTION = 'artifacts' as const;
/** Who may add to a section: people never write the agent's answers. */
export const PERSON_SECTIONS: readonly StatusSection[] = ['you', 'info', 'work'];

/** Where an item of the agent's work is. `blocked` says what it waits on; `dropped` why. */
export type WorkStatus = 'todo' | 'working' | 'blocked' | 'done' | 'dropped';
export const WORK_STATUSES: readonly WorkStatus[] = ['todo', 'working', 'blocked', 'done', 'dropped'];
export const WORK_STATUS_LABELS: Record<WorkStatus, string> = { todo: 'Not started', working: 'Working', blocked: 'Blocked', done: 'Done', dropped: 'Dropped' };

/** Seen items older than this fold into the card's Archive (a permanent task's card stays short). */
export const STATUS_ARCHIVE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
/** A blocked or dropped item's one line; an Info sub-section's name; the agent's "Now". */
export const STATUS_NOTE_MAX = 120;
export const STATUS_GROUP_MAX = 40;
export const STATUS_NOW_MAX = 120;

/** Who made a change: `user:<id>` (a person), `agent` (one of the task's own
 * agents) or `task:<id>` (another task's agent, as messages name it). */
export type TodoActor = string;
export const OWN_AGENT: TodoActor = 'agent';

export interface TodoItem {
  /** Stable within its task: an agent names its own (`deploy-staging`), so
   *  updating an item never duplicates it; a person's get `td_…`. */
  id: string;
  /** Short and imperative: "Add the DNS record". One line. */
  title: string;
  /** How, why, links, a list: markdown, drawn by the console's renderer. */
  body?: string;
  /** Its section on the card. */
  section: StatusSection;
  /** `you` for the Needs-you section, else `agent` (what callers from before sections read). */
  owner: TodoOwner;
  /** Agent's work: where it is (Not started … Done, Dropped). A Needs-you
   *  step put aside (dismissed) is `dropped`. Answers and Info have none. */
  status?: WorkStatus;
  /** Info: the custom sub-section it is listed under ("Trade-offs"). */
  group?: string;
  /** Blocked: what it waits on, in a line; Dropped: why. */
  note?: string;
  /** Blocked: the item of this card (a Needs-you step, a request) or the task
   *  (`#12`, `task_…`) it waits on, which the card links. */
  waitsOn?: string;
  /** Agent's work: the task that does it (its id). When that task ends tavya
   *  closes the item — Done when it is done, Dropped ("Cancelled") when it is
   *  cancelled — and the card's agent hears it (wiki features/task-status §
   *  Work that ends by itself). */
  task?: string;
  /** Evidence the agent attached: files (saved when attached), pages and commands, shown under its body. */
  attachments?: StatusAttachment[];
  /** Its place when people could drag items (before the card read newest
   *  first): kept in the table, read by nothing. */
  position?: number;
  /** Needs you: ticked. Agent's work: status `done`. */
  done: boolean;
  doneBy?: TodoActor;
  doneAt?: number;
  createdBy: TodoActor;
  createdAt: number;
  updatedAt: number;
  /** When what a reader sees of it last changed (title, body, section,
   *  status, note, group, waits on, task, attachments; a no-op write is no
   *  change): a reader who marked it before that sees it "Updated", new again
   *  only if they follow it (seenState); the card lists newest first by it
   *  (sortTodos). A seen mark is not a change. */
  changedAt: number;
  /** When an agent last wrote it: the message of that moment is where it came from. */
  sourceAt?: number;
  /** Seen by everyone as of then: items finished before the card had seen
   *  marks, so a long list does not come back as new. */
  seenAllAt?: number;
}

/** A row as the store keeps it: deleted rows stay until the agent was told. */
export interface TodoRow extends TodoItem {
  deletedAt?: number;
  /** What a person did that the agent has not been told yet (see {@link TodoChange}). */
  notice?: TodoChange;
  noticeBy?: TodoActor;
}

/** What a person did to an item, merged into the one thing the agent must hear. */
export type TodoChange = 'added' | 'edited' | 'ticked' | 'unticked' | 'deleted' | 'dismissed';

/**
 * What a task waits on from people, read from the ask itself: a form or
 * question an agent asked, each kind of request task #1093 sorted (Allow,
 * vault, Connect, spend, repository access…) and a Review (wiki
 * features/task-status § Derived "You" items). Listed with the "You" items,
 * read-only. The catalogue: src/domain/decision-kinds.ts.
 */
export type TodoAskKind = DecisionKind;

/** A call that acts on a derived item, through the ask's own route. */
export interface TodoRoute { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: Record<string, unknown> }
/** An answer offered on a derived item: its label and the call it makes. */
/** `disabled`: shown, not usable yet; `tip` says why. */
/** An answer on an item: a call through its request's own route, or (`href`) a page elsewhere it opens, as Stripe's to fund a card. */
export interface TodoAction { label: string; route?: TodoRoute; href?: string; primary?: boolean; tip?: string; disabled?: boolean;
  /** Ask the person why first (this is the box's label): their words go as the body's `reason`. */
  reason?: string;
  /** What that box starts with, so the usual answer is one Enter. */
  reasonInitial?: string }

/** An item as a reader sees it: names for its actors, and whether they may edit it. */
export interface TodoItemView extends Omit<TodoItem, 'section'> {
  /** `artifacts`: one of the task's Artifacts, read-only (wiki features/task-status § Artifacts). */
  section: StatusSection | typeof ARTIFACTS_SECTION;
  /** An artifact: its Review action, with its place among the Review's actions
   *  (`index`), through which it is opened and run as the Review's are. */
  action?: ReviewAction & { index: number };
  createdByLabel?: string;
  doneByLabel?: string;
  /** The reader made it, so may edit and delete it (anyone may tick it). */
  mine?: boolean;
  /** Set only on a derived "You" item: what kind of request it is. Such an
   *  item is not a row of the list: it is answered where it was asked. */
  kind?: TodoAskKind;
  /** A derived item: the console page that acts on it. */
  path?: string;
  /** A question's form (its ```form source), answered inline. */
  form?: string;
  /** A question: the message that asked it. */
  messageId?: string;
  /** A request: its id, as its own routes name it. */
  requestId?: string;
  /** One short plain line under its title wherever it shows (For you, the Status card): a reported payment's agent's words. */
  line?: string;
  /** What a notification shows instead of the title, when that is clean (KarmaxApi.inboxAnswers): a site request whose title
   *  names a login by what a notification may not show (`NATWEST 9352`), or asks for a site on another domain. */
  alertTitle?: string;
  /** The ask the task's current wait is (its waiting card). */
  wait?: boolean;
  /** Whether the reader may decide it (task #1093's rule, the same as its
   *  buttons'); false: it waits on someone else, named in `waitingOn`. */
  mayDecide?: boolean;
  waitingOn?: string;
  /** A Review the reader may confirm only as a maintainer of its project: it waits on `waitingOn`, not on them (#1704). */
  asMaintainer?: true;
  /** The reader's own other account that decides it (#1596's linked accounts): "Open in your … window". */
  linkedDecider?: { userId: string; name: string };
  /** A request an Authorizer was called in to decide: deciding, what it decided,
   *  or that it stopped (src/platform/avatar-decisions.ts, task #1205). */
  avatarDecision?: import('./avatar-decision.js').AvatarDecision;
  /** A credential request for an item the vault lacks, which the reader may approve:
   *  the fields its card asks for, saved through `fillRoute` (src/domain/credential-fill.ts). */
  fill?: import('./credential-fill.js').CredentialFill;
  fillRoute?: TodoRoute;
  /** What its ✕ does for this reader (src/domain/decision-kinds.ts), and the
   *  call that does it: a request's own Ignore, or a question's Not now. */
  dismiss?: 'ignore' | 'not-now';
  dismissRoute?: TodoRoute;
  /** A request decided right on the item: its answers, each through the
   *  request's own route (a person's relay: Allow, Always, Decline). */
  actions?: TodoAction[];
  /** Its one-tap answers for this reader (src/domain/ask-answers.ts; GET …/status?answers=1): what a list row and a
   *  notification offer, each answered by POST /api/tasks/:id/asks/:itemId/answer {answer: id}. */
  inlineAnswers?: Array<Omit<import('./ask-answers.js').AskAnswer, 'route'>>;
  /** A time-limited ask's built-in "send it again" (RESEND_ANSWERS, wiki features/time-limited-asks § Resend):
   *  which one it carries. Its button is the `actions` entry the list adds for whoever may answer it. */
  resend?: import('./message-forms.js').ResendKind;
  /** When a person last asked for it again: its time limit counts from then, and it stays open. */
  resentAt?: number;
  /** Put aside without an answer ("Not now"): folded with the done ones. */
  dismissed?: { by: string; at: number; byLabel?: string };
  /** For this reader (seen is per person): whether it is new to them. Only
   *  Answers, Info and finished work are seen; `updated`: it changed since
   *  they marked it (new again only if they follow it: seenState). */
  unseen?: boolean;
  updated?: boolean;
  /** When this reader saw it (or put it away: `put away`), and whether that
   *  was long enough ago (or put away) to fold it into the Archive. */
  seenAt?: number;
  putAway?: boolean;
  archived?: boolean;
  /** The message it came from: the agent's message written as it wrote the item. */
  from?: { messageId: string; at: number };
  /** The task that does it (`task`), as the console links it: its number and page. */
  /** `label`: how the card names it (`#12`, or `site#12` for another project's task). */
  taskLink?: { num?: number; path?: string; label?: string };
  /** The task a blocked item waits on, when named by id: as `taskLink`. */
  waitsOnLink?: { num?: number; path?: string; label?: string };
  /** A question asked again, the same or explicitly replaced: `by` is the item
   *  that took its place. Closed (folded, not counted, not answerable). */
  replaced?: { by?: string; at: number };
  /** Taken back by whoever asked it: closed, as a replaced one. */
  withdrawn?: { by: string; at: number; byLabel?: string; reason?: string };
  /** A derived item (an ask): whether it still waits on someone — not answered, put aside, replaced or withdrawn.
   *  `done` says only whether it was answered. */
  open?: boolean;
}

/** The line at the top of the card the agent may set: what it does, waits on or is blocked on. */
export interface StatusNow {
  text: string;
  at: number;
  /** The task's state when it was written (`stage/status/wait kind`): it
   *  stands while that state does; after, the card says the state itself. */
  state: string;
}

/** `GET /api/tasks/:id/todos`, and `todos` on the task's view. */
export interface TodoList {
  /** The list's own items and, among the "You" ones (first), what the task
   *  waits on from people (`kind` set): one list, in reading order. */
  items: TodoItemView[];
  /** The task, or its pull requests' records (several-branch tasks), whose
   *  Review waits on the reader now: what the card's Confirm acts on. */
  reviewsForYou: string[];
  /** The agent's own "Now" line, when it set one. */
  now?: StatusNow;
  /** Items new to this reader (Answers, Info, finished work), for the card's header. */
  unseen?: number;
}

/** A title is a line; anything longer goes in the body. */
export const TODO_TITLE_MAX = 120;
export const TODO_BODY_MAX = 20_000;
/** Items from before titles (one 200-character line) longer than this were split into a title and a body. */
export const TODO_TITLE_SPLIT = 80;
export const TODO_ITEMS_MAX = 100;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validTodoId(id: unknown): id is string {
  return typeof id === 'string' && ID.test(id);
}

/** One line, trimmed; refused when empty or too long (the details go in the body). */
export function todoTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('title must be a string');
  const title = raw.replace(/\s+/g, ' ').trim();
  if (!title) throw new TypeError('title must not be empty');
  if ([...title].length > TODO_TITLE_MAX)
    throw new TypeError(`title must be at most ${TODO_TITLE_MAX} characters: a few words, the details in body (markdown)`);
  return title;
}

/** Markdown, its line breaks kept; '' (or null) clears it. */
export function todoBody(raw: unknown): string | undefined {
  if (raw === null) return undefined;
  if (typeof raw !== 'string') throw new TypeError('body must be a string (markdown)');
  const body = raw.replace(/\r\n?/g, '\n').replace(/\s+$/, '').replace(/^\n+/, '');
  if (body.length > TODO_BODY_MAX) throw new TypeError(`body must be at most ${TODO_BODY_MAX} characters`);
  return body || undefined;
}

/**
 * An item written before titles, as a title and a body: kept whole when it is
 * short; else its first sentence (or clause) when that is short enough, the
 * rest as the body; else its first words, the whole text as the body, so
 * nothing is lost.
 */
export function splitTodoText(text: string): { title: string; body?: string } {
  const whole = text.replace(/\s+/g, ' ').trim();
  if ([...whole].length <= TODO_TITLE_SPLIT) return { title: whole };
  const sentence = /^(.{8,}?[.!?:;])\s+(\S[\s\S]*)$/.exec(whole)
    ?? /^(.{8,}?)\s+[—–-]\s+(\S[\s\S]*)$/.exec(whole);
  const [, head, rest] = sentence ?? [];
  if (head && rest && [...head].length <= TODO_TITLE_SPLIT) return { title: head.replace(/[:;]$/, ''), body: rest };
  const words = whole.slice(0, TODO_TITLE_SPLIT - 1).replace(/\s+\S*$/, '');
  return { title: `${words || whole.slice(0, TODO_TITLE_SPLIT - 1)}…`, body: whole };
}

export function todoOwner(raw: unknown): TodoOwner {
  if (raw === 'you' || raw === 'agent') return raw;
  throw new TypeError('owner must be "you" or "agent"');
}

const SECTION_NAMES: Record<string, StatusSection> = {
  you: 'you', 'needs-you': 'you', 'needs you': 'you', answers: 'answers', answer: 'answers', info: 'info', work: 'work', agent: 'work',
};
/** A section by its name (or an `owner` from before sections: you → Needs you, agent → Agent's work). */
export function statusSection(raw: unknown): StatusSection {
  const section = typeof raw === 'string' ? SECTION_NAMES[raw.trim().toLowerCase()] : undefined;
  if (section) return section;
  throw new TypeError('section must be "you" (Needs you), "answers", "info" or "work" (Agent\'s work)');
}
export const sectionOwner = (section: StatusSection): TodoOwner => (section === 'you' ? 'you' : 'agent');

const STATUS_NAMES: Record<string, WorkStatus> = {
  todo: 'todo', 'not-started': 'todo', 'not started': 'todo', working: 'working', 'in-progress': 'working', blocked: 'blocked', done: 'done', dropped: 'dropped',
};
export function workStatus(raw: unknown): WorkStatus {
  const status = typeof raw === 'string' ? STATUS_NAMES[raw.trim().toLowerCase()] : undefined;
  if (status) return status;
  throw new TypeError('status must be "todo" (Not started), "working", "blocked", "done" or "dropped"');
}

/** One short line, or '' / null to clear it. */
export function statusLine(raw: unknown, name: string, max: number): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new TypeError(`${name} must be a string`);
  const line = raw.replace(/\s+/g, ' ').trim();
  if ([...line].length > max) throw new TypeError(`${name} must be at most ${max} characters: one line`);
  return line || undefined;
}

/** A task as a Status item names it (src/platform/task-ref.ts reads it): `#12` of
 *  the card's project, `site#12` / `acme/site#12` of another, a console
 *  link to it, or its id. The API stores what names another project as its id. */
const STATUS_TASK_REF = /^(?:#\d{1,9}|task_[A-Za-z0-9]{4,40}|[^\s#/]+(?:\/[^\s#/]+)?#\d{1,9}|https?:\/\/\S+\/tasks\/\S+)$/;

/** Whether a waits_on names a task (else it is an item of the card). */
export function waitsOnTask(ref: string): boolean {
  return STATUS_TASK_REF.test(ref);
}

/** What a blocked item waits on: an item of the card (its id) or a task (`#12`, `site#12`, `task_…`). */
export function statusWaitsOn(raw: unknown): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (typeof raw === 'string' && (STATUS_TASK_REF.test(raw.trim()) || /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(raw.trim()))) return raw.trim();
  throw new TypeError('waits_on must be an item id of this card (a Needs-you step or request) or a task (#12, another project\'s as <project>#12, or its id)');
}

/** The task that does an item: `#12` (a task of the card's project), `site#12` (another project's) or a task's id, resolved by the API; '' or null unlinks it. */
export function statusTask(raw: unknown): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (typeof raw === 'string' && STATUS_TASK_REF.test(raw.trim())) return raw.trim();
  throw new TypeError('task must be the task that does this item: #12 (a task of this project), <project>#12 (another project\'s) or its id (task_…)');
}

/** Who closes the items of a task that ended (wiki features/task-status § Work that ends by itself). */
export const TASK_END_ACTOR: TodoActor = 'system:task-end';
/** The note on an item a task's end dropped. */
export const CANCELLED_NOTE = 'Cancelled';
export const LEFT_OPEN_NOTE = 'Still open when the task ended';

/**
 * What a task's end does to one open item of the agent's work (wiki
 * features/task-status § Work that ends by itself), or undefined to leave it:
 * - an item the ended task does (`task`), on any card: Done when the task is
 *   done, Dropped "Cancelled" when it is cancelled — by that task;
 * - an item of the ended task's own card that no other task does: Dropped,
 *   "Cancelled" or "Still open when the task ended" — never Done: that the task
 *   ended says nothing about whether this part of it was done;
 * - an item another task does keeps following that task.
 * The card's agent hears it on its next turn, as it hears a person's change.
 */
export function settledByTaskEnd(row: TodoRow, ended: { taskId: string; status: 'done' | 'cancelled'; ownCard: boolean }, at: number): TodoRow | undefined {
  if (row.deletedAt || row.section !== 'work' || todoClosed(row)) return undefined;
  const doneByIt = row.task === ended.taskId;
  if (!doneByIt && (!ended.ownCard || row.task)) return undefined;
  const done = doneByIt && ended.status === 'done';
  const by = doneByIt ? `task:${ended.taskId}` : TASK_END_ACTOR;
  const next: TodoRow = { ...row, status: done ? 'done' : 'dropped', done, doneBy: by, doneAt: at, updatedAt: at, changedAt: at };
  delete next.waitsOn;
  if (done) delete next.note;
  else next.note = ended.status === 'cancelled' ? CANCELLED_NOTE : LEFT_OPEN_NOTE;
  const notice = mergedNotice(row.notice, done ? 'ticked' : 'edited');
  if (notice && notice !== 'drop') { next.notice = notice; next.noticeBy = by; } else { delete next.notice; delete next.noticeBy; }
  return next;
}

/** Ticked, finished, or put aside: not open any more. */
export const todoClosed = (item: Pick<TodoItem, 'done' | 'status'>): boolean => item.done || item.status === 'dropped';

/** Whether a reader marks it seen: Answers and Info always, the agent's work once it is finished (done or dropped). */
export const seeable = (item: { section: StatusSection | typeof ARTIFACTS_SECTION; status?: WorkStatus }): boolean =>
  item.section === 'answers' || item.section === 'info' || item.section === ARTIFACTS_SECTION
  || (item.section === 'work' && (item.status === 'done' || item.status === 'dropped'));

/**
 * A reader's mark on an item: seen at `at`, or put away (dismissed for them).
 * `follow`: they replied to it (Re: Status) since they last marked it, so its
 * changes after `at` are news to them again until they mark it once more.
 */
export interface SeenMark { at: number; putAway?: boolean; follow?: boolean }

/**
 * How one reader sees an item (seen is per person, wiki features/task-status
 * § Seen). A reader who marked it seen or put it away is done with it: that
 * holds when the agent edits it afterwards (the agent's reply is the news),
 * except while they follow it — they replied to it — when a change after
 * their mark makes it new again. An item nobody marked is seen by everyone
 * from `seenAllAt` (finished before seen marks existed). `updated`: changed
 * since the reader last marked it, whether or not that made it new. Seen 14
 * days ago, or put away, it is archived. Put away holds only while the item
 * is one people mark (finished work: a reopened one shows while it is open).
 * A Needs-you item is never seen: it is done or not, for everyone.
 */
export function seenState(item: Pick<TodoItem, 'status' | 'changedAt' | 'seenAllAt'> & { section: StatusSection | typeof ARTIFACTS_SECTION }, mark: SeenMark | undefined, now: number):
  { unseen: boolean; updated: boolean; seenAt?: number; putAway?: boolean; archived: boolean } {
  if (item.section === 'you' || !seeable(item)) return { unseen: false, updated: false, archived: false };
  const own = mark && (!mark.follow || mark.at >= item.changedAt) ? mark : undefined;
  const seenAt = own ? own.at : mark ? undefined : item.seenAllAt ?? undefined;
  const putAway = !!own?.putAway;
  const lastLook = mark ? mark.at : item.seenAllAt;
  return { unseen: seenAt == null, updated: lastLook != null && lastLook < item.changedAt,
    ...(seenAt != null ? { seenAt } : {}), ...(putAway ? { putAway } : {}),
    archived: putAway || (seenAt != null && now - seenAt > STATUS_ARCHIVE_AFTER_MS) };
}

/**
 * The item a person's message replies to, read from the quote the console
 * puts at its head (wiki features/task-status § Reply):
 * `> Re: Status · answers · q-db — Which database?`.
 */
export function statusReplyTarget(text: unknown): { section: StatusSection; id: string } | undefined {
  const match = /^> Re: Status · (you|answers|info|work) · (\S+) — /.exec(String(text ?? ''));
  return match ? { section: match[1] as StatusSection, id: match[2]! } : undefined;
}

/** The agent's message an item came from: the first it wrote at or after the item (its reply of that moment). */
export function sourceMessage(sourceAt: number | undefined, messages: ReadonlyArray<{ id?: string; role?: string; ts?: number }>): { messageId: string; at: number } | undefined {
  if (sourceAt == null) return undefined;
  const message = messages.find((candidate) => candidate.role === 'agent' && candidate.id && (candidate.ts ?? 0) >= sourceAt);
  return message ? { messageId: message.id!, at: message.ts! } : undefined;
}

/** Agent's work by where it is: in hand, then waiting, then not started; finished below (folded). */
export const WORK_STATUS_RANK: Record<WorkStatus, number> = { working: 0, blocked: 1, todo: 2, done: 3, dropped: 4 };

/** Newest first: last changed (`changedAt`: what a reader sees, never a seen
 *  mark), then last added, then by id so equal times keep one order. */
export const newestFirst = (a: Pick<TodoItem, 'id' | 'changedAt' | 'createdAt'>, b: Pick<TodoItem, 'id' | 'changedAt' | 'createdAt'>): number =>
  (b.changedAt ?? b.createdAt) - (a.changedAt ?? a.createdAt) || b.createdAt - a.createdAt || a.id.localeCompare(b.id);

/** The card in its reading order (wiki features/task-status § Order): by
 *  section (Needs you, Answers, Info, Agent's work); open items before closed
 *  ones (work by its status: working, blocked, not started, done, dropped);
 *  then newest first, so what changed last is on top. The console draws the
 *  same order (web/app.js sortedTodos). */
export function sortTodos<T extends TodoItem>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => todoRank(a) - todoRank(b) || newestFirst(a, b));
}

function todoRank(item: TodoItem): number {
  const within = item.section === 'work' ? WORK_STATUS_RANK[item.status ?? (item.done ? 'done' : 'todo')] ?? 2 : todoClosed(item) ? 3 : 0;
  return Math.max(0, STATUS_SECTIONS.indexOf(item.section)) * 10 + within;
}

export const openTodos = <T extends TodoItem>(items: readonly T[], owner?: TodoOwner): T[] =>
  items.filter((item) => !todoClosed(item) && (item.section === 'you' || item.section === 'work') && (!owner || item.owner === owner));

/**
 * The notice an item keeps after another change by a person, before the
 * agent hears of it: what is still news. An item a person added and then
 * ticked is still "added" (the agent reads its state); ticked and unticked
 * again is no news at all; added then deleted is dropped entirely (`drop`).
 */
export function mergedNotice(previous: TodoChange | undefined, next: TodoChange): TodoChange | undefined | 'drop' {
  if (previous === 'added') return next === 'deleted' ? 'drop' : next === 'dismissed' ? 'dismissed' : 'added';
  if (next === 'deleted') return 'deleted';
  if ((previous === 'ticked' && next === 'unticked') || (previous === 'unticked' && next === 'ticked')) return undefined;
  if (previous === 'edited' && (next === 'ticked' || next === 'unticked')) return next;
  return next;
}

const VERB: Record<TodoChange, string> = { added: 'added', edited: 'changed', ticked: 'ticked off', unticked: 'unticked', deleted: 'deleted', dismissed: 'dismissed' };

/** The quiet note an agent gets on its next turn: what people changed on the Status card. */
export function todoNoticeText(rows: ReadonlyArray<Pick<TodoRow, 'id' | 'title' | 'body' | 'owner' | 'done' | 'notice'> & Partial<Pick<TodoRow, 'section' | 'status' | 'note'>> & { byLabel?: string }>): string | undefined {
  const lines = rows.filter((row) => row.notice).map((row) => {
    const section = row.section ?? (row.owner === 'you' ? 'you' : 'work');
    const status = section === 'work' && row.status ? `, ${WORK_STATUS_LABELS[row.status]}${row.note ? `: ${row.note}` : ''}`
      : row.notice === 'added' && row.done ? ', already done' : '';
    // What a person wrote in a body is part of what they asked.
    const body = row.body && (row.notice === 'added' || row.notice === 'edited') ? `\n  ${row.body.split('\n').join('\n  ')}` : '';
    return `- ${row.byLabel || 'Someone'} ${VERB[row.notice!]} "${row.title}" (${STATUS_SECTION_LABELS[section]}, id ${row.id}${status})${body}`;
  });
  return lines.length ? `Status card changes since your last turn:\n${lines.join('\n')}` : undefined;
}

/** What open_pr tells an agent that leaves its own work open. Never a refusal. */
export function openAgentTodosNote(items: readonly TodoItem[]): string | undefined {
  const open = items.filter((item) => item.section === 'work' && !todoClosed(item) && !('kind' in item && item.kind));
  if (!open.length) return undefined;
  return `Your Status card still has ${open.length} item${open.length === 1 ? '' : 's'} of your work not done: ${open.map((item) => `"${item.title}" (${item.id}, ${WORK_STATUS_LABELS[item.status ?? 'todo']})`).join(', ')}. `
    + 'Set each to done, dropped (with a note why) or blocked (with what it waits on) with update_status, or say in your reply why it stays open.';
}
