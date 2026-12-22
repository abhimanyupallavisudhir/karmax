import type { Store } from '../store/db.js';
import { beforeMemoryWording } from '../domain/memory-tools.js';
import type { TokenAuthority } from './tokens.js';
import type { KarmaxApi } from './api.js';
import type { AuthorizationSelection, TaskRecord } from '../domain/types.js';
import { BRAND } from '../domain/brand.js';
import { ALL_DUTIES, JUDGE_AVATAR, JUDGE_TEMPLATE_ID, judgeAvatarPrompt } from '../domain/judge.js';
import { PLAIN_RESPONDER, agentOnlyRoute, projectJudge, removeJudge } from './judge.js';
import { AGENT_REVIEW } from '../domain/task-store.js';
import { COMMON_SETTINGS_WORKFLOW } from '../domain/shared-settings.js';
import { EVERYONE, avatarSetting } from './avatars.js';
import { CEO_KEY, ceoTitle, DEFAULT_COORDINATOR_WAKE_HOURS } from '../domain/coordinator.js';
import { projectCeo, untouchedCeoDraft } from './ceo.js';
import {
  AUTONOMY_DEFAULT_BUDGET, AUTONOMY_KEY, AUTONOMY_WIKI_PATH, type AutonomyBudget, autonomyAvatarPrompt,
  autonomyJudgeTitle, autonomyWikiPage, organizationCoordinatorPrompt, type AutonomyScope, type ProjectAutonomy,
} from '../domain/autonomous-projects.js';
import { CapabilityError, NotFoundError } from './errors.js';
import { loosening, type AutonomySettings } from '../domain/autonomy.js';
import { LooseningRefused } from './autonomy/tables.js';
import { engineFor } from './authz/index.js';

/** An autonomous project's judge: the store's, callable by Everyone. */
export const AUTONOMOUS_JUDGE_AVATAR = { ...JUDGE_AVATAR, callableBy: [EVERYONE] };

/**
 * Make a project run itself (wiki features/autonomous-projects). Everything goes through
 * the caller's own authority, as if they had filled in the forms: the Authorizer
 * is a task they save as Authorizer (refused, like any task, when they cannot grant
 * its authorization), the Task defaults are theirs to write, the wiki page is
 * written through the wiki API, and the co-ordinator is a draft they then run.
 *
 * - **Authorizer**: the Task store's (src/domain/judge.ts, `JUDGE_TEMPLATE_ID`)
 *   — the same install a person makes from the store. A project's holds
 *   Project maintainer on this project and every vault credential; an
 *   organization's, Super-administrator of the organization. Callable by
 *   Everyone — every task, its own included (the error fixer, GitHub
 *   recovery): nobody else is there to ask — and only to decide the requests
 *   routed to it (src/platform/judge.ts).
 * - **Responder and Reviewer** (Task defaults): plain agents — the project's
 *   default agent, with the asking task's own authority — where the project's
 *   would wait for a person; an all-agent route it already has stays.
 * - **Budget:** $50 where none is set.
 * - **Wiki:** a `default` page saying there is no human — in the project's
 *   wiki, or the organization's for an organization (skipped when the
 *   organization already has one).
 * - **Co-ordinator:** the project's CEO (src/platform/ceo.ts), installed as the
 *   caller's draft with the same authority as the Authorizer when the project
 *   has none (or only the organization's untouched CEO draft, which it
 *   replaces): the console opens it for the goal, and running it starts the
 *   autonomous project.
 *
 * Idempotent: a project already set up returns what it has.
 */
export async function setUpAutonomy(
  deps: { api: KarmaxApi; store: Store; tokens: TokenAuthority },
  token: string,
  projectId: string,
  scope: AutonomyScope = 'project',
  /** The caller is a person, interactively: it may loosen the project's table to Full (an agent may only from none). */
  { mayLoosen = false }: { mayLoosen?: boolean } = {},
): Promise<ProjectAutonomy> {
  const { api, store, tokens } = deps;
  const project = await store.getProject(projectId);
  if (!project) throw new NotFoundError(`no project ${projectId}`);
  const organizationId = project.organizationId ?? 'org_personal';
  const allowed = await engineFor({ store, tokens }).check(token, 'project:settings:write', { projectId, organizationId });
  if (!allowed.ok) throw new CapabilityError(allowed.reason ?? 'denied: project:settings:write');
  // A project that runs itself is its table's Full preset (phase 4). From a stricter table that loosens: a person's
  // own act; from none (“Same as organization”) it only adds the project's limits. Checked before anything is made.
  const verified = await tokens.verify(token);
  const by = verified?.taskId ? `task:${verified.taskId}` : verified?.principal ?? 'unknown';
  const { autonomyFor } = await import('./autonomy/index.js');
  const tables = autonomyFor(store).deps.tables;
  const toFull = (settings: AutonomySettings): AutonomySettings => {
    const { inherit, ...rest } = settings;
    return { ...rest, preset: 'full', cells: {}, exceptions: inherit ? [] : settings.exceptions };
  };
  // A project with no table of its own follows its organization (“Same as organization”).
  const current = await tables.get({ kind: 'project', id: projectId });
  const seen = (await tables.stored({ kind: 'project', id: projectId })) ? current : { ...current, inherit: true as const };
  // In an organization that runs itself, its projects' questions are already its judge's: a project of it may run itself
  // on an agent's say (its CEO makes them so), the rest of the table still judged row by row.
  const { organizationRunsItself } = await import('./elicitation-policy.js');
  const orgRuns = scope === 'project' && await organizationRunsItself(store, projectId);
  const looser = mayLoosen ? undefined : loosening(seen, toFull(current), { organizationRunsItself: orgRuns });
  if (looser) throw new LooseningRefused(looser);
  // Written even when it equals the unstored default: the project then shows Full, not “Same as organization”. The
  // write judges the loosening again, inside its compare-and-set: a tightening that lands meanwhile is never overwritten.
  const full = async () => tables.change({ kind: 'project', id: projectId }, toFull,
    { by, via: 'settings', mayLoosen, organizationRunsItself: orgRuns, force: !(await tables.stored({ kind: 'project', id: projectId })) });
  const existing = await projectAutonomy(store, projectId);
  if (existing) { await full(); return existing; }

  const authorization: AuthorizationSelection = scope === 'organization'
    ? { level: 'superadmin', scope: 'organization' }
    : { level: 'maintainer', scope: 'projects', projectIds: [projectId] };
  const created: string[] = [];
  let installedJudge: string | undefined;
  let budgetWritten: { scopeKey: string; previous: Record<string, unknown> } | undefined;
  let routesBefore: Record<string, unknown> | undefined;
  const defaultBudget = async (...args: Parameters<typeof writeDefaultBudget>) => {
    const written = await writeDefaultBudget(...args);
    if (written) budgetWritten = written.undo;
    return written?.budget;
  };
  try {
    // The judge is the Task store's Authorizer: it approves requests
    // (src/platform/judge.ts). One the project already took from the store is
    // the one: given all of this authority (by the caller, as any grant), its
    // duty on, and the autonomous words while its own are untouched.
    const existing = await projectJudge(store, projectId);
    let avatar: TaskRecord;
    if (existing) {
      avatar = existing.task;
      const untouched = [judgeAvatarPrompt(existing.scope), beforeMemoryWording(judgeAvatarPrompt(existing.scope))].includes(String(avatar.params.prompt ?? ''));
      await api.updateArmedParams(token, avatar.id, { judge: ALL_DUTIES, avatar: { ...avatarSetting(avatar.params), callableBy: [EVERYONE] },
        ...(untouched ? { prompt: autonomyAvatarPrompt(scope) } : {}) }, { keepArmed: false });
      await api.setTaskAuthorization(token, avatar.id, authorization, ['use-credential:*']);
    } else {
      avatar = await api.runStoreTask(token, projectId, JUDGE_TEMPLATE_ID, {
        title: autonomyJudgeTitle(scope), authorization, credentialGrants: ['use-credential:*'],
        params: { prompt: autonomyAvatarPrompt(scope), avatar: AUTONOMOUS_JUDGE_AVATAR, judge: ALL_DUTIES },
      });
      installedJudge = avatar.id;
    }
    const budgeted = await defaultBudget(store, tokens, token, projectId, organizationId, scope);

    // The co-ordinator is the project's CEO, installed here if it has none:
    // one holding the same authority as the Authorizer, with its budget (the
    // default above) as the pool of everything it starts. It stays the
    // caller's draft — they describe the goal, then run it — never one the
    // platform made. A CEO draft nobody touched (the organization's) is
    // replaced by it; one someone has already written to or started is theirs,
    // and stays as it is.
    const ceo = await projectCeo(store, projectId);
    let coordinatorId = ceo?.id, replaced: string | undefined, install = false;
    if (!ceo || await untouchedCeoDraft(store, ceo)) {
      const coordinator = await api.createTask(token, {
        projectId, draft: true, title: ceoTitle(scope === 'organization' || project.coordinator ? 'organization' : 'project'),
        prompt: scope === 'organization' ? organizationCoordinatorPrompt() : '',
        authorization, credentialGrants: ['use-credential:*'],
        params: { coordinator: { wakeHours: DEFAULT_COORDINATOR_WAKE_HOURS } },
      });
      created.push(coordinator.id);
      coordinatorId = coordinator.id;
      replaced = ceo?.id;
      install = true;
    }

    const wikiPage = await writeAutonomyPage(api, token, scope, scope === 'organization' ? organizationId : projectId, organizationId);

    const record: ProjectAutonomy = { scope, avatarTaskId: avatar.id, coordinatorTaskId: coordinatorId!, wikiPage,
      ...(budgeted ? { budget: budgeted } : {}), at: Date.now() };
    await store.kvSet(AUTONOMY_KEY(projectId), JSON.stringify(record));
    // Nobody answers or reviews as a person: plain agents do (the wiki page tells them there is no human).
    routesBefore = await agentRoutes(store, projectId);
    if (install) {
      await store.kvSet(CEO_KEY(projectId), coordinatorId!);
      if (replaced) await store.deleteTask(replaced).catch(() => undefined);
    }
    await full();
    return record;
  } catch (error) {
    if (budgetWritten) await store.setSettings(budgetWritten.scopeKey, 'payments', budgetWritten.previous).catch(() => undefined);
    if (routesBefore) await store.setSettings(projectId, COMMON_SETTINGS_WORKFLOW, routesBefore).catch(() => undefined);
    // Nothing half made is left behind: the Authorizer it installed goes, its
    // routes back as they were, and so do the drafts, so a retry starts clean.
    if (installedJudge) {
      const judgeTask = await store.getTask(installedJudge);
      if (judgeTask) await (await import('./task-authorizer-migration.js')).forgetJudgeAsAuthorizer(store, judgeTask).catch(() => undefined);
      await removeJudge(store, projectId, installedJudge).catch(() => undefined);
      created.push(installedJudge);
    }
    for (const id of created.reverse()) await store.deleteTask(id).catch(() => undefined);
    throw error;
  }
}

/** Make the project's Responder and Review route agents where they would
 * wait for a person: the plain agent Responder, the agent Review. Answers the
 * Task defaults as they were, to put back if the setup fails. */
async function agentRoutes(store: Store, projectId: string): Promise<Record<string, unknown> | undefined> {
  const before = (await store.getSettings(projectId, COMMON_SETTINGS_WORKFLOW)) ?? {};
  const after = { ...before,
    ...(agentOnlyRoute('responder', before.responder) ? {} : { responder: { ...PLAIN_RESPONDER } }),
    ...(agentOnlyRoute('confirm', before.confirm) ? {} : { confirm: structuredClone(AGENT_REVIEW) }) };
  if (after.responder === before.responder && after.confirm === before.confirm) return undefined;
  await store.setSettings(projectId, COMMON_SETTINGS_WORKFLOW, after);
  return before;
}

/**
 * The default budget ($50) where none is set yet: the project's payment
 * defaults (an organization's: the organization's, for every project in it),
 * so the co-ordinator gets it, and with it the pool everything it starts
 * spends from (Store.paymentBudgetFamily). A budget someone already chose
 * stays. An organization's needs payment authority, as its Payments settings do.
 */
async function writeDefaultBudget(store: Store, tokens: TokenAuthority, token: string, projectId: string,
  organizationId: string, scope: AutonomyScope): Promise<{ budget: AutonomyBudget; undo: { scopeKey: string; previous: Record<string, unknown> } } | undefined> {
  const scopeKey = scope === 'organization' ? `organization:${organizationId}` : projectId;
  if (scope === 'organization' && !(await engineFor({ store, tokens }).check(token, 'payment:write', { projectId, organizationId })).ok) return undefined;
  const previous = (await store.getSettings(scopeKey, 'payments')) ?? {};
  if (Object.hasOwn(previous, 'budget') || previous.allowance != null) return undefined;
  const budget: AutonomyBudget = { scope: scope === 'organization' ? 'organization' : 'project', ...AUTONOMY_DEFAULT_BUDGET };
  await store.setSettings(scopeKey, 'payments', { ...previous, budget: budget.amount, currency: budget.currency });
  return { budget, undo: { scopeKey, previous } };
}

/** The `default` page, unless one at its path is already delivered to this
 * project (an autonomous organization's covers all its projects). */
async function writeAutonomyPage(api: KarmaxApi, token: string, scope: AutonomyScope, id: string,
  organizationId: string): Promise<ProjectAutonomy['wikiPage']> {
  const wikiScope = scope === 'organization' ? 'organization' : 'project';
  if (wikiScope === 'project') {
    if (await hasPage(api, token, 'organization', organizationId)) return { scope: 'organization', path: AUTONOMY_WIKI_PATH };
  }
  if (!(await hasPage(api, token, wikiScope, id))) await api.saveWikiPageResolved(token, wikiScope, id,
    { path: AUTONOMY_WIKI_PATH, content: autonomyWikiPage(scope, BRAND), kind: 'skill', create: true });
  return { scope: wikiScope, path: AUTONOMY_WIKI_PATH };
}

async function hasPage(api: KarmaxApi, token: string, scope: 'project' | 'organization', id: string): Promise<boolean> {
  const read = await api.readWikiResolved(token, scope, id, AUTONOMY_WIKI_PATH).catch(() => undefined);
  return !!(read && 'page' in read && read.page);
}

/** What a project was set up with, while its Authorizer and co-ordinator still exist. */
export async function projectAutonomy(store: Store, projectId: string): Promise<ProjectAutonomy | undefined> {
  const raw = await store.kvGet(AUTONOMY_KEY(projectId));
  if (!raw) return undefined;
  try {
    const record = JSON.parse(raw) as ProjectAutonomy;
    if (!(await store.getTask(record.avatarTaskId)) || !(await store.getTask(record.coordinatorTaskId))) return undefined;
    return record;
  } catch { return undefined; }
}
