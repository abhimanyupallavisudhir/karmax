/**
 * Where an organization's or project's Authorizer ("the judge") approves
 * requests, new tasks there keep going to it rather than to their creator
 * (wiki features/task-authorizer § Migration): its scope's Task defaults get
 * `authorizer: ['avatar:<judge>']` — the project's row for a project's judge,
 * the organization's for the organization's judge (in its CEO project, scope
 * organization). A row that already names an Authorizer of its own is left as
 * it is. Done once at boot for the judges installed before the field, and
 * whenever a judge is installed or becomes active since.
 *
 * Tasks are not touched: those that started before the field have none and
 * route as they always did.
 */
import { COMMON_SETTINGS_WORKFLOW } from '../domain/shared-settings.js';
import { AUTHORIZER_FIELD } from '../domain/task-authorizer.js';
import type { TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { projectJudge } from './judge.js';

export const TASK_AUTHORIZER_MIGRATION_KEY = 'migration:task-authorizer-judges:v1';

export interface TaskAuthorizerMigrationReport {
  at: number;
  /** Each Task defaults row it set: its scope (a project id or `organization:<id>`) and the judge. */
  settings: Array<{ scopeKey: string; judgeId: string }>;
  /** Rows that already named an Authorizer, left as they were. */
  kept: Array<{ scopeKey: string; judgeId: string; authorizer: unknown }>;
  failures: string[];
}

/** The Task defaults row a judge decides for: its organization's when it is the organization's, else its project's. */
export async function judgeDefaultsScope(store: Pick<Store, 'getProject'>, judge: Pick<TaskRecord, 'projectId' | 'params'>): Promise<string> {
  const organizationWide = (judge.params?._authorization as { scope?: string } | undefined)?.scope === 'organization';
  if (!organizationWide) return judge.projectId;
  return `organization:${(await store.getProject(judge.projectId))?.organizationId ?? 'org_personal'}`;
}

/**
 * Make a judge the Authorizer of new tasks in its scope, unless that scope's
 * Task defaults name one already. Returns what it did.
 */
export async function adoptJudgeAsAuthorizer(store: Pick<Store, 'getProject' | 'getSettings' | 'setSettings'>,
  judge: Pick<TaskRecord, 'id' | 'projectId' | 'params'>): Promise<{ scopeKey: string; set: boolean; authorizer?: unknown }> {
  const scopeKey = await judgeDefaultsScope(store, judge);
  const row = (await store.getSettings(scopeKey, COMMON_SETTINGS_WORKFLOW)) ?? {};
  const current = row[AUTHORIZER_FIELD];
  if (Array.isArray(current) && current.length) return { scopeKey, set: false, authorizer: current };
  await store.setSettings(scopeKey, COMMON_SETTINGS_WORKFLOW, { ...row, [AUTHORIZER_FIELD]: [`avatar:${judge.id}`] });
  return { scopeKey, set: true };
}

/** Run it once; later boots return undefined. A failure leaves it unmarked, so the next boot finishes it (it is idempotent). */
export async function migrateJudgesToAuthorizerField(store: Store): Promise<TaskAuthorizerMigrationReport | undefined> {
  if (await store.kvGet(TASK_AUTHORIZER_MIGRATION_KEY)) return undefined;
  const report: TaskAuthorizerMigrationReport = { at: Date.now(), settings: [], kept: [], failures: [] };
  const seen = new Set<string>();
  for (const project of await store.listProjects()) {
    try {
      const judge = await projectJudge(store, project.id);
      if (!judge?.active || !judge.duties.approves || seen.has(judge.task.id)) continue;
      seen.add(judge.task.id);
      const done = await adoptJudgeAsAuthorizer(store, judge.task);
      if (done.set) report.settings.push({ scopeKey: done.scopeKey, judgeId: judge.task.id });
      else report.kept.push({ scopeKey: done.scopeKey, judgeId: judge.task.id, authorizer: done.authorizer });
    } catch (error) {
      report.failures.push(`${project.id}: ${(error as Error).message}`);
    }
  }
  if (!report.failures.length) await store.kvSet(TASK_AUTHORIZER_MIGRATION_KEY, JSON.stringify(report));
  return report;
}

/** A judge deleted: take it out of its scope's Task defaults, where it named
 *  itself (adoptJudgeAsAuthorizer). With nothing left there, the row inherits again. */
export async function forgetJudgeAsAuthorizer(store: Pick<Store, 'getProject' | 'getSettings' | 'setSettings'>,
  judge: Pick<TaskRecord, 'id' | 'projectId' | 'params'>): Promise<void> {
  const scopeKey = await judgeDefaultsScope(store, judge);
  const row = (await store.getSettings(scopeKey, COMMON_SETTINGS_WORKFLOW)) ?? {};
  const current = row[AUTHORIZER_FIELD];
  if (!Array.isArray(current) || !current.includes(`avatar:${judge.id}`)) return;
  const next = current.filter((selector) => selector !== `avatar:${judge.id}`);
  const { [AUTHORIZER_FIELD]: _gone, ...rest } = row;
  await store.setSettings(scopeKey, COMMON_SETTINGS_WORKFLOW, next.length ? { ...rest, [AUTHORIZER_FIELD]: next } : rest);
}
