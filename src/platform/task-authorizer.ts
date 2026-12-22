/**
 * A task's Authorizer (wiki features/task-authorizer): which field value
 * applies to a task, whom it names now, the "Approve all I hold" opt-in and the
 * record of what it approved. Who may decide a request is never decided here:
 * routing decides who is told (SPEC §8.2, #1093); KarmaxApi asks the same
 * rules a click does.
 */
import type { TaskRecord } from '../domain/types.js';
import {
  AUTHORIZER_DEFAULT, AUTHORIZER_FIELD, autoApprovalIndexKey, autoApprovalKey, autoApprovalPrefix,
  storedAuthorizer, type AutoApproval,
} from '../domain/task-authorizer.js';
import type { Store } from '../store/db.js';
import type { Action, Verdict } from './autonomy/decide.js';
import { cellAt, ownerDoBacker, PRESETS, presetTable, tableOf } from '../domain/autonomy.js';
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

/**
 * Whether members' own Lending Do ("Approve all I hold") applies in an organization (and its project): the
 * organization's table's Lending row (and the project's) is not Ask (phase 4: the old switch, kv
 * `auto-approve:organization:<org>`, is that row now; wiki features/autonomy § Lending).
 */
export async function organizationAllowsAutoApprove(store: Store, organizationId: string, projectId?: string): Promise<boolean> {
  const { autonomyFor } = await import('./autonomy/index.js');
  const tables = await autonomyFor(store).orgTables(organizationId, projectId);
  return tables.every((table) => tableOf(table).lending !== 'ask');
}

/**
 * The organization's side of a task asking for authority no person lends (phase 4): Lending of the organization's
 * table and the task's project's, and the task's own field. Do: approved at once as the owner who set it (`backer`,
 * still an owner); Authorizer: the judge decides (else people), as before phase 4; Ask: people decide, the judge is
 * skipped. `approving`: the approval happens now (decide(): logged in its person's log, counted by their brake).
 */
export async function orgLendingVerdict(store: Store, task: TaskRecord, organizationId: string, ask: LendingAsk,
  { approving = false }: { approving?: boolean } = {}): Promise<{ verdict: Verdict; backer?: string }> {
  const { autonomyFor } = await import('./autonomy/index.js');
  const autonomy = autonomyFor(store);
  const person = await store.taskPersonUserId(task.id);
  const action: Action = { surface: ask.surface, row: 'lending', kind: 'lend', ...(ask.id ? { resource: { id: ask.id, ...(ask.label ? { label: ask.label } : {}) } } : {}),
    what: ask.what.slice(0, 300), ...(ask.why ? { why: ask.why.slice(0, 500) } : {}), outward: true, org: {} };
  const actor = { taskId: task.id, ...(person ? { personUserId: person } : {}), organizationId, projectId: task.projectId, principal: `task:${task.id}` };
  const verdict = approving ? await autonomy.decide(actor, action) : await autonomy.evaluate(actor, action);
  if (verdict.verdict !== 'allow') return { verdict };
  // Who backs it: each table's Do on Lending is its own owner's (the cell's, or the exception's that decides), and every
  // one of them must still be an owner; it approves as the organization's (else the project's).
  const tables = await autonomy.orgTables(organizationId, task.projectId);
  const backers = tables.filter((table) => cellAt(table, 'lending') === 'do').map((table) => ownerDoBacker(table, 'lending'));
  const owners = await Promise.all(backers.map(async (id) => !!id && (await store.organizationMembership(organizationId, id))?.role === 'owner'));
  const backer = backers[0];
  if (backer && owners.every(Boolean)) return { verdict, backer };
  // Nobody backs the Do any more (its owner left or is no owner now): it is the judge's, as Authorizer is, else people's.
  const judge = await autonomy.judgeOf(task.projectId);
  return { verdict: { verdict: 'ask', row: 'lending', decider: { kind: 'organization', organizationId, projectId: task.projectId, ...(judge ? { avatarId: judge } : {}) },
    card: { what: action.what, note: 'No owner backs this organization’s Do any more' }, shortcuts: [], cause: 'cell' } };
}

/** Whether the organization's table lets the judge decide what a task asks that no person lends (not Ask). */
export async function orgLendingJudgeMay(store: Store, task: TaskRecord, organizationId: string): Promise<boolean> {
  const { verdict } = await orgLendingVerdict(store, task, organizationId, { surface: 'permission', what: 'Lend the organization’s authority' });
  // Do or Authorizer with a judge: the judge may; Ask (the tables' or the task's own field), a Stop or a paused task: people.
  return verdict.verdict === 'allow' || (verdict.verdict === 'ask' && verdict.decider.kind === 'organization' && !!verdict.decider.avatarId);
}

/** Whether a person's "Approve all I hold" is on, as an old client reads it: their Lending row is Do (whether the organization allows it is separate). */
export async function personAutoApproves(store: Store, userId: string): Promise<boolean> {
  const { autonomyFor } = await import('./autonomy/index.js');
  return tableOf(await autonomyFor(store).deps.tables.get({ kind: 'user', id: userId })).lending === 'do';
}

/** What a task asks of the authority its person holds (wiki features/autonomy § Lending), as decide() names it. */
export interface LendingAsk { surface: 'permission' | 'authorization' | 'repository' | 'connection' | 'spend'; what: string; id?: string; label?: string; why?: string }

/**
 * decide() on the Lending row of the person `task` acts for (wiki features/autonomy § Lending): their own task asking
 * for authority they hold — a permission, an authorization, repository access, a new app connection, a spend beyond
 * the budget within their approval budget. Do approves it at once as them ("Approve all I hold" before); Authorizer
 * and Ask me ask. The organization's switch stays an invariant (off: Do asks). Someone else's task never reaches here:
 * nobody lends to it by Do (Decision 3).
 */
export async function lendingVerdict(store: Store, task: TaskRecord, userId: string, organizationId: string, ask: LendingAsk,
  /** The approval happens now (decide(): logged, counted by the burst brake); else only what it would say (evaluate()). */
  { approving = false }: { approving?: boolean } = {}): Promise<Verdict> {
  const { autonomyFor } = await import('./autonomy/index.js');
  const action: Action = { surface: ask.surface, row: 'lending', kind: 'lend', owner: { kind: 'user', userId },
    ...(ask.id ? { resource: { id: ask.id, ...(ask.label ? { label: ask.label } : {}) } } : {}), what: ask.what.slice(0, 300),
    ...(ask.why ? { why: ask.why.slice(0, 500) } : {}), outward: true };
  const autonomy = autonomyFor(store);
  const actor = { taskId: task.id, personUserId: userId, organizationId, projectId: task.projectId, principal: `task:${task.id}` };
  // (The organization's switch first: an approval it holds back is no action of theirs.)
  if (approving && !(await organizationAllowsAutoApprove(store, organizationId, task.projectId))) {
    const peek = await autonomy.evaluate(actor, action);
    if (peek.verdict === 'allow') return { verdict: 'ask', row: 'lending', decider: { kind: 'person', userId }, card: { what: action.what, note: 'Your organization turned automatic approval off' }, shortcuts: [], cause: 'cell' };
    return peek;
  }
  const verdict = approving ? await autonomy.decide(actor, action) : await autonomy.evaluate(actor, action);
  if (verdict.verdict === 'allow' && !(await organizationAllowsAutoApprove(store, organizationId, task.projectId)))
    return { verdict: 'ask', row: 'lending', decider: { kind: 'person', userId }, card: { what: action.what, note: 'Your organization turned automatic approval off' }, shortcuts: [], cause: 'cell' };
  return verdict;
}

/**
 * An approval its decide() allowed (and logged) that then did not go through (GitHub refused, they no longer hold it):
 * said so in their "What agents did as you", beside its row. The request then waits for them as any request does.
 */
export async function lendingNotDone(store: Store, task: TaskRecord, userId: string, organizationId: string, ask: LendingAsk): Promise<void> {
  const { autonomyFor } = await import('./autonomy/index.js');
  autonomyFor(store).deps.actions?.record({ personId: userId, taskId: task.id, organizationId, surface: ask.surface, row: 'lending',
    what: `Not done: ${ask.what}`.slice(0, 300), via: 'table', by: `task:${task.id}` });
}

/**
 * Whether `userId`'s Lending lets `task` have what it asks at once now (Do; their own task only; the organization allows
 * it). Read at every request. `approving`: the approval happens now, if so — the one decide() of it (logged, counted).
 */
export async function autoApprovalApplies(store: Store, task: TaskRecord, userId: string,
  organizationId: string, ask: LendingAsk = { surface: 'permission', what: 'Lend your access' }, opts: { approving?: boolean } = {}): Promise<boolean> {
  if ((await store.taskPersonUserId(task.id)) === userId && (await lendingVerdict(store, task, userId, organizationId, ask, opts)).verdict === 'allow') return true;
  // The organization's Lending Do (an owner's, interactively): approved as that owner.
  const org = await orgLendingVerdict(store, task, organizationId, ask, opts);
  return org.verdict.verdict === 'allow' && org.backer === userId;
}

/** The owner whose organization's Lending Do approves `task`'s ask at once (as them), if any (evaluated: routing). */
export async function orgDoApprover(store: Store, task: TaskRecord, organizationId: string, ask: LendingAsk): Promise<string | undefined> {
  const { verdict, backer } = await orgLendingVerdict(store, task, organizationId, ask);
  return verdict.verdict === 'allow' ? backer : undefined;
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
export async function autoApproverOf(store: AuthorizerStore, task: TaskRecord, organizationId: string, ask?: LendingAsk):
Promise<{ userId: string; field: string[] } | undefined> {
  const field = await taskAuthorizerField(store, task);
  const person = field ? await store.taskPersonUserId(task.id) : undefined;
  if (field && person && (await authorizerNominees(store, task, field)).users.has(person)
    && (await lendingVerdict(store as Store, task, person, organizationId, ask ?? { surface: 'permission', what: 'Lend your access' })).verdict === 'allow') return { userId: person, field };
  // Nobody lends it: the organization's Lending Do approves it as the owner who set it (wherever the field points).
  const owner = await orgDoApprover(store as Store, task, organizationId, ask ?? { surface: 'permission', what: 'Lend the organization’s authority' });
  return owner ? { userId: owner, field: field ?? [] } : undefined;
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
/**
 * "Approve all I hold", as an old client sets it: the person's Lending row now (wiki features/autonomy § Lending; one
 * table for every organization they belong to): on = Do (a customized cell), off = their preset's, never Do. The
 * person's own act (the route lets only them). `personAutoApproves` reads it back from the table.
 */
/** Why an old client may not turn "Approve all I hold" on for one organization: their Lending row is every organization's. */
export async function autoApproveWiderThan(store: Pick<Store, 'listOrganizations'>, userId: string, organizationId: string): Promise<string | undefined> {
  const others = (await store.listOrganizations(userId)).filter((o) => o.id !== organizationId);
  return others.length ? `“Approve all I hold” is your Lending row now, for all ${others.length + 1} of your organizations, not this one alone: set it in Profile → Autonomy.` : undefined;
}

export async function setPersonAutoApprove(store: Store, userId: string, organizationId: string, on: boolean): Promise<void> {
  // On for one organization never lends in the person's others (off only tightens: it may).
  const wider = on ? await autoApproveWiderThan(store, userId, organizationId) : undefined;
  if (wider) throw new Error(wider);
  const { autonomyFor } = await import('./autonomy/index.js');
  await autonomyFor(store).deps.tables.change({ kind: 'user', id: userId }, (settings) => {
    const cells = { ...settings.cells };
    if (on) cells.lending = 'do';
    else if (PRESETS[settings.preset].lending === 'do') cells.lending = 'ask';
    else delete cells.lending;
    return { ...settings, cells };
  }, { by: `user:${userId}`, via: 'api', mayLoosen: true });
  await store.appendAudit({ principalId: `user:${userId}`, action: on ? 'auto-approve.enabled' : 'auto-approve.disabled',
    scopeKey: `organization:${organizationId}`, detail: {} });
}

/**
 * The organization's old switch, as an old client sets it (organization:edit, checked by the caller): its table's Lending
 * row now (phase 4) — off = Ask (members' "Approve all I hold" does not apply, people decide), on = its preset's, never
 * Do (an owner's alone, in the table). On after off is loosening: a person, interactively (`mayLoosen`). The kv is
 * still written as the table says, for a release draining beside this one that reads it.
 */
export async function setOrganizationAutoApprove(store: Store, organizationId: string,
  allowed: boolean, by: string, { mayLoosen = true }: { mayLoosen?: boolean } = {}): Promise<void> {
  const { autonomyFor } = await import('./autonomy/index.js');
  await autonomyFor(store).deps.tables.change({ kind: 'organization', id: organizationId }, (settings) => {
    const cells = { ...settings.cells };
    const preset = presetTable(settings.preset, 'organization').lending;
    if (!allowed) cells.lending = 'ask';
    else if (cells.lending === 'ask' || (cells.lending === undefined && preset === 'ask')) { if (preset === 'ask') cells.lending = 'authorizer'; else delete cells.lending; }
    return { ...settings, cells };
  }, { by, via: 'api', mayLoosen });
  // (The kv follows the row: the tables' change listener writes it, for a release draining beside this one.)
  await store.appendAudit({ principalId: by, action: 'auto-approve.organization-setting', scopeKey: `organization:${organizationId}`, detail: { allowed } });
}
