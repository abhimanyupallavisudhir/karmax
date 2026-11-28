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
  /** Short and imperative: "Add the DNS record". */
  text: string;
  owner: TodoOwner;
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

/** An item as a reader sees it: names for its actors, and whether they may edit it. */
export interface TodoItemView extends TodoItem {
  createdByLabel?: string;
  doneByLabel?: string;
  /** The reader made it, so may edit and delete it (anyone may tick it). */
  mine?: boolean;
}

/** `GET /api/tasks/:id/todos`, and `todos` on the task's view. */
export interface TodoList {
  items: TodoItemView[];
  /** The task, or its pull requests' records (several-branch tasks), whose
   *  Review waits on the reader now: what the card's Confirm acts on. */
  reviewsForYou: string[];
}

export const TODO_TEXT_MAX = 200;
export const TODO_ITEMS_MAX = 100;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validTodoId(id: unknown): id is string {
  return typeof id === 'string' && ID.test(id);
}

/** One line, trimmed; refused when empty or too long (it is a to-do, not a message). */
export function todoText(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('text must be a string');
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) throw new TypeError('text must not be empty');
  if ([...text].length > TODO_TEXT_MAX) throw new TypeError(`text must be at most ${TODO_TEXT_MAX} characters: one short, imperative line`);
  return text;
}

export function todoOwner(raw: unknown): TodoOwner {
  if (raw === 'you' || raw === 'agent') return raw;
  throw new TypeError('owner must be "you" or "agent"');
}

/** The list in its reading order: "You" first, then "Agent"; open items
 *  before done ones; oldest first within each. */
export function sortTodos<T extends TodoItem>(items: readonly T[]): T[] {
  const rank = (item: TodoItem) => (item.owner === 'you' ? 0 : 2) + (item.done ? 1 : 0);
  return [...items].sort((a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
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
export function todoNoticeText(rows: ReadonlyArray<Pick<TodoRow, 'id' | 'text' | 'owner' | 'done' | 'notice'> & { byLabel?: string }>): string | undefined {
  const lines = rows.filter((row) => row.notice).map((row) => {
    const state = row.notice === 'added' && row.done ? ', already done' : '';
    return `- ${row.byLabel || 'Someone'} ${VERB[row.notice!]} "${row.text}" (${row.owner}, id ${row.id}${state})`;
  });
  return lines.length ? `To-do list changes since your last turn:\n${lines.join('\n')}` : undefined;
}

/** What open_pr tells an agent that leaves its own items open. Never a refusal. */
export function openAgentTodosNote(items: readonly TodoItem[]): string | undefined {
  const open = openTodos(items, 'agent');
  if (!open.length) return undefined;
  return `Your to-do list still has ${open.length} open agent item${open.length === 1 ? '' : 's'}: ${open.map((item) => `"${item.text}" (${item.id})`).join(', ')}. `
    + 'Tick those that are done, delete those no longer needed (update_todo), or say in your reply why they stay open.';
}
