/**
 * An ask's inline answers (wiki features/push-and-voice § Answers in a
 * notification; task #1852): the one definition of what a person can answer
 * in one tap without opening the task — on its task-list row and on every
 * notification about it (web push, the phone apps, the desktop app). The
 * server computes them per reader on each Status ask (`TodoItemView.inlineAnswers`,
 * KarmaxApi.listTodos with `answers`) and carries out the one chosen
 * (`KarmaxApi.inlineAnswer`, POST /api/tasks/:id/asks/:item/answer, and
 * POST /api/inbox/:id/answer from a notification), each through the ask's
 * own route as the caller, so every rule of that route still holds.
 *
 * An answer exists only where one tap says everything: a request's own
 * answers (Allow / Deny, Pay, Give access, Apply…), a quick question's
 * options (one single-choice field, at most six options, nothing saved), a
 * Needs-you step's Done and a Review's Finish. Anything that needs words
 * (a fill-in card, a code, a reason, a comment) is answered on the task.
 *
 * Pure: the API, the push adapter and their tests use it.
 */
import { parseForm } from './message-forms.js';
import type { TodoAction, TodoItemView, TodoRoute } from './todos.js';
import type { DecisionKind } from './decision-kinds.js';
import { cleanWords, verbatimLine } from './alert-text.js';

export interface AskAnswer {
  /** Stable within its ask while the ask stands: what an answer call names. */
  id: string;
  /** Fixed words ("Allow", "Deny", "Finish"); a quick question's option is the agent's (`agentWords`). */
  label: string;
  primary?: true;
  /** Says no (Deny, Decline): never grants anything. */
  negative?: true;
  /** Grants money, an identity or access, or lands work: given from a notification only on a device the
   *  platform makes its person unlock first (§ Unlock). */
  unlock?: true;
  /** Lends or grants what its ask's title names (an identity, access, a permission): a notification gives it only
   *  under that title, verbatim (notificationAnswers), so the person sees what Allow lends. */
  grants?: true;
  /** Moves money (Pay, Approve a payment, Raise limit and pay): never on a notification, whose words never carry
   *  an amount or merchant (alert-text.ts), so it could not say what it pays. */
  pays?: true;
  /** The label is the agent's words, shown on a notification only when clean (notificationAnswers). */
  agentWords?: true;
  /** The option it chooses was marked recommended. */
  recommended?: true;
  /** The option's picture (its form's media reference): a row shows its thumbnail. */
  media?: string;
  tip?: string;
  /** Ask why first (a row's box; never on a notification): the words go as the body's `reason`. */
  reason?: string;
  reasonInitial?: string;
  /** The call it makes, as the person, through the ask's own route. */
  route: TodoRoute;
}

/** What a notification carries of an answer: its id and words; the call stays on the server. */
export interface PushAnswer { id: string; label: string; primary?: true; negative?: true; unlock?: true }

/** Kinds whose yes grants money, an identity, access or a change people rely on, or lands work. */
const UNLOCK_KINDS: ReadonlySet<DecisionKind> = new Set<DecisionKind>(['permission', 'authorization', 'credential', 'connection',
  'account', 'project-account', 'spend', 'repository-access', 'elicitation', 'relay', 'environment', 'review', 'review-named']);
/** Answers that refuse, or only record what happened, and so grant nothing. */
const GRANTS_NOTHING = new Set(['Deny', 'Decline', 'Charged', 'No charge', 'Resend code', 'Send again', 'Done']);
const NEGATIVE = new Set(['Deny', 'Decline']);

/** The most answers a notification carries; each surface shows what fits (web: Notification.maxActions). */
export const NOTIFICATION_ANSWERS_MAX = 3;
/** The longest option label a notification button takes verbatim. */
export const OPTION_LABEL_MAX = 24;

/** `Allow` → allow, `Raise limit and pay` → raise-limit-and-pay. */
export function answerId(label: string): string {
  return label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'answer';
}

/** A request's answers (its item's `actions`) as inline answers: a page elsewhere or a disabled one is not one tap. */
export function actionAnswers(kind: DecisionKind | undefined, actions: readonly TodoAction[]): AskAnswer[] {
  const seen = new Set<string>();
  const out: AskAnswer[] = [];
  for (const action of actions) {
    if (!action.route || action.href || action.disabled) continue;
    let id = answerId(action.label);
    while (seen.has(id)) id = `${id}-`;
    seen.add(id);
    out.push({ id, label: action.label, route: action.route,
      ...(action.primary ? { primary: true as const } : {}),
      ...(NEGATIVE.has(action.label) ? { negative: true as const } : {}),
      ...(kind && UNLOCK_KINDS.has(kind) && !GRANTS_NOTHING.has(action.label)
        ? { unlock: true as const, ...(kind === 'spend' ? { pays: true as const } : { grants: true as const }) } : {}),
      ...(action.tip ? { tip: action.tip } : {}),
      ...(action.reason ? { reason: action.reason, ...(action.reasonInitial ? { reasonInitial: action.reasonInitial } : {}) } : {}) });
  }
  return out;
}

/**
 * A quick question's options as answers (web/markdown.js and message-forms' `quick`: one single-choice field,
 * at most six options, nothing saved). Each says the option to the agent that asked, headed by the question it
 * answers, as a row's click and the Status card's form say it.
 */
export function quickAnswers(taskId: string, item: Pick<TodoItemView, 'id' | 'form'>): AskAnswer[] {
  if (!item.form) return [];
  const { form } = parseForm(item.form);
  if (!form?.quick || form.save) return [];
  return (form.fields[0]!.options ?? []).map((option, index) => {
    const text = option.label === option.value ? option.value : `${option.label} (${option.value})`;
    return { id: `o${index}`, label: option.label, agentWords: true as const, ...(option.recommended ? { recommended: true as const } : {}),
      ...(option.media ? { media: option.media } : {}),
      ...(option.hint ? { tip: option.hint } : {}),
      route: { method: 'POST' as const, path: `/api/tasks/${encodeURIComponent(taskId)}/messages`,
        body: { text: `> Re: Question · ${item.id}\n\n${text}` } } };
  });
}

/** A Needs-you step's tick: the same call as on the task's card (`PATCH …/status/:id {done: true}`). */
export function stepAnswers(taskId: string, stepId: string): AskAnswer[] {
  return [{ id: 'done', label: 'Done', primary: true,
    route: { method: 'PATCH', path: `/api/tasks/${encodeURIComponent(taskId)}/status/${encodeURIComponent(stepId)}`, body: { done: true } } }];
}

/** A Review's Finish: the task page's own call (`POST /api/tasks/:id/signal {signal: 'confirm'}`). It lands work. */
export function confirmAnswers(taskId: string, tip?: string): AskAnswer[] {
  return [{ id: 'confirm', label: 'Finish', primary: true, unlock: true, ...(tip ? { tip } : {}),
    route: { method: 'POST', path: `/api/tasks/${encodeURIComponent(taskId)}/signal`, body: { signal: 'confirm' } } }];
}

/**
 * The inline answers of one Status item for its reader, or none. `confirm`: whether the reader's Finish of
 * this task's Review is one tap now (the API decides: theirs to give, no other attempts to choose about, not
 * held for merge rights, no other branch waiting with it); `confirmTip`: what that Finish does, as the task's own says it.
 */
export function itemAnswers(taskId: string, item: TodoItemView, context: { confirm?: boolean; confirmTip?: string } = {}): AskAnswer[] {
  if (item.section === 'artifacts' || item.done || item.dismissed || item.replaced || item.withdrawn) return [];
  if (item.kind === 'review' || item.kind === 'review-named') {
    return item.mayDecide === true && context.confirm && item.requestId === taskId ? confirmAnswers(taskId, context.confirmTip) : [];
  }
  if (item.kind) {
    if (item.open === false || item.mayDecide === false) return [];
    // A question: its options only for whom it asks (the API judged this reader: its wait's question), then its own
    // actions, which the server gave this reader (a time-limited ask's Resend code, src/domain/resend-ask.ts: still
    // its asker's to ask for once the agent waits on a timer and the question is no longer its wait, #1853).
    if (item.kind === 'question') return [...(item.mayDecide === true ? quickAnswers(taskId, item) : []),
      ...(item.actions?.length ? actionAnswers(item.kind, item.actions) : [])];
    // A request: only its decider's (the reader the API says may decide it; one nobody judged offers nothing).
    return item.mayDecide === true && item.actions?.length ? actionAnswers(item.kind, item.actions) : [];
  }
  return item.section === 'you' ? stepAnswers(taskId, item.id) : [];
}

/** Whether an agent's option label may stand on a notification as it is (alert-text's rules for its words). */
export function cleanOptionLabel(label: string): boolean {
  const text = label.replace(/\s+/g, ' ').trim();
  return !!text && [...text].length <= OPTION_LABEL_MAX && cleanWords(text) === text;
}

/**
 * What a notification offers of an ask's answers, best first: the primary, then the one that says no, then
 * the rest, at most NOTIFICATION_ANSWERS_MAX; a surface shows the first that fit. None that ask why, and none that
 * pay (`pays`: a notification can never say how much, or to whom). A quick question's options only all together
 * (`whole`: a surface that cannot show them all shows none), and only if every label is clean: an agent's words on
 * a notification are scrubbed of codes, amounts and links, and an option scrubbed would answer something else than
 * it says. An answer that lends or grants (`grants`) only under its ask's own title (`title`, which the notification
 * then shows as its title), and only when that title is clean as it stands: scrubbed, it could no longer say what
 * Allow lends, so the notification only opens the ask. `unlock`: some answer grants something (§ Unlock).
 */
export function notificationAnswers(answers: ReadonlyArray<Omit<AskAnswer, 'route'>>, askTitle?: string):
  { answers: PushAnswer[]; whole?: true; unlock?: true; title?: string } {
  const usable = answers.filter((answer) => !answer.reason && !answer.pays);
  if (!usable.length) return { answers: [] };
  const push = (answer: Omit<AskAnswer, 'route'>): PushAnswer => ({ id: answer.id, label: answer.label,
    ...(answer.primary ? { primary: true as const } : {}), ...(answer.negative ? { negative: true as const } : {}),
    ...(answer.unlock ? { unlock: true as const } : {}) });
  const options = usable.filter((answer) => answer.agentWords);
  if (options.length) {
    if (options.length > NOTIFICATION_ANSWERS_MAX || !options.every((answer) => cleanOptionLabel(answer.label))) return { answers: [] };
    return { answers: options.map(push), whole: true };
  }
  const title = verbatimLine(askTitle, ASK_TITLE_MAX);
  const rank = (answer: Omit<AskAnswer, 'route'>) => (answer.primary ? 0 : answer.negative ? 1 : 2);
  const ranked = usable.map((answer, index) => ({ answer, index }))
    .sort((a, b) => rank(a.answer) - rank(b.answer) || a.index - b.index).slice(0, NOTIFICATION_ANSWERS_MAX).map(({ answer }) => answer);
  const grants = ranked.some((answer) => answer.grants);
  if (grants && !title) return { answers: [] };
  const chosen = ranked.map(push);
  return { answers: chosen, ...(chosen.some((answer) => answer.unlock) ? { unlock: true as const } : {}), ...(grants ? { title } : {}) };
}

/** The longest ask title a notification shows as its title (alert-text's own title limit). */
export const ASK_TITLE_MAX = 80;

/** The title an ask's answers stand under on a notification or the page's alert: its own words for one (`alertTitle`,
 *  a site request's "Add onlinebanking.natwest.com to the natwest.com login?") when they may stand, else its title. */
export function askAlertTitle(item: Pick<TodoItemView, 'title' | 'alertTitle'>): string {
  return item.alertTitle && verbatimLine(item.alertTitle, ASK_TITLE_MAX) ? item.alertTitle : item.title;
}

/**
 * The answer sets a phone app knows before any notification arrives (iOS notification categories, which must be
 * registered ahead: KarmaxApi's console registers them at each start from this list, NOTIFICATION_CATEGORIES). Fixed
 * words only: a quick question's options are never one (iOS shows them open-only). A notification whose answers are
 * not a set here takes the longest set its first answers are, or none.
 */
export const ANSWER_SETS: ReadonlyArray<readonly string[]> = [
  ['Allow', 'Deny'], ['Allow', 'Decline', 'Always'], ['Allow', 'Decline'], ['Approve', 'Deny'], ['Give access', 'Deny'],
  ['Accept', 'Decline'], ['Apply', 'Decline'], ['Charged'], ['Finish'], ['Done'], ['Resend code'], ['Send again'],
  ['Allow'], ['Approve'], ['Deny'],
];

/** A category's id: `tavya.` and its answers' ids (`tavya.allow.deny`). */
export function categoryId(labels: readonly string[]): string {
  return `tavya.${labels.map(answerId).join('.')}`;
}

/** What a phone registers: each set as a category of buttons (a refusal shown as destructive). */
export const NOTIFICATION_CATEGORIES: ReadonlyArray<{ id: string; actions: Array<{ id: string; label: string; destructive?: true }> }> =
  ANSWER_SETS.map((labels) => ({ id: categoryId(labels),
    actions: labels.map((label) => ({ id: answerId(label), label, ...(NEGATIVE.has(label) ? { destructive: true as const } : {}) })) }));

/** The category a notification's answers show as on a phone that knows only fixed sets (iOS), and the answers it shows. */
export function answerCategory(answers: readonly PushAnswer[], whole?: boolean): { id: string; answers: PushAnswer[] } | undefined {
  if (whole) return undefined;
  for (let n = Math.min(answers.length, NOTIFICATION_ANSWERS_MAX); n > 0; n--) {
    const labels = answers.slice(0, n).map((answer) => answer.label);
    if (ANSWER_SETS.some((set) => set.length === n && set.every((label, i) => label === labels[i])))
      return { id: categoryId(labels), answers: answers.slice(0, n) };
  }
  return undefined;
}
