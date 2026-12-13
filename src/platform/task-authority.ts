import type { AgentSpec, AuthorizationSelection, TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { VaultItems } from '../autonomy/vault-items.js';
import { allows, attenuate, CHILD_TASK_CEILING, withoutCapabilities, type Capability } from './capabilities.js';
import { PermissionRequests } from './permission-requests.js';
import { authorizingAvatar, avatarAllows, avatarAuthorizationCapabilities, avatarForRole, avatarOfTask, avatarRoleFor } from './avatars.js';
import type { AuthorizationService } from './authorization.js';
import type { TokenAuthority } from './tokens.js';
import { DELEGATED_PROFILE, delegatedFromParent, delegatingAncestors } from './delegation.js';
import type { VaultTaskPolicyOverrides } from '../autonomy/vault-items.js';
import { MAIN_AGENT } from '../domain/participants.js';
import { operatorOutside, ownerAuthority, PROJECT_OWNER_CAPABILITY } from './owner-authority.js';
import type { Approval, ApprovalPlace } from './approvals.js';
import { principalTaskId } from './decision-maker.js';
import { participantAuthorization } from './agent-authority.js';

/** What a task may do and where (SPEC §8.2): its capabilities and the scope
 * its tokens are minted for. No scope ⇒ the task's own project. */
export interface TaskAuthority {
  capabilities: Capability[];
  scope?: 'projects' | 'organization' | 'global';
  projectIds?: string[];
  organizationId?: string;
}

type StoredAuthorization = Partial<TaskAuthority> & { principal?: string; level?: string; heldBack?: Capability[];
  /** A sub-task's projects approved beyond its parent's scope (`request_permission`). */
  addedProjectIds?: string[];
  /** Projects approved for it by someone not acting for its person — an Authorizer, another person — which it
   * reaches beyond its own selection, still acting for its person (KarmaxApi.approveProjectsForPerson, task #1307). */
  approvedProjectIds?: string[] };

const scopeOf = (from: Partial<TaskAuthority> | undefined) => ({
  ...(from?.scope ? { scope: from.scope } : {}),
  ...(from?.projectIds ? { projectIds: from.projectIds } : {}),
  ...(from?.organizationId ? { organizationId: from.organizationId } : {}),
});

/**
 * A person's stored grant as it holds now: no more than they could grant the
 * same selection today. Delegations no longer expire (domain/delegation-expiry.ts),
 * so this is what bounds them: removing someone from a project or organization,
 * or lowering their role, narrows every task they authorized at its next turn,
 * a grant saved without a level too. Anything else (an Authorizer's) is unchanged.
 *
 * Vault credentials (`use-credential:…`) are layered on top of a level when a
 * task is granted (KarmaxApi.applyCredentialGrants), never part of its package,
 * so they are bounded by whether the person could still grant them
 * (`credentialGrantsNow`), not by the level: bounded by the level, every
 * credential granted to a Developer or Maintainer task was dropped before its
 * token was minted (#1179, #1194).
 */
export async function personGrantNow(authorization: AuthorizationService | undefined,
  stored: { capabilities?: Capability[]; principal?: string; level?: string; scope?: AuthorizationSelection['scope']; projectIds?: string[] } | undefined,
  projectId: string, capabilities: Capability[] = stored?.capabilities ?? [], store?: Store): Promise<Capability[]> {
  if (!authorization || !stored?.principal?.startsWith('user:')) return capabilities;
  const principal = stored.principal;
  const held = () => authorization.capabilities(principal, projectId).catch(() => [] as Capability[]);
  const credentials = capabilities.filter(isCredentialGrant);
  const rest = capabilities.filter((capability) => !isCredentialGrant(capability));
  const keptCredentials = credentials.length ? await credentialGrantsNow(credentials, await held(), projectId, store) : [];
  // A grant saved without a level (an older shape): what they hold in the project now.
  if (!stored.level || !stored.scope) return [...attenuate(rest, await held()), ...keptCredentials];
  const selection: AuthorizationSelection = { level: stored.level, scope: stored.scope,
    ...(stored.projectIds?.length ? { projectIds: stored.projectIds } : {}) };
  // A selection today's rules refuse (an older shape): what they hold in the project.
  const now = await authorization.taskGrant(principal, projectId, selection).then((grant) => grant.capabilities, held);
  return [...new Set([...attenuate(rest, now), ...keptCredentials])];
}

const isCredentialGrant = (capability: Capability) => capability.startsWith('use-credential:');

/**
 * The vault credentials of `grants` their person could grant today, as a task
 * is granted them (KarmaxApi.applyCredentialGrants): with a grant of their own
 * that covers it or the organization's credential administration
 * (`credential:write`) — or, for an item the task's project owns, as whoever
 * manages it (owner-authority.ts: its maintainers; the item a task of the
 * project stored, which that task passed on — task #716).
 */
export async function credentialGrantsNow(grants: Capability[], held: Capability[], projectId: string, store?: Store): Promise<Capability[]> {
  const organizationId = store ? (await store.getProject(projectId))?.organizationId ?? 'org_personal' : undefined;
  const vault = store ? new VaultItems(store, undefined, undefined, organizationId) : undefined;
  const kept: Capability[] = [];
  for (const grant of grants) {
    if (allows(held, grant) || allows(held, 'credential:write')) { kept.push(grant); continue; }
    const itemId = grant.startsWith('use-credential:item:') ? grant.slice('use-credential:item:'.length) : undefined;
    const item = itemId && vault ? await vault.get(itemId).catch(() => undefined) : undefined;
    if (item?.ownerProjectId === projectId && (allows(held, PROJECT_OWNER_CAPABILITY) || item.provenance.taskId)) kept.push(grant);
  }
  return kept;
}

/**
 * Whether whoever approved `approval` for a task could still give it now (approvals.ts; wiki
 * features/permission-engine § Approvals): what deciding its request takes, judged now. A permission: holding it where
 * the task acts (what approving took, `decisionHolds`). A vault credential: a person's own item while its owner, or the
 * Authorizer they chose, could still decide it (the vault's owner rule, `VaultItems.ownerDecided`, whatever either
 * holds); any other item while its approver could decide it in the project that owns it, else the organization
 * (credential:reveal, or a maintainer of the item's own project: rules/requests.ts). The approver is a person (their
 * authority now; a closed account holds nothing), an Authorizer (its authority now: disabled, nothing) or a task's
 * agent (a sub-task's parent that approved: that task's authority now).
 */
export async function approverHoldsNow(store: Store, authorization: AuthorizationService, approval: Approval & { by: string },
  place: ApprovalPlace): Promise<boolean> {
  const projectId = place.projectId ?? await store.taskProjectIdAsync(place.taskId);
  if (!projectId) return false;
  const by = approval.by;
  let where = projectId;
  let ownerProjectId: string | undefined;
  let organizationId = place.organizationId;
  if (approval.kind === 'credential') {
    organizationId ??= (await store.getProject(projectId))?.organizationId ?? 'org_personal';
    const vault = new VaultItems(store, undefined, undefined, organizationId);
    const itemId = approval.capability.startsWith('use-credential:item:') ? approval.capability.slice('use-credential:item:'.length) : undefined;
    // A person's own item is theirs to decide whether or not the organization still finds it (they may have left).
    const owner = itemId ? await vault.personalOwner(itemId) : undefined;
    if (owner) return vault.ownerDecided(by, owner);
    const item = itemId ? await vault.decisionItem(itemId).catch(() => undefined) : undefined;
    ownerProjectId = item?.ownerProjectId;
    where = ownerProjectId ?? projectId;
    // The installation's operator outside this organization decides none of its credentials (OB-1, rules/requests.ts).
    if (await operatorOutside(store, by.startsWith('user:') ? by : undefined, organizationId)) return false;
  }
  const seen = new Set([...place.seen ?? [], place.taskId]);
  let held: Capability[];
  if (by.startsWith('user:')) {
    if (await store.kvGet(`account-closed:${by.slice('user:'.length)}`)) return false;
    held = await authorization.capabilities(by, where, organizationId);
  } else if (by.startsWith('avatar:')) {
    const id = by.slice('avatar:'.length);
    const task = seen.has(id) ? undefined : await store.getTask(id);
    const avatar = task ? await avatarOfTask(store, task) : undefined;
    held = avatar ? await avatarAuthorizationCapabilities(store, authorization, avatar, where) : [];
  } else {
    const taskId = principalTaskId(by);
    const task = taskId && !seen.has(taskId) ? await store.getTask(taskId) : undefined;
    held = task ? (await taskAuthorityNow(store, authorization, task, { seen })).capabilities : [];
  }
  if (approval.kind === 'permission') return allows(held, approval.capability);
  return ownerAuthority(held, 'reveal', ownerProjectId, where);
}

/**
 * What only an approval gives a turn (`effective`, beyond its own `principalGrant`), with who approved each: its
 * token checks each of them against its approver at every use (TokenAuthority.check, `approvedBy`), so an approval
 * ends mid-turn when its approver's authority does. tavya's own approvals, and ones recorded without an approver,
 * stand. `credentials: false` for a turn that does not use the task's vault approvals (an Authorizer's fork).
 * Shared by the turn (`turnAuthority`) and its tests.
 */
export async function turnApprovals(store: Store, organizationId: string, taskId: string, role: string,
  effective: Capability[], principalGrant: Capability[], options: { credentials?: boolean } = {}): Promise<Array<Approval & { by: string }>> {
  const approvals: Approval[] = [
    ...await new PermissionRequests(store, organizationId).approvals(taskId, role),
    ...options.credentials === false ? [] : (await new VaultItems(store, undefined, undefined, organizationId).extensions(taskId))
      .map((extension) => ({ capability: extension.cap, by: extension.grantedBy, kind: 'credential' as const })),
  ];
  return approvals.filter((approval): approval is Approval & { by: string } => !!approval.by && !approval.by.startsWith('system:')
    && allows(effective, approval.capability) && !allows(principalGrant, approval.capability));
}

/**
 * What a turn acting for `person` keeps for the turn whatever they hold later (a token's `personBound.beyond`):
 * what others gave it (`given`: approved permissions and credentials) and what of `effective` the person did not
 * hold even when it was minted. Everything else came from them and is held only while they still hold it, a vault
 * credential while they could still grant it (TokenAuthority.check asks at every use). Shared by the turn
 * (`turnAuthority`) and its tests.
 */
export async function beyondPerson(authorization: AuthorizationService, store: Store, person: string,
  where: { projectId: string; organizationId?: string }, effective: Capability[], given: Capability[]): Promise<Capability[]> {
  const personNow = await authorization.capabilities(`user:${person}`, where.projectId, where.organizationId).catch(() => [] as Capability[]);
  const theirs = new Set(await credentialGrantsNow(effective.filter(isCredentialGrant), personNow, where.projectId, store));
  return [...new Set([...given, 'task:escalate',
    ...effective.filter((capability) => !allows(personNow, capability) && !theirs.has(capability))])];
}

/**
 * A task's authority before what was approved for it: its stored grant or,
 * for a sub-task, its parent's authority now (delegation.ts) — everything but
 * merging anywhere other than the parent's branch, which only its own grant
 * names. A sub-task whose parent is gone keeps the grant it started with.
 * `grant`: what a task that stores no grant (a legacy one) was started with.
 */
export async function baseTaskAuthority(store: Store, authorization: AuthorizationService | undefined,
  task: TaskRecord, options: { seen?: Set<string>; grant?: Capability[] } = {}): Promise<TaskAuthority> {
  const seen = options.seen ?? new Set<string>();
  const stored = task.params?._authorization as StoredAuthorization | undefined;
  const own = { capabilities: (await personGrantNow(authorization, stored, task.projectId, stored?.capabilities ?? options.grant ?? [], store)),
    ...scopeOf(stored) };
  if (!delegatedFromParent(task)) return withProjects(own, stored?.approvedProjectIds, task.projectId);
  const added = (scope: TaskAuthority) => withProjects(scope, stored?.addedProjectIds, task.projectId);
  if (seen.has(task.parentTaskId)) return added(own);
  const parentTask = await store.getTask(task.parentTaskId);
  if (!parentTask) return added(own);
  const parent = await taskAuthorityNow(store, authorization, parentTask, { seen: new Set([...seen, task.id]) });
  const mergeBack = own.capabilities.filter((cap) => cap.startsWith('merge-into:') && allows(parent.capabilities, cap));
  // What a sub-task without a computer holds back, its parent's authority does not bring back.
  return added({ capabilities: withoutCapabilities([...new Set([...attenuate(CHILD_TASK_CEILING, parent.capabilities), ...mergeBack])],
    stored?.heldBack ?? []), ...scopeOf(parent) });
}

/** A scope widened by more projects. An organization or global scope already
 * holds them; no scope means the task's own project. */
function withProjects(authority: TaskAuthority, projectIds: string[] | undefined, ownProjectId: string): TaskAuthority {
  if (!projectIds?.length || authority.scope === 'organization' || authority.scope === 'global') return authority;
  const base = authority.scope === 'projects' && authority.projectIds?.length ? authority.projectIds : [ownProjectId];
  return { ...authority, scope: 'projects', projectIds: [...new Set([...base, ...projectIds])] };
}

/**
 * The grants a task's own record carries, in the shape a new task is created
 * with: the stored selection (level/scope/projects — the elevated one if a
 * human approved a mid-task authorization request), its per-task vault
 * credential caps and the policies chosen for them. A legacy record that only
 * carries a `profileId` still maps to a level. A sub-task's record names no
 * level (`inherited-child` is a placeholder), so it has none here:
 * `taskGrants` gives the one it acts with.
 */
export function previousTaskGrants(task: TaskRecord): {
  authorization?: AuthorizationSelection;
  credentialGrants: string[];
  credentialPolicies: VaultTaskPolicyOverrides;
} {
  const stored = task.params?._authorization as {
    level?: string; profileId?: string; scope?: AuthorizationSelection['scope']; projectIds?: string[];
    capabilities?: string[]; credentialPolicies?: VaultTaskPolicyOverrides;
  } | undefined;
  const level = stored?.level ?? stored?.profileId;
  return {
    ...(level && level !== DELEGATED_PROFILE ? { authorization: {
      level,
      scope: stored?.scope ?? 'projects',
      ...(stored?.scope === 'organization' || stored?.scope === 'global' ? {}
        : { projectIds: stored?.projectIds?.length ? stored.projectIds : [task.projectId] }),
    } } : {}),
    credentialGrants: (stored?.capabilities ?? []).filter((capability) => capability.startsWith('use-credential:')),
    credentialPolicies: stored?.credentialPolicies ?? {},
  };
}

/**
 * The selection (level, scope, projects) a task acts with: its own, or for a
 * sub-task the level of the task it is delegated from, across the scope it
 * holds now (its parent's, with the projects approved for it since). None for
 * a sub-task whose delegating tasks are gone.
 */
export async function taskSelection(store: Store, authorization: AuthorizationService | undefined,
  task: TaskRecord): Promise<AuthorizationSelection | undefined> {
  if (!delegatedFromParent(task)) return previousTaskGrants(task).authorization;
  const root = (await delegatingAncestors(store, task.id)).at(-1);
  const level = root && !delegatedFromParent(root) ? previousTaskGrants(root).authorization?.level : undefined;
  if (!level) return undefined;
  const held = await baseTaskAuthority(store, authorization, task);
  return held.scope === 'organization' || held.scope === 'global' ? { level, scope: held.scope }
    : { level, scope: 'projects', projectIds: held.scope === 'projects' && held.projectIds?.length ? held.projectIds : [task.projectId] };
}

/** `previousTaskGrants` with the selection a task acts with (`taskSelection`)
 * and, for a sub-task, the vault credentials it holds through its parent. */
export async function taskGrants(store: Store, authorization: AuthorizationService | undefined,
  task: TaskRecord): Promise<ReturnType<typeof previousTaskGrants>> {
  const own = previousTaskGrants(task);
  if (!delegatedFromParent(task)) return own;
  const selection = await taskSelection(store, authorization, task);
  const held = await baseTaskAuthority(store, authorization, task);
  return { ...own, ...(selection ? { authorization: selection } : {}),
    credentialGrants: held.capabilities.filter((capability) => capability.startsWith('use-credential:')) };
}

/**
 * The grants a task ended with, in task-creation shape: `taskGrants`, plus what
 * its main agent came to hold while it ran: vault credentials approved "for
 * this task", the items it stored itself (a task owns them), and capabilities
 * approved through `request_permission` (`permissionGrants`). A continuation
 * and a re-authorized fork start from these. The record alone held none of the
 * three, so a continuation asked again for credentials its source had been
 * approved for (auto-rubric#3). `agent`: of another agent of the task (one
 * whose continuation this is), what that agent was approved for instead.
 */
export async function endedTaskGrants(store: Store, authorization: AuthorizationService | undefined,
  task: TaskRecord, agent: string = MAIN_AGENT): Promise<ReturnType<typeof previousTaskGrants> & { permissionGrants: Capability[] }> {
  const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const ownApprovals = await new PermissionRequests(store, organizationId).extensionCaps(task.id, agent);
  // Another agent that held an authority of its own (wiki
  // features/collaboration-model) carries that on, with what was approved for
  // it: never the task's, which it did not act with.
  const own = participantAuthorization(task.params, agent);
  if (own) {
    const level = own.level ?? own.profileId;
    return {
      ...(level && level !== DELEGATED_PROFILE ? { authorization: { level, scope: own.scope ?? 'projects',
        ...(own.scope === 'organization' || own.scope === 'global' ? {}
          : { projectIds: own.projectIds?.length ? own.projectIds : [task.projectId] }) } } : {}),
      credentialGrants: [...new Set([...own.capabilities, ...ownApprovals].filter((capability) => capability.startsWith('use-credential:')))],
      credentialPolicies: own.credentialPolicies ?? {},
      permissionGrants: [...new Set(ownApprovals.filter((capability) => !capability.startsWith('use-credential:')))],
    };
  }
  const grants = await taskGrants(store, authorization, task);
  const vault = new VaultItems(store, undefined, undefined, organizationId, undefined, task.projectId);
  const stored = await vault.createdCaps(task.id);
  const approved = [...await vault.extensionCaps(task.id), ...ownApprovals];
  const credential = (capability: string) => capability.startsWith('use-credential:');
  return {
    ...grants,
    credentialGrants: [...new Set([...grants.credentialGrants, ...stored, ...approved.filter(credential)])],
    permissionGrants: [...new Set(approved.filter((capability) => !credential(capability)))],
  };
}

/**
 * Everything a task's main agent holds now: its base authority with the
 * permission requests and vault credentials approved for it since, narrowed
 * to the Avatar it runs as or that authorized it (a disabled or deleted one
 * leaves nothing).
 */
export async function taskAuthorityNow(store: Store, authorization: AuthorizationService | undefined,
  task: TaskRecord, options: { seen?: Set<string>; grant?: Capability[] } = {}): Promise<TaskAuthority> {
  const base = await baseTaskAuthority(store, authorization, task,
    { ...options, seen: new Set([...options.seen ?? [], task.id]) });
  const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const authorizer = (task.params?._authorization as StoredAuthorization | undefined)?.principal;
  const runsAs = (await avatarForRole(store, { taskId: task.id, projectId: task.projectId,
    agents: { do: task.params?.['agent:do'] as Partial<AgentSpec> | undefined } }, 'do'));
  const backed = !runsAs && authorizer?.startsWith('avatar:');
  let capabilities = [...new Set([
    ...base.capabilities,
    ...await new PermissionRequests(store, organizationId).extensionCaps(task.id, 'do',
      { projectId: task.projectId, seen: new Set([...options.seen ?? [], task.id]) }),
    // An Avatar's turn uses its own vault authority, never the task's approvals.
    ...(runsAs ? [] : await new VaultItems(store, undefined, undefined, organizationId).extensionCaps(task.id)),
  ])];
  if (runsAs || backed) {
    const avatar = runsAs ?? await authorizingAvatar(store, task, authorizer);
    const allowed = !runsAs || avatarAllows(runsAs, (await avatarRoleFor(store, task.id, 'do')));
    capabilities = attenuate(capabilities, avatar && allowed ? await avatarAuthorizationCapabilities(store, authorization, avatar, task.projectId) : []);
  }
  return { ...base, capabilities };
}

/** Where a task's tokens and human delegation reach, as its authority's scope
 * says (the shape `createTask` delegates and `turnAuthority` mints): selected
 * projects, its organization, everywhere, or else its own project. */
export function tokenScopeOf(authority: Pick<TaskAuthority, 'scope' | 'projectIds' | 'organizationId'>,
  projectId: string, organizationId: string | undefined): { projectId?: string; projectIds?: string[]; organizationId?: string } {
  return {
    ...(authority.scope ? {} : { projectId }),
    ...(authority.scope === 'projects' && authority.projectIds?.length ? { projectIds: authority.projectIds } : {}),
    ...(authority.scope === 'global' ? {} : { organizationId: authority.organizationId ?? organizationId }),
  };
}

type TokenScope = { projectId?: string; projectIds?: string[]; organizationId?: string; delegationId?: string };

/**
 * A sub-task's tokens carry its human delegation, which must reach as far as
 * the token: its parent's scope. One made for a narrower scope (a sub-task
 * created before sub-tasks acted with their parent's authority, or before the
 * parent's scope grew) is derived again from the parent's and kept. If that is
 * impossible the token is minted for the sub-task's own project, as before.
 */
export async function delegationReaching(store: Store, tokens: Pick<TokenAuthority, 'delegationCovers' | 'deriveHumanDelegation' | 'withdrawal'>,
  task: TaskRecord, scope: TokenScope): Promise<TokenScope> {
  if (!scope.delegationId || !task.parentTaskId || await tokens.delegationCovers(scope.delegationId, scope)) return scope;
  // One withdrawn (stopped by hand, its person removed) stays so: its parent's never stands in for it.
  const withdrawal = await tokens.withdrawal(scope.delegationId);
  if (withdrawal === 'revoked' || withdrawal === 'no-access') return scope;
  const parentDelegation = ((await store.getTask(task.parentTaskId))?.params?._authorization as { delegationId?: string } | undefined)?.delegationId;
  const derived = parentDelegation ? await tokens.deriveHumanDelegation(parentDelegation, { taskId: task.id,
    projectId: scope.projectId, projectIds: scope.projectIds, organizationId: scope.organizationId }).catch(() => undefined) : undefined;
  if (derived) {
    const current = (await store.getTask(task.id))!;
    await store.updateTaskParams(task.id, { ...current.params,
      _authorization: { ...current.params._authorization as object, delegationId: derived.id } });
    return { ...scope, delegationId: derived.id };
  }
  return { ...scope, projectId: task.projectId, projectIds: undefined,
    organizationId: (await store.getProject(task.projectId))?.organizationId };
}
