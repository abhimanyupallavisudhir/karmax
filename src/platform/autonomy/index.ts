/**
 * Autonomy wired to a store (wiki features/autonomy): the tables, a person's
 * older browser settings as the fallback until the migration stored their
 * table, a task's field (own value, start record, Task defaults now) and its
 * creating task, their Authorizer, and what is left of a task's budget.
 */
import type { Store } from '../../store/db.js';
import { isTaskAutonomy, TASK_AUTONOMY_FIELD, type TaskAutonomy } from '../../domain/autonomy.js';
import { personalAvatar } from '../personal-owner.js';
import { Autonomy } from './decide.js';
import { AutonomyTables } from './tables.js';
import { legacySettings, OWNER_BALANCED, type LegacyBrowser } from './migration.js';

export interface AutonomyWiring {
  /** A task's Autonomy field from Task defaults now (a task not started yet). */
  defaultFor?(taskId: string): Promise<unknown>;
  budget?(taskId: string): Promise<{ remaining: number; currency: string } | undefined>;
  /** Tests: who a person's Authorizer is (default: the one they chose, live). */
  authorizer?(userId: string, organizationId: string): Promise<string | undefined>;
}

/** A task's own Autonomy field: its value, else its start record's, else (not started) Task defaults now; `same` when none says. */
export async function taskAutonomyField(store: Pick<Store, 'taskMetadata' | 'taskStart'>, taskId: string, defaultFor?: (taskId: string) => Promise<unknown>):
  Promise<{ value?: TaskAutonomy; creator?: string } | undefined> {
  const task = await store.taskMetadata(taskId);
  if (!task) return undefined;
  const creator = task.createdBy?.kind === 'task-agent' ? task.createdBy.taskId : task.parentTaskId;
  const own = task.params?.[TASK_AUTONOMY_FIELD];
  let value: TaskAutonomy | undefined = isTaskAutonomy(own) ? own : undefined;
  if (!value) {
    const start = await store.taskStart(taskId);
    if (start && isTaskAutonomy(start.values[TASK_AUTONOMY_FIELD])) value = start.values[TASK_AUTONOMY_FIELD] as TaskAutonomy;
    else if (!start && defaultFor) { const now = await defaultFor(taskId).catch(() => undefined); if (isTaskAutonomy(now)) value = now; }
  }
  return { ...(value ? { value } : {}), ...(creator && creator !== taskId ? { creator } : {}) };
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
    ...(wiring.budget ? { budget: wiring.budget } : {}),
  });
}

export { Autonomy, AutonomyTables };
