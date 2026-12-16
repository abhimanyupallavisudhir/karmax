/**
 * Who an automation tavya installs by itself is for (wiki
 * features/events-and-automations § Who an automation is for). Its sponsor is
 * chosen as installing it from the Task store would have: the person whose
 * action installed it, else the project's owner, else the organization's —
 * always someone still in the organization. Pure rule: src/domain/automation-sponsor.ts.
 */
import type { Store } from '../store/db.js';
import type { TaskRecord } from '../domain/types.js';
import { SPONSORING_INSTALLERS } from '../domain/automation-sponsor.js';
import { REPAIR_TEMPLATE_ID } from '../domain/task-store.js';

/** The person an automation installed in `projectId` is for: `causedBy` (who
 *  made the project) when still a member, else the project's first owner who is
 *  one, else the organization's first owner. Undefined only for an organization
 *  with no owner. */
export async function automationSponsor(store: Store, projectId: string, causedBy?: string): Promise<string | undefined> {
  const project = await store.getProject(projectId);
  if (!project) return undefined;
  const members = await store.listOrganizationMemberships(project.organizationId ?? 'org_personal');
  const member = (userId: string | undefined) => !!userId && members.some((membership) => membership.userId === userId);
  if (member(causedBy)) return causedBy;
  const projectOwner = (await store.listProjectMemberships(projectId))
    .filter((membership) => membership.role === 'owner')
    .map((membership) => membership.principal.kind === 'user' ? membership.principal.userId : undefined)
    .find(member);
  return projectOwner ?? members.find((membership) => membership.role === 'owner')?.userId;
}

/** The kv record of the one-time back-fill: what it changed. */
export const SPONSOR_BACKFILL_KEY = 'migration:automation-sponsor:v1';
/** The last boot's re-sponsoring of series whose sponsor left: what it changed. */
export const SPONSOR_REFRESH_KEY = 'automation-sponsor:last-refresh';

export interface SponsorChange {
  taskId: string;
  projectId: string;
  /** The sponsor it had (a person who left), none for a back-filled one. */
  from?: string;
  to: string;
  /** Which rule chose them. */
  as: 'project owner' | 'organization owner';
}
export interface SponsorReport {
  at: number;
  /** Series tavya made for nobody that now have a sponsor (the back-fill). */
  backfilled: SponsorChange[];
  /** Every boot: series whose sponsor left the organization, given another. */
  responsored: SponsorChange[];
  /** Series no one could sponsor (an organization without an owner). */
  unsponsored: string[];
  failures: string[];
}

/** A series a sponsoring installer made (it, not a run): sponsored or, from
 *  before sponsors, for nobody. The older ones carry no `createdVia`, only the
 *  installer's authority. */
function installedSeries(task: TaskRecord): string | undefined {
  if (typeof task.params?.runOf === 'string') return undefined;
  const via = task.createdVia?.kind === 'system' ? task.createdVia.principal : undefined;
  const authority = (task.params?._authorization as { principal?: unknown } | undefined)?.principal;
  const installer = via ?? (typeof authority === 'string' ? authority : undefined);
  return installer && SPONSORING_INSTALLERS.has(installer) && (task.createdBy === undefined || task.createdBy?.kind === 'user')
    ? installer : undefined;
}

/**
 * Every boot, idempotent: each automation series tavya installed for nobody gets
 * its sponsor, and one whose sponsor has left the organization gets another, by
 * the same rule. A series whose sponsor is a member is left alone.
 *
 * The first complete pass is the back-fill: it reads every task that names the
 * repair template (a full scan of `tasks`, runs included, so every series made
 * before sponsors is found, armed or not), and its report is kept at
 * SPONSOR_BACKFILL_KEY. Later boots read only the armed tasks (as
 * `ensureRecoveryTask` does): a disarmed series whose sponsor left can wait,
 * since landing never acts as a creator who left and re-arming it is a
 * person's act. A later pass that changed something keeps its report at
 * SPONSOR_REFRESH_KEY. A failure is retried at the next boot. Runs are not
 * touched: a finished run is history.
 */
export async function sponsorAutomations(store: Store): Promise<SponsorReport> {
  const backfill = !(await store.kvGet(SPONSOR_BACKFILL_KEY));
  const report: SponsorReport = { at: Date.now(), backfilled: [], responsored: [], unsponsored: [], failures: [] };
  const members = new Map<string, Set<string>>();
  const membersOf = async (organizationId: string) => {
    if (!members.has(organizationId))
      members.set(organizationId, new Set((await store.listOrganizationMemberships(organizationId)).map((membership) => membership.userId)));
    return members.get(organizationId)!;
  };
  const candidates = backfill ? await store.tasksWhoseParamsMention(REPAIR_TEMPLATE_ID) : await store.listArmedTasks();
  for (const task of candidates) {
    try {
      const installer = installedSeries(task);
      if (!installer) continue;
      const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
      const current = task.createdBy?.kind === 'user' ? task.createdBy.userId : undefined;
      if (current && (await membersOf(organizationId)).has(current)) continue;
      const to = await automationSponsor(store, task.projectId);
      if (!to) { report.unsponsored.push(task.id); continue; }
      const projectOwners = (await store.listProjectMemberships(task.projectId))
        .filter((membership) => membership.role === 'owner' && membership.principal.kind === 'user' && membership.principal.userId === to);
      await store.setTaskSponsor(task.id, to, { kind: 'system', principal: installer });
      (current ? report.responsored : report.backfilled).push({ taskId: task.id, projectId: task.projectId,
        ...(current ? { from: current } : {}), to, as: projectOwners.length ? 'project owner' : 'organization owner' });
    } catch (error) {
      report.failures.push(`${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // The first complete pass is the back-fill, its report kept; a failure is finished at the next boot.
  if (backfill && !report.failures.length) await store.kvSet(SPONSOR_BACKFILL_KEY, JSON.stringify(report));
  else if (report.backfilled.length || report.responsored.length) await store.kvSet(SPONSOR_REFRESH_KEY, JSON.stringify(report));
  return report;
}
