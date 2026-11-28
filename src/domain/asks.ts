/**
 * Asks and requests (wiki features/asks-and-requests, SPEC §10.3).
 *
 * An **ask** is one thing a person must do: answer a question, decide a
 * request, connect an app, retry a task that stopped, review a proposal, or a
 * step outside tavya ("Add the redirect URI in the Google console"). For me
 * lists asks, one row each, and every count of what needs someone counts them.
 *
 * Asks come from two places:
 *  - **holds** — what a task's own state already says it waits on (Review,
 *    Needs input, an escalation, an error, a pending approval or app request,
 *    an assignment). The store derives them from the task and its events
 *    (`desiredHoldAsks`, reconciled by `Store.syncTaskAsks`), so no agent has
 *    to do anything, and they close the moment the task stops waiting on them.
 *  - **agents** (and people) adding one with `add_ask`, without pausing: a
 *    co-ordinator owes the person several things at once and never waits. Such
 *    an ask closes when the person ticks it (or answers its form), when its
 *    asker withdraws or supersedes it, or when its task ends.
 *
 * A **request** is what a person asked for: a message that starts work (a new
 * task, a follow-up, an Ask, a message to a CEO). It lists the tasks it
 * produced and rolls their status up (`rollUpRequest`).
 *
 * Pure: no Node imports (the store, the API and tests share it).
 */
import type { Urgency } from './types.js';
import { parseForm } from './message-forms.js';

export type AskState = 'open' | 'done' | 'withdrawn';
/** Where an ask comes from: a hold of its task (every kind but `agent`), or an agent's `add_ask`. */
export type AskSource = 'review' | 'input' | 'error' | 'access' | 'merge' | 'approval' | 'connection' | 'credential'
  | 'repository' | 'assigned' | 'agent';
/** What answering it takes, as the For me row offers it. */
export type AskActionKind = 'review' | 'reply' | 'form' | 'retry' | 'decide' | 'connect' | 'open' | 'step';
export type ApprovalKind = 'permission' | 'authorization' | 'repository' | 'credential' | 'connection';

export interface AskAction {
  kind: AskActionKind;
  /** decide / connect: the request it decides, and which kind of request that is. */
  requestId?: string;
  requestKind?: ApprovalKind;
  /** form: the form's source (a ```form fence's JSON, message-forms). */
  form?: string;
  /** step: where to do it, and how (each a short line). */
  link?: string;
  steps?: string[];
}

export interface Ask {
  id: string;
  organizationId: string;
  projectId: string;
  /** The task that asks (its agent, or its hold). */
  taskId: string;
  /** One open ask per (task, key): a hold's kind (`review`, `input`, …),
   * `approval:<request id>`, or `agent:<key>` for an agent's own. */
  key: string;
  source: AskSource;
  /** Short and imperative, at most {@link ASK_TITLE_MAX} characters. */
  title: string;
  /** More words: the question in full, the error, the agent's note. */
  detail?: string;
  action: AskAction;
  /** Who asked: the participant key of the agent (`do`, `agent-2`), or a person (`user:<id>`). Holds: none. */
  askedBy?: string;
  /** What it holds up: a task (its id), or words. A hold holds up its own task. */
  blocksTaskId?: string;
  unblocks?: string;
  /** Whether work waits on it (every hold does; an agent's ask when it names what it holds up). */
  blocking: boolean;
  urgency: Urgency;
  /** The selectors it was addressed to (people, teams, specials), for its tooltip. */
  audience?: string[];
  /** The request this ask arose from (Requested view). */
  requestId?: string;
  state: AskState;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
  /** Who closed it: `user:<id>`, a participant key, `task:<id>`, or `system`. */
  closedBy?: string;
  /** Why it closed: the answer, "superseded", "task ended", … */
  closedNote?: string;
}

export const ASK_TITLE_MAX = 60;

/** A clean one-line title: markdown and quotes gone, at most `max` characters, cut at a word. */
export function clipTitle(text: string, max = ASK_TITLE_MAX): string {
  const line = String(text ?? '')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .split('\n').map((l) => l.trim().replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '')).filter((l) => l && !l.startsWith('>')).join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)[*_](\S(?:[^*_]*\S)?)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

/** The first sentence (or line) of some text, as a title. */
export function firstSentence(text: string, max = ASK_TITLE_MAX): string {
  const plain = clipTitle(text, 10_000);
  // "e.g." and "i.e." do not end a sentence.
  const sentence = plain.match(/^(.+?(?<!\b(?:e\.g|i\.e|etc|vs))[.?!]["”’')]?)(\s|$)/)?.[1] ?? plain;
  return clipTitle(sentence, max);
}

/** The form a question carries (its last ```form fence), if any. */
export function questionForm(text: string | undefined): { source: string; title?: string; quick: boolean } | undefined {
  const fences = [...String(text ?? '').matchAll(/```form[ \t]*\n([\s\S]*?)```/gi)];
  const source = fences.at(-1)?.[1];
  if (!source) return undefined;
  const parsed = parseForm(source);
  if (!parsed.form) return undefined;
  const title = parsed.form.title || (parsed.form.quick ? parsed.form.fields[0]?.label : undefined);
  return { source: source.trim(), ...(title ? { title } : {}), quick: parsed.form.quick };
}

/** A question's title: its form's title, else its last sentence that asks (or its first). */
export function questionTitle(text: string | undefined, fallback: string): string {
  const form = questionForm(text);
  if (form?.title) return clipTitle(form.title);
  const prose = String(text ?? '').replace(/```[\s\S]*?(```|$)/g, ' ');
  const plain = clipTitle(prose, 10_000);
  if (!plain) return fallback;
  const sentences = plain.match(/[^.?!]+[.?!]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [plain];
  const asking = sentences.filter((s) => s.endsWith('?'));
  return clipTitle(asking.at(-1) ?? sentences[0] ?? plain);
}

/** One pending approval of a task: the event that raised it, still unanswered. */
export interface PendingApproval {
  type: string;
  seq: number;
  ts: number;
  payload: Record<string, any>;
}

const APPROVAL_KIND: Record<string, ApprovalKind> = {
  'permission.approval-requested': 'permission',
  'authorization.approval-requested': 'authorization',
  'repository-access.approval-requested': 'repository',
  'credential.approval-requested': 'credential',
  'connection.requested': 'connection',
};

/** A toolkit id as people say it: `googlesheets` → "Google Sheets", `gmail` → "Gmail". */
export function toolkitLabel(toolkit: string | undefined): string {
  const known: Record<string, string> = { gmail: 'Gmail', github: 'GitHub', googlecalendar: 'Google Calendar',
    googledrive: 'Google Drive', googlesheets: 'Google Sheets', googledocs: 'Google Docs', slack: 'Slack', notion: 'Notion',
    linear: 'Linear', firebase: 'Firebase', outlook: 'Outlook', hubspot: 'HubSpot', stripe: 'Stripe', figma: 'Figma' };
  const id = String(toolkit ?? '').trim();
  if (!id) return 'an app';
  const plain = id.replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  return known[plain.toLowerCase()] ?? (plain.length <= 30 ? plain.charAt(0).toUpperCase() + plain.slice(1) : plain.slice(0, 30));
}

/** The task as a hold sees it (its record plus the fields of its last view). */
export interface HoldTask {
  id: string;
  num?: number;
  title: string;
  parentTaskId?: string;
  archived?: boolean;
  coordinator?: boolean;
  assigned?: boolean;
  stage?: string;
  status?: string;
  waitingFor?: { kind?: string; reason?: string; detail?: string; audience?: string[]; urgency?: Urgency };
  error?: string;
}

/** How a hold's people are found (the store resolves it, as the inbox does). */
export type HoldAudience = { kind: 'escalation' } | { kind: 'wait' } | { kind: 'assignee' } | { kind: 'approval'; approval: PendingApproval };

export interface DesiredAsk {
  key: string;
  source: AskSource;
  title: string;
  detail?: string;
  action: AskAction;
  urgency?: Urgency;
  audience: HoldAudience;
}

const FINISHED = new Set(['done', 'cancelled']);

function taskRef(task: HoldTask): string {
  return task.num != null ? `#${task.num}` : 'the task';
}

/**
 * What a task's own state asks of people now, one entry per ask. A failed
 * top-level task asks to be retried; a sub-task's failure is its parent's to
 * handle. A pending approval is its own ask, beside whatever else the task
 * waits on (#1060: a question and a permission request are two asks, and the
 * second must not hide the first). An `authorization` hold is the approval
 * it waits for, so it asks nothing of its own while one is pending.
 */
export function desiredHoldAsks(task: HoldTask, approvals: readonly PendingApproval[]): DesiredAsk[] {
  const status = String(task.status ?? '');
  if (FINISHED.has(status)) return [];
  const out: DesiredAsk[] = [];
  const failed = status === 'failed';
  const ref = taskRef(task);
  for (const approval of approvals) {
    const kind = APPROVAL_KIND[approval.type];
    if (!kind) continue;
    const p = approval.payload ?? {};
    const requestId = String(p.requestId ?? p.connectionId ?? approval.seq);
    const title = kind === 'permission' ? (typeof p.ask === 'string' && p.ask ? p.ask : `Let ${ref}’s agent have more access?`)
      : kind === 'authorization' ? `Let ${ref} run with the access it asks for?`
      : kind === 'repository' ? `Give ${p.login ?? 'them'} access to ${p.slug ?? p.repository ?? 'the repository'}?`
      : kind === 'connection' ? `Connect ${toolkitLabel(p.toolkit)}`
      : p.kind === 'reset' ? `Fix the saved sign-in for ${p.domain ?? p.name ?? 'a site'}`
      : `Let ${ref} use ${p.name ? `“${p.name}”` : p.domain ? `a sign-in for ${p.domain}` : 'a saved credential'}?`;
    const detail = typeof p.why === 'string' ? p.why : typeof p.reason === 'string' ? p.reason
      : typeof p.via?.note === 'string' ? p.via.note : undefined;
    out.push({ key: `approval:${requestId}`, source: kind === 'connection' ? 'connection' : kind === 'credential' ? 'credential'
      : kind === 'repository' ? 'repository' : 'approval',
      title: clipTitle(title, 90), ...(detail ? { detail } : {}),
      action: { kind: kind === 'connection' ? 'connect' : 'decide', requestId, requestKind: kind },
      ...(p.urgency ? { urgency: p.urgency } : {}), audience: { kind: 'approval', approval } });
  }
  if (failed) {
    if (!task.parentTaskId && !task.archived) out.push({ key: 'error', source: 'error', title: clipTitle(`Retry: ${task.title}`),
      ...(task.error ? { detail: task.error } : {}), action: { kind: 'retry' },
      ...(task.coordinator ? { urgency: 'critical' as Urgency } : {}), audience: { kind: 'escalation' } });
    return out;
  }
  const wait = task.waitingFor;
  const human = wait?.kind === 'human';
  if (human || (task.stage === 'escalated' && wait?.kind !== 'parent')) {
    const urgency = task.coordinator && (status === 'blocked' || task.stage === 'escalated') ? 'critical' as Urgency : wait?.urgency;
    const audience: HoldAudience = human && wait?.audience?.length ? { kind: 'wait' } : { kind: 'escalation' };
    const detail = wait?.detail || task.error;
    const common = { ...(detail ? { detail } : {}), ...(urgency ? { urgency } : {}), audience };
    if (task.stage === 'review' && human) {
      out.push({ key: 'review', source: 'review', title: clipTitle(`Review: ${task.title}`), action: { kind: 'review' }, ...common });
    } else if (!human || wait?.reason === 'error' || status === 'blocked') {
      out.push({ key: 'error', source: 'error', title: clipTitle(`Retry: ${task.title}`), action: { kind: 'retry' }, ...common });
    } else if (wait?.reason === 'authorization') {
      if (!approvals.length) out.push({ key: 'access', source: 'access', title: clipTitle(`Grant access: ${task.title}`), action: { kind: 'open' }, ...common });
    } else if (wait?.reason === 'merge') {
      out.push({ key: 'merge', source: 'merge', title: clipTitle(`Merge: ${task.title}`), action: { kind: 'open' }, ...common });
    } else {
      const form = questionForm(wait?.detail);
      out.push({ key: 'input', source: 'input', title: questionTitle(wait?.detail, `Answer ${ref}`),
        action: form ? { kind: 'form', form: form.source } : { kind: 'reply' }, ...common });
    }
  }
  if (task.assigned) out.push({ key: 'assigned', source: 'assigned', title: clipTitle(`Work on ${ref}: ${task.title}`),
    action: { kind: 'open' }, audience: { kind: 'assignee' } });
  return out;
}

/** For me's order within a person's asks: most urgent, then what holds work up, then newest. */
export function compareAsks(a: Pick<Ask, 'urgency' | 'blocking' | 'createdAt'>, b: Pick<Ask, 'urgency' | 'blocking' | 'createdAt'>): number {
  const rank = (u: Urgency) => ['low', 'normal', 'high', 'critical'].indexOf(u);
  return rank(b.urgency) - rank(a.urgency) || Number(b.blocking) - Number(a.blocking) || b.createdAt - a.createdAt;
}

// ─── Requests ────────────────────────────────────────────────────────────────

export type RequestStatus = 'in-progress' | 'needs-you' | 'in-review' | 'done' | 'declined';

export interface WorkRequest {
  id: string;
  organizationId: string;
  projectId: string;
  /** Who asked. */
  userId: string;
  /** Where they said it: the task the message went to (or the task it created). */
  taskId: string;
  /** The message (`m0` for a new task's prompt). */
  messageId: string;
  /** Which part of a message split into several requests (0 for the first). */
  part: number;
  title: string;
  /** What came of it, in one line (an agent says, or the work's last word). */
  outcome?: string;
  declined?: boolean;
  /** The task it was said to is itself the work (not a co-ordinator that hands it on). */
  selfLinked?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** What a request's status is rolled up from: each task it produced, the asks waiting on its requester. */
export interface RequestRollupInput {
  declined?: boolean;
  tasks: Array<{ status?: string; stage?: string; waitingFor?: string }>;
  openAsks: number;
  /** For a request with no tasks: whether its target answered it since. */
  answered?: boolean;
}

export function rollUpRequest(input: RequestRollupInput): RequestStatus {
  if (input.declined) return 'declined';
  if (input.openAsks > 0) return 'needs-you';
  const tasks = input.tasks;
  if (!tasks.length) return input.answered ? 'done' : 'in-progress';
  const finished = (t: { status?: string }) => ['done', 'cancelled'].includes(String(t.status));
  const live = tasks.filter((t) => !finished(t));
  if (live.some((t) => t.stage !== 'review' || t.status === 'failed')) return 'in-progress';
  if (live.length) return 'in-review';
  return tasks.some((t) => t.status === 'done') ? 'done' : 'declined';
}

/** A request's title from what the person said: its first line or sentence. */
export function requestTitle(text: string): string {
  const firstLine = String(text ?? '').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('>') && !l.startsWith('```')) ?? '';
  return firstSentence(firstLine || text) || 'Request';
}
