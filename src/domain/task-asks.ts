/**
 * What a task waits on from people, read from the asks themselves (wiki
 * features/task-status § Derived "You" items): the forms and questions its
 * agents put in the conversation, and its open requests. Pure: the platform
 * reads the requests (src/platform/task-asks.ts) and the list merges both
 * with its own items, read-only. Nothing here is stored a second time: an
 * answer, a decision or a withdrawal changes the request, and so the item.
 */
import { RESEND_ANSWERS, asksResend, formFences, looksLikeOneTimeCode, parseForm, resendKind, type MessageForm, type ResendKind } from './message-forms.js';
import type { Message, TaskView } from './types.js';
import type { TodoAction, TodoAskKind, TodoItemView, TodoRoute } from './todos.js';
import { TODO_TITLE_SPLIT } from './todos.js';
import { DECISION_KINDS, type RequestKind } from './decision-kinds.js';
import { MAIN_AGENT, addressedTo, messageAuthor } from './participants.js';

/** A derived "You" item before the reader's labels: what the list shows of an ask. */
export type TodoAsk = Pick<TodoItemView, 'id' | 'title' | 'body' | 'done' | 'doneBy' | 'doneByLabel' | 'doneAt' | 'createdAt' | 'form'
  | 'messageId' | 'requestId' | 'line' | 'alertTitle' | 'wait' | 'mayDecide' | 'waitingOn' | 'asMaintainer' | 'linkedDecider' | 'dismiss' | 'dismissRoute' | 'dismissed' | 'replaced' | 'withdrawn' | 'actions' | 'avatarDecision'
  | 'attachments' | 'fill' | 'fillRoute' | 'resend' | 'resentAt'>
  & { kind: TodoAskKind;
    /** The agent that asked it (participant key: `do`, `responder`, `agent-1`…). */
    asker?: string;
    /** Asked of people by name (`asksPeople`): only a person answers it, and while it is open their Inbox lists it. */
    people?: true;
    /** Whom its message was put to (`Message.to`): people, the task it went to (`task:<id>`), or an agent of this task. */
    to?: string[] };

/** Questions a person put aside ("Not now"), by their item's id. */
export type AskDismissals = Record<string, { by: string; at: number; byLabel?: string }>;

/** Who said a message (web/app.js messageOrigin reads it the same way). */
export function messageOrigin(m: Pick<Message, 'role' | 'author' | 'id' | 'text'>): 'agent' | 'platform' | 'person' {
  if (m.role === 'agent') return 'agent';
  if (m.role === 'system') return 'platform';
  if (m.author) return 'person';
  if (/^u[0-9a-f]{8}-/.test(m.id || '') && /^\[[^\]\n]+ (credential|permission) decision\]/.test(m.text || '')) return 'platform';
  return /^n[0-9a-f]{8}-|^collab-|^(wait|jobs|silent|sa|sh|kg|prn|repos|st|review-ci|cv|prd|pr|pru|mode|r-in|m-in|c-in|command-fix|integration|integration-wait|ir|restore-refused|pr-refused|pr-conflict|landing-retry|merge-revise|resource-merge|resource-integrate|branch-warning)-?\d+$/.test(m.id || '')
    ? 'platform' : 'person';
}

/** What a form asks, in a line: the head of its answer (formAnswerHead) and its Needs-you title. */
export function formSubject(form: MessageForm): string {
  const field = form.fields[0]!;
  const subject = form.title || form.fields.map((f) => f.label).filter(Boolean).join(' · ')
    || (form.quick ? (field.options ?? []).map((o) => o.label).join(' / ') : '');
  return subject.length > 120 ? `${subject.slice(0, 119)}…` : subject;
}

/** Whether a person's reply reads as this form's answer (web/app.js answersForm: the console writes it so). */
export function answersForm(form: MessageForm, text: string): boolean {
  // A dictated reply is marked `[narrated:] ` after any head (web/app.js narrated): the words are the answer.
  const reply = String(text).replace(/^(?:>.*\n)+\n?/, '').replace(/^\[narrated:\] ?/, '').trim();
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
 * Which question a form asks, so that asking it again replaces the earlier
 * copy. With a title, the title and the fields it asks for (their names and
 * types) and where it saves: the question. Labels, options and hints are its
 * wording, which an agent re-asking tends to change (#1190's three copies
 * differed in a label and an option each, never in title or fields). Without
 * a title the labels say what it asks, so they count too (a quick question's
 * label is the question). Anything else differing — another title, field,
 * type or save target — is another question, never merged; agents are told
 * to give a different question a different title.
 */
export function formIdentity(form: MessageForm): string {
  return JSON.stringify([form.title ?? '', form.quick, form.save ? [form.save.method, form.save.path, form.save.body] : null,
    form.fields.map((field) => (form.title ? [field.name, field.type] : [field.name, field.type, field.label]))]);
}

/** A question asked in prose alone (a marked `asks` message without a form), as asked again. */
const textIdentity = (text: string) => `text:${text.replace(/\s+/g, ' ').trim()}`;

/** Asks their asker closed (withdraw_ask, or `replaces` on a new ask), by item id: kv `todo-asks-closed:<task>`. */
export interface AskClosure { how: 'withdrawn' | 'replaced'; by: string; at: number; reason?: string }
export type AskClosures = Record<string, AskClosure>;
export const askClosuresKey = (taskId: string) => `todo-asks-closed:${taskId}`;

/**
 * From when a question stays open until it is answered (task #1361): asked
 * at or after this, a question is open until a person — or the task it
 * reports to — answers it, its asker withdraws or replaces it, or the task
 * ends. Before it, the earlier rule stands, so that deploying this hides and
 * reopens nothing: such a question also closed as *superseded* once anyone
 * spoke after it and an agent answered — a sub-task's report or a Review
 * request as much as the person, about anything at all — and its copies
 * stayed Replaced by it while no list showed it (the CEO's "Files: two
 * decisions", personal/ceo #2 on 2026-12-09: hidden a minute after it was
 * asked, by #1343's Review request). A task's closures record may move it
 * earlier (`openFrom`: the one-time repair, src/scripts/hidden-asks.ts).
 */
export const ASKS_STAY_OPEN_FROM = Date.parse('2026-12-10T00:00:00Z');
/** A task's own `openFrom` (kv `todo-asks-closed:<task>`), if its record has one. */
export function readAsksOpenFrom(value: unknown): number | undefined {
  const at = value && typeof value === 'object' ? (value as { openFrom?: unknown }).openFrom : undefined;
  return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
}
export function readAskClosures(value: unknown): AskClosures {
  const items = value && typeof value === 'object' ? (value as { items?: unknown }).items : undefined;
  if (!items || typeof items !== 'object') return {};
  const closures: AskClosures = {};
  for (const [id, raw] of Object.entries(items as Record<string, Partial<AskClosure>>)) {
    if (!raw || (raw.how !== 'withdrawn' && raw.how !== 'replaced') || typeof raw.at !== 'number') continue;
    closures[id] = { how: raw.how, by: String(raw.by ?? ''), at: raw.at, ...(raw.reason ? { reason: String(raw.reason) } : {}) };
  }
  return closures;
}

// ── Which question an answer answers ──────────────────────────────────────

/**
 * A form's answer names its question at its head (wiki features/message-forms
 * § Answers), as a reply to a Status item names that item
 * (`> Re: Status · <section> · <id> — <title>`):
 *
 *   > Re: Question · form:a1160:0 · asked 16 Dec 08:01 UTC — Hosting: what next?
 *
 *   Nothing for now
 *
 * The id is the question's Needs-you item (`form:<message>:<index>`, what
 * withdraw_ask and `replaces` take). The console sends the head's first part
 * (`> Re: Question · <id>`) when it knows which form was answered; the server
 * writes the head whole (`withFormAnswerRef`), from the conversation, for every
 * answer however it came — a form, a one-click row, a Status card, an e-mail or
 * a typed reply that reads as the answer — so the asker never has to guess.
 */
const FORM_ANSWER_HEAD = /^> Re: Question · ((?:form|question):[^\s·]+)(?: · asked ([^\n]*?))?(?: — ([^\n]*))?[ \t]*(?:\n+|$)/;

/** A message's head naming the form it answers: `{id, asked?, subject?, rest}` (rest: what follows the head), else null. */
export function formAnswerRef(text: unknown): { id: string; asked?: string; subject?: string; rest: string } | null {
  const match = FORM_ANSWER_HEAD.exec(String(text ?? ''));
  if (!match) return null;
  return { id: match[1]!, ...(match[2] ? { asked: match[2] } : {}), ...(match[3] ? { subject: match[3] } : {}),
    rest: String(text).slice(match[0].length) };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** When a question was asked, as its answer's head says it: `16 Dec 08:01 UTC` (with the year when not `now`'s). */
export function formAskedAt(at: number, now: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = d.getUTCFullYear() !== new Date(now).getUTCFullYear() ? ` ${d.getUTCFullYear()}` : '';
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** The head naming a form's question: its item id, when it was asked, what it asks. */
export function formAnswerHead(ask: Pick<TodoAsk, 'id' | 'title' | 'createdAt'>, now: number): string {
  // A wait's own form (one its conversation never said) has no time of asking: its createdAt is the wait's deadline.
  const asked = !ask.id.startsWith('form:wait:') && ask.createdAt > 0 && ask.createdAt < Number.MAX_SAFE_INTEGER
    ? ` · asked ${formAskedAt(ask.createdAt, now)}` : '';
  return `> Re: Question · ${ask.id}${asked} — ${String(ask.title).replace(/\s+/g, ' ').trim()}`;
}

type AskOptions = Parameters<typeof conversationAsks>[1];
type AskView = Pick<TaskView, 'messages' | 'waitingFor' | 'status'>;

/**
 * The form a person's new message answers, as the task's Needs-you list reads
 * it once the message is said: the one its head names, else the one it closes
 * (`conversationAsks`: the latest open form it reads as the answer to).
 */
export function formAnswered(view: AskView, message: Message, opts: AskOptions = {}): TodoAsk | undefined {
  const after = conversationAsks({ ...view, messages: [...(view.messages ?? []), message] }, opts);
  const named = formAnswerRef(message.text)?.id;
  const ask = named ? after.find((candidate) => candidate.id === named && (!!candidate.form || named.startsWith('question:'))) : undefined;
  if (ask) return ask;
  const before = new Set(conversationAsks(view, opts).filter((candidate) => candidate.done).map((candidate) => candidate.id));
  return after.find((candidate) => !!candidate.form && candidate.done && candidate.doneAt === message.ts && !before.has(candidate.id));
}

/**
 * A person's new message as its asker reads it: headed by the question it
 * answers (`formAnswerHead`), when it answers a form; a head naming no form of
 * this conversation is dropped. Every other message is as said.
 */
export function withFormAnswerRef(view: AskView, message: Message, opts: AskOptions = {}, now = message.ts): string {
  const ref = formAnswerRef(message.text);
  const body = ref ? ref.rest : message.text;
  // Asking for it again (a time-limited ask's Resend, or its words typed): headed by that ask, in the words the agent knows.
  const resent = resendAsked(view, message, opts);
  if (resent) return `${formAnswerHead(resent, now)}\n\n${RESEND_ANSWERS[resent.resend!].reply}`;
  const ask = formAnswered(view, message, opts);
  return ask ? `${formAnswerHead(ask, now)}\n\n${body}` : body;
}

/** A reply's own words: without its head (a quote) or a dictation mark. */
const replyWords = (text: unknown) => String(text ?? '').replace(/^(?:>.*\n)+\n?/, '').replace(/^\[narrated:\] ?/, '').trim();

/**
 * The time-limited ask a person's new message asks for again (wiki
 * features/time-limited-asks § Resend): its Resend pressed, or its words
 * typed ("resend", "send it again", RESEND_WORDS) — the one its head names,
 * else the latest open one. That ask stays open, its time limit restarted
 * (`resentAt`). Undefined: the message is something else.
 */
export function resendAsked(view: AskView, message: Message, opts: AskOptions = {}): TodoAsk | undefined {
  if (!asksResend(replyWords(message.text))) return undefined;
  return conversationAsks({ ...view, messages: [...(view.messages ?? []), message] }, opts)
    .find((ask) => !!ask.resend && ask.resentAt === message.ts && askOpen(ask));
}

/** Which built-in Resend an agent's ask carries, if it is time-limited: its form's, else its message's `expiresInMinutes`. */
function askResend(entry: Pick<Message, 'expiresInMinutes'>, form: MessageForm | undefined, prose: string): ResendKind | undefined {
  if (form?.resend) return form.resend;
  if (!entry.expiresInMinutes) return undefined;
  return resendKind(form ? form.fields.some((field) => field.type === 'code') : looksLikeOneTimeCode({ label: prose }));
}

/** The "You" items a message asks: one per form in it, else the message itself if it is a marked question. */
export function messageAskIds(message: Pick<Message, 'id' | 'text' | 'asks'>): string[] {
  const forms = formFences(String(message.text).replace(/\r\n?/g, '\n'))
    .map((fence, index) => (parseForm(fence.source).form ? `form:${message.id}:${index}` : '')).filter(Boolean);
  return forms.length ? forms : message.asks ? [`question:${message.id}`] : [];
}

/**
 * The forms and questions of a task's conversation, as "You" items:
 * - every form an agent put in a message, and every question it marked as
 *   one (`asks`: a `needs_input` pause, escalate_to_human): open until a
 *   person's reply reads as its answer (a question in prose: any reply), then
 *   done, by them; or until it is superseded — a person spoke after it and an
 *   agent answered them, so it read what they said and would ask again if it
 *   still needed this (it leaves the list; the conversation still draws it as
 *   a form the person may answer); or the task ended. A timed ask's minutes
 *   passing changes nothing: it is still open;
 * - one copy of a question: asked again the same (`formIdentity`, or the same
 *   prose), every earlier copy nobody answered — open or superseded — is
 *   `replaced` by the later, folded and no longer answerable; an answer reads
 *   as the answer to the current one. A copy stays Replaced when the copy that
 *   replaced it is superseded in turn: else the conversation, which folds only
 *   what is listed Replaced, drew every copy as live again (rw-data #3: eleven
 *   copies of one form). Its asker can close one too (`closed`): withdrawn, or
 *   replaced by its next ask;
 * - the question its wait states (a `pause` needs_input, `escalate_to_human`,
 *   a raise to its parent, an error a person must look at) when that says no
 *   form already listed: open while the task waits on it.
 */
export function conversationAsks(view: Pick<TaskView, 'messages' | 'waitingFor' | 'status'>,
  opts: {
    requestsOpen?: boolean; closed?: AskClosures;
    /** Asks from then on stay open until answered (default ASKS_STAY_OPEN_FROM); earlier ones follow the earlier rule. */
    openFrom?: number;
    /** The tasks whose messages answer this one's questions: the tasks it reports to (its parent, the tasks above it by who created it). */
    answeringTasks?: readonly string[];
  } = {}): TodoAsk[] {
  const settled = SETTLED.has(view.status);
  const closed = opts.closed ?? {};
  const openFrom = opts.openFrom ?? ASKS_STAY_OPEN_FROM;
  const answering = new Set((opts.answeringTasks ?? []).map((id) => `task:${id}`));
  // Who may answer a question asked under the current rule: a person, or a task this one reports to — never
  // another task telling it something (a sub-task's report, a Review request, a task it created).
  const answers = (m: Pick<Message, 'author'>) => !m.author?.startsWith('task:') || answering.has(m.author);
  const messages = (view.messages ?? []).filter((m) => typeof m?.text === 'string');
  const wait = view.status === 'waiting' && ['human', 'parent', 'responder'].includes(view.waitingFor?.kind ?? '')
    && typeof view.waitingFor?.detail === 'string' && view.waitingFor.detail.trim() ? view.waitingFor : undefined;
  // The wait's question, where the conversation does not already say it (asks from before #1060).
  const lastAgent = messages.findLast((m) => messageOrigin(m) === 'agent');
  const entries: Array<Pick<Message, 'id' | 'role' | 'text' | 'ts' | 'author' | 'authorLabel' | 'asks' | 'to' | 'attachments' | 'expiresInMinutes'>> = [...messages];
  const waitSaid = !!wait && !!lastAgent && sameText(lastAgent.text, wait.detail!);
  if (wait && !waitSaid) entries.push({ id: 'wait', role: 'agent', text: wait.detail!, ts: Number.MAX_SAFE_INTEGER,
    ...(wait.participant && wait.participant !== MAIN_AGENT ? { author: wait.participant } : {}),
    ...(wait.kind === 'human' && wait.audience?.length ? { to: wait.audience } : {}) });

  // `people`: asked of people by name (escalate_to_human's audience): only a person answers it.
  type Open = { ask: TodoAsk; form?: MessageForm; identity: string; at: number; asker: string; people: boolean };
  // Asked before `openFrom`: the earlier rule (superseded; any message a person's).
  const earlierRule = (o: Open) => o.ask.createdAt < openFrom;
  const asks: TodoAsk[] = [];
  let open: Open[] = [];
  // Superseded and unanswered: off the list, but still a form the conversation draws (web/app.js messageFormStates).
  let moot: Open[] = [];
  // What its asker closed stops being answerable from then on; one superseded comes back to the list, closed.
  const close = (o: Open, closure: AskClosure) => {
    if (closure.how === 'withdrawn') o.ask.withdrawn = { by: closure.by, at: closure.at, ...(closure.reason ? { reason: closure.reason } : {}) };
    else o.ask.replaced = { at: closure.at };
  };
  const closeUntil = (ts: number, waitAsks = false) => {
    const still = (o: Open) => {
      const closure = closed[o.ask.id];
      if (!closure || closure.at > ts) return true;
      // Replaced only once the question replacing it is asked (or its wait asks it): until then it stays open.
      if (closure.how === 'replaced' && !earlierRule(o) && !waitAsks && !asks.some((later) => later !== o.ask && later.createdAt >= closure.at))
        return true;
      close(o, closure);
      return false;
    };
    open = open.filter(still);
    moot = moot.filter((o) => still(o) || (asks.push(o.ask), false));
  };
  const add = (ask: TodoAsk, identity: string, at: number, people: boolean, form?: MessageForm) => {
    // Asked again: every earlier copy nobody answered gives its place to this one.
    for (const earlier of open.filter((o) => o.identity === identity)) {
      earlier.ask.replaced = { by: ask.id, at: ask.createdAt };
      open.splice(open.indexOf(earlier), 1);
    }
    for (const earlier of moot.filter((o) => o.identity === identity)) {
      earlier.ask.replaced = { by: ask.id, at: ask.createdAt };
      moot.splice(moot.indexOf(earlier), 1);
      asks.push(earlier.ask);
    }
    if (people) ask.people = true;
    asks.push(ask);
    open.push({ ask, identity, at, asker: ask.asker ?? MAIN_AGENT, people, ...(form ? { form } : {}) });
  };
  const answer = (o: Open, entry: Pick<Message, 'ts' | 'author' | 'authorLabel'>, by?: { by: string; label?: string }) => {
    Object.assign(o.ask, { done: true, doneAt: entry.ts, ...(by ? { doneBy: by.by } : entry.author ? { doneBy: entry.author } : {}),
      ...(by?.label ? { doneByLabel: by.label } : entry.authorLabel ? { doneByLabel: entry.authorLabel } : {}) });
    open.splice(open.indexOf(o), 1);
  };
  entries.forEach((entry, at) => {
    closeUntil(entry.ts);
    const origin = messageOrigin(entry);
    if (origin === 'person') {
      // An answer closes the latest form nobody answered that it reads as the answer to (as the console
      // reads it, superseded ones too: one answered is never replaced); any reply answers a question in prose.
      // A question asked of people by name is theirs to answer: never a task's, not even the one it
      // reports to (#1494: the CEO's note about a port closed #1456's critical SMS-code form).
      const fromTask = !!entry.author?.startsWith('task:');
      const speaks = (o: Open) => answers(entry) && !(fromTask && o.people);
      // Asking for it again (a time-limited ask's Resend, or its words typed: resendAsked): the ask its head
      // names, else the latest open one, stays open and its time limit restarts. It answers nothing else.
      if (asksResend(replyWords(entry.text))) {
        const ref = formAnswerRef(entry.text)?.id;
        const again = ref ? open.find((o) => o.ask.id === ref) : open.filter((o) => o.ask.resend && speaks(o)).at(-1);
        if (again?.ask.resend && speaks(again)) { again.ask.resentAt = entry.ts; return; }
        // A Resend of an ask closed meanwhile asks nothing again, and answers nothing either.
        if (ref && !again && asks.some((ask) => ask.id === ref && ask.resend)) return;
      }
      // One its head names (formAnswerRef: the form the person filled in) is the one answered, however its words read.
      const named = formAnswerRef(entry.text)?.id;
      const match = (named ? [...open, ...moot].find((o) => o.ask.id === named && o.form && (speaks(o) || earlierRule(o))) : undefined)
        ?? [...open, ...moot].filter((o) => o.form && (speaks(o) || earlierRule(o)) && answersForm(o.form, entry.text))
          .sort((a, b) => a.at - b.at).at(-1);
      if (match && moot.includes(match)) { moot.splice(moot.indexOf(match), 1); return; }
      // The task it reports to answers in words, not by filling the form in: its
      // message to the agent that asked answers that agent's latest open form (#1391) that it was asked.
      const routeAnswer = !match && !!entry.author && answering.has(entry.author)
        ? open.filter((o) => o.form && !o.people && addressedTo(entry, o.asker)).at(-1) : undefined;
      const answered = match ? [match] : [...open.filter((o) => !o.form && (speaks(o) || earlierRule(o))), ...routeAnswer ? [routeAnswer] : []];
      for (const o of answered) answer(o, entry);
      // A reply the agents then answered supersedes whatever was still open before it.
      return;
    }
    if (origin !== 'agent') return;
    // The Responder answering an agent's question (its reply, or a message to
    // it): every question that agent still has open is answered, its forms too —
    // the Responder is that agent's route, and answers in words (#1391).
    if (messageAuthor(entry) === 'responder')
      for (const o of open.filter((candidate) => candidate.asker !== 'responder' && addressedTo(entry, candidate.asker)))
        answer(o, entry, { by: 'agent:responder', label: entry.authorLabel ?? 'Responder' });
    // An agent spoke after a person: forms from before that person spoke are moot.
    const lastPerson = entries.slice(0, at).findLastIndex((m) => messageOrigin(m) === 'person');
    // The copies it had replaced stay Replaced: the conversation folds them, and only the latest copy stays answerable there.
    // Only under the earlier rule: a question asked since stays open until it is answered.
    for (const stale of open.filter((o) => earlierRule(o) && o.at < lastPerson)) {
      asks.splice(asks.indexOf(stale.ask), 1);
      open.splice(open.indexOf(stale), 1);
      moot.push(stale);
    }
    // The ask the task waits on now: its wait's message (or the wait itself).
    const current = !!wait && (entry.id === 'wait' || (waitSaid && entry.id === lastAgent!.id));
    const text = String(entry.text).replace(/\r\n?/g, '\n');
    const prose = text.replace(/```[^\n]*\n[\s\S]*?```/g, '').trim();
    const people = asksPeople(entry);
    const route = entry.to?.length ? { to: [...entry.to] } : {};
    // The evidence it asks a decision on (§ Evidence on an ask): its message's, on every ask it makes.
    const evidence = entry.attachments?.length ? { attachments: entry.attachments } : {};
    let forms = 0;
    formFences(text).forEach((fence, index) => {
      const parsed = parseForm(fence.source);
      if (!parsed.form) return;
      forms++;
      const resend = askResend(entry, parsed.form, prose);
      const ask: TodoAsk = { id: `form:${entry.id}:${index}`, kind: 'question', asker: messageAuthor(entry) ?? MAIN_AGENT, title: formSubject(parsed.form) || 'Answer the form',
        form: fence.source, ...(entry.id !== 'wait' ? { messageId: entry.id } : {}), done: false, ...(current ? { wait: true } : {}),
        createdAt: entry.id === 'wait' ? (view.waitingFor?.until ?? 0) : entry.ts, ...route, ...evidence, ...(resend ? { resend } : {}) };
      if (prose) ask.body = prose;
      add(ask, formIdentity(parsed.form), at, people, parsed.form);
    });
    // A question in prose its asker marked (a needs_input pause, escalate_to_human): open after its wait, too.
    if (!forms && entry.asks && prose) {
      const resend = askResend(entry, undefined, prose);
      add({ id: `question:${entry.id}`, kind: 'question', asker: messageAuthor(entry) ?? MAIN_AGENT, title: askTitle(text) || 'Answer the question', body: text.trim(),
        messageId: entry.id, done: false, ...(current ? { wait: true } : {}), createdAt: entry.ts, ...route, ...evidence, ...(resend ? { resend } : {}) },
      textIdentity(text), at, people);
    }
  });
  closeUntil(Number.POSITIVE_INFINITY, !!wait && !settled);
  // An ended task asks nothing more: what was open is closed, what was answered stays.
  const kept = settled ? asks.filter((ask) => ask.done) : asks;
  if (wait && !settled) {
    const said = waitSaid ? lastAgent!.text : wait.detail!;
    const hasForm = formFences(said).length > 0;
    // A request the task waits on is listed as itself; its wait says the same thing again.
    const covered = (wait.reason === 'authorization' || wait.reason === 'request') && opts.requestsOpen;
    const listed = waitSaid && kept.some((ask) => ask.id === `question:${lastAgent!.id}`);
    if (!hasForm && !covered && !listed) {
      kept.push({ id: waitSaid ? `question:${lastAgent!.id}` : 'question:wait', kind: wait.reason === 'error' ? 'attention' : 'question',
        asker: (waitSaid ? messageAuthor(lastAgent!) : wait.participant) ?? MAIN_AGENT,
        title: askTitle(said) || 'Answer the question', body: said.trim(), ...(waitSaid ? { messageId: lastAgent!.id } : {}),
        done: false, wait: true, createdAt: waitSaid ? lastAgent!.ts : 0,
        ...(waitSaid && lastAgent!.attachments?.length ? { attachments: lastAgent!.attachments } : {}),
        ...(waitSaid && lastAgent!.expiresInMinutes ? { resend: askResend(lastAgent!, undefined, said)! } : {}) });
    }
  }
  // One replaced by its asker's next ask: the first question asked since (or the wait asking it now).
  for (const ask of kept) {
    if (!ask.replaced || ask.replaced.by) continue;
    const next = kept.find((later) => later !== ask && !later.replaced && !later.withdrawn && (later.createdAt >= ask.replaced!.at || later.wait));
    if (next) ask.replaced.by = next.id;
    // Replaced only by an ask that exists: a `replaces` whose new question never came (a pause that failed after
    // closing it) closes nothing, and the question stays open (task #1361).
    else if (ask.createdAt >= openFrom) delete ask.replaced;
  }
  // Replaced in turn: it points at the copy that is current now.
  for (const ask of kept) {
    for (let next = ask.replaced?.by, hops = 0; next && hops < kept.length; hops++) {
      const later = kept.find((candidate) => candidate.id === next);
      if (!later?.replaced?.by) break;
      next = ask.replaced!.by = later.replaced.by;
    }
  }
  // A closed ask is not the one waited on, whatever its wait says.
  return kept.map((ask) => (ask.replaced || ask.withdrawn) && ask.wait ? (({ wait: _wait, ...rest }) => rest)(ask) : ask);
}

/** An agent's message asked of people by name (escalate_to_human's audience, `@creator`, `user:…`), not of an agent or a task. */
export function asksPeople(message: Pick<Message, 'to'>): boolean {
  return (message.to ?? []).some((selector) => !/^(?:agent|task|avatar|task-agent):/.test(String(selector)));
}

/** Whether a derived ask is still open: not answered, put aside, replaced or withdrawn. */
export function askOpen(ask: Pick<TodoAsk, 'done' | 'dismissed' | 'replaced' | 'withdrawn'>): boolean {
  return !ask.done && !ask.dismissed && !ask.replaced && !ask.withdrawn;
}

/**
 * How long a question may wait on a working agent above that created its task
 * (software-dev CREATOR_ASK_PATIENCE, and askReach for one whose wait is
 * over) before it goes to the person the task acts for. Such agents answer in
 * minutes when they answer at all (task #1800 measured tavya.io's): one that
 * has not after this read it and moved on.
 */
export const CREATOR_ASK_PATIENCE_MS = 2 * 60 * 60_000;
/** A patience in words: "2 hours", "45 minutes". */
export function patienceWords(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const minutes = Math.round(ms / 60_000);
  if (minutes % 60 === 0 && minutes >= 60) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Selectors that name people (not an agent, a task or an Authorizer): `asksPeople`'s rule. */
const peopleSelectors = (to: readonly string[]) => to.filter((selector) => !/^(?:agent|task|avatar|task-agent):/.test(String(selector)));

/**
 * Who has an open ask now (wiki features/task-status § Every open ask reaches
 * someone): an agent that can still answer it, or people, who then find it in
 * For you until it is answered, withdrawn, replaced or put aside — whatever
 * the task waits on meanwhile (a timer, a job, nothing) and whoever created
 * it (#1531: a timed ask's row went with its wait, and its forms sat on the
 * card alone for five days).
 *
 * - The ask the task waits on now is its wait's: the Responder answering it,
 *   the task it was put to (a sub-task's parent, the agent above that created
 *   it) while that task's agent still works, else the wait's people.
 * - Any other is its message's (`to`): the people named; else a task it was
 *   put to whose agent still works, or this task's Responder; else — no route
 *   recorded (older asks), or one that can no longer answer (finished, in
 *   Review, stopped), or an agent that answers nobody's questions (a
 *   Responder's form sent back to the agent that asked: #1693) — the task's
 *   person (`@creator`).
 *
 * `works(taskId)`: whether that task's agent still works (in Do, not ended or
 * blocked): src/activities/children.ts agentWorks.
 */
export function askReach(ask: TodoAsk, context: {
  wait?: Pick<NonNullable<TaskView['waitingFor']>, 'kind' | 'audience' | 'reviewerTask'> | undefined;
  parentTaskId?: string | undefined;
  works: (taskId: string) => boolean;
  /** Now (ms): with it, a question left with the agent above that created the task longer than
   *  CREATOR_ASK_PATIENCE_MS is people's (that agent read it and moved on). A sub-task's parent keeps its own. */
  now?: number;
}): { agent: string } | { people: string[] } | undefined {
  if (!askOpen(ask)) return undefined;
  const creator = { people: ['@creator'] };
  const wait = ask.wait ? context.wait : undefined;
  if (wait?.kind === 'responder') return { agent: 'agent:responder' };
  if (wait?.kind === 'parent') {
    const above = wait.reviewerTask ?? context.parentTaskId;
    return above && context.works(above) ? { agent: `task:${above}` } : creator;
  }
  if (wait?.kind === 'human') return wait.audience?.length ? { people: [...wait.audience] } : creator;
  const to = ask.to ?? [];
  const people = peopleSelectors(to);
  if (people.length) return { people };
  const above = to.find((selector) => selector.startsWith('task:') && context.works(selector.slice(5)));
  // Its wait is over (a timed ask's minutes passed) and the agent above never answered: people's now.
  const unanswered = context.now !== undefined && ask.createdAt > 0 && context.now - ask.createdAt >= CREATOR_ASK_PATIENCE_MS
    && !!above && above.slice(5) !== context.parentTaskId;
  if (above && !unanswered) return { agent: above };
  if (unanswered) return creator;
  if (to.includes('agent:responder') && ask.asker !== 'responder') return { agent: 'agent:responder' };
  return creator;
}

/** A request's record, reduced to what its "You" item says (src/platform/task-asks.ts reads them). */
export interface RequestRecord {
  kind: RequestKind;
  id: string;
  /** What it asks of people, as the item's title: "Allow github:actions:write", "Sign in again to Gmail". */
  title: string;
  why?: string;
  /** One short line under its title wherever it shows (For you, the Status card): what a reported payment's agent said. */
  line?: string;
  /** Words a notification shows instead of the title, when the title will not do there (`TodoItemView.alertTitle`). */
  alertTitle?: string;
  state: 'open' | 'done' | 'closed';
  decidedBy?: string;
  decidedAt?: number;
  /** Declined rather than granted (still done: it was answered). */
  declined?: boolean;
  createdAt: number;
  /** For the reader (KarmaxApi.taskRequests): whether they may decide it, else whom it waits on (task #1093's rule, as its buttons). */
  mayDecide?: boolean;
  waitingOn?: string;
  /** The reader's own other account that decides it (#1596's linked accounts): "Open in your … window". */
  linkedDecider?: { userId: string; name: string };
  /** Its own Ignore, when the reader may use it. */
  dismissRoute?: TodoRoute;
  /** Its answers, when the reader may give them on the item itself. */
  actions?: TodoAction[];
  /** What the reader may still do once it is decided (a settled payment's Not charged, wiki features/payments § Payments that didn't go through). */
  afterActions?: TodoAction[];
  /** A credential request for an item the vault lacks: its card's fields, and where they save, when the reader may approve it. */
  fill?: import('./credential-fill.js').CredentialFill;
  fillRoute?: TodoRoute;
  /** The Authorizer called in to decide it (src/platform/avatar-decisions.ts). */
  avatarDecision?: import('./avatar-decision.js').AvatarDecision;
  /** A step its person takes, not a decision (turning their computer's relay on): it reads as a step. */
  step?: true;
  /** Put off (Ignore / Not now) while still pending: asks nobody, folded on the Status card with its answers. */
  putOff?: { by: string; at: number };
}

/**
 * A request as a "You" item: open while it waits, done once decided; withdrawn
 * or expired ones are closed (not listed). One put off (Ignore / Not now) while
 * still pending folds with the answered ones and keeps its answers: whoever
 * put it off can still decide it there.
 */
export function requestAsks(requests: readonly RequestRecord[]): TodoAsk[] {
  return requests.filter((request) => request.state !== 'closed' || request.putOff).map((request) => {
    const open = request.state === 'open';
    const off = request.putOff;
    if (off) return {
      id: `${request.kind}:${request.id}`, kind: request.kind, requestId: request.id,
      title: askTitle(request.title) || DECISION_KINDS[request.kind].label,
      ...(request.why ? { body: request.why } : {}), ...(request.line ? { line: request.line } : {}),
      done: false, dismissed: { by: off.by, at: off.at }, createdAt: request.createdAt,
      ...(request.mayDecide !== undefined ? { mayDecide: request.mayDecide } : {}),
      ...(request.mayDecide && request.actions?.length ? { actions: request.actions } : {}),
    };
    return {
      id: `${request.kind}:${request.id}`, kind: request.kind, requestId: request.id,
      title: askTitle(request.title) || DECISION_KINDS[request.kind].label,
      ...(request.why || request.declined ? { body: [request.declined ? '**Declined.**' : '', request.why ?? ''].filter(Boolean).join('\n\n') } : {}),
      ...(open && request.line ? { line: request.line } : {}),
      ...(open && request.alertTitle ? { alertTitle: request.alertTitle } : {}),
      done: !open, ...(request.decidedBy ? { doneBy: request.decidedBy } : {}),
      ...(request.decidedAt ? { doneAt: request.decidedAt } : {}), createdAt: request.createdAt,
      ...(open && request.mayDecide !== undefined ? { mayDecide: request.mayDecide } : {}),
      ...(open && request.waitingOn ? { waitingOn: request.waitingOn } : {}),
      ...(open && request.linkedDecider ? { linkedDecider: request.linkedDecider } : {}),
      ...(open && request.dismissRoute ? { dismiss: 'ignore' as const, dismissRoute: request.dismissRoute } : {}),
      ...(open && request.mayDecide && request.actions?.length ? { actions: request.actions } : {}),
      ...(!open && request.afterActions?.length ? { actions: request.afterActions } : {}),
      ...(open && request.mayDecide && request.fill && request.fillRoute ? { fill: request.fill, fillRoute: request.fillRoute } : {}),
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
    if (!put || ask.done || ask.replaced || ask.withdrawn) return ask;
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
