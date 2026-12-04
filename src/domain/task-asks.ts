/**
 * What a task waits on from people, read from the asks themselves (wiki
 * features/task-todos § Derived "You" items): the forms and questions its
 * agents put in the conversation, and its open requests. Pure: the platform
 * reads the requests (src/platform/task-asks.ts) and the list merges both
 * with its own items, read-only. Nothing here is stored a second time: an
 * answer, a decision or a withdrawal changes the request, and so the item.
 */
import { formFences, parseForm, type MessageForm } from './message-forms.js';
import type { Message, TaskView } from './types.js';
import type { TodoAction, TodoAskKind, TodoItemView, TodoRoute } from './todos.js';
import { TODO_TITLE_SPLIT } from './todos.js';
import { DECISION_KINDS, type RequestKind } from './decision-kinds.js';

/** A derived "You" item before the reader's labels: what the list shows of an ask. */
export type TodoAsk = Pick<TodoItemView, 'id' | 'title' | 'body' | 'done' | 'doneBy' | 'doneByLabel' | 'doneAt' | 'createdAt' | 'form'
  | 'messageId' | 'requestId' | 'wait' | 'mayDecide' | 'waitingOn' | 'dismiss' | 'dismissRoute' | 'dismissed' | 'actions' | 'avatarDecision'>
  & { kind: TodoAskKind };

/** Questions a person put aside ("Not now"), by their item's id. */
export type AskDismissals = Record<string, { by: string; at: number; byLabel?: string }>;

/** Who said a message (web/app.js messageOrigin reads it the same way). */
export function messageOrigin(m: Pick<Message, 'role' | 'author' | 'id' | 'text'>): 'agent' | 'platform' | 'person' {
  if (m.role === 'agent') return 'agent';
  if (m.role === 'system') return 'platform';
  if (m.author) return 'person';
  if (/^u[0-9a-f]{8}-/.test(m.id || '') && /^\[[^\]\n]+ (credential|permission) decision\]/.test(m.text || '')) return 'platform';
  return /^n[0-9a-f]{8}-|^(wait|jobs|silent|sa|sh|kg|prn|repos|st|review-ci|cv|prd|pr|pru|mode|r-in|m-in|c-in|command-fix|integration|integration-wait|ir|restore-refused|pr-refused|pr-conflict|landing-retry|merge-revise|resource-merge|resource-integrate)-?\d+$/.test(m.id || '')
    ? 'platform' : 'person';
}

/** What a form asks, in a line (web/app.js formSubject). */
export function formSubject(form: MessageForm): string {
  const field = form.fields[0]!;
  const subject = form.title || form.fields.map((f) => f.label).filter(Boolean).join(' · ')
    || (form.quick ? (field.options ?? []).map((o) => o.label).join(' / ') : '');
  return subject.length > 120 ? `${subject.slice(0, 119)}…` : subject;
}

/** Whether a person's reply reads as this form's answer (web/app.js answersForm: the console writes it so). */
export function answersForm(form: MessageForm, text: string): boolean {
  const reply = String(text).replace(/^(?:>.*\n)+\n?/, '').trim();
  if (!reply) return false;
  if (form.quick) {
    const said = reply.toLowerCase();
    return (form.fields[0]!.options ?? []).some((o) => [o.label, o.value, `${o.label} (${o.value})`].some((t) => t.toLowerCase() === said));
  }
  const labels = form.fields.map((field) => field.label || field.name);
  const lines = reply.split('\n').filter((line) => line.startsWith('- '));
  return lines.length > 0 && lines.every((line) => labels.some((label) => line.startsWith(`- ${label}:`)));
}

/** A short title for prose: its first line, its first sentence if that is short. */
export function askTitle(text: string): string {
  const line = String(text).replace(/```[\s\S]*?```/g, ' ').split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? '';
  const sentence = /^(.{8,}?[.?!])(\s|$)/.exec(line)?.[1] ?? line;
  const plain = sentence.replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  return [...plain].length > TODO_TITLE_SPLIT ? `${[...plain].slice(0, TODO_TITLE_SPLIT - 1).join('').replace(/\s+\S*$/, '')}…` : plain;
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** Stages and states in which nothing asks anyone any more. */
const SETTLED = new Set(['done', 'cancelled']);

/**
 * The forms and questions of a task's conversation, as "You" items:
 * - every form an agent put in a message: open until a person's reply reads
 *   as its answer (then done, by them), or until it is superseded — a person
 *   spoke after it and an agent answered them, so it read what they said and
 *   would ask again if it still needed this; or the task ended;
 * - the question its wait states (a `pause` needs_input, `escalate_to_human`,
 *   a raise to its parent, an error a person must look at) when that says no
 *   form already listed: open while the task waits on it.
 */
export function conversationAsks(view: Pick<TaskView, 'messages' | 'waitingFor' | 'status'>, opts: { requestsOpen?: boolean } = {}): TodoAsk[] {
  const settled = SETTLED.has(view.status);
  const messages = (view.messages ?? []).filter((m) => typeof m?.text === 'string');
  const wait = view.status === 'waiting' && ['human', 'parent', 'responder'].includes(view.waitingFor?.kind ?? '')
    && typeof view.waitingFor?.detail === 'string' && view.waitingFor.detail.trim() ? view.waitingFor : undefined;
  // The wait's question, where the conversation does not already say it (asks from before #1060).
  const lastAgent = messages.findLast((m) => messageOrigin(m) === 'agent');
  const entries: Array<Pick<Message, 'id' | 'role' | 'text' | 'ts' | 'author' | 'authorLabel'>> = [...messages];
  const waitSaid = !!wait && !!lastAgent && sameText(lastAgent.text, wait.detail!);
  if (wait && !waitSaid) entries.push({ id: 'wait', role: 'agent', text: wait.detail!, ts: Number.MAX_SAFE_INTEGER });

  type Open = { ask: TodoAsk; form: MessageForm; at: number };
  const asks: TodoAsk[] = [];
  const open: Open[] = [];
  entries.forEach((entry, at) => {
    const origin = messageOrigin(entry);
    if (origin === 'person') {
      // An answer closes the latest open form it reads as the answer to.
      const match = open.findLast(({ form }) => answersForm(form, entry.text));
      if (match) {
        Object.assign(match.ask, { done: true, doneAt: entry.ts, ...(entry.author ? { doneBy: entry.author } : {}),
          ...(entry.authorLabel ? { doneByLabel: entry.authorLabel } : {}) });
        open.splice(open.indexOf(match), 1);
      }
      // A reply the agents then answered supersedes whatever was still open before it.
      return;
    }
    if (origin !== 'agent') return;
    // An agent spoke after a person: forms from before that person spoke are moot.
    const lastPerson = entries.slice(0, at).findLastIndex((m) => messageOrigin(m) === 'person');
    for (const stale of open.filter((o) => o.at < lastPerson)) {
      asks.splice(asks.indexOf(stale.ask), 1);
      open.splice(open.indexOf(stale), 1);
    }
    formFences(String(entry.text).replace(/\r\n?/g, '\n')).forEach((fence, index) => {
      const parsed = parseForm(fence.source);
      if (!parsed.form) return;
      // The form the task waits on now: its wait's message (or the wait itself).
      const current = !!wait && (entry.id === 'wait' || (waitSaid && entry.id === lastAgent!.id));
      const ask: TodoAsk = { id: `form:${entry.id}:${index}`, kind: 'question', title: formSubject(parsed.form) || 'Answer the form',
        form: fence.source, ...(entry.id !== 'wait' ? { messageId: entry.id } : {}), done: false, ...(current ? { wait: true } : {}),
        createdAt: entry.id === 'wait' ? (view.waitingFor?.until ?? 0) : entry.ts };
      const prose = String(entry.text).replace(/```[^\n]*\n[\s\S]*?```/g, '').trim();
      if (prose) ask.body = prose;
      asks.push(ask);
      open.push({ ask, form: parsed.form, at });
    });
  });
  // An ended task asks nothing more: what was open is closed, what was answered stays.
  const kept = settled ? asks.filter((ask) => ask.done) : asks;
  if (wait && !settled) {
    const said = waitSaid ? lastAgent!.text : wait.detail!;
    const hasForm = formFences(said).length > 0;
    // A request the task waits on is listed as itself; its wait says the same thing again.
    const covered = wait.reason === 'authorization' && opts.requestsOpen;
    if (!hasForm && !covered) {
      kept.push({ id: waitSaid ? `question:${lastAgent!.id}` : 'question:wait', kind: wait.reason === 'error' ? 'attention' : 'question',
        title: askTitle(said) || 'Answer the question', body: said.trim(), ...(waitSaid ? { messageId: lastAgent!.id } : {}),
        done: false, wait: true, createdAt: waitSaid ? lastAgent!.ts : 0 });
    }
  }
  return kept;
}

/** A request's record, reduced to what its "You" item says (src/platform/task-asks.ts reads them). */
export interface RequestRecord {
  kind: RequestKind;
  id: string;
  /** What it asks of people, as the item's title: "Allow github:actions:write", "Sign in again to Gmail". */
  title: string;
  why?: string;
  state: 'open' | 'done' | 'closed';
  decidedBy?: string;
  decidedAt?: number;
  /** Declined rather than granted (still done: it was answered). */
  declined?: boolean;
  createdAt: number;
  /** For the reader (KarmaxApi.taskRequests): whether they may decide it, else whom it waits on (task #1093's rule, as its buttons). */
  mayDecide?: boolean;
  waitingOn?: string;
  /** Its own Ignore, when the reader may use it. */
  dismissRoute?: TodoRoute;
  /** Its answers, when the reader may give them on the item itself. */
  actions?: TodoAction[];
  /** The Avatār called in to decide it (src/platform/avatar-calls.ts). */
  avatarDecision?: import('./avatar-decision.js').AvatarDecision;
}

/** A request as a "You" item: open while it waits, done once decided; withdrawn or ignored ones are closed (not listed). */
export function requestAsks(requests: readonly RequestRecord[]): TodoAsk[] {
  return requests.filter((request) => request.state !== 'closed').map((request) => {
    const open = request.state === 'open';
    return {
      id: `${request.kind}:${request.id}`, kind: request.kind, requestId: request.id,
      title: askTitle(request.title) || DECISION_KINDS[request.kind].label,
      ...(request.why || request.declined ? { body: [request.declined ? '**Declined.**' : '', request.why ?? ''].filter(Boolean).join('\n\n') } : {}),
      done: !open, ...(request.decidedBy ? { doneBy: request.decidedBy } : {}),
      ...(request.decidedAt ? { doneAt: request.decidedAt } : {}), createdAt: request.createdAt,
      ...(open && request.mayDecide !== undefined ? { mayDecide: request.mayDecide } : {}),
      ...(open && request.waitingOn ? { waitingOn: request.waitingOn } : {}),
      ...(open && request.dismissRoute ? { dismiss: 'ignore' as const, dismissRoute: request.dismissRoute } : {}),
      ...(open && request.mayDecide && request.actions?.length ? { actions: request.actions } : {}),
      ...(request.avatarDecision ? { avatarDecision: request.avatarDecision } : {}),
    };
  });
}

/**
 * Questions a person put aside ("Not now"): no longer open, not answered
 * either. Asked again, a question is a new message, so a new item: it is
 * open again. An answered one stays answered.
 */
export function withDismissals(asks: readonly TodoAsk[], dismissed: AskDismissals): TodoAsk[] {
  return asks.map((ask) => {
    const put = dismissed[ask.id];
    if (!put || ask.done) return ask;
    return { ...ask, dismissed: { by: put.by, at: put.at, ...(put.byLabel ? { byLabel: put.byLabel } : {}) } };
  });
}

/** Where a task's put-aside questions are kept (kv), and what is kept. */
export const askDismissalsKey = (taskId: string) => `todo-asks-dismissed:${taskId}`;
export interface AskDismissalState {
  items: AskDismissals;
  /** The waits put aside, by `waitSignature`: For me lists them no more (src/store/db.ts materializeInbox). */
  waits: string[];
}
export function readAskDismissals(value: unknown): AskDismissalState {
  const state = (value && typeof value === 'object' ? value : {}) as Partial<AskDismissalState>;
  return { items: state.items && typeof state.items === 'object' ? { ...state.items } : {}, waits: Array.isArray(state.waits) ? state.waits.map(String) : [] };
}

/** A wait as asked once: its question and deadline. Asked again, it is another. */
export function waitSignature(detail: unknown, until: unknown): string {
  return `${typeof detail === 'string' ? detail.replace(/\s+/g, ' ').trim() : ''}|${typeof until === 'number' ? until : ''}`;
}
