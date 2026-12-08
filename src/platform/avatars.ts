import type { AgentSpec, AuthorizationSelection, Avatar, AvatarSetting, TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { attenuate, type Capability } from './capabilities.js';
import type { AuthorizationService } from './authorization.js';
import { ValidationError } from './errors.js';
import { NO_DUTIES, type JudgeDuties } from '../domain/judge.js';
import { organizationJudgeReaching, projectJudge } from './judge.js';
import { EVERYONE, judgeAvatarCall } from './authz/rules/avatars.js';

/**
 * An Avatar is a task marked Avatar (`params.avatar`, wiki features/avatars):
 * its future forks — a task's main agent, a Responder, a Reviewer, an agent
 * called in with @ — act with its authorization without anyone granting it
 * again, as long as whoever made the fork may call it. Nothing else about it
 * differs from a task: its instructions are its conversation (or, never run,
 * its prompt), and editing it edits the task.
 */

export function avatarPrincipal(id: string): string {
  return `avatar:${id}`;
}

/** Who may call an Avatar when its setting names nobody. */
export const DEFAULT_AVATAR_CALLERS = ['@project'];

/** Callable by "Everyone": every task, whoever it acts for — a person, their
 * agents, or nobody (tasks tavya starts itself: the error fixer, GitHub
 * recovery, a trigger with no person). Such tasks read untrusted input (CI
 * logs, error reports), so a prompt injection there reaches the authorized agent: off
 * unless chosen, on for an autonomous project's, where nobody else could be
 * asked (wiki features/avatars § Who calls an authorized agent). */
export { EVERYONE };

/** The roles a fork can play, as an authorized agent's setting lists them ("Forked
 * as"): the main agent, a Responder (or an escalation answered), a Reviewer,
 * an agent called in with @. */
export const AVATAR_ROLES = ['do', 'responder', 'confirm', 'agent'] as const;
/** What a fork is called for: one of those roles, or `decide` — a request
 * routed to it (permission, authorization, vault credential, app connection),
 * decided by a task the platform starts (`callAvatar`). An ordinary authorized agent's
 * Reviewer role covers it; the project's judge's `approves` duty governs it. */
export type AvatarRole = typeof AVATAR_ROLES[number] | 'decide';
const isStoredRole = (role: unknown): role is typeof AVATAR_ROLES[number] => (AVATAR_ROLES as readonly unknown[]).includes(role);

/** How each role reads in a sentence ("can't be forked as a Reviewer"). */
export const AVATAR_ROLE_LABELS: Record<AvatarRole, string> = {
  do: 'a task’s agent', responder: 'a Responder', confirm: 'a Reviewer', agent: 'an agent called in with @',
  decide: 'the one who decides requests',
};

/** The Avatar role a workflow role or participant key plays. */
export function avatarRoleOf(role: string): AvatarRole {
  if (role === 'responder') return 'responder';
  if (role === 'decide') return 'decide';
  if (role.startsWith('confirm')) return 'confirm';
  if (role.startsWith('agent')) return 'agent';
  return 'do';
}

/** Whether an Avatar may be forked to play `role`. The project's judge only
 * decides the requests routed to it, while it approves (never a directed
 * agent, a Responder or a Reviewer); any other authorized agent, the roles it lists
 * (none listed: any), its Reviewer deciding the requests routed to it. */
export function avatarAllows(avatar: Pick<Avatar, 'roles' | 'duties'>, role: string): boolean {
  const purpose = avatarRoleOf(role);
  if (avatar.duties) return purpose === 'decide' && avatar.duties.approves;
  const stored = purpose === 'decide' ? 'confirm' : purpose;
  return !avatar.roles?.length || avatar.roles.includes(stored);
}

/** The Avatar setting stored on a task, or undefined for an ordinary task. */
export function avatarSetting(params: Record<string, unknown> | undefined): AvatarSetting | undefined {
  const raw = params?.avatar;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const callableBy = Array.isArray(record.callableBy)
    ? record.callableBy.map(String).map((value) => value.trim()).filter(Boolean) : [];
  const roles = Array.isArray(record.roles)
    ? AVATAR_ROLES.filter((role) => (record.roles as unknown[]).includes(role)) : [];
  // Everyone covers every other caller.
  return { callableBy: callableBy.includes(EVERYONE) ? [EVERYONE] : callableBy.length ? [...new Set(callableBy)] : [...DEFAULT_AVATAR_CALLERS],
    ...(record.forksMayBeAvatars === true ? { forksMayBeAvatars: true } : {}),
    // Every role, or none named, is no restriction.
    ...(roles.length && roles.length < AVATAR_ROLES.length ? { roles } : {}) };
}

const CALLER = /^(@everyone|@project|@all|@owners|@creator|@maintainers|@admins|@superadmins|user:[^\s,]+|@team:[^\s,]+|team:[^\s,]+)$/;

/** A task-form `avatar` value, normalized; `false`/`null` clears it. Throws on
 * an unknown caller selector. */
export function normalizeAvatarSetting(raw: unknown): AvatarSetting | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { callableBy: [...DEFAULT_AVATAR_CALLERS] };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ValidationError('avatar must be { callableBy?, forksMayBeAvatars?, roles? }');
  const record = raw as Record<string, unknown>;
  if (record.callableBy !== undefined && !Array.isArray(record.callableBy))
    throw new ValidationError('avatar.callableBy must be a list of audience selectors');
  for (const selector of (record.callableBy as unknown[] | undefined) ?? []) {
    if (typeof selector !== 'string' || !CALLER.test(selector.trim()))
      throw new ValidationError(`avatar.callableBy: ${JSON.stringify(selector)} is not a person, team or group selector`);
  }
  if (record.roles !== undefined && (!Array.isArray(record.roles) || record.roles.some((role) => !isStoredRole(role))))
    throw new ValidationError(`avatar.roles must list roles among ${AVATAR_ROLES.join(', ')}`);
  return avatarSetting({ avatar: record })!;
}

/** What the project's judge may be forked for: its duties while it decides
 * (none until then: src/platform/judge.ts). A task that says it is a judge
 * but is not the project's (`params.judge`) does nothing. Other authorized agents: none. */
async function judgeDutiesOf(store: Store, task: TaskRecord): Promise<{ duties?: JudgeDuties }> {
  const judge = await projectJudge(store, task.projectId);
  if (judge?.task.id === task.id) return { duties: judge.active ? judge.duties : { ...NO_DUTIES } };
  return task.params.judge !== undefined && task.params.judge !== false ? { duties: { ...NO_DUTIES } } : {};
}

/** The Avatar a task is, read off the task itself. */
export async function avatarOfTask(store: Store, task: TaskRecord): Promise<Avatar | undefined> {
  const setting = avatarSetting(task.params);
  if (!setting) return undefined;
  const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const stored = (task.params._authorization ?? {}) as Partial<Avatar['authorization']> & { credentialPolicies?: Avatar['credentialPolicies'] };
  const agent = task.params['agent:do'] as Partial<AgentSpec> | undefined;
  return {
    id: task.id,
    ...(task.num != null ? { num: task.num } : {}),
    organizationId,
    projectId: task.projectId,
    // Its person: whose authority backs it, who may always call it.
    ownerUserId: (await store.taskPersonUserId(task.id)),
    name: task.title,
    prompt: String(task.params.prompt ?? ''),
    callableBy: setting.callableBy,
    forksMayBeAvatars: !!setting.forksMayBeAvatars,
    roles: setting.roles ?? [],
    ...(await judgeDutiesOf(store, task)),
    authorization: {
      level: stored.level ?? stored.profileId ?? 'developer',
      scope: stored.scope ?? 'projects',
      ...((stored.scope ?? 'projects') === 'projects' ? { projectIds: stored.projectIds?.length ? stored.projectIds : [task.projectId] } : {}),
      profileId: stored.profileId ?? stored.level ?? 'developer',
      capabilities: stored.capabilities ?? [],
      ...(stored.organizationId ? { organizationId: stored.organizationId } : {}),
      ...(stored.principal ? { principal: stored.principal } : {}),
    },
    ...(stored.credentialPolicies ? { credentialPolicies: stored.credentialPolicies } : {}),
    ...(typeof task.params._githubAccountId === 'string' ? { githubAccountId: task.params._githubAccountId } : {}),
    ...(agent?.provider ? { runtime: { provider: agent.provider,
      ...(agent.model ? { model: agent.model } : {}), ...(agent.effort ? { effort: agent.effort } : {}) } } : {}),
  };
}

export async function avatarEnabled(store: Store, avatar: Avatar): Promise<boolean> {
  return (await store.avatarAvailability(avatar.projectId)).effective;
}

/** Resolve an Avatar's authority through its live backing principal: its
 * person's grants, or — for an Avatar that is a fork of another — that one's,
 * while it still lets its forks be Avatars and its person may still call it.
 * Cycles, removal or disablement fail closed. */
export async function avatarAuthorizationCapabilities(
  store: Store,
  authorization: AuthorizationService | undefined,
  avatar: Avatar,
  projectId = avatar.projectId,
  seen = new Set<string>(),
): Promise<Capability[]> {
  if (seen.has(avatar.id) || !(await avatarEnabled(store, avatar))) return [];
  seen.add(avatar.id);
  const principal = avatar.authorization.principal ?? (avatar.ownerUserId ? `user:${avatar.ownerUserId}` : undefined);
  if (!principal) return [];
  let backing: Capability[];
  if (principal.startsWith('avatar:')) {
    const parent = (await store.getAvatar(principal.slice(7)));
    backing = parent?.forksMayBeAvatars && avatar.ownerUserId && (await avatarCallableBy(store, parent, avatar.ownerUserId))
      ? (await avatarAuthorizationCapabilities(store, authorization, parent, projectId, seen)) : [];
  } else {
    backing = authorization
      ? (await authorization.capabilities(principal, projectId, avatar.organizationId))
      : avatar.authorization.capabilities;
  }
  return attenuate(avatar.authorization.capabilities, backing);
}

/**
 * Whether an authorized agent's own authorization reaches `projectId`: its selected
 * projects, its organization, everywhere — or, with no scope, its own project.
 * `avatarAuthorizationCapabilities` reads its capabilities in any project
 * (its backer's there), so whoever asks an authorized agent to decide must ask this
 * too: an approver never grants beyond its own authority, and a request it
 * cannot grant goes to people (task #1307 — tavya's authorized agent, a Project
 * maintainer of tavya alone, was asked to give access to lvpm).
 */
export async function avatarReaches(store: Pick<Store, 'getProject'>, avatar: Pick<Avatar, 'projectId' | 'organizationId' | 'authorization'>,
  projectId: string): Promise<boolean> {
  const { scope, projectIds } = avatar.authorization;
  if (scope === 'global') return true;
  if (scope === 'organization')
    return (await store.getProject(projectId))?.organizationId === (avatar.authorization.organizationId ?? avatar.organizationId);
  if (scope === 'projects' && projectIds?.length) return projectIds.includes(projectId);
  return projectId === avatar.projectId;
}

/** Whether an authorized agent's authorization reaches every project of `selection`,
 * the authorization a request asks for (`avatarReaches`): all its projects,
 * or its scope, organization or global, at least as wide. */
export async function avatarReachesSelection(store: Pick<Store, 'getProject'>, avatar: Pick<Avatar, 'projectId' | 'organizationId' | 'authorization'>,
  selection: Pick<AuthorizationSelection, 'scope' | 'projectIds'>, projectId: string): Promise<boolean> {
  const wide = avatar.authorization.scope;
  if (selection.scope === 'global') return wide === 'global';
  if (selection.scope === 'organization') return (wide === 'organization' || wide === 'global') && (await avatarReaches(store, avatar, projectId));
  for (const id of selection.projectIds?.length ? selection.projectIds : [projectId])
    if (!(await avatarReaches(store, avatar, id))) return false;
  return true;
}

/** Whether a task acting for `userId` (none: tavya made it for nobody) may
 * call the authorized agent — Callable by lists people, and an agent's task is its
 * person's (`Store.taskPersonUserId`); "Everyone" is every task, a person
 * behind it or not. Its own person always may. Groups and teams are resolved
 * live, so a change of membership changes who can call it at once. */
export async function avatarCallableBy(store: Store, avatar: Pick<Avatar, 'id' | 'name' | 'ownerUserId' | 'callableBy'>, userId: string | undefined): Promise<boolean> {
  return (await judgeAvatarCall(store, { avatar }, userId)).allow;
}

/** Why a task acting for `userId` (none: tavya made it for nobody) can't call
 * the authorized agent, in plain words naming whom it checked. */
export async function notCallableReason(store: Store, avatar: Pick<Avatar, 'name'>, userId: string | undefined): Promise<string> {
  const name = JSON.stringify(avatar.name);
  if (!userId) return `Authorized agent ${name} can't be called for this task: no person is behind it, and its Callable by isn't Everyone`;
  const person = (await store.userDisplayName(userId)) ?? userId;
  return `Authorized agent ${name} can't be called for this task: it acts for ${person}, who isn't on its Callable by list`;
}

/** The Avatar `id` names, when it is an Avatar of this project, Avatars are
 * enabled there, and `userId` may call it. */
export async function callableAvatar(store: Store, projectId: string, id: string | undefined,
  userId: string | undefined): Promise<Avatar | undefined> {
  if (!id) return undefined;
  const avatar = (await store.getAvatar(id));
  if (!avatar || avatar.projectId !== projectId) return undefined;
  return (await judgeAvatarCall(store, { avatar, projectId, enabled: await avatarEnabled(store, avatar) }, userId)).allow ? avatar : undefined;
}

/** The Avatar an agent spec forks and may act for: the task it resumes from,
 * when that is an Avatar `userId` (the person the forking task acts for) may call. */
export async function forkedAvatar(store: Store, projectId: string, spec: unknown,
  userId: string | undefined): Promise<Avatar | undefined> {
  const resumeFrom = spec && typeof spec === 'object' && !Array.isArray(spec)
    ? (spec as Partial<AgentSpec>).resumeFrom : undefined;
  return callableAvatar(store, projectId, resumeFrom?.taskId, userId);
}

/** The Avatar a task's role acts for this turn, judged live against the person
 * the task acts for (as it was judged when made): calling it, the Avatar
 * setting and its project's availability may all have changed since. */
export async function avatarForRole(store: Store, task: { taskId: string; projectId: string; agents?: Record<string, Partial<AgentSpec> | undefined> },
  role: string): Promise<Avatar | undefined> {
  const spec = task.agents?.[role];
  if (!spec?.resumeFrom?.taskId) return undefined;
  return forkedAvatar(store, task.projectId, spec, (await store.taskPersonUserId(task.taskId)));
}

/** The role a task's `role` agent plays for an Avatar: its own, except that
 * the main agent of a task calling an Avatar in from a route (an escalation,
 * an approval to decide) plays the role it was called for (`_avatarRole`). */
export async function avatarRoleFor(store: Store, taskId: string, role: string): Promise<AvatarRole> {
  const purpose = avatarRoleOf(role) === 'do' ? (await store.getTask(taskId))?.params?._avatarRole : undefined;
  // Called in as a Reviewer (before `decide`), a task's main agent was deciding a request.
  if (purpose === 'confirm' || purpose === 'decide') return 'decide';
  return isStoredRole(purpose) ? purpose : avatarRoleOf(role);
}

/** The Avatar whose authority backs a task's stored authorization
 * (`principal: avatar:<id>`: it approved the task's authorization, or the
 * task forks it), judged live like `avatarForRole`; undefined when it no
 * longer may (the authority then fails closed). It reaches the task's project
 * as it did when it approved: its own, or — the organization's judge, which
 * decides for every project of it — any project of its organization. Judged
 * by its own project alone, everything the organization's judge approved
 * elsewhere ran with nothing but task:escalate (#1185). */
export async function authorizingAvatar(store: Store, task: { id: string; projectId: string }, principal: string | undefined)
  : Promise<Avatar | undefined> {
  if (!principal?.startsWith('avatar:')) return undefined;
  const id = principal.slice(7);
  const person = await store.taskPersonUserId(task.id);
  if ((await organizationJudgeReaching(store, task.projectId))?.id !== id) return callableAvatar(store, task.projectId, id, person);
  const avatar = await store.getAvatar(id);
  return avatar && (await avatarEnabled(store, avatar)) && (await avatarCallableBy(store, avatar, person)) ? avatar : undefined;
}
