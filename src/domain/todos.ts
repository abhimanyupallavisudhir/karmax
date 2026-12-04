/**
 * A task's to-do list (wiki features/task-todos): what the agent still has to
 * do for the people it works for, and what it needs from them. One list per
 * task, kept by the agent (`update_todo`) and ticked by people in the task's
 * sidebar. Pure: the store keeps rows, the API decides who may change what.
 *
 * It lives in the database, not in workflow state: people edit it while the
 * workflow is parked, finished or replaying, and no workflow reads it, so it
 * needs no signal, query or `patched()` branch, and every workflow kind gets
 * it at once (wiki features/task-todos § Where it lives).
 */

import type { DecisionKind } from './decision-kinds.js';

/** `you`: whoever the task waits on (normally its creator). `agent`: its agents. */
export type TodoOwner = 'you' | 'agent';
export const TODO_OWNERS: readonly TodoOwner[] = ['you', 'agent'];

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
  owner: TodoOwner;
  /** Its place in its group (people drag it); ties fall back to age. */
  position?: number;
  done: boolean;
  doneBy?: TodoActor;
  doneAt?: number;
  createdBy: TodoActor;
  createdAt: number;
  updatedAt: number;
}

/** A row as the store keeps it: deleted rows stay until the agent was told. */
export interface TodoRow extends TodoItem {
  deletedAt?: number;
  /** What a person did that the agent has not been told yet (see {@link TodoChange}). */
  notice?: TodoChange;
  noticeBy?: TodoActor;
}

/** What a person did to an item, merged into the one thing the agent must hear. */
export type TodoChange = 'added' | 'edited' | 'ticked' | 'unticked' | 'deleted';

/**
 * What a task waits on from people, read from the ask itself: a form or
 * question an agent asked, each kind of request task #1093 sorted (Allow,
 * vault, Connect, spend, repository access…) and a Review (wiki
 * features/task-todos § Derived "You" items). Listed with the "You" items,
 * read-only. The catalogue: src/domain/decision-kinds.ts.
 */
export type TodoAskKind = DecisionKind;

/** A call that acts on a derived item, through the ask's own route. */
export interface TodoRoute { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: Record<string, unknown> }
/** An answer offered on a derived item: its label and the call it makes. */
export interface TodoAction { label: string; route: TodoRoute; primary?: boolean; tip?: string }

/** An item as a reader sees it: names for its actors, and whether they may edit it. */
export interface TodoItemView extends TodoItem {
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
  /** The ask the task's current wait is (its waiting card). */
  wait?: boolean;
  /** Whether the reader may decide it (task #1093's rule, the same as its
   *  buttons'); false: it waits on someone else, named in `waitingOn`. */
  mayDecide?: boolean;
  waitingOn?: string;
  /** A request an Avatār was called in to decide: deciding, what it decided,
   *  or that it stopped (src/platform/avatar-decisions.ts, task #1205). */
  avatarDecision?: import('./avatar-decision.js').AvatarDecision;
  /** What its ✕ does for this reader (src/domain/decision-kinds.ts), and the
   *  call that does it: a request's own Ignore, or a question's Not now. */
  dismiss?: 'ignore' | 'not-now';
  dismissRoute?: TodoRoute;
  /** A request decided right on the item: its answers, each through the
   *  request's own route (a person's relay: Allow, Always, Decline). */
  actions?: TodoAction[];
  /** Put aside without an answer ("Not now"): folded with the done ones. */
  dismissed?: { by: string; at: number; byLabel?: string };
  /** A question asked again, the same or explicitly replaced: `by` is the item
   *  that took its place. Closed (folded, not counted, not answerable). */
  replaced?: { by?: string; at: number };
  /** Taken back by whoever asked it: closed, as a replaced one. */
  withdrawn?: { by: string; at: number; byLabel?: string; reason?: string };
}

/** `GET /api/tasks/:id/todos`, and `todos` on the task's view. */
export interface TodoList {
  /** The list's own items and, among the "You" ones (first), what the task
   *  waits on from people (`kind` set): one list, in reading order. */
  items: TodoItemView[];
  /** The task, or its pull requests' records (several-branch tasks), whose
   *  Review waits on the reader now: what the card's Confirm acts on. */
  reviewsForYou: string[];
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

/** The list in its reading order: "You" first, then "Agent"; open items
 *  before done ones; in the order people put them, else oldest first. */
export function sortTodos<T extends TodoItem>(items: readonly T[]): T[] {
  const rank = (item: TodoItem) => (item.owner === 'you' ? 0 : 2) + (item.done ? 1 : 0);
  const place = (item: TodoItem) => item.position ?? Number.MAX_SAFE_INTEGER;
  return [...items].sort((a, b) => rank(a) - rank(b) || place(a) - place(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export const openTodos = <T extends TodoItem>(items: readonly T[], owner?: TodoOwner): T[] =>
  items.filter((item) => !item.done && (!owner || item.owner === owner));

/**
 * The notice an item keeps after another change by a person, before the
 * agent hears of it: what is still news. An item a person added and then
 * ticked is still "added" (the agent reads its state); ticked and unticked
 * again is no news at all; added then deleted is dropped entirely (`drop`).
 */
export function mergedNotice(previous: TodoChange | undefined, next: TodoChange): TodoChange | undefined | 'drop' {
  if (previous === 'added') return next === 'deleted' ? 'drop' : 'added';
  if (next === 'deleted') return 'deleted';
  if ((previous === 'ticked' && next === 'unticked') || (previous === 'unticked' && next === 'ticked')) return undefined;
  if (previous === 'edited' && (next === 'ticked' || next === 'unticked')) return next;
  return next;
}

const VERB: Record<TodoChange, string> = { added: 'added', edited: 'edited', ticked: 'ticked off', unticked: 'unticked', deleted: 'deleted' };

/** The quiet note an agent gets on its next turn: what people changed. */
export function todoNoticeText(rows: ReadonlyArray<Pick<TodoRow, 'id' | 'title' | 'body' | 'owner' | 'done' | 'notice'> & { byLabel?: string }>): string | undefined {
  const lines = rows.filter((row) => row.notice).map((row) => {
    const state = row.notice === 'added' && row.done ? ', already done' : '';
    // What a person wrote in a body is part of what they asked.
    const body = row.body && (row.notice === 'added' || row.notice === 'edited') ? `\n  ${row.body.split('\n').join('\n  ')}` : '';
    return `- ${row.byLabel || 'Someone'} ${VERB[row.notice!]} "${row.title}" (${row.owner}, id ${row.id}${state})${body}`;
  });
  return lines.length ? `To-do list changes since your last turn:\n${lines.join('\n')}` : undefined;
}

/** What open_pr tells an agent that leaves its own items open. Never a refusal. */
export function openAgentTodosNote(items: readonly TodoItem[]): string | undefined {
  const open = openTodos(items, 'agent');
  if (!open.length) return undefined;
  return `Your to-do list still has ${open.length} open agent item${open.length === 1 ? '' : 's'}: ${open.map((item) => `"${item.title}" (${item.id})`).join(', ')}. `
    + 'Tick those that are done, delete those no longer needed (update_todo), or say in your reply why they stay open.';
}
