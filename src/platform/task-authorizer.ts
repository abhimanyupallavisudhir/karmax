/**
 * A task's Authorizer (wiki features/task-authorizer): which field value
 * applies to a task, whom it names now, the "Approve all I hold" opt-in and the
 * record of what it approved. Who may decide a request is never decided here:
 * routing decides who is told (SPEC §8.2, #1093); KarmaxApi asks the same
 * rules a click does.
 */
import type { TaskRecord } from '../domain/types.js';
import {
  AUTHORIZER_DEFAULT, AUTHORIZER_FIELD, autoApprovalIndexKey, autoApprovalKey, autoApprovalPrefix, autoApproveKey,
  autoApproveOrganizationKey, storedAuthorizer, type AutoApproval,
} from '../domain/task-authorizer.js';
import type { Store } from '../store/db.js';
import { creatorChain } from '../domain/creator-chain.js';

type AuthorizerStore = Pick<Store, 'getTask' | 'taskStart' | 'taskPersonUserId' | 'humanAudience' | 'kvGet' | 'kvSet' | 'kvEntries'>;
/** What deciding whether "Approve all I hold" applies, and keeping what it approved, reads and writes. */
export type AutoApprovalStore = AuthorizerStore & Pick<Store, 'appendAudit'>;

const ENDED = ['done', 'cancelled', 'failed'];

/**
 * The Authorizer field as it applies to `task` now, or undefined when it has
 * none — a task that started before the field existed routes as it always did
 * (straight to "everyone who can"):
 * 1. its own value (the form, PUT /api/tasks/:id/authorizer);
 * 2. its run's, fixed when it first started (task-start-params), when that
 *    record has the field;
 * 3. a task that started without it (a record without the field, or a run and
 *    no record): none;
 * 4. a task not started yet (a draft, a task held for approval): what Task
 *    defaults give it now (`resolveNow`), else the built-in default.
 */
export async function taskAuthorizerField(store: AuthorizerStore, task: TaskRecord,
  resolveNow?: () => Promise<unknown>): Promise<string[] | undefined> {
  const own = storedAuthorizer(task.params?.[AUTHORIZER_FIELD]);
  if (own) return own;
  const start = await store.taskStart(task.id);
  if (start) return Object.hasOwn(start.values, AUTHORIZER_FIELD) ? storedAuthorizer(start.values[AUTHORIZER_FIELD]) : undefined;
  if (task.lastView && !task.params?.draft && !task.params?._awaitingApproval) return undefined;
  const now = resolveNow ? await resolveNow().catch(() => undefined) : undefined;
  return storedAuthorizer(now) ?? [...AUTHORIZER_DEFAULT];
}

/** Whether a task can be told and answer now: its view is in Do and has not ended (as #1422's `creatorAgent`). */
export function answersNow(task: TaskRecord | undefined): boolean {
  const view = task?.lastView;
  return !!view && view.stage === 'do' && !ENDED.includes(view.status ?? '') && !view.state?.lifecycleReplacement;
}

/** Whether a task has ended (done, cancelled, failed). */
export const ended = (task: TaskRecord | undefined): boolean => !task || ENDED.includes(task.lastView?.status ?? '');

/** The principals a field names for `task` now, by kind, each with the selector that named it. */
export interface Nominees {
  /** user id → the selector that named them. */
  users: Map<string, string>;
  /** Tasks whose main agent decides (`task:<id>`), each still answering. */
  tasks: string[];
  /** Authorizers (`avatar:<id>`). */
  avatars: string[];
  /** Of `tasks`, those only `@creator` named: the tasks up its creator chain
   * whose agents still work, nearest first. Only the nearest that can grant a
   * request is asked (KarmaxApi.routeByAuthorizer). */
  chain?: string[];
}

/**
 * Whom `field` names for `task`. `@creator` is its creator: a person; or, for
 * a task an agent made, the tasks up its creator chain whose agents still
 * answer (in Do, not ended; src/domain/creator-chain.ts), of which the nearest
 * that can grant a request is asked (`chain`); once none answers, the person
 * the chain acted for — never an agent that cannot answer (owner, 2026-12-13).
 * A `task:` nominee that no longer answers names nobody. The task itself is
 * never one.
 */
export async function authorizerNominees(store: AuthorizerStore, task: TaskRecord, field: string[]): Promise<Nominees> {
  const out: Nominees = { users: new Map(), tasks: [], avatars: [] };
  const chain: string[] = [];
  const named = new Set<string>();
  const addUser = (userId: string | undefined, selector: string) => { if (userId && !out.users.has(userId)) out.users.set(userId, selector); };
  const addTask = (taskId: string) => { if (taskId !== task.id && !out.tasks.includes(taskId)) out.tasks.push(taskId); };
  for (const selector of field) {
    if (selector === '@creator') {
      const creator = task.createdBy;
      if (creator?.kind === 'user') addUser(creator.userId, selector);
      else if (creator?.kind === 'task-agent' && creator.taskId !== task.id) {
        const working = (await creatorChain(task, (id) => store.getTask(id))).filter(answersNow).map((above) => above.id);
        for (const id of working) { addTask(id); if (!chain.includes(id)) chain.push(id); }
        if (!working.length) addUser(await store.taskPersonUserId(task.id), selector);
      } else addUser(await store.taskPersonUserId(task.id), selector);
    } else if (selector.startsWith('task:')) {
      const id = selector.slice(5);
      named.add(id);
      if (id !== task.id && answersNow(await store.getTask(id))) addTask(id);
    } else if (selector.startsWith('avatar:')) {
      const id = selector.slice(7);
      if (id !== task.id && !out.avatars.includes(id)) out.avatars.push(id);
    } else {
      for (const userId of await store.humanAudience(task.id, [selector])) addUser(userId, selector);
    }
  }
  // A task the field also names by `task:` is asked whenever it can grant, not only as the nearest.
  const onlyChain = chain.filter((id) => !named.has(id));
  if (onlyChain.length) out.chain = onlyChain;
  return out;
}

/** Whether an organization lets people approve automatically (on unless switched off). */
export async function organizationAllowsAutoApprove(store: Pick<Store, 'kvGet'>, organizationId: string): Promise<boolean> {
  return (await store.kvGet(autoApproveOrganizationKey(organizationId))) !== 'disabled';
}

/** Whether a person turned "Approve all I hold" on in an organization (whether it is allowed there is separate). */
export async function personAutoApproves(store: Pick<Store, 'kvGet'>, userId: string, organizationId: string): Promise<boolean> {
  return (await store.kvGet(autoApproveKey(userId, organizationId))) === 'on';
}

/** Whether a person's automatic approvals apply now: they opted in and the organization allows it. Read at every request. */
export async function autoApprovesNow(store: Pick<Store, 'kvGet'>, userId: string, organizationId: string): Promise<boolean> {
  return (await personAutoApproves(store, userId, organizationId)) && (await organizationAllowsAutoApprove(store, organizationId));
}

/** Whether `userId`'s "Approve all I hold" still applies to `task` now: they opted in, the
 *  organization allows it, and the task acts for them. Read at every request. */
export async function autoApprovalApplies(store: Pick<Store, 'kvGet' | 'taskPersonUserId'>, task: TaskRecord, userId: string,
  organizationId: string): Promise<boolean> {
  return (await autoApprovesNow(store, userId, organizationId)) && (await store.taskPersonUserId(task.id)) === userId;
}

/**
 * The person whose "Approve all I hold" may approve a request of `task` now,
 * before whether they can grant it (the request kind's own rule decides that,
 * at that moment): the person the task acts for, when its Authorizer field
 * names them, they opted in and the organization allows it. Undefined for a
 * task without the field (it routes as it always did) and for a task acting
 * for someone else: nobody's opt-in is borrowed by naming them. The same rule
 * as KarmaxApi.routeByAuthorizer's `auto`, for requests that route
 * elsewhere (a repository's GitHub admins).
 */
export async function autoApproverOf(store: AuthorizerStore, task: TaskRecord, organizationId: string):
Promise<{ userId: string; field: string[] } | undefined> {
  const field = await taskAuthorizerField(store, task);
  const person = field ? await store.taskPersonUserId(task.id) : undefined;
  if (!field || !person || !(await authorizerNominees(store, task, field)).users.has(person)) return undefined;
  return (await autoApprovalApplies(store, task, person, organizationId)) ? { userId: person, field } : undefined;
}

/** Keep an automatic approval: the person's list, and the audit log (`request.auto-approved`, under them). No notification. */
export async function noteAutoApproval(store: Pick<Store, 'kvSet' | 'appendAudit'>, record: AutoApproval): Promise<void> {
  await recordAutoApproval(store, record);
  await store.appendAudit({ principalId: `user:${record.userId}`, action: 'request.auto-approved',
    scopeKey: `project:${record.projectId}`, detail: { kind: record.kind, requestId: record.requestId, taskId: record.taskId } });
}

/** Keep one automatic approval for the person's list (Profile → Personal) and its Revoke. */
export async function recordAutoApproval(store: Pick<Store, 'kvSet'>, record: AutoApproval): Promise<void> {
  const key = autoApprovalKey(record);
  await store.kvSet(key, JSON.stringify(record));
  await store.kvSet(autoApprovalIndexKey(record.requestId), key);
}

/** A person's automatic approvals in an organization, newest first. */
export async function listAutoApprovals(store: Pick<Store, 'kvEntries'>, userId: string, organizationId: string, limit = 100): Promise<AutoApproval[]> {
  const rows = await store.kvEntries(autoApprovalPrefix(userId, organizationId));
  const out: AutoApproval[] = [];
  for (const { value } of rows) { try { out.push(JSON.parse(value) as AutoApproval); } catch { /* one bad row hides nothing else */ } }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** The automatic approval of a request, if it was one. */
export async function autoApprovalOf(store: Pick<Store, 'kvGet'>, requestId: string): Promise<AutoApproval | undefined> {
  const key = await store.kvGet(autoApprovalIndexKey(requestId));
  const raw = key ? await store.kvGet(key) : undefined;
  if (!raw) return undefined;
  try { return JSON.parse(raw) as AutoApproval; } catch { return undefined; }
}

/** Mark an automatic approval revoked (its grant was taken back). */
export async function markAutoApprovalRevoked(store: Pick<Store, 'kvGet' | 'kvSet'>, record: AutoApproval, by: string): Promise<AutoApproval> {
  const next = { ...record, revoked: { by, at: Date.now() } };
  await store.kvSet(autoApprovalKey(record), JSON.stringify(next));
  return next;
}

/** Turn a person's opt-in on or off (the caller has checked it is them, from their own session). */
export async function setPersonAutoApprove(store: Pick<Store, 'kvSet' | 'kvDelete' | 'appendAudit'>, userId: string, organizationId: string, on: boolean): Promise<void> {
  if (on) await store.kvSet(autoApproveKey(userId, organizationId), 'on');
  else await store.kvDelete(autoApproveKey(userId, organizationId));
  await store.appendAudit({ principalId: `user:${userId}`, action: on ? 'auto-approve.enabled' : 'auto-approve.disabled',
    scopeKey: `organization:${organizationId}`, detail: {} });
}

/** Allow or disallow automatic approvals in an organization (organization:edit, checked by the caller). Off bites at once. */
export async function setOrganizationAutoApprove(store: Pick<Store, 'kvSet' | 'kvDelete' | 'appendAudit'>, organizationId: string,
  allowed: boolean, by: string): Promise<void> {
  if (allowed) await store.kvDelete(autoApproveOrganizationKey(organizationId));
  else await store.kvSet(autoApproveOrganizationKey(organizationId), 'disabled');
  await store.appendAudit({ principalId: by, action: 'auto-approve.organization-setting', scopeKey: `organization:${organizationId}`, detail: { allowed } });
}
