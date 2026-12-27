import type { Store } from '../store/db.js';
import type { TaskRecord } from '../domain/types.js';
import { ALL_DUTIES, JUDGE_KEY, NO_DUTIES, storedJudge, type JudgeDuties, type JudgeScope } from '../domain/judge.js';
import { AUTONOMY_KEY, type ProjectAutonomy } from '../domain/autonomous-projects.js';
import { avatarSetting } from './avatars.js';

/**
 * The project's Authorizer — the judge (src/domain/judge.ts, wiki features/avatars
 * § The judge): which task it is, and whether it decides yet.
 *
 * Kept at `judge:project:<id>`:
 * - `taskId`: the Authorizer.
 * - `active`: someone who may set the project's routes gave it all the
 *   authority it asks for (installing it, or approving its request): until
 *   then it decides nothing, whatever its duties say, so a person who cannot
 *   grant it cannot change who approves the project's requests either.
 * - `routes`: until 2026-12-02 the judge also answered and reviewed, and this
 *   kept each Task default it wrote; the boot migration
 *   (src/platform/judge-migration.ts) reads it once and drops it.
 *
 * An autonomous project from before the store had no record: its Authorizer is the
 * judge, as it always behaved (`legacy`), until someone edits or deletes it.
 */
export interface JudgeRecord {
  taskId: string;
  active: boolean;
  /** From before 2026-12-02 only. */
  routes?: Partial<Record<'responder' | 'confirm', { had: boolean; before?: unknown; set: unknown }>>;
}

export interface ProjectJudge {
  task: TaskRecord;
  duties: JudgeDuties;
  scope: JudgeScope;
  /** It decides: what its duties say happens. */
  active: boolean;
  /** An autonomous project's Authorizer from before the store, never edited since. */
  legacy?: boolean;
}

export function judgeScopeOf(task: Pick<TaskRecord, 'params'>): JudgeScope {
  return (task.params?._authorization as { scope?: string } | undefined)?.scope === 'organization' ? 'organization' : 'project';
}

/** Whether the Authorizer holds all it asked for, or its installer chose to give it less. */
export function judgeAuthorized(task: Pick<TaskRecord, 'params'>): boolean {
  const stored = task.params?._authorization as { profileAttenuated?: boolean; missingCredentialGrants?: string[]; attenuationAccepted?: boolean } | undefined;
  const limited = !!stored?.profileAttenuated || !!stored?.missingCredentialGrants?.length;
  return !!stored && (!limited || stored.attenuationAccepted === true);
}

export async function readJudgeRecord(store: JudgeReader, projectId: string): Promise<JudgeRecord | undefined> {
  const raw = await store.kvGet(JUDGE_KEY(projectId));
  if (!raw) return undefined;
  try { return JSON.parse(raw) as JudgeRecord; } catch { return undefined; }
}

/** What finding a project's judges reads (a Store; the migration report's read-only database too). */
export type JudgeReader = Pick<Store, 'kvGet' | 'getTask' | 'getProject' | 'organizationCoordinatorProject'>;

/** A task that can still be the judge: an Authorizer, not cancelled. */
export function liveJudge(task: TaskRecord | undefined): task is TaskRecord {
  return !!task && !!avatarSetting(task.params) && task.lastView?.status !== 'cancelled';
}

/** An autonomous project's Authorizer made before the store, when its record names one. */
export async function legacyAvatar(store: JudgeReader, projectId: string): Promise<TaskRecord | undefined> {
  const raw = await store.kvGet(AUTONOMY_KEY(projectId));
  if (!raw) return undefined;
  try {
    const task = await store.getTask((JSON.parse(raw) as ProjectAutonomy).avatarTaskId);
    return liveJudge(task) && task.projectId === projectId ? task : undefined;
  } catch { return undefined; }
}

/** The project's judge, if it has one. */
export async function projectJudge(store: JudgeReader, projectId: string): Promise<ProjectJudge | undefined> {
  const record = await readJudgeRecord(store, projectId);
  const task = record ? await store.getTask(record.taskId) : undefined;
  if (record && liveJudge(task)) {
    return { task, duties: storedJudge(task.params.judge) ?? { ...NO_DUTIES }, scope: judgeScopeOf(task), active: record.active };
  }
  const legacy = await legacyAvatar(store, projectId);
  if (!legacy) return undefined;
  return { task: legacy, duties: storedJudge(legacy.params.judge) ?? { ...ALL_DUTIES }, scope: judgeScopeOf(legacy), active: true, legacy: true };
}

/** The organization's judge ("Whole organization": the one in its CEO project,
 * organization scope) as it decides for another of its projects, when it
 * approves requests. */
export async function organizationJudge(store: JudgeReader, projectId: string): Promise<TaskRecord | undefined> {
  const judge = await organizationJudgeOf(store, projectId);
  return judge?.active && judge.duties.approves ? judge.task : undefined;
}

/**
 * The organization's judge whose authority reaches `projectId`, another
 * project of its organization, whatever its duties are now: what backs an
 * authorization it approved there (`authorizingAvatar`). Switching approving
 * off stops it deciding new requests; it does not take back what it decided,
 * as for a project's own judge and for a person (#1185).
 */
export async function organizationJudgeReaching(store: Store, projectId: string): Promise<TaskRecord | undefined> {
  return (await organizationJudgeOf(store, projectId))?.task;
}

async function organizationJudgeOf(store: JudgeReader, projectId: string): Promise<ProjectJudge | undefined> {
  const organizationId = (await store.getProject(projectId))?.organizationId ?? 'org_personal';
  const ceo = await store.organizationCoordinatorProject(organizationId);
  if (!ceo || ceo.id === projectId) return undefined;
  const judge = await projectJudge(store, ceo.id);
  return judge?.scope === 'organization' ? judge : undefined;
}

/** The judges that approve this project's requests, live, nearest first: its
 * own, then the organization's, which decides what the project's own cannot
 * (an organization's vault item, organization-wide authority) and everything
 * in a project without one. */
export async function approvingJudges(store: JudgeReader, projectId: string): Promise<TaskRecord[]> {
  const own = await projectJudge(store, projectId);
  const organization = await organizationJudge(store, projectId);
  return [...(own?.active && own.duties.approves ? [own.task] : []), ...(organization ? [organization] : [])];
}

/** The nearest judge as a request route (`avatar:<id>`), among the Authorizers
 * that may decide this one. */
export async function judgeRoute(store: Store, projectId: string, eligibleAvatarIds: string[]): Promise<string | undefined> {
  const judge = (await approvingJudges(store, projectId)).find((task) => eligibleAvatarIds.includes(task.id));
  return judge ? `avatar:${judge.id}` : undefined;
}

/** Make `judge:project:<id>` name `task` (a new judge, or an autonomous
 * project's Authorizer from before, adopted). */
export async function recordJudge(store: Store, projectId: string, task: TaskRecord, active: boolean): Promise<void> {
  if ((await readJudgeRecord(store, projectId))?.taskId === task.id) return;
  await store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ taskId: task.id, active } satisfies JudgeRecord));
}

export async function activateJudge(store: Store, projectId: string): Promise<void> {
  const record = await readJudgeRecord(store, projectId);
  if (record && !record.active) await store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ ...record, active: true }));
}

/** Take the judge away: the project's requests go to people (or the
 * organization's judge) again. */
export async function removeJudge(store: Store, projectId: string, taskId: string): Promise<void> {
  if ((await readJudgeRecord(store, projectId))?.taskId === taskId) await store.kvDelete(JUDGE_KEY(projectId));
}

/** The plain agent Responder: the project's default agent, its own authority. */
export const PLAIN_RESPONDER = { kind: 'agent' } as const;

/** Whether a Responder (`responder`) or Review route (`confirm`) never waits
 * for a person: an agent Responder, or Review steps that are all agents (none:
 * it confirms itself). One forking a task in `forking` (a judge) does not count. */
export function agentOnlyRoute(key: 'responder' | 'confirm', route: unknown, forking: ReadonlySet<string> = new Set()): boolean {
  if (!route || typeof route !== 'object') return false;
  const forksOne = (spec: unknown) => forking.has(String((spec as { resumeFrom?: { taskId?: unknown } })?.resumeFrom?.taskId ?? ''));
  if (key === 'responder') return (route as { kind?: unknown }).kind === 'agent' && !forksOne(route);
  const layers = (route as { layers?: unknown }).layers;
  return Array.isArray(layers) && layers.every((layer) => (layer as { kind?: unknown })?.kind === 'agent' && !forksOne(layer));
}
