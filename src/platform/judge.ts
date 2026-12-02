import { isDeepStrictEqual } from 'node:util';
import type { Store } from '../store/db.js';
import type { ConfirmLayer, ResponderConfig, TaskRecord } from '../domain/types.js';
import { COMMON_SETTINGS_WORKFLOW } from '../domain/shared-settings.js';
import {
  ALL_DUTIES, JUDGE_KEY, NO_DUTIES, judgeResponderInstructions, judgeReviewerInstructions, normalizeJudge,
  type JudgeDuties, type JudgeScope,
} from '../domain/judge.js';
import { AUTONOMY_KEY, autonomyResponderInstructions, autonomyReviewerInstructions, type ProjectAutonomy } from '../domain/autonomous-projects.js';
import { avatarSetting } from './avatars.js';

/**
 * The project's Avatār — the judge (src/domain/judge.ts, wiki features/avatars
 * § The judge): which task it is, whether it decides yet, and the Task
 * defaults it set, kept so that switching a duty off or deleting it puts each
 * back exactly as it was before (#1088).
 *
 * Kept at `judge:project:<id>`:
 * - `taskId`: the Avatār.
 * - `active`: someone who may set the project's routes gave it all the
 *   authority it asks for (installing it, or approving its request): until
 *   then it decides nothing, whatever its duties say, so a person who cannot
 *   grant it cannot change who answers the project's questions either.
 * - `routes`: each Task default it wrote (`responder`, `confirm`), with what
 *   was there before (`had`/`before`) and what it wrote (`set`).
 *
 * An autonomous project from before the store had no record: its Avatār is the
 * judge with every duty, as it always behaved (`legacy`), until someone edits
 * or deletes it, when the record is made from what it set.
 */
export interface JudgeRecord {
  taskId: string;
  active: boolean;
  routes: Partial<Record<RouteKey, { had: boolean; before?: unknown; set: unknown }>>;
}

export type RouteKey = 'responder' | 'confirm';

export interface ProjectJudge {
  task: TaskRecord;
  duties: JudgeDuties;
  scope: JudgeScope;
  /** It decides: what its duties say happens. */
  active: boolean;
  /** An autonomous project's Avatār from before the store, never edited since. */
  legacy?: boolean;
}

export function judgeScopeOf(task: Pick<TaskRecord, 'params'>): JudgeScope {
  return (task.params?._authorization as { scope?: string } | undefined)?.scope === 'organization' ? 'organization' : 'project';
}

/** Whether the Avatār holds all it asked for, or its installer chose to give it less. */
export function judgeAuthorized(task: Pick<TaskRecord, 'params'>): boolean {
  const stored = task.params?._authorization as { profileAttenuated?: boolean; missingCredentialGrants?: string[]; attenuationAccepted?: boolean } | undefined;
  const limited = !!stored?.profileAttenuated || !!stored?.missingCredentialGrants?.length;
  return !!stored && (!limited || stored.attenuationAccepted === true);
}

async function readRecord(store: Store, projectId: string): Promise<JudgeRecord | undefined> {
  const raw = await store.kvGet(JUDGE_KEY(projectId));
  if (!raw) return undefined;
  try { return JSON.parse(raw) as JudgeRecord; } catch { return undefined; }
}

/** A task that can still be the judge: an Avatār, not cancelled. */
function live(task: TaskRecord | undefined): task is TaskRecord {
  return !!task && !!avatarSetting(task.params) && task.lastView?.status !== 'cancelled';
}

/** An autonomous project's Avatār made before the store, when its record names one. */
async function legacyAvatar(store: Store, projectId: string): Promise<TaskRecord | undefined> {
  const raw = await store.kvGet(AUTONOMY_KEY(projectId));
  if (!raw) return undefined;
  try {
    const task = await store.getTask((JSON.parse(raw) as ProjectAutonomy).avatarTaskId);
    return live(task) && task.projectId === projectId ? task : undefined;
  } catch { return undefined; }
}

/** The project's judge, if it has one. */
export async function projectJudge(store: Store, projectId: string): Promise<ProjectJudge | undefined> {
  const record = await readRecord(store, projectId);
  const task = record ? await store.getTask(record.taskId) : undefined;
  if (record && live(task)) {
    return { task, duties: normalizeJudge(task.params.judge) ?? { ...NO_DUTIES }, scope: judgeScopeOf(task), active: record.active };
  }
  const legacy = await legacyAvatar(store, projectId);
  if (!legacy) return undefined;
  return { task: legacy, duties: normalizeJudge(legacy.params.judge) ?? { ...ALL_DUTIES }, scope: judgeScopeOf(legacy), active: true, legacy: true };
}

/** The organization's judge ("Whole organization": the one in its CEO project,
 * organization scope) as it decides for another of its projects, when it
 * approves requests. */
export async function organizationJudge(store: Store, projectId: string): Promise<TaskRecord | undefined> {
  const organizationId = (await store.getProject(projectId))?.organizationId ?? 'org_personal';
  const ceo = await store.organizationCoordinatorProject(organizationId);
  if (!ceo || ceo.id === projectId) return undefined;
  const judge = await projectJudge(store, ceo.id);
  return judge?.active && judge.duties.approves && judge.scope === 'organization' ? judge.task : undefined;
}

/** The judges that approve this project's requests, live, nearest first: its
 * own, then the organization's, which decides what the project's own cannot
 * (an organization's vault item, organization-wide authority) and everything
 * in a project without one. */
export async function approvingJudges(store: Store, projectId: string): Promise<TaskRecord[]> {
  const own = await projectJudge(store, projectId);
  const organization = await organizationJudge(store, projectId);
  return [...(own?.active && own.duties.approves ? [own.task] : []), ...(organization ? [organization] : [])];
}

/** The nearest judge as a request route (`avatar:<id>`), among the Avatārs
 * that may decide this one. */
export async function judgeRoute(store: Store, projectId: string, eligibleAvatarIds: string[]): Promise<string | undefined> {
  const judge = (await approvingJudges(store, projectId)).find((task) => eligibleAvatarIds.includes(task.id));
  return judge ? `avatar:${judge.id}` : undefined;
}

/** The Task defaults that make the judge answer and review. Autonomous
 * projects tell it there is no human (src/domain/autonomous-projects.ts). */
function routesFor(taskId: string, scope: JudgeScope, autonomous: boolean): Record<RouteKey, unknown> {
  const fork = { resumeFrom: { taskId, role: 'do' } };
  const responder: ResponderConfig = { kind: 'agent', ...fork,
    prompt: autonomous ? autonomyResponderInstructions(scope) : judgeResponderInstructions(scope) };
  const reviewer: ConfirmLayer = { kind: 'agent', ...fork,
    prompt: autonomous ? autonomyReviewerInstructions(scope) : judgeReviewerInstructions(scope) };
  return { responder, confirm: { layers: [reviewer] } };
}

/**
 * Make `judge:project:<id>` name `task` (a new judge, or an autonomous
 * project's Avatār from before, adopted with the routes that fork it).
 */
export async function recordJudge(store: Store, projectId: string, task: TaskRecord, active: boolean): Promise<void> {
  const existing = await readRecord(store, projectId);
  if (existing?.taskId === task.id) return;
  const routes: JudgeRecord['routes'] = {};
  const legacy = await legacyAvatar(store, projectId);
  if (legacy?.id === task.id) {
    // What autonomy set, it set over nothing it kept: switched off, the
    // project's own default (none) comes back.
    const common = (await store.getSettings(projectId, COMMON_SETTINGS_WORKFLOW)) ?? {};
    for (const key of ['responder', 'confirm'] as RouteKey[]) if (forks(common[key], task.id)) routes[key] = { had: false, set: common[key] };
  }
  await store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ taskId: task.id, active, routes } satisfies JudgeRecord));
}

export async function activateJudge(store: Store, projectId: string): Promise<void> {
  const record = await readRecord(store, projectId);
  if (record && !record.active) await store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ ...record, active: true }));
}

function forks(route: unknown, taskId: string): boolean {
  const layers = (route as { layers?: unknown[] } | undefined)?.layers;
  const specs = Array.isArray(layers) ? layers : [route];
  return specs.some((spec) => (spec as { resumeFrom?: { taskId?: string } } | undefined)?.resumeFrom?.taskId === taskId);
}

/**
 * Bring the project's Task defaults in line with its judge: a duty on sets its
 * route (remembering what was there), a duty off — or the judge gone — puts it
 * back exactly as it was, unless someone has changed it since (their choice
 * stands). A route still as the judge set it follows its current text (an
 * autonomous project's says there is no human). Idempotent.
 */
export async function syncJudgeRoutes(store: Store, projectId: string, { reclaim = [] }: { reclaim?: RouteKey[] } = {}): Promise<void> {
  const record = await readRecord(store, projectId);
  if (!record) return;
  const task = await store.getTask(record.taskId);
  const present = live(task);
  const duties = present && record.active ? normalizeJudge(task.params.judge) ?? NO_DUTIES : NO_DUTIES;
  const want = present ? routesFor(task.id, judgeScopeOf(task), !!(await store.kvGet(AUTONOMY_KEY(projectId)))) : undefined;
  const common = { ...(await store.getSettings(projectId, COMMON_SETTINGS_WORKFLOW)) };
  const routes = { ...record.routes };
  let changed = false;
  for (const [key, on] of [['responder', duties.answers], ['confirm', duties.reviews]] as Array<[RouteKey, boolean]>) {
    // Asked for again (Task defaults' Avatār choice) after someone changed the
    // route it set: their route is now the one switching it off puts back.
    const applied = reclaim.includes(key) && on && routes[key] && !isDeepStrictEqual(common[key], routes[key]!.set) ? undefined : routes[key];
    if (on && want) {
      if (!applied) {
        routes[key] = { had: Object.hasOwn(common, key), ...(Object.hasOwn(common, key) ? { before: common[key] } : {}), set: want[key] };
        common[key] = want[key];
        changed = true;
      } else if (isDeepStrictEqual(common[key], applied.set) && !isDeepStrictEqual(applied.set, want[key])) {
        routes[key] = { ...applied, set: want[key] };
        common[key] = want[key];
        changed = true;
      }
    } else if (applied) {
      if (isDeepStrictEqual(common[key], applied.set)) {
        if (applied.had) common[key] = applied.before;
        else delete common[key];
        changed = true;
      }
      delete routes[key];
    }
  }
  if (changed) await store.setSettings(projectId, COMMON_SETTINGS_WORKFLOW, common);
  if (present) await store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ ...record, routes } satisfies JudgeRecord));
  else await store.kvDelete(JUDGE_KEY(projectId));
}

/** What switching each duty off would put back in the project's Task
 * defaults, for the routes the judge set: the project's own route before
 * (`null`: it had none, so the inherited one applies again). A route someone
 * changed since is theirs, and stays (not listed). */
export async function judgeRestores(store: Store, projectId: string): Promise<Partial<Record<RouteKey, unknown>>> {
  const record = await readRecord(store, projectId);
  if (!record) return {};
  const common = (await store.getSettings(projectId, COMMON_SETTINGS_WORKFLOW)) ?? {};
  return Object.fromEntries((Object.entries(record.routes) as Array<[RouteKey, NonNullable<JudgeRecord['routes'][RouteKey]>]>)
    .filter(([key, applied]) => isDeepStrictEqual(common[key], applied.set))
    .map(([key, applied]) => [key, applied.had ? applied.before ?? null : null]));
}

/** Whether a Task default is the route the judge `taskId` set: an agent forking it. */
export function routeForksJudge(route: unknown, taskId: string): boolean {
  return forks(route, taskId);
}

/** Take the judge away: its routes go back as they were, and the record goes. */
export async function removeJudge(store: Store, projectId: string, taskId: string): Promise<void> {
  const record = await readRecord(store, projectId);
  if (record?.taskId !== taskId) {
    const legacy = await legacyAvatar(store, projectId);
    if (legacy?.id !== taskId) return;
    await recordJudge(store, projectId, legacy, true);
  }
  const current = (await readRecord(store, projectId))!;
  await store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ ...current, active: false } satisfies JudgeRecord));
  await syncJudgeRoutes(store, projectId);
  await store.kvDelete(JUDGE_KEY(projectId));
}
