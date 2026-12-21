/**
 * An Authorizer called in to decide a request, as the request remembers it
 * (task #1205): which Authorizer, the task it decides in, and — once it has — what
 * it decided and why, in one sentence.
 *
 * Kept beside the request, under the asking task and the request's id
 * (`avatar-decision:<task>:<request>`, deleted with the task), rather than in each kind's own record
 * (permission, authorization, vault, app connection, app question, payment):
 * it is written by the platform when it calls the Authorizer in, and by the
 * Authorizer's own decision, never by the request's store, so neither write can
 * race the other's and every kind reads it the same way. Who decided stays
 * where it always was (`resolution.by`, decision-maker.ts); this adds what
 * only the call knows. It survives restarts: it is the store's.
 *
 * Read at every place a request shows (the GET routes, a task's "You" items,
 * For me): `avatarDecision` turns it into the card's state —
 * deciding, approved, denied, or stopped (the Authorizer failed, or its task
 * ended without deciding: the request is the people's again, as it always
 * was, and the card keeps the link).
 */
import type { Store } from '../store/db.js';
import type { ScopedToken } from './tokens.js';
import type { AvatarDecision } from '../domain/avatar-decision.js';
import { activeHold, readRequestHold, requestHoldKey } from '../domain/authorizer-hold.js';

export interface AvatarCall {
  requestId: string;
  avatarId: string;
  /** The task it decides in, once made. */
  taskId?: string;
  /** The asking task. */
  forTaskId: string;
  at: number;
  /** Calling it in failed: the request waits for people. */
  error?: string;
  /** What it decided, recorded by its own decision (recordAvatarDecision). */
  decided?: { action: string; reason?: string; at: number };
  /** When the sweep left the request to people (markAvatarCallEnded, KarmaxApi.settleAvatarCalls). */
  ended?: number;
}

export type { AvatarDecision } from '../domain/avatar-decision.js';

/** Appended to every decision prompt: the reason the asking task's cards and agent show. */
export const AVATAR_REASON_ASK = 'In the body of your decision, add "reason": one plain sentence saying why (for example "reason": "It needs this login to deploy the site it was asked to deploy."). '
  + 'The asking task\'s people and agent see it beside your decision, so keep it short and never quote a secret.';

/** How an Authorizer leaves a request to people, said in every decide call but an app's question (which has its own defer). */
export function avatarDeferAsk(taskId: string, requestId: string): string {
  return `If a person should decide it instead, ask them: platform_request with POST /api/tasks/${taskId}/requests/${requestId}/defer and body {"reason": "<one plain sentence saying why>"}. `
    + 'They are told at once, and see your reason on the request.';
}

/**
 * Which task a call to an Authorizer is about, said so it cannot be mistaken: its
 * id, and its number with the project that number belongs to. A task's number
 * counts within its own project, and the Authorizer's fork runs in the Authorizer's
 * project, where the same number is another task: the staging canary's
 * Authorizer, asked about sub-task B "#4" of a Shop project, read #4 of its own
 * CEO project and denied B's request for being there (Deploy run
 * 47475053895). Only ids and the number: names and titles are other people's
 * words, quoted where a prompt needs them.
 */
export function askingTaskLine(task: { id: string; num?: number | null; projectId: string }, avatarProjectId: string): string {
  const home = task.projectId === avatarProjectId;
  const place = home ? 'this project' : `project ${task.projectId}`;
  const named = task.num == null ? `in ${place}` : `#${task.num} of ${place}${home ? '' : `, not #${task.num} of your own project`}`;
  return `The task this is about: ${task.id}, ${named}. Task numbers count per project, so read it by that id (get_task, get_conversation).`;
}

/** A request, by the task that asked and its own id. */
export interface RequestRef { taskId: string; requestId: string }
/** Where a task's calls live: deleted with it (Store.deleteProjectTasks). */
export const avatarCallPrefix = (taskId: string) => `avatar-decision:${taskId}:`;
const key = (ref: RequestRef) => `${avatarCallPrefix(ref.taskId)}${ref.requestId}`;
/** One reason, one line: what the card's tooltip and the agent's note carry. */
export const AVATAR_REASON_MAX = 280;

type CallStore = Pick<Store, 'kvGet' | 'kvSet' | 'transaction'> & Partial<Pick<Store, 'lock'>>;

export async function readAvatarCall(store: Pick<Store, 'kvGet'>, ref: RequestRef): Promise<AvatarCall | undefined> {
  try {
    const raw = await store.kvGet(key(ref));
    return raw ? JSON.parse(raw) as AvatarCall : undefined;
  } catch { return undefined; }
}

async function update(store: CallStore, ref: RequestRef, change: (current: AvatarCall | undefined) => AvatarCall | undefined): Promise<AvatarCall | undefined> {
  return store.transaction(async () => {
    await store.lock?.(`kv:${key(ref)}`);
    const next = change(await readAvatarCall(store, ref));
    if (next) await store.kvSet(key(ref), JSON.stringify(next));
    return next;
  });
}

/** The platform called `avatarId` in for `requestId`; `taskId` once its task exists. A
 * decision it already recorded (its task can decide before this returns) is kept. */
export async function recordAvatarCall(store: CallStore, call: Omit<AvatarCall, 'at' | 'decided'>): Promise<void> {
  await update(store, { taskId: call.forTaskId, requestId: call.requestId }, (current) => ({
    ...call, at: Date.now(),
    ...(current?.decided && current.avatarId === call.avatarId ? { decided: current.decided } : {}),
  }));
}

/** The Authorizer did not decide and the request went to people: true the first time. */
export async function markAvatarCallEnded(store: CallStore, ref: RequestRef): Promise<boolean> {
  const next = await update(store, ref, (current) => current && !current.ended ? { ...current, ended: Date.now() } : undefined);
  return !!next;
}

/** One sentence: the first line, trimmed and bounded. */
export function oneLineReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const line = raw.replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  return line.length > AVATAR_REASON_MAX ? `${line.slice(0, AVATAR_REASON_MAX - 1).trimEnd()}…` : line;
}

/**
 * Record what the Authorizer called in for `ref` decided, when `caller` is
 * that Authorizer deciding in its own task: anyone else's decision (a person who
 * answered first, another fork of it) is not its call's. Returns whether it
 * was recorded.
 */
export async function recordAvatarDecision(store: CallStore, caller: Pick<ScopedToken, 'principal' | 'taskId' | 'kind'> | undefined,
  ref: RequestRef | undefined, action: string, reason?: unknown): Promise<boolean> {
  if (!ref?.taskId || !caller || caller.kind === 'human' || !caller.principal.startsWith('avatar:')) return false;
  const avatarId = caller.principal.slice('avatar:'.length);
  const recorded = await update(store, ref, (current) => {
    if (!current || current.avatarId !== avatarId || current.decided) return undefined;
    // Its own task only (before the call recorded its task, any fork of it the platform started is that task).
    if (current.taskId ? current.taskId !== caller.taskId : !caller.taskId) return undefined;
    const why = oneLineReason(reason);
    return { ...current, taskId: current.taskId ?? caller.taskId, decided: { action, ...(why ? { reason: why } : {}), at: Date.now() } };
  });
  return !!recorded?.decided;
}

/** Actions that refuse, whatever the kind calls them. */
const DENIES = new Set(['deny', 'decline', 'disconnect', 'denied', 'cancel']);
/** Actions that leave it to people (an app's question deferred). */
const LEAVES = new Set(['defer']);
/** How far an approval reaches, in a few words. */
const SCOPES: Record<string, string> = {
  once: 'once', task: 'for this task', always: 'always', approve: 'for this task', accept: 'once', connect: "as the project's account",
  pay: 'this payment',
};

/**
 * The card's Authorizer state for `ref`, or undefined when no Authorizer was
 * called in for it. `request` says what the request itself records: whether
 * it is still open, and who decided it (a principal) if not.
 */
export async function avatarDecision(store: Pick<Store, 'kvGet' | 'getTask'> & Partial<Pick<Store, 'getAvatar'>>, ref: RequestRef | undefined,
  request: { open: boolean; by?: string; declined?: boolean }): Promise<AvatarDecision | undefined> {
  if (!ref?.taskId) return undefined;
  const call = await readAvatarCall(store, ref);
  if (!call) return undefined;
  const task = call.taskId ? await store.getTask(call.taskId).catch(() => undefined) : undefined;
  // The project's or organization's judge reads as "the Approver" (wiki reviews/concept-consolidation CC-18).
  const approver = !!(await store.getAvatar?.(call.avatarId).catch(() => undefined))?.duties;
  const base: AvatarDecision = { state: 'deciding', avatarId: call.avatarId, ...(approver ? { approver: true as const } : {}),
    ...(call.taskId ? { taskId: call.taskId } : {}), ...(task?.num != null ? { num: task.num } : {}),
    ...(task?.projectId ? { projectId: task.projectId } : {}) };
  const decided = call.decided;
  // It asked people to decide (its defer): their decision now, told at once.
  if (decided && LEAVES.has(decided.action))
    return request.open ? { ...base, state: 'escalated', ...(decided.reason ? { reason: decided.reason } : {}) } : undefined;
  // Decided by it: by its own record (final, even while what it allowed is still
  // being set up, such as an app's sign-in), or by the request's.
  const byIt = !!decided || (!request.open && request.by === `avatar:${call.avatarId}`);
  if (byIt) {
    const denied = decided ? DENIES.has(decided.action) : !!request.declined;
    const scope = decided && !denied ? SCOPES[decided.action] : undefined;
    return { ...base, state: denied ? 'denied' : 'approved', ...(scope ? { scope } : {}), ...(decided?.reason ? { reason: decided.reason } : {}) };
  }
  // Someone else decided (or it was withdrawn): the card says who; the Authorizer has nothing to add.
  if (!request.open) return undefined;
  if (call.error) return { ...base, state: 'stopped', stopped: 'failed', error: call.error };
  // Its task ended undecided: done or cancelled (people decide from here), gone, or
  // left to people by the sweep after failing twice. A first failure is called
  // again on a computer (KarmaxApi.settleAvatarCalls), so it is still deciding.
  const status = task?.lastView?.status;
  if (call.ended || !call.taskId || !task || status === 'done' || status === 'cancelled')
    return { ...base, state: 'stopped', stopped: 'undecided' };
  // Authorizer first: while it decides, people are not told (the inbox projector's hold, src/domain/authorizer-hold.ts).
  const hold = readRequestHold(await store.kvGet(requestHoldKey(ref.taskId, ref.requestId)));
  const active = activeHold(hold);
  return active ? { ...base, hold: { until: active.until } } : hold ? { ...base, released: true } : base;
}

/** A decision task's title names what it decides (task #1205), so the
 * Authorizer's project lists them readably: "Authorizer: #1190 may use general/apple_id?". */
export function avatarTitle(question: string): string {
  const line = question.replace(/\s+/g, ' ').trim();
  const prefix = 'Authorizer: ';
  // At most 150 characters in all, as titles were before the longer word.
  const room = 150 - prefix.length;
  const bounded = line.length > room ? `${line.slice(0, room - 1).trimEnd()}…` : line;
  return `${prefix}${bounded}`;
}

/** "#1190", or "a task" before it has a number. */
export function taskRef(task: { num?: number | null }): string {
  return task.num != null ? `#${task.num}` : 'a task';
}
