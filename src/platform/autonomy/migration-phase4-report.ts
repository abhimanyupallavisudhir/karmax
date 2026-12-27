/**
 * The phase 4 migration's dry run over a read-only database (src/scripts/autonomy-migration-report.ts --phase 4): what
 * a run would do now, read as the run reads it — every organization's projects as the store lists them (a project with
 * no organization is the personal organization's), the tables already stored, and the judges as approvingJudges finds
 * them (a project's judge record, else an autonomous project's Authorizer from before the store, and the organization's).
 * It writes nothing.
 */
import type { TaskRecord } from '../../domain/types.js';
import { approvingJudges, type JudgeReader } from '../judge.js';
import { AutonomyTables } from './tables.js';
import { migrateAutonomyPhase4, type Phase4Report, type Phase4Store } from './migration-phase4.js';

/** A database's read side (src/store/sql.ts's SqlDatabase, or a Store's rows in a test). */
export interface ReadOnlyRows {
  all(sql: string, params: unknown[]): Promise<Array<Record<string, unknown>>>;
}

const json = (value: unknown) => {
  if (typeof value !== 'string') return value ?? undefined;
  try { return JSON.parse(value); } catch { return undefined; }
};
const refused = async (): Promise<never> => { throw new Error('read-only'); };

export function phase4Reader(rows: ReadOnlyRows) {
  const one = async (sql: string, params: unknown[]) => (await rows.all(sql, params))[0];
  const kvGet = async (key: string) => (await one('SELECT v FROM kv WHERE k = ?', [key]))?.v as string | undefined;
  const store: Phase4Store = {
    kvGet,
    listOrganizations: async () => (await rows.all('SELECT id FROM organizations', [])).map((row) => ({ id: String(row.id) })),
    // As the store lists them (Store.listOrganizationProjects): a project with no organization is the personal one's.
    listOrganizationProjects: async (organizationId) => (await rows.all(`SELECT id FROM projects WHERE COALESCE(organizationId, 'org_personal') = ?`, [organizationId]))
      .map((row) => ({ id: String(row.id) })),
  };
  // The tables already stored, read as the tables read them (never written: every write refuses).
  const tables = new AutonomyTables({ kvGet, kvCompareAndSet: refused, appendAutonomyChange: refused, autonomyChanges: async () => [] });
  const judges: JudgeReader = {
    kvGet,
    getTask: (async (id: string) => {
      const row = await one('SELECT id, projectId, params, lastView FROM tasks WHERE id = ?', [id]);
      return row ? { id: String(row.id), projectId: String(row.projectId), params: json(row.params) ?? {}, lastView: json(row.lastView) } as unknown as TaskRecord : undefined;
    }) as JudgeReader['getTask'],
    getProject: (async (id: string) => {
      const row = await one('SELECT id, organizationId FROM projects WHERE id = ?', [id]);
      return row ? { id: String(row.id), organizationId: row.organizationId ?? undefined } : undefined;
    }) as unknown as JudgeReader['getProject'],
    organizationCoordinatorProject: (async (organizationId: string) => {
      const row = await one('SELECT id, organizationId FROM projects WHERE organizationId = ? AND coordinator = 1', [organizationId]);
      return row ? { id: String(row.id), organizationId: row.organizationId } : undefined;
    }) as unknown as JudgeReader['organizationCoordinatorProject'],
  };
  /** Whether the organization has a live judge: one that approves requests in any of its projects (approvingJudges). */
  const judge = async (organizationId: string) => {
    for (const { id } of await store.listOrganizationProjects(organizationId))
      if ((await approvingJudges(judges, id).catch(() => [])).length) return true;
    return false;
  };
  return { store, tables, judge };
}

/** What the phase 4 migration would do now (a dry run: nothing written). */
export async function phase4DryRun(rows: ReadOnlyRows): Promise<Phase4Report> {
  const { store, tables, judge } = phase4Reader(rows);
  return (await migrateAutonomyPhase4(store, tables, { dryRun: true, judge }))!;
}
