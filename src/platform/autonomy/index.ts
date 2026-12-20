/**
 * Autonomy wired to a store (wiki features/autonomy): the tables, a person's
 * older browser settings as the fallback until the migration stored their
 * table, a task's field (own value, start record, Task defaults now) and its
 * creating task, their Authorizer, and what is left of a task's budget.
 */
import type { Store } from '../../store/db.js';
import { isTaskAutonomy, TASK_AUTONOMY_FIELD, type TaskAutonomy } from '../../domain/autonomy.js';
import { personalAvatar } from '../personal-owner.js';
import { Autonomy, type MoneyLedger } from './decide.js';
import { AutonomyTables } from './tables.js';
import { legacySettings, OWNER_BALANCED, type LegacyBrowser } from './migration.js';

export interface AutonomyWiring {
  /** A task's Autonomy field from Task defaults now (a task not started yet). */
  defaultFor?(taskId: string): Promise<unknown>;
  budget?(taskId: string, participant?: string): Promise<{ remaining: number; currency: string } | undefined>;
  /** Tests: who a person's Authorizer is (default: the one they chose, live). */
  authorizer?(userId: string, organizationId: string): Promise<string | undefined>;
}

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

export function createAutonomy(store: Store, wiring: AutonomyWiring = {}): Autonomy {
  const tables = new AutonomyTables(store, {
    // Until the migration stores a person's table, their browser settings say what it is (never looser).
    fallback: async (scope) => {
      if (scope.kind !== 'user') return undefined;
      const raw = await store.kvGet(`person-browser:settings:${scope.id}`);
      if (!raw) return OWNER_BALANCED.includes(scope.id) ? legacySettings(scope.id, undefined, { owner: true, at: 0 }).settings : undefined;
      let legacy: LegacyBrowser;
      try { legacy = JSON.parse(raw); } catch { legacy = { otherSites: 'ask', ordinaryActions: 'ask' }; }
      return legacySettings(scope.id, legacy, { owner: OWNER_BALANCED.includes(scope.id), at: 0 }).settings;
    },
  });
  return new Autonomy({
    tables,
    taskField: (taskId) => taskAutonomyField(store, taskId, wiring.defaultFor),
    authorizer: wiring.authorizer ?? (async (userId, organizationId) => (await personalAvatar(store, userId, organizationId))?.id),
    ...(wiring.budget ? { budget: wiring.budget, ledger: moneyLedger(store) } : {}),
  });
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
