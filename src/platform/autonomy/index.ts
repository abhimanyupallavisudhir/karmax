/**
 * Autonomy wired to a store (wiki features/autonomy): the tables, a person's
 * older browser settings as the fallback until the migration stored their
 * table, a task's field (own value, start record, Task defaults now) and its
 * creating task, their Authorizer, and what is left of a task's budget.
 */
import type { Store } from '../../store/db.js';
import { changeSummary, DEFAULT_PRESET, defaultSettings, isTaskAutonomy, tableOf, TASK_AUTONOMY_FIELD, type TaskAutonomy } from '../../domain/autonomy.js';
import { personalAvatar } from '../personal-owner.js';
import { Autonomy, type MoneyLedger } from './decide.js';
import { AutonomyTables } from './tables.js';
import { AgentActions } from './actions.js';
import { BurstBrake, type BrakeCard, type BrakeReleased, type BrakeCardOpen } from './brake.js';
import { legacySettings, OWNER_BALANCED, type LegacyBrowser } from './migration.js';

export interface AutonomyWiring {
  /** A task's Autonomy field from Task defaults now (a task not started yet). */
  defaultFor?(taskId: string): Promise<unknown>;
  budget?(taskId: string, participant?: string): Promise<{ remaining: number; currency: string } | undefined>;
  /** Tests: the judge deciding a project's requests (default: approvingJudges, the project's own then the organization's). */
  judgeOf?(projectId: string): Promise<string | undefined>;
  /** Tests: who a person's Authorizer is (default: the one they chose, live). */
  authorizer?(userId: string, organizationId: string): Promise<string | undefined>;
  /** The burst brake's one card per spike (the gateway's approval cards); without it a spike still pauses, with no card to answer. */
  brakeCard?: BrakeCard;
  /** A tree the person let go on: its open card answered, its task told (the gateway). */
  brakeReleased?: BrakeReleased;
  /** Whether a paused tree's card is still open (an expired, answered or unknown one is no answer: a fresh card is made). */
  brakeCardOpen?: BrakeCardOpen;
}

/** The task an agent's principal acts in (`task-agent:<task>:<role>`, `task:<task>`), if it is one. */
export const taskOfPrincipal = (by: string) => /^task(?:-agent)?:([^:]+)/.exec(by)?.[1];

/** A task's own Autonomy field: its value, else its start record's, else (not started) Task defaults now; `same` when none says. */
export async function taskAutonomyField(store: Pick<Store, 'taskMetadata' | 'taskStart'>, taskId: string, defaultFor?: (taskId: string) => Promise<unknown>):
  Promise<{ value?: TaskAutonomy; above?: string[] } | undefined> {
  const task = await store.taskMetadata(taskId);
  if (!task) return undefined;
  // The task that created it and the task it is a sub-task of (often the same): each limits it.
  const above = [...new Set([task.createdBy?.kind === 'task-agent' ? task.createdBy.taskId : undefined, task.parentTaskId])]
    .filter((id): id is string => !!id && id !== taskId);
  const own = task.params?.[TASK_AUTONOMY_FIELD];
  let value: TaskAutonomy | undefined = isTaskAutonomy(own) ? own : undefined;
  if (!value) {
    const start = await store.taskStart(taskId);
    if (start && isTaskAutonomy(start.values[TASK_AUTONOMY_FIELD])) value = start.values[TASK_AUTONOMY_FIELD] as TaskAutonomy;
    else if (!start && defaultFor) { const now = await defaultFor(taskId).catch(() => undefined); if (isTaskAutonomy(now)) value = now; }
  }
  return { ...(value ? { value } : {}), ...(above.length ? { above } : {}) };
}

const browserKey = (userId: string) => `person-browser:settings:${userId}`;
function browserRecord(raw: string | undefined): Record<string, unknown> {
  try { const value = raw ? JSON.parse(raw) : {}; return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}

export function createAutonomy(store: Store, wiring: AutonomyWiring = {}): Autonomy {
  const tables = new AutonomyTables(store, {
    // Until the migration stores a person's table, their browser settings say what it is (never looser).
    fallback: async (scope) => {
      // An organization's old switch off (kv auto-approve:organization:<org>) is its Lending Ask until its table is stored (phase 4).
      if (scope.kind === 'organization')
        return (await store.kvGet(`auto-approve:organization:${scope.id}`)) === 'disabled' ? { ...defaultSettings(scope), cells: { lending: 'ask' } } : undefined;
      if (scope.kind !== 'user') return undefined;
      const raw = await store.kvGet(`person-browser:settings:${scope.id}`);
      if (!raw) return OWNER_BALANCED.includes(scope.id) ? legacySettings(scope.id, undefined, { owner: true, at: 0 }).settings : undefined;
      let legacy: LegacyBrowser;
      try { legacy = JSON.parse(raw); } catch { legacy = { otherSites: 'ask', ordinaryActions: 'ask' }; }
      return legacySettings(scope.id, legacy, { owner: OWNER_BALANCED.includes(scope.id), at: 0 }).settings;
    },
    // A Stop the previous release (draining beside this one) still writes to the browser's record.
    legacyStop: {
      read: async (scope) => {
        if (scope.kind !== 'user') return undefined;
        const stop = browserRecord(await store.kvGet(browserKey(scope.id))).stopped as { by?: unknown; at?: unknown } | undefined;
        return stop && typeof stop === 'object' ? { by: typeof stop.by === 'string' && stop.by ? stop.by : `user:${scope.id}`, at: Number(stop.at) || Date.now() } : undefined;
      },
      clear: async (scope) => {
        const key = browserKey(scope.id);
        for (let attempt = 0; attempt < 5; attempt++) {
          const raw = await store.kvGet(key);
          const { stopped, ...rest } = browserRecord(raw);
          if (!stopped || await store.kvCompareAndSet(key, raw, JSON.stringify(rest))) return;
        }
      },
    },
  });
  const actions = new AgentActions(store, { tables });
  const brake = new BurstBrake(store, actions, { ...(wiring.brakeCard ? { card: wiring.brakeCard } : {}), ...(wiring.brakeReleased ? { released: wiring.brakeReleased } : {}),
    ...(wiring.brakeCardOpen ? { cardOpen: wiring.brakeCardOpen } : {}) });
  // The person switched the brake off: whatever it paused goes on (only they can; it is loosening).
  tables.onChange(async (scope, before, after) => {
    if (scope.kind === 'user' && before.burstBrake && !after.burstBrake) await brake.releaseAll(scope.id, `user:${scope.id}`);
  });
  // The organization's old switch follows its Lending row (Ask = off), for a release draining beside this one that reads it.
  tables.onChange(async (scope, before, after) => {
    if (scope.kind !== 'organization' || (tableOf(before).lending === 'ask') === (tableOf(after).lending === 'ask')) return;
    if (tableOf(after).lending === 'ask') await store.kvSet(`auto-approve:organization:${scope.id}`, 'disabled');
    else await store.kvDelete(`auto-approve:organization:${scope.id}`);
  });
  // What an agent changed in the person's settings is something it did as them (a tightening; agents never loosen): logged, with its Undo.
  tables.onChange((scope, before, after) => {
    if (scope.kind !== 'user' || !after.updatedBy || after.updatedBy === `user:${scope.id}` || after.updatedBy === 'migration') return;
    const taskId = taskOfPrincipal(after.updatedBy);
    actions.record({ personId: scope.id, ...(taskId ? { taskId } : {}), surface: 'settings', what: changeSummary(before, after),
      via: 'settings', by: after.updatedBy, undo: { kind: 'settings', version: after.version }, at: after.updatedAt || undefined });
  });
  watchJoins(store, tables);
  return new Autonomy({
    tables, actions, brake,
    taskField: (taskId) => taskAutonomyField(store, taskId, wiring.defaultFor),
    authorizer: wiring.authorizer ?? (async (userId, organizationId) => (await personalAvatar(store, userId, organizationId))?.id),
    judgeOf: wiring.judgeOf ?? (async (projectId) => (await (await import('../judge.js')).approvingJudges(store, projectId))[0]?.id),
    ...(wiring.budget ? { budget: wiring.budget, ledger: moneyLedger(store) } : {}),
  });
}

/**
 * An organization's preset for new members (phase 4): a person who joins it with no table yet starts on it (Balanced,
 * the default, is never written). Someone who already has a table — theirs, for every organization — keeps it.
 */
export async function applyNewMemberPreset(store: Pick<Store, 'kvGet'>, tables: AutonomyTables, organizationId: string, userId: string): Promise<boolean> {
  const preset = (await tables.get({ kind: 'organization', id: organizationId })).newMembers;
  if (!preset || preset === DEFAULT_PRESET) return false;
  const person = { kind: 'user' as const, id: userId };
  // Settings of their own already (a table, or a browser's from before Autonomy, which is their table until migrated).
  if (await tables.stored(person) || await store.kvGet(browserKey(userId)) !== undefined) return false;
  // Only ever stricter than their default (Careful): written as a tightening, and logged in their own “What agents did as you”.
  await tables.change(person, (settings) => ({ ...settings, preset, cells: {} }), { by: `organization:${organizationId}`, via: 'new-member', mayLoosen: false });
  return true;
}
const joinsWatched = new WeakSet<object>();
function watchJoins(store: Store, tables: AutonomyTables) {
  if (joinsWatched.has(store) || typeof store.onOrganizationMemberJoined !== 'function') return;
  joinsWatched.add(store);
  store.onOrganizationMemberJoined((organizationId, userId) => applyNewMemberPreset(store, tables, organizationId, userId));
}

const byStore = new WeakMap<object, Autonomy>();
/** The Autonomy every surface of this store judges with (the gateway's, with its wiring; else one made now). */
export function autonomyFor(store: Store): Autonomy {
  let autonomy = byStore.get(store);
  if (!autonomy) { autonomy = createAutonomy(store); byStore.set(store, autonomy); }
  return autonomy;
}
/** A person chose another Authorizer (or none): every surface sees it at once, not after the cache's seconds. */
export function forgetAuthorizer(store: object, userId: string) { byStore.get(store)?.forgetAuthorizer(userId); }
/** The gateway's Autonomy (budgets, Task defaults) is the store's: one cache, one set of listeners. */
export function useAutonomy(store: Store, autonomy: Autonomy) { byStore.set(store, autonomy); }

/** kv `autonomy:money-used:<task>:<currency>`: what Money's Do allowed a task, compare-and-set so two payments never pass the budget together. */
export function moneyLedger(store: Pick<Store, 'kvGet' | 'kvCompareAndSet'>): MoneyLedger {
  const key = (taskId: string, currency: string) => `autonomy:money-used:${taskId}:${currency.toLowerCase()}`;
  const used = async (taskId: string, currency: string) => Number(await store.kvGet(key(taskId, currency))) || 0;
  return {
    used,
    async reserve(taskId, currency, minor, limit) {
      for (let attempt = 0; attempt < 16; attempt++) {
        const raw = await store.kvGet(key(taskId, currency));
        const now = Number(raw) || 0;
        if (now + minor > limit) return false;
        if (await store.kvCompareAndSet(key(taskId, currency), raw, String(now + minor))) return true;
      }
      return false;
    },
  };
}

/**
 * What one agent of a task has left to spend (BudgetService.participantPolicy: the smaller of the task's and the agent's own),
 * for Money's Do. No budget set is nothing to spend without asking, never unlimited.
 */
export async function budgetLeft(payments: { participantPolicy(projectId: string, taskId: string, participant?: string): Promise<{ budget?: number | null; spent: number; currency: string }> },
  projectId: string, taskId: string, participant?: string): Promise<{ remaining: number; currency: string } | undefined> {
  const policy = await payments.participantPolicy(projectId, taskId, participant);
  if (policy.budget === null || policy.budget === undefined) return undefined;
  return { remaining: Math.max(0, policy.budget - policy.spent), currency: policy.currency };
}

export { Autonomy, AutonomyTables };
