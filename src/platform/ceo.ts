import type { Store } from '../store/db.js';
import type { TokenAuthority } from './tokens.js';
import type { KarmaxApi } from './api.js';
import type { AuthorizationSelection, FileRef, ImageRef, PrincipalRef, Project, TaskRecord } from '../domain/types.js';
import { AuthorizationRequests } from './authorization-requests.js';
import { AuthorizationGrantError } from './authorization.js';
import { parsePending, pendingMessagesKey } from './pending-messages.js';
import { AUTONOMY_KEY, type ProjectAutonomy } from '../domain/autonomous-projects.js';
import { CEO_KEY, ceoTitle, coordinatorRolePrompt, DEFAULT_COORDINATOR_WAKE_HOURS, LEGACY_CEO_PROJECT_NAME, readRolePromptMarker,
  refreshedRolePrompt, rolePromptHash, ROLE_PROMPT_PARAM, untouchedRolePrompt, COORDINATOR_ROLE_VERSION,
  type CeoScope, type CoordinatorRoleKind } from '../domain/coordinator.js';
import { taskUnstarted } from '../domain/triggers.js';
import { NotFoundError } from './errors.js';

/**
 * Every organization's CEO, in its CEO project, and a project's when someone
 * installs it from the Task store (wiki features/coordinator § CEOs): a
 * permanent co-ordinator named for what it is. The organization's is a draft
 * made with the organization (and at boot, `ensureEveryCeo`); a project's is
 * started the moment it is installed (`startCeo`), never left as a draft.
 *
 * Its authority is fixed, as an autonomous project's (wiki features/autonomous-projects):
 * an organization's CEO is Super-administrator of the organization, a
 * project's Project maintainer of its project, each with every vault
 * credential. The draft asks for it and holds none of it: whoever starts the
 * CEO grants it, and someone who cannot is asked to have it approved by someone
 * who can — as any task asking for more than its starter holds (owner,
 * 2026-11-25).
 */
export interface CeoDeps { api: KarmaxApi; store: Store; tokens: TokenAuthority }

/** Who made a draft the platform made for a project. */
export const CEO_PRINCIPAL = 'system:ceo';

/** What a CEO acts with: the same as an autonomous project's or organization's Authorizer. */
export function ceoAuthorization(scope: CeoScope, projectId: string): AuthorizationSelection {
  return scope === 'organization' ? { level: 'superadmin', scope: 'organization' }
    : { level: 'maintainer', scope: 'projects', projectIds: [projectId] };
}
export const CEO_CREDENTIAL_GRANTS = ['use-credential:*'];
/** An organization's CEO lives in its CEO project; every other project's is the project's own. */
export const ceoScopeOf = (project: { coordinator?: true }): CeoScope => (project.coordinator ? 'organization' : 'project');
/** How long a claim to make a CEO counts as someone making it (a crash leaves one). */
const CLAIM_STALE_MS = 2 * 60_000;
const CLAIM_WAIT_MS = 15_000;

/** The kv mark of a CEO a person retired (KarmaxApi.retireCoordinator): none
 * from that moment, before its run publishes its cancellation; Restore clears it. */
export const retiredCeoKey = (taskId: string): string => `ceo:retired:${taskId}`;

/** A CEO still in office: there, not cancelled, not just retired. */
async function live(store: Pick<Store, 'kvGet'>, task: TaskRecord | undefined): Promise<boolean> {
  return !!task && task.lastView?.status !== 'cancelled' && !(await store.kvGet(retiredCeoKey(task.id)));
}

/** The CEO recorded for a project, read without writing anything (a page's
 * read must never write): the sidebar links the organization's CEO by it. A
 * project whose legacy co-ordinator was never recorded has none here until
 * projectCeo (at boot, ensureEveryCeo) records it. */
export async function recordedCeo(store: Pick<Store, 'kvGet' | 'getTask'>, projectId: string): Promise<TaskRecord | undefined> {
  const recorded = await store.kvGet(CEO_KEY(projectId));
  if (!recorded || recorded.startsWith('creating:')) return undefined;
  const task = await store.getTask(recorded);
  return (await live(store, task)) && task!.projectId === projectId ? task : undefined;
}

/** The project's CEO, if it has one: the recorded one, else (projects made
 * autonomous before CEOs) the co-ordinator its autonomy started, which is then
 * recorded and given the CEO's name. A cancelled (retired) or deleted CEO is none. */
export async function projectCeo(store: Store, projectId: string): Promise<TaskRecord | undefined> {
  const recorded = await store.kvGet(CEO_KEY(projectId));
  if (recorded && !recorded.startsWith('creating:')) {
    const task = await store.getTask(recorded);
    if (await live(store, task) && task!.projectId === projectId) return task;
  }
  const raw = await store.kvGet(AUTONOMY_KEY(projectId));
  let autonomy: ProjectAutonomy | undefined;
  try { autonomy = raw ? JSON.parse(raw) as ProjectAutonomy : undefined; } catch { autonomy = undefined; }
  const legacy = autonomy?.coordinatorTaskId ? await store.getTask(autonomy.coordinatorTaskId) : undefined;
  if (!legacy || !(await live(store, legacy)) || legacy.projectId !== projectId) return undefined;
  if (legacy.title === LEGACY_CEO_PROJECT_NAME) {
    const project = await store.getProject(projectId);
    const title = ceoTitle(project?.coordinator ? 'organization' : 'project');
    await store.setTaskTitle(legacy.id, title);
    legacy.title = title;
  }
  await store.kvSet(CEO_KEY(projectId), legacy.id);
  return legacy;
}

/** Whether the CEO is still the draft the platform made: its prompt is still
 * the role text (or, from before, empty), nobody has started it, asked to have
 * it started or left it a message, so whoever starts it decides with whose authority. */
export async function untouchedCeoDraft(store: Pick<Store, 'kvGet'>, task: TaskRecord): Promise<boolean> {
  const authorization = task.params?._authorization as { principal?: string } | undefined;
  return !!task.params?.draft && !task.params?._awaitingApproval && authorization?.principal === CEO_PRINCIPAL
    && (!String(task.params?.prompt ?? '').trim() || untouchedRolePrompt(task.params))
    && !parsePending(await store.kvGet(pendingMessagesKey(task.id))).length;
}

/** The project's CEO, made now as a draft if it has none: the organization's
 * in its CEO project (made with it, at boot and after a retirement), and the
 * draft `startCeo` starts at once in any other. `createdBy` is whom it is for
 * (default: the organization's owner), who hears when it fails. */
export async function ensureCeo(deps: CeoDeps, projectId: string, options: { createdBy?: PrincipalRef } = {}): Promise<TaskRecord> {
  const { store } = deps;
  const deadline = Date.now() + CLAIM_WAIT_MS;
  for (;;) {
    const existing = await projectCeo(store, projectId);
    if (existing) return existing;
    const key = CEO_KEY(projectId);
    const current = await store.kvGet(key);
    const claim = `creating:${Date.now()}`;
    const claimed = current === undefined ? await store.kvClaim(key, claim)
      // A dead CEO, or a claim a crash left behind, is replaced.
      : (!current.startsWith('creating:') || Date.now() - Number(current.slice(9)) > CLAIM_STALE_MS)
        && await store.kvCompareAndSet(key, current, claim);
    if (claimed) {
      try {
        const task = await createCeoDraft(deps, projectId, options.createdBy);
        await store.kvSet(key, task.id);
        return task;
      } catch (error) {
        await store.kvCompareAndSet(key, claim, undefined);
        throw error;
      }
    }
    // Someone else is making it.
    if (Date.now() > deadline) throw new Error(`the CEO of ${projectId} is still being made; try again`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function createCeoDraft(deps: CeoDeps, projectId: string, createdBy?: PrincipalRef): Promise<TaskRecord> {
  const { api, store, tokens } = deps;
  const project = await store.getProject(projectId);
  if (!project) throw new NotFoundError(`no project ${projectId}`);
  const organizationId = project.organizationId ?? 'org_personal';
  const scope = ceoScopeOf(project);
  const owner = createdBy ?? await organizationOwner(store, organizationId);
  // The platform makes the draft and can grant it nothing: it asks for its
  // authority, granted only by whoever starts it (queueStoredTask).
  // Organization-scoped, as asking for organization-wide authority must be.
  const { token } = await tokens.mintPrincipal(CEO_PRINCIPAL, ['task:create', 'task:read', 'project:read'],
    scope === 'organization' ? undefined : projectId, 10 * 60_000, organizationId);
  try {
    // Its role is its prompt, shown and editable (wiki features/coordinator § Role prompt).
    return await api.createTask(token, { projectId, draft: true, allowAttenuation: true, title: ceoTitle(scope), prompt: coordinatorRolePrompt(scope),
      authorization: ceoAuthorization(scope, projectId), credentialGrants: CEO_CREDENTIAL_GRANTS,
      params: { coordinator: { wakeHours: DEFAULT_COORDINATOR_WAKE_HOURS } } }, undefined, owner ? { createdBy: owner } : {});
  } finally {
    await tokens.revoke(token);
  }
}

async function organizationOwner(store: Store, organizationId: string): Promise<PrincipalRef | undefined> {
  const owner = (await store.listOrganizationMemberships(organizationId)).find((membership) => membership.role === 'owner');
  return owner ? { kind: 'user', userId: owner.userId } : undefined;
}

/** Boot: every organization has its CEO project, and its CEO there. Other
 * projects get a CEO only when someone installs it (`startCeo`). One that fails
 * is logged and tried again at the next boot or when needed. */
export async function ensureEveryCeo(deps: CeoDeps, log: (message: string) => void = console.warn): Promise<void> {
  for (const organization of await deps.store.listOrganizations()) {
    try {
      const { project } = await deps.store.ensureOrganizationCoordinatorProject(organization.id);
      await ensureCeo(deps, project.id);
    } catch (error) {
      log(`  • Could not give ${organization.id} its CEO: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** What `startCeo` answers: the CEO, and the approval it waits for when the
 * person who started it could not grant its authority. */
export type StartedCeo = TaskRecord & { awaitingApproval?: { requestId: string; audience: string[] } };

/** An Ask, kept as the asker's first message to the CEO. */
export interface CeoMessage { text: string; images?: ImageRef[]; files?: FileRef[] }

/**
 * Start the project's CEO for the caller (wiki features/coordinator § CEOs):
 * installing it from the Task store, an Ask to the organization's, autonomy.
 * It is one per project: the project's CEO is recorded at once (`ensureCeo`'s
 * claim), so whoever comes second gets the same one, and one already started
 * is answered as it is. A CEO not started yet starts now with its role as its
 * prompt, granting its fixed authority, which the caller must hold; a caller
 * who does not has it sent for approval to someone who can, and approval
 * starts it. `message` (an Ask) waits as the caller's first message to it.
 */
export async function startCeo(deps: CeoDeps, token: string, projectId: string,
  options: { createdBy?: PrincipalRef; message?: CeoMessage; reason?: string } = {}): Promise<StartedCeo> {
  const { api, store, tokens } = deps;
  const ceo = await ensureCeo(deps, projectId, options.createdBy ? { createdBy: options.createdBy } : {});
  if (!ceo.params?.draft) return ceo;
  const project = (await store.getProject(projectId))!;
  if (!String(ceo.params?.prompt ?? '').trim()) {
    // A draft from before the role was its prompt: it starts with its role.
    const organizationId = project.organizationId ?? 'org_personal';
    const { token: writer } = await tokens.mintPrincipal(CEO_PRINCIPAL, ['task:edit', 'task:read', 'project:read'], projectId, 60_000, organizationId);
    try {
      await api.updateArmedParams(writer, ceo.id, { prompt: coordinatorRolePrompt(await coordinatorRoleKind(store, project)) },
        { keepArmed: false, allowAttenuation: true });
    } finally { await tokens.revoke(writer); }
  }
  try {
    const started = await api.queueTask(token, ceo.id);
    if (options.message) await api.keepMessageFor(token, ceo.id, options.message);
    return (await store.getTask(ceo.id)) ?? started;
  } catch (error) {
    // Someone else started it meanwhile: it is theirs, and this one opens it.
    const now = await store.getTask(ceo.id);
    if (now && !now.params?.draft) return now;
    if (!(error instanceof AuthorizationGrantError)) throw error;
    const asked = await api.requestAuthorization(token, { projectId, target: { kind: 'task', taskId: ceo.id, queueAfterApproval: true },
      authorization: ceoAuthorization(ceoScopeOf(project), projectId), credentialGrants: [...CEO_CREDENTIAL_GRANTS],
      audience: [], reason: options.reason ?? 'Start the CEO' });
    if (options.message) await api.keepMessageFor(token, ceo.id, options.message);
    return { ...((await store.getTask(ceo.id)) ?? ceo), awaitingApproval: { requestId: asked.id, audience: asked.audience } };
  }
}

/** The kv flag that lets boot remove the CEO drafts below, set by whoever
 * decides it (the organization's CEO, 2026-12-16): without it boot only counts. */
export const CEO_DRAFTS_REMOVAL_FLAG = 'migration:project-ceo-drafts:apply';
/** What the last count found, for whoever decides (JSON of `CeoDraftsReport`). */
export const CEO_DRAFTS_REPORT_KEY = 'migration:project-ceo-drafts:report';
/** Set once the removal ran: later boots do nothing. */
export const CEO_DRAFTS_REMOVED_KEY = 'migration:project-ceo-drafts:v1';

/** Why a CEO draft the platform made is kept: someone did something with it. */
export type KeptReason = 'edited' | 'message' | 'awaiting-approval' | 'started';
export interface CeoDraftsReport {
  at: number; applied: boolean;
  /** Per organization: drafts removed (or that would be), and those kept with their reasons. */
  organizations: Record<string, { removed: number; kept: number; keptReasons: Partial<Record<KeptReason, number>> }>;
  removed: Array<{ taskId: string; projectId: string; organizationId: string }>;
  kept: Array<{ taskId: string; projectId: string; organizationId: string; reasons: KeptReason[] }>;
}

/** Why someone made this platform draft theirs, if they did; none: untouched (`untouchedCeoDraft`). */
async function keptReasons(store: Pick<Store, 'kvGet'>, task: TaskRecord): Promise<KeptReason[]> {
  if (await untouchedCeoDraft(store, task)) return [];
  const reasons: KeptReason[] = [];
  if (!task.params?.draft) reasons.push('started');
  if (task.params?._awaitingApproval) reasons.push('awaiting-approval');
  if (parsePending(await store.kvGet(pendingMessagesKey(task.id))).length) reasons.push('message');
  if (String(task.params?.prompt ?? '').trim() && !untouchedRolePrompt(task.params)) reasons.push('edited');
  return reasons.length ? reasons : ['edited'];
}

/**
 * Boot, once (wiki features/coordinator § CEOs): projects no longer come with a
 * CEO draft. Every one the platform made in a project (not an organization's
 * CEO project) that nobody touched is removed, and its project left without a
 * CEO, to install from the Task store; one someone edited, wrote to, asked to
 * have approved or started is kept and stays its project's CEO. Deleting is
 * the organization CEO's decision: until `CEO_DRAFTS_REMOVAL_FLAG` is set, boot
 * only counts (`CEO_DRAFTS_REPORT_KEY`). Idempotent: a draft gone is gone.
 */
export async function removeUntouchedProjectCeoDrafts(store: Store, options: { apply?: boolean; log?: (message: string) => void } = {}): Promise<CeoDraftsReport> {
  const { log = console.warn } = options;
  const apply = options.apply ?? !!(await store.kvGet(CEO_DRAFTS_REMOVAL_FLAG));
  const report: CeoDraftsReport = { at: Date.now(), applied: apply, organizations: {}, removed: [], kept: [] };
  const projects = new Map((await store.listProjects()).map((project) => [project.id, project]));
  for (const candidate of await store.coordinatorTasks()) {
    const project = projects.get(candidate.projectId);
    if (!project || project.coordinator) continue;
    const task = await store.getTask(candidate.id);
    if (!task || task.lastView?.status === 'cancelled') continue;
    // The platform's own: made by it (`createCeoDraft`), or recorded as the project's CEO while still a draft it made.
    if ((task.params?._authorization as { principal?: string } | undefined)?.principal !== CEO_PRINCIPAL) continue;
    const organizationId = project.organizationId ?? 'org_personal';
    const counts = report.organizations[organizationId] ??= { removed: 0, kept: 0, keptReasons: {} };
    const reasons = await keptReasons(store, task);
    if (reasons.length) {
      counts.kept++;
      for (const reason of reasons) counts.keptReasons[reason] = (counts.keptReasons[reason] ?? 0) + 1;
      report.kept.push({ taskId: task.id, projectId: project.id, organizationId, reasons });
      continue;
    }
    counts.removed++;
    report.removed.push({ taskId: task.id, projectId: project.id, organizationId });
    if (!apply) continue;
    try {
      await store.kvCompareAndSet(CEO_KEY(project.id), task.id, undefined);
      await store.deleteTask(task.id);
    } catch (error) {
      log(`  • Could not remove the CEO draft ${task.id} of ${project.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await store.kvSet(CEO_DRAFTS_REPORT_KEY, JSON.stringify(report));
  if (apply) await store.kvSet(CEO_DRAFTS_REMOVED_KEY, String(report.at));
  return report;
}

/** Which role text a co-ordinator in this project starts with: the one its
 * prompt was marked with, else an organization's in the CEO project (an
 * autonomous organization's there, wiki features/autonomous-projects), else a project's. */
export async function coordinatorRoleKind(store: Store, project: Pick<Project, 'id' | 'coordinator'>,
  params?: Record<string, unknown>): Promise<CoordinatorRoleKind> {
  const marked = readRolePromptMarker(params)?.kind;
  if (marked) return marked;
  if (!project.coordinator) return 'project';
  try {
    const raw = await store.kvGet(AUTONOMY_KEY(project.id));
    return raw && (JSON.parse(raw) as ProjectAutonomy).scope === 'organization' ? 'autonomous-organization' : 'organization';
  } catch { return 'organization'; }
}

/** Whether the task is its project's CEO (`ensureCeo`'s record), not a
 * co-ordinator someone made from the task form. */
async function isProjectCeo(store: Store, task: Pick<TaskRecord, 'id' | 'projectId'>): Promise<boolean> {
  return (await store.kvGet(CEO_KEY(task.projectId))) === task.id;
}

/** The kv record of the one-time migration below. */
export const ROLE_PROMPT_MIGRATION_KEY = 'migration:coordinator-role-prompt:v1';

/** Queue words as a person's first message to a task not started yet
 * (`KarmaxApi.keepMessageFromPerson`, the path an Ask takes). */
export type KeepMessage = (taskId: string, message: { text: string; images?: ImageRef[]; files?: FileRef[] },
  userId: string | undefined) => Promise<unknown>;

/** Who wrote into a CEO draft before the role was its prompt: the asker whose
 * Ask waits for approval (the old Ask wrote itself into the prompt, then asked),
 * else whom the CEO is for. Edits record no editor, so that is the fallback. */
async function writerOf(store: Store, task: { id: string; projectId: string; params: Record<string, unknown> }): Promise<string | undefined> {
  const awaiting = task.params?._awaitingApproval;
  if (typeof awaiting === 'string') {
    const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
    const request = (await new AuthorizationRequests(store, organizationId).requests({ taskId: task.id }))
      .find((candidate) => candidate.id === awaiting);
    if (request?.requestedBy.startsWith('user:')) return request.requestedBy.slice(5);
  }
  return store.taskCreatorUserId(task.id);
}

/**
 * Boot (wiki features/coordinator § Role prompt). Once: every co-ordinator from
 * before the role was its prompt gets it, keeping what it was told. A CEO draft
 * someone wrote in (nearly always Asks, which the old Ask wrote there) gets the
 * role as its prompt, untouched, and what was written — with its attachments —
 * becomes its first message, the writer's (`writerOf`), as an Ask is now. Any
 * other co-ordinator draft gets the role above its words, which stay its
 * creator's prompt as the form would do. One already started gets the role as
 * its shown prompt, marked `outsideConversation`: its conversation's first
 * message and its run keep what it started with, and its turns read the role
 * followed by that, as its brief used to say it (`coordinatorTurnPrompt`), so
 * it behaves the same. Every boot: a role prompt nobody edited takes the
 * current role text.
 */
export async function refreshCoordinatorPrompts(store: Store, options: { keepMessage: KeepMessage; log?: (message: string) => void }): Promise<{ migrated: number; refreshed: number }> {
  const { keepMessage, log = console.warn } = options;
  let migrated = 0, refreshed = 0;
  const migrate = !(await store.kvGet(ROLE_PROMPT_MIGRATION_KEY));
  const kinds = new Map<string, CoordinatorRoleKind>();
  const kindOf = async (projectId: string): Promise<CoordinatorRoleKind> => {
    if (!kinds.has(projectId)) {
      const project = await store.getProject(projectId);
      kinds.set(projectId, project ? await coordinatorRoleKind(store, project) : 'project');
    }
    return kinds.get(projectId)!;
  };
  for (const task of await store.coordinatorTasks()) {
    try {
      if (task.status === 'cancelled') continue;
      const marker = readRolePromptMarker(task.params);
      if (migrate && !marker) {
        const kind = await kindOf(task.projectId);
        const role = coordinatorRolePrompt(kind);
        const written = String(task.params.prompt ?? '').trim();
        const stamp = { kind, version: COORDINATOR_ROLE_VERSION, hash: rolePromptHash(role) };
        if (!taskUnstarted(task.params)) await store.patchTaskParams(task.id, { prompt: role, [ROLE_PROMPT_PARAM]: { ...stamp, outsideConversation: true } });
        else if (!written) await store.patchTaskParams(task.id, { prompt: role, [ROLE_PROMPT_PARAM]: stamp });
        else if (await isProjectCeo(store, task)) {
          // Queued first, so a failure leaves the words where they were.
          const images = (task.params.images as ImageRef[] | undefined) ?? [], files = (task.params.files as FileRef[] | undefined) ?? [];
          await keepMessage(task.id, { text: written, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) },
            await writerOf(store, task));
          await store.patchTaskParams(task.id, { prompt: role, [ROLE_PROMPT_PARAM]: stamp,
            ...(images.length ? { images: [] } : {}), ...(files.length ? { files: [] } : {}) });
        } else await store.patchTaskParams(task.id, { prompt: `${role}\n\n${written}` });
        migrated++;
        continue;
      }
      const next = refreshedRolePrompt(task.params);
      if (!next) continue;
      await store.patchTaskParams(task.id, { prompt: next.prompt, [ROLE_PROMPT_PARAM]: next.marker });
      refreshed++;
    } catch (error) {
      log(`  • Could not bring the role prompt of ${task.id} up to date: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (migrate) await store.kvSet(ROLE_PROMPT_MIGRATION_KEY, String(Date.now()));
  return { migrated, refreshed };
}
