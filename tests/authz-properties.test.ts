/**
 * Property-based tests of the permission engine (src/platform/authz/, wiki
 * features/permission-engine): invariants that must hold for every
 * organization, person, team, task, grant and revocation, checked over
 * thousands of generated combinations, then the eight bugs of the week as
 * fixed examples (one `it` each, named after the bug).
 *
 * Cheap: no Temporal. A real Store (SQLite in memory; PostgreSQL too when
 * KARMAX_TEST_POSTGRES_URL is set, with fewer runs), the real
 * AuthorizationService, the real TokenAuthority with connectLiveAuthority —
 * as production wires them. Every run builds a fresh organization inside one
 * store, so runs are independent and cheap.
 *
 * Reproducing a failure: fast-check prints the seed and path; run with
 *   KARMAX_AUTHZ_SEED=<seed> npx vitest run tests/authz-properties.test.ts -t '<property>'
 * (and `KARMAX_AUTHZ_RUNS=<n>` to change how many runs each property makes).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority, connectLiveAuthority } from '../src/platform/tokens.js';
import { VaultItems, type CredentialAccessRequest, type VaultItem } from '../src/autonomy/vault-items.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { approvalHolds } from '../src/platform/approvals.js';
import { baseTaskAuthority, beyondPerson, personGrantNow, taskAuthorityNow, delegationReaching, turnApprovals } from '../src/platform/task-authority.js';
import { allows, attenuate, OWN_TASK_CAPABILITIES } from '../src/platform/capabilities.js';
import { PROJECT_OWNER_CAPABILITY } from '../src/platform/owner-authority.js';
import { delegatedFromParent, DELEGATED_PROFILE } from '../src/platform/delegation.js';
import { avatarCallableBy, avatarAuthorizationCapabilities, authorizingAvatar } from '../src/platform/avatars.js';
import { takeDisagreements } from '../src/platform/authz/shadow.js';
import { personalAvatarKey } from '../src/autonomy/personal-avatars.js';
import { roleCeiling } from '../src/contrib/manifests.js';
import { restoreLapsedDelegations } from '../src/platform/delegation-restore.js';
import type { AuthorizationEngine } from '../src/platform/authz/index.js';
import type { AuthorizationSelection, TaskRecord, TaskView } from '../src/domain/types.js';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { CapabilityError } from '../src/platform/errors.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { ELICITATION_PREFIX, type McpElicitation } from '../src/platform/mcp-elicitations.js';
import { setElicitationPolicy } from '../src/platform/elicitation-policy.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { applyLegacySharing, itemPlace } from '../src/platform/autonomy/items.js';

const SEED = Number(process.env.KARMAX_AUTHZ_SEED ?? 20261203);
const RUNS = process.env.KARMAX_AUTHZ_RUNS ? Number(process.env.KARMAX_AUTHZ_RUNS) : undefined;
/** Runs per property: SQLite gets the full count, PostgreSQL a few (its round trips are ~10× dearer). */
const runs = (backend: string, sqlite: number) => RUNS ?? (backend === 'SQLite' ? sqlite : Math.max(5, Math.round(sqlite / 10)));
/** A failure is shrunk to its smallest counterexample (fast-check prints it with the seed and path to replay it). */
const options = (backend: string, sqlite: number) => ({ numRuns: runs(backend, sqlite), seed: SEED });

const PROJECT_LEVELS = ['viewer', 'developer', 'maintainer'] as const;
const ORG_LEVELS = ['administrator', 'superadmin'] as const;
const LEVELS = [...PROJECT_LEVELS, ...ORG_LEVELS] as const;
type Level = typeof LEVELS[number];
/** What the probes ask of a task or a token: plain capabilities across the levels, and vault credentials. */
const PROBES = ['project:read', 'task:read', 'task:create', 'task:edit', 'task:signal', 'review:approve', 'project:settings:write',
  'project:settings:read', 'github:actions:write', 'merge-into:main', 'credential:read', 'credential:write', 'credential:reveal',
  'payment:write', 'organization:member:write', 'project:delete', 'use-card:card_x', 'queue:write'];

// ── The world: an organization of people, teams, projects and tasks ─────────────────────

interface PersonSpec {
  /** An organization-wide level (Administrator, Super-administrator), or none. */
  org?: typeof ORG_LEVELS[number];
  /** Per project: a project grant at a level, or none. */
  grants: Array<typeof PROJECT_LEVELS[number] | undefined>;
  /** Per project: a project membership (which acts as Developer). */
  member: boolean[];
  teams: number[];
}
interface TaskSpec { by: number; project: number; level: Level; scope: 'projects' | 'organization'; credential?: 'org' | 'project'; sub: boolean }
type Mutation =
  | { kind: 'lower'; person: number; project: number }
  | { kind: 'lower-org'; person: number }
  | { kind: 'remove-project'; person: number; project: number }
  | { kind: 'remove-org'; person: number }
  | { kind: 'remove-team'; person: number; team: number }
  | { kind: 'close-account'; person: number }
  | { kind: 'revoke-delegation'; task: number };
interface WorldSpec { projects: number; people: PersonSpec[]; teams: Array<{ projects: number[]; role: 'member' | 'viewer' | 'maintainer' }>; tasks: TaskSpec[] }

const personSpec = fc.record({
  org: fc.option(fc.constantFrom(...ORG_LEVELS), { nil: undefined, freq: 3 }),
  grants: fc.array(fc.option(fc.constantFrom(...PROJECT_LEVELS), { nil: undefined, freq: 2 }), { minLength: 3, maxLength: 3 }),
  member: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
  teams: fc.subarray([0, 1]),
}) as fc.Arbitrary<PersonSpec>;
const taskSpec = fc.record({
  by: fc.nat(4), project: fc.nat(2), level: fc.constantFrom(...LEVELS), scope: fc.constantFrom('projects' as const, 'organization' as const),
  credential: fc.option(fc.constantFrom('org' as const, 'project' as const), { nil: undefined }), sub: fc.boolean(),
}) as fc.Arbitrary<TaskSpec>;
const worldSpec: fc.Arbitrary<WorldSpec> = fc.record({
  projects: fc.integer({ min: 1, max: 3 }),
  people: fc.array(personSpec, { minLength: 1, maxLength: 4 }),
  teams: fc.array(fc.record({ projects: fc.subarray([0, 1, 2]), role: fc.constantFrom('member' as const, 'viewer' as const, 'maintainer' as const) }), { maxLength: 2 }),
  tasks: fc.array(taskSpec, { minLength: 1, maxLength: 4 }),
});
/**
 * A world that always holds the shape of the gaps 2b and 2c found (now fixed), so a regression shows on any
 * backend at once: an Administrator who is also a member of every project grants a Maintainer task the organization's
 * credential, then loses the Administrator grant — beside whatever else the run generates.
 */
const gapWorld: fc.Arbitrary<WorldSpec> = worldSpec.map((spec) => ({ ...spec,
  people: [{ org: 'administrator' as const, grants: [undefined, undefined, undefined], member: [true, true, true], teams: [] }, ...spec.people],
  tasks: [{ by: 1, project: 0, level: 'maintainer' as const, scope: 'projects' as const, credential: 'org' as const, sub: false }, ...spec.tasks] }));
const LOWER_FIRST_ADMIN: Mutation = { kind: 'lower-org', person: 0 };

const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({ kind: fc.constant('lower' as const), person: fc.nat(4), project: fc.nat(2) }),
  fc.record({ kind: fc.constant('lower-org' as const), person: fc.nat(4) }),
  fc.record({ kind: fc.constant('remove-project' as const), person: fc.nat(4), project: fc.nat(2) }),
  fc.record({ kind: fc.constant('remove-org' as const), person: fc.nat(4) }),
  fc.record({ kind: fc.constant('remove-team' as const), person: fc.nat(4), team: fc.nat(1) }),
  fc.record({ kind: fc.constant('close-account' as const), person: fc.nat(4) }),
  fc.record({ kind: fc.constant('revoke-delegation' as const), task: fc.nat(5) }),
);

let seq = 0;
const unique = (prefix: string) => `${prefix}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function services(open: () => Promise<Store>) {
  const store = await open();
  const authorization = await AuthorizationService.create(store);
  const tokens = new TokenAuthority(store);
  connectLiveAuthority(tokens, authorization);
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => undefined, signal: async () => undefined, terminate: async () => undefined,
      describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
      query: async () => { const view = (await store.getTask(id))?.lastView; if (!view) throw new Error('no live query'); return view; } }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const engine: AuthorizationEngine = api.engine;
  return { store, authorization, tokens, api, engine };
}
type Services = Awaited<ReturnType<typeof services>>;

interface BuiltTask { id: string; spec: TaskSpec; person: string; projectId: string; parentId?: string }
interface World {
  organizationId: string; projects: string[]; people: string[]; owner: string; teams: string[];
  orgItem: VaultItem; projectItem: VaultItem; tasks: BuiltTask[];
  /** A person's own session token, as the gateway mints it per request (their capabilities now). */
  session(userId: string, projectId?: string): Promise<string>;
}

/** Make an organization as `spec` says: its owner (a Super-administrator), its people, teams and the tasks they start. */
async function buildWorld(s: Services, spec: WorldSpec): Promise<World> {
  const { store, authorization, api } = s;
  const owner = unique('own');
  const organization = await store.createOrganization({ name: unique('Org'), ownerUserId: owner });
  await authorization.bootstrapOrganizationOwner('system:test', owner, organization.id);
  const projects: string[] = [];
  for (let i = 0; i < spec.projects; i++) projects.push((await store.createProject(unique('P'), {}, organization.id)).id);
  const teams: string[] = [];
  for (const team of spec.teams) {
    const made = await store.createTeam({ organizationId: organization.id, name: unique('T') });
    teams.push(made.id);
    for (const p of team.projects) if (projects[p]) await store.setProjectMembership(projects[p]!, { kind: 'team', teamId: made.id }, team.role);
  }
  const people = [owner];
  for (const person of spec.people) {
    const userId = unique('u');
    people.push(userId);
    await store.setOrganizationMembership(organization.id, userId, 'member');
    if (person.org) await authorization.grant('system:test', { principalId: `user:${userId}`, scopeKey: organizationScope(organization.id), profileId: person.org });
    for (const [p, level] of person.grants.entries()) if (level && projects[p])
      await authorization.grant('system:test', { principalId: `user:${userId}`, scopeKey: projectScope(projects[p]!), profileId: level });
    for (const [p, member] of person.member.entries()) if (member && projects[p])
      await store.setProjectMembership(projects[p]!, { kind: 'user', userId }, 'member');
    for (const t of person.teams) if (teams[t]) await store.setTeamMembership(teams[t]!, userId);
  }
  const vault = new VaultItems(store, undefined, undefined, organization.id);
  const orgItem = await vault.save({ type: 'api-key', label: 'Org key', domains: ['org.example'], policy: { use: 'auto', reveal: 'auto' } });
  const projectItem = await vault.save({ type: 'api-key', label: 'Project key', ownerProjectId: projects[0]!, policy: { use: 'auto', reveal: 'auto' }, secrets: {} });
  const session = async (userId: string, projectId?: string) => (await s.tokens.mintPrincipal(`user:${userId}`,
    await authorization.capabilities(`user:${userId}`, projectId, organization.id), projectId, undefined, organization.id)).token;
  const world: World = { organizationId: organization.id, projects, people, owner, teams, orgItem, projectItem, tasks: [], session };
  for (const t of spec.tasks) {
    const person = people[t.by % people.length]!;
    const projectId = projects[t.project % projects.length]!;
    const selection: AuthorizationSelection = t.scope === 'organization' || ORG_LEVELS.includes(t.level as never)
      ? { level: t.level, scope: 'organization' } : { level: t.level, scope: 'projects', projectIds: [projectId] };
    const credentialGrants = t.credential === 'org' ? [`use-credential:item:${orgItem.id}`]
      : t.credential === 'project' ? [`use-credential:item:${projectItem.id}`] : undefined;
    let made: TaskRecord;
    try {
      made = await api.createTask(await session(person, projectId), { projectId, workflow: 'just-do', prompt: 'work', draft: true,
        authorization: selection, ...(credentialGrants ? { credentialGrants } : {}) });
    } catch { continue; } // They cannot grant it: no task (what creation refuses is not what is under test here).
    world.tasks.push({ id: made.id, spec: t, person, projectId });
    if (t.sub) {
      const child = await subTask(s, made, projectId);
      world.tasks.push({ id: child.id, spec: t, person, projectId, parentId: made.id });
    }
  }
  return world;
}

/** A sub-task as `create_sub_task` makes one: it acts with its parent's authority (delegation.ts). */
async function subTask(s: Services, parent: TaskRecord, projectId: string): Promise<TaskRecord> {
  const stored = parent.params._authorization as { delegationId?: string; organizationId?: string } | undefined;
  const child = await s.store.createTask({ projectId, title: 'Sub-task', workflow: 'just-do', workflowVersion: '1', parentTaskId: parent.id,
    createdBy: { kind: 'task-agent', taskId: parent.id, role: 'do' },
    params: { prompt: 'part', _authorization: { profileId: DELEGATED_PROFILE, capabilities: [] } } });
  // Its own human delegation, derived from its parent's, as prepareChildTask derives it.
  if (stored?.delegationId) {
    const derived = await s.tokens.deriveHumanDelegation(stored.delegationId, { taskId: child.id, projectId,
      organizationId: stored.organizationId }).catch(() => undefined);
    if (derived) await s.store.patchTaskParams(child.id, { _authorization: { profileId: DELEGATED_PROFILE, capabilities: [], delegationId: derived.id } });
  }
  return (await s.store.getTask(child.id))!;
}

/** Apply one revocation; what it did in words (undefined: nothing applied). */
async function mutate(s: Services, world: World, change: Mutation): Promise<string | undefined> {
  // A closed account's grants can no longer be written (Store refuses): nothing more to take away.
  try { return await applyMutation(s, world, change); }
  catch (error) { if (/account is closed|retain at least one owner/.test(String(error))) return undefined; throw error; }
}

async function applyMutation(s: Services, world: World, change: Mutation): Promise<string | undefined> {
  const { store, authorization, tokens } = s;
  const person = 'person' in change ? world.people[1 + change.person % Math.max(1, world.people.length - 1)] : undefined;
  if ('person' in change && (!person || world.people.length < 2)) return undefined;
  const projectId = 'project' in change ? world.projects[change.project % world.projects.length]! : undefined;
  switch (change.kind) {
    case 'lower': {
      // Their project grant lowered to Viewer (or taken away, if they were a Viewer).
      const grants = (await authorization.grants(`user:${person}`)).filter((grant) => grant.scopeKey === projectScope(projectId!));
      for (const grant of grants) await authorization.revoke('system:test', grant.principalId, grant.scopeKey);
      if (!grants.some((grant) => grant.profileId === 'viewer'))
        await authorization.grant('system:test', { principalId: `user:${person}`, scopeKey: projectScope(projectId!), profileId: 'viewer' });
      return `lowered ${person} in ${projectId}`;
    }
    case 'lower-org': {
      const scopeKey = organizationScope(world.organizationId);
      const grant = (await authorization.grants(`user:${person}`)).find((g) => g.scopeKey === scopeKey);
      if (!grant) return undefined;
      await authorization.revoke('system:test', `user:${person}`, scopeKey);
      if (grant.profileId === 'superadmin') await authorization.grant('system:test', { principalId: `user:${person}`, scopeKey, profileId: 'administrator' });
      return `lowered ${person} in the organization`;
    }
    case 'remove-project':
      await authorization.revoke('system:test', `user:${person}`, projectScope(projectId!)).catch(() => undefined);
      await store.removeProjectMembership(projectId!, { kind: 'user', userId: person! }).catch(() => undefined);
      return `removed ${person} from ${projectId}`;
    case 'remove-org':
      await store.deprovisionOrganizationUser(world.organizationId, person!);
      return `removed ${person} from the organization`;
    case 'remove-team': {
      const team = world.teams[change.team % Math.max(1, world.teams.length)];
      if (!team) return undefined;
      await store.removeTeamMembership(team, person!);
      return `removed ${person} from a team`;
    }
    case 'close-account':
      await store.kvSet(`account-closed:${person}`, JSON.stringify({ userId: person, closedAt: Date.now() }));
      return `closed ${person}'s account`;
    case 'revoke-delegation': {
      const task = world.tasks[change.task % Math.max(1, world.tasks.length)];
      if (!task) return undefined;
      await tokens.revokeTaskDelegation(task.id);
      return `revoked ${task.id}'s delegation`;
    }
  }
}

const personCaps = (s: Services, world: World, userId: string, projectId: string) =>
  s.authorization.capabilities(`user:${userId}`, projectId, world.organizationId);

/** Whether `userId` could grant vault credential `capability` to a task of `projectId` now (credentialGrantsNow's rule). */
async function couldGrantCredential(s: Services, world: World, userId: string, projectId: string, capability: string): Promise<boolean> {
  const held = await personCaps(s, world, userId, projectId);
  if (allows(held, capability) || allows(held, 'credential:write')) return true;
  const itemId = capability.slice('use-credential:item:'.length);
  const item = await new VaultItems(s.store, undefined, undefined, world.organizationId).get(itemId).catch(() => undefined);
  return item?.ownerProjectId === projectId && (allows(held, PROJECT_OWNER_CAPABILITY) || !!item.provenance.taskId);
}

/** Approvals by others since the task started: permission extensions and vault credentials "for this task". */
async function approvedByOthers(s: Services, world: World, taskId: string): Promise<string[]> {
  return [...await new PermissionRequests(s.store, world.organizationId).extensionCaps(taskId, 'do'),
    ...await new VaultItems(s.store, undefined, undefined, world.organizationId).extensionCaps(taskId)];
}

const taskCan = (s: Services, principal: Parameters<AuthorizationEngine['authorize']>[0], taskId: string, capability: string, projectId?: string) =>
  s.engine.authorize(principal, { kind: 'task-can', taskId, capability, ...(projectId ? { projectId } : {}) } as never);

/**
 * The token a task's Do turn is minted, as `turnAuthority` (src/activities/core.ts) mints it for a task acting
 * for a person (no Authorizer): its grant bounded by its person now, a sub-task's by its parent's authority now,
 * what was approved for it since, and — `beyondPerson` — what of it the person did not give, so every later
 * check bounds the rest by them, live.
 */
async function turnToken(s: Services, world: World, taskId: string): Promise<{ token: string; beyond: string[]; effective: string[] }> {
  const { store, authorization, tokens } = s;
  let task = (await store.getTask(taskId))!;
  task = await restoreLapsedDelegations(store, tokens, task);
  const organizationId = world.organizationId;
  const approvedPermissions = await new PermissionRequests(store, organizationId).extensionCaps(taskId, 'do');
  const vaultExtensions = await new VaultItems(store, undefined, undefined, organizationId).extensionCaps(taskId);
  const delegated = delegatedFromParent(task) ? await baseTaskAuthority(store, authorization, task) : undefined;
  const stored = (delegated ? { ...task.params._authorization as object, ...delegated } : task.params._authorization) as {
    capabilities?: string[]; principal?: string; scope?: string; projectIds?: string[]; organizationId?: string; delegationId?: string };
  const principalGrant = await personGrantNow(authorization, delegated ? undefined : stored as never, task.projectId, stored.capabilities ?? [], store);
  const grant = [...new Set([...principalGrant, ...vaultExtensions, ...approvedPermissions, 'task:escalate'])];
  const ceiling = [...new Set([...roleCeiling('do'), ...approvedPermissions])];
  const effective = attenuate(ceiling, grant);
  let scope: { projectId?: string; projectIds?: string[]; organizationId?: string; delegationId?: string } = {
    projectId: stored.scope ? undefined : task.projectId,
    projectIds: stored.scope === 'projects' ? stored.projectIds : undefined,
    organizationId: stored.scope === 'global' ? undefined : stored.organizationId ?? organizationId,
    delegationId: stored.delegationId,
  };
  if (delegated) scope = await delegationReaching(store, tokens, task, scope);
  let beyond: string[] = [];
  if (scope.delegationId) {
    const person = (await tokens.delegationIdentity(scope.delegationId))?.humanUserId;
    if (person) beyond = await beyondPerson(authorization, store, person, { projectId: task.projectId, organizationId },
      effective, [...approvedPermissions, ...vaultExtensions]);
  }
  const approvals = await turnApprovals(store, organizationId, taskId, 'do', effective, principalGrant);
  const { token } = await tokens.mint({ ...scope, taskId, profileId: 'do-default', role: 'do',
    principal: task.parentTaskId ? `task:${task.parentTaskId}` : stored.principal ?? 'system:legacy-task',
    ceiling, grantorCaps: grant, beyondPerson: beyond, approvals });
  return { token, beyond, effective };
}

/** The probes a task is asked about: the plain ones and the two vault credentials of its organization. */
const probesOf = (world: World) => [...PROBES, `use-credential:item:${world.orgItem.id}`, `use-credential:item:${world.projectItem.id}`];
const isCredential = (capability: string) => capability.startsWith('use-credential:');

async function personTasks(s: Services, world: World) {
  const out: Array<{ built: BuiltTask; task: TaskRecord }> = [];
  for (const built of world.tasks) {
    const task = (await s.store.getTask(built.id))!;
    const principal = (task.params._authorization as { principal?: string } | undefined)?.principal;
    if (built.parentId || principal === `user:${built.person}`) out.push({ built, task });
  }
  return out;
}

/** Invariant 1, checked as things are now: what a person's task holds, its person holds (or could still grant). */
async function assertWithinPerson(s: Services, world: World, label: string): Promise<number> {
  let checked = 0;
  const owner = await s.engine.principal(await world.session(world.owner));
  for (const { built, task } of await personTasks(s, world)) {
    if ((await approvedByOthers(s, world, task.id)).length) continue;
    if (built.parentId && (await approvedByOthers(s, world, built.parentId)).length) continue;
    const now = await taskAuthorityNow(s.store, s.authorization, task);
    const held = await personCaps(s, world, built.person, task.projectId);
    // Everything it holds, as held (wildcards too), its person holds there now.
    for (const capability of now.capabilities) {
      if (isCredential(capability)) {
        expect(await couldGrantCredential(s, world, built.person, task.projectId, capability), `${label}: ${task.id} holds ${capability}, which its person could no longer grant`).toBe(true);
      } else expect(allows(held, capability), `${label}: ${task.id} holds ${capability}, which its person no longer holds`).toBe(true);
    }
    // The engine's answer is that authority, for every probe.
    for (const capability of probesOf(world)) {
      const decision = await taskCan(s, owner!, task.id, capability);
      expect(decision.allow, `${label}: task-can ${capability} of ${task.id}: ${JSON.stringify(decision.reasons)}`)
        .toBe(allows(now.capabilities, capability) && !(task.params._authorization as { revokedBy?: unknown })?.revokedBy);
      checked++;
    }
  }
  return checked;
}

// ── Authorizers, agents and the tasks they decide for ───────────────────────────────

/** An Authorizer a person saves (a draft task marked Authorizer), at the level they may grant: `level`, else Viewer. */
async function makeAvatar(s: Services, world: World, by: string, projectId: string, setting: Record<string, unknown>, level: Level = 'developer') {
  for (const candidate of [level, 'viewer'] as Level[]) {
    const selection: AuthorizationSelection = ORG_LEVELS.includes(candidate as never) ? { level: candidate, scope: 'organization' }
      : { level: candidate, scope: 'projects', projectIds: [projectId] };
    try {
      return await s.api.createTask(await world.session(by, projectId), { projectId, workflow: 'just-do', draft: true, title: unique('Avatar'),
        prompt: 'You are an Authorizer.', authorization: selection, params: { avatar: setting } });
    } catch { /* they cannot grant that level here */ }
  }
  return undefined;
}

/** A fork of an Authorizer as tavya starts one (`callAvatar`): it resumes the Authorizer, acts with its authority, called for a person and a role. */
async function avatarFork(s: Services, avatarId: string, projectId: string, calledFor: string | undefined, role: string) {
  return s.store.createTask({ projectId, title: 'Fork', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'decide',
    'agent:do': { resumeFrom: { taskId: avatarId, role: 'do' } }, _avatarRole: role,
    _authorization: { principal: `avatar:${avatarId}`, ...(calledFor ? { calledFor } : {}) } } });
}

/** The token an Authorizer fork's turn works with: the Authorizer's principal, its authority now. */
async function forkToken(s: Services, world: World, avatarId: string, forkId: string) {
  const authority = await taskAuthorityNow(s.store, s.authorization, (await s.store.getTask(forkId))!);
  return (await s.tokens.mint({ taskId: forkId, profileId: 'do', role: 'do', principal: `avatar:${avatarId}`,
    organizationId: world.organizationId, ceiling: authority.capabilities, grantorCaps: authority.capabilities })).token;
}

/** A task tavya started for nobody (an event, an autonomous chain), and its agent's token. */
async function noPersonTask(s: Services, world: World, projectId: string) {
  const task = await s.store.createTask({ projectId, title: 'For nobody', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: 'react', _authorization: { capabilities: ['project:read', 'task:read', 'task:create'] } } });
  const { token } = await s.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task:${task.id}`, projectId,
    organizationId: world.organizationId, ceiling: ['project:read', 'task:read', 'task:create'], grantorCaps: ['project:read', 'task:read', 'task:create'] });
  return { task, token };
}

/** Who may call an Authorizer, worked out from the store alone (not the rule): Callable by, read live. */
async function callableOracle(s: Services, world: World, avatar: { id: string; projectId: string; ownerUserId?: string; callableBy: string[] },
  person: string | undefined): Promise<boolean> {
  if (avatar.callableBy.includes('@everyone')) return true;
  if (!person) return false;
  if (avatar.ownerUserId === person) return true;
  const member = await s.store.hasOrganizationMembershipAsync(world.organizationId, person);
  for (const selector of avatar.callableBy) {
    if (selector === `user:${person}` && member) return true;
    if (selector.startsWith('team:') && (await s.store.listTeamMemberships(selector.slice(5))).some((m) => m.userId === person)) return true;
    if (selector === '@project') for (const membership of await s.store.listProjectMemberships(avatar.projectId)) {
      const principal = membership.principal;
      if (principal.kind === 'user' && principal.userId === person) return true;
      if (principal.kind === 'team' && (await s.store.listTeamMemberships(principal.teamId)).some((m) => m.userId === person)) return true;
    }
  }
  return false;
}

const callerSpec = fc.record({
  callableBy: fc.subarray(['user:0', 'user:1', 'user:2', 'team:0', 'team:1', '@project', '@everyone']),
  by: fc.nat(4), project: fc.nat(2),
});

/** What a decision fork looks like to the owner-only rule, generated. */
type Decider = 'owner' | 'owner-agent' | 'org-owner' | 'admin' | 'other' | 'chosen-decide' | 'chosen-decide-for-other' | 'chosen-do'
  | 'other-avatar-decide' | 'no-person';
const DECIDERS: Decider[] = ['owner', 'owner-agent', 'org-owner', 'admin', 'other', 'chosen-decide', 'chosen-decide-for-other', 'chosen-do',
  'other-avatar-decide', 'no-person'];


// ── Who decides an app's question, and a task's wait (decide-request elicitation, confirmation) ──────

let gateways = 0;
/** The gateway over these services, listening: the routes the engine's flags must agree with. */
async function gatewayOf(s: Services) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'authz-gateway-'));
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const client = { workflow: { getHandle: () => ({ signal: async () => undefined, query: async () => ({ status: 'waiting', stage: 'do' }) }) } } as any;
  const gateway = await Gateway.create({ store: s.store, tokens: s.tokens, api: s.api, client, worlds: new WorldRegistry(), broker,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: home,
    agentInfo: { provider: 'mock', reason: 'test' }, authorization: s.authorization,
    identity: { sessionActive: async (id: string, userId: string) => id === userId, connectOrganizationNames: () => {}, listUsers: () => [],
      session: async (headers: Headers) => {
        const user = headers.get('cookie')?.split('=')[1];
        return user ? { user: { id: user, name: user, email: `${user}@test.invalid` }, session: { id: user } } : undefined;
      } } as any } as any);
  // A port of its own: fetch keeps sockets to an earlier gateway's port alive, and would reuse one closed with it.
  const running = await gateway.listen(await findFreePortFrom(49_700 + (++gateways) * 7));
  /** As a reader: a person from their browser session (as the console calls), an agent with its token. */
  const call = async (method: string, p: string, reader: string | { user: string }, body?: unknown) => {
    const res = await fetch(running.url + p, { method, headers: { 'content-type': 'application/json',
      ...(typeof reader === 'string' ? { authorization: `Bearer ${reader}` } : { cookie: `test-user=${reader.user}` }) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => undefined) as any };
  };
  return { call, close: async () => { await running.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

/** A fork of an Avatār holding what a call-in gives it to read and decide (`callAvatar`), within the Avatār's authority now. */
async function readingFork(s: Services, avatarId: string, projectId: string, calledFor: string, role: string) {
  return s.store.createTask({ projectId, title: 'Fork', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'decide',
    'agent:do': { resumeFrom: { taskId: avatarId, role: 'do' } }, _avatarRole: role,
    _authorization: { principal: `avatar:${avatarId}`, calledFor, capabilities: ['project:read', 'task:read', 'task:signal'] } } });
}

/** An app's question as tavya keeps it (McpElicitations.ask): a confirmation form the policy could answer automatically. */
async function elicitationCard(s: Services, world: World, task: { id: string; projectId: string }, shape: {
  deciders: McpElicitation['deciders']; accountId: string; routed?: string; personOnly?: boolean }): Promise<McpElicitation> {
  const record: McpElicitation = { id: unique('el_'), organizationId: world.organizationId, projectId: task.projectId, taskId: task.id, role: 'do',
    source: { kind: 'account', connectionId: shape.accountId, label: 'Mail', server: 'mail.example', accountId: shape.accountId },
    deciders: shape.deciders, tool: 'create_filter',
    request: { mode: 'form', message: 'Create this filter?', requestedSchema: { type: 'object',
      properties: { confirm: { type: 'boolean', title: 'Create it', default: true } }, required: ['confirm'] } } as never,
    fingerprint: 'f', status: 'open', createdAt: Date.now(),
    ...(shape.personOnly ? { personOnly: { reason: 'secret' as const } } : {}), ...(shape.routed ? { route: { avatar: shape.routed } } : {}) };
  await s.store.kvSet(`${ELICITATION_PREFIX}${task.id}:${record.id}`, JSON.stringify(record));
  return record;
}

/** Everyone who could read a task's cards and lists: each person's session, each task's turn, an Avatār's decide and do forks. */
async function everyReader(s: Services, world: World, projectId: string, avatarId?: string) {
  const readers: Array<{ label: string; token: string; kind: 'person' | 'agent'; as: string | { user: string } }> = [];
  for (const person of world.people) {
    const token = await world.session(person, projectId);
    readers.push({ label: `session ${person}`, token, kind: 'person', as: { user: person } });
  }
  for (const task of world.tasks) {
    const turn = await turnToken(s, world, task.id).catch(() => undefined);
    if (turn) readers.push({ label: `agent of ${task.id}`, token: turn.token, kind: 'agent', as: turn.token });
  }
  if (avatarId) for (const role of ['decide', 'do']) {
    const fork = await readingFork(s, avatarId, projectId, world.owner, role);
    const token = await forkToken(s, world, avatarId, fork.id);
    readers.push({ label: `Avatār ${role} fork`, token, kind: 'agent', as: token });
  }
  return readers;
}

const elicitationShape = fc.record({
  asker: fc.nat(5), deciders: fc.constantFrom('owner' as const, 'project' as const, 'organization' as const), owner: fc.nat(4),
  policy: fc.constantFrom('ask' as const, 'avatar' as const, 'auto' as const), routed: fc.boolean(), personOnly: fc.boolean(),
});

/** A task waiting on people, as the workflows publish one: Review's Confirm, or a hold that keeps a proposal (Open PR). */
const waitShape = fc.record({
  creator: fc.nat(4), signal: fc.constantFrom('confirm' as const, 'openPr' as const),
  audience: fc.subarray(['@creator', 'user:0', 'user:1', 'user:2', '@project', 'team:0', '@maintainers', '@admins'], { maxLength: 2 }),
});

async function waitingTask(s: Services, world: World, shape: { creator: number; signal: 'confirm' | 'openPr'; audience: string[] }) {
  const projectId = world.projects[0]!;
  const creator = world.people[shape.creator % world.people.length]!;
  const task = await s.store.createTask({ projectId, title: 'Waits on people', workflow: 'software-dev', workflowVersion: '1.4.0',
    createdBy: { kind: 'user', userId: creator }, params: { prompt: 'work' } });
  const audience = shape.audience.map((selector) => selector.startsWith('user:') ? `user:${world.people[Number(selector.slice(5)) % world.people.length]}`
    : selector.startsWith('team:') ? (world.teams[0] ? `team:${world.teams[0]}` : '@creator') : selector);
  let version = 0;
  /** A fresh view each time: a decision already taken on one view is not taken again (acceptedAction). */
  const publish = async () => s.store.saveView(task.id, {
    taskId: task.id, workflow: 'software-dev', stage: shape.signal === 'confirm' ? 'review' : 'do', status: 'waiting', messages: [],
    waitingFor: { kind: 'human', detail: 'Please decide this.', ...(audience.length ? { audience } : {}) },
    actions: [{ name: shape.signal, kind: 'signal', label: shape.signal === 'confirm' ? 'Confirm' : 'Open PR', enabled: true }],
    updatedAt: ++version } as unknown as TaskView);
  await publish();
  return { task, publish, projectId };
}

// ── What the engine costs ─────────────────────────────────────────────────────────

describe('the engine\'s cost per call (SQLite)', () => {
  it('measures engine.authorize on a capability and on a decide-request, 1,000 calls each', async () => {
    const s = await services(() => storeBackends[0]!.open());
    const world = await buildWorld(s, { projects: 2, teams: [{ projects: [0], role: 'member' }],
      people: [{ org: 'administrator', grants: ['developer', undefined, undefined], member: [true, false, false], teams: [0] },
        { grants: ['developer', 'viewer', undefined], member: [false, false, false], teams: [0] }],
      tasks: [{ by: 2, project: 0, level: 'developer', scope: 'projects', sub: true }] });
    const dev = world.people[2]!;
    const session = await world.session(dev, world.projects[0]);
    const principal = (await s.engine.principal(session))!;
    const asking = world.tasks.find((task) => !task.parentId)!;
    const vault = new VaultItems(s.store, undefined, undefined, world.organizationId);
    const item = await vault.save({ type: 'api-key', label: 'K', domains: ['k.example'], policy: { use: 'ask', reveal: 'never' } });
    const asked = await vault.request({ taskId: asking.id, projectId: asking.projectId, caps: [], itemId: item.id, mode: 'use' });
    const request = (await vault.requests()).find((candidate) => candidate.id === asked.requestId)!;
    const measure = async (run: () => Promise<unknown>) => {
      for (let i = 0; i < 50; i++) await run(); // warm up
      const samples: number[] = [];
      for (let i = 0; i < 1000; i++) { const at = performance.now(); await run(); samples.push(performance.now() - at); }
      samples.sort((a, b) => a - b);
      return { median: samples[500]!, p95: samples[950]! };
    };
    const capability = await measure(() => s.engine.authorize(principal, 'task:read', { projectId: world.projects[0] }));
    const turn = await turnToken(s, world, asking.id);
    const agent = (await s.engine.principal(turn.token))!;
    const bound = await measure(() => s.engine.authorize(agent, 'task:read', { projectId: world.projects[0] }));
    const admin = (await s.engine.principal(await world.session(world.people[1]!, world.projects[0])))!;
    const decide = await measure(() => s.engine.authorize(admin, { kind: 'decide-request', type: 'credential', request,
      organizationId: world.organizationId, verb: 'approve' } as never));
    const refusedDecide = await measure(() => s.engine.authorize(principal, { kind: 'decide-request', type: 'credential', request,
      organizationId: world.organizationId, verb: 'approve' } as never));
    const ms = (value: number) => `${value.toFixed(3)} ms`;
    process.stderr.write(`[authz cost SQLite, 1,000 calls] capability (a person) median ${ms(capability.median)} p95 ${ms(capability.p95)}; `
      + `capability (a person-bound turn) median ${ms(bound.median)} p95 ${ms(bound.p95)}; decide-request credential approve (allowed) `
      + `median ${ms(decide.median)} p95 ${ms(decide.p95)}; (refused, with who can) median ${ms(refusedDecide.median)} p95 ${ms(refusedDecide.p95)}\n`);
    expect(capability.p95).toBeLessThan(50);
    expect(decide.p95).toBeLessThan(250);
  }, 120_000);
});

// ── The properties ──────────────────────────────────────────────────────────────

describe.each(storeBackends)('permission engine properties ($name)', ({ name, open }) => {
  /** PostgreSQL runs the properties whose answers read its JSON and SQL paths (1–4, 10), with fewer runs. */
  const postgres = name === 'PostgreSQL';
  it('1. a task never exceeds its person\'s current access (task-can, taskAuthorityNow, credential grants)', async () => {
    const s = await services(open);
    let combinations = 0;
    await fc.assert(fc.asyncProperty(worldSpec, fc.array(mutation, { maxLength: 3 }), async (spec, changes) => {
      const world = await buildWorld(s, spec);
      combinations += await assertWithinPerson(s, world, 'as made');
      for (const change of changes) {
        const what = await mutate(s, world, change);
        if (what) combinations += await assertWithinPerson(s, world, `after ${what}`);
      }
    }), options(name, 20));
    process.stderr.write(`[authz properties ${name}] 1: ${combinations} task × capability checks\n`);
  }, 180_000);

  /**
   * 2. Revoking access removes it at the next check — the task's next turn (taskAuthorityNow, task-can)
   * and a turn already running (its minted token, `engine.check`), except what others approved for the
   * task, which the turn keeps (`beyondPerson`). Vault credentials are judged in 2b.
   */
  it('2. revoking access removes it at the next check, mid-turn too (plain capabilities)', async () => {
    const s = await services(open);
    let lost = 0;
    await fc.assert(fc.asyncProperty(worldSpec, mutation, async (spec, change) => {
      const world = await buildWorld(s, spec);
      const turns = await runningTurns(s, world);
      const what = await mutate(s, world, change);
      if (!what) return;
      lost += await assertRevoked(s, world, turns, what, { credentials: false });
    }), options(name, 40));
    process.stderr.write(`[authz properties ${name}] 2: ${lost} lost capabilities refused\n`);
  }, 180_000);

  /**
   * 2b. The same for vault credentials a person granted with the task (credential_grants): a turn already
   * running drops one its person could no longer grant (`credentialGrantsNow`) at its next use, as the task's
   * next turn does. Found by this property (seed 20261203, shrunk): an Administrator creates a Viewer task with
   * credential_grants [use-credential:item:<organization item>]; its turn token is minted; the Administrator
   * grant is withdrawn — `engine.check(token, 'use-credential:item:<item>')` stayed ok because `turnAuthority`
   * put every `use-credential:` in `beyondPerson`. Fixed: only credentials others approved are kept for the turn
   * (`beyondPerson` in task-authority.ts); the rest are person-bound (TokenAuthority.check).
   */
  it('2b. revoking access removes a running turn\'s vault credential grants at the next check', async () => {
    const s = await services(open);
    await fc.assert(fc.asyncProperty(gapWorld, fc.array(mutation, { maxLength: 1 }), async (spec, more) => {
      const world = await buildWorld(s, spec);
      for (const change of [LOWER_FIRST_ADMIN, ...more]) {
        const turns = await runningTurns(s, world);
        const what = await mutate(s, world, change);
        if (what) await assertRevoked(s, world, turns, what, { credentials: true });
      }
    }), options(name, 10));
  }, 180_000);

  /**
   * 2c. The same on someone else's task, for the capabilities task:manage-own stands in for (task:edit,
   * task:signal, …). Found by this property (seed 20261203; minimal): an Administrator who is also a member of
   * the project creates a Maintainer task; its turn token is minted; the Administrator grant is withdrawn (a
   * Developer through the membership) — `engine.check(token, 'task:edit', { taskId: <the owner's task> })`
   * stayed ok: the person-bound step took the person's task:manage-own for any task. Fixed: it counts only for
   * the turn's own tasks or tasks its person created (TokenAuthority.check).
   */
  it.skipIf(postgres)('2c. revoking access removes a running turn\'s task capabilities on others\' tasks at the next check', async () => {
    const s = await services(open);
    await fc.assert(fc.asyncProperty(gapWorld, fc.array(mutation, { maxLength: 1 }), async (spec, more) => {
      const world = await buildWorld(s, spec);
      for (const change of [LOWER_FIRST_ADMIN, ...more]) {
        const turns = await runningTurns(s, world);
        const what = await mutate(s, world, change);
        if (what) await assertRevoked(s, world, turns, what, { credentials: false, foreign: true });
      }
    }), options(name, 10));
  }, 180_000);

  it('3. owner-only items are decided only by their owner, or their chosen Authorizer\'s decision fork', async () => {
    const s = await services(open);
    let judged = 0;
    await fc.assert(fc.asyncProperty(worldSpec, fc.nat(4), fc.boolean(), fc.subarray(DECIDERS, { minLength: 1 }),
      fc.constantFrom('decide-personal' as const, 'credential' as const, 'spend' as const), fc.option(fc.boolean(), { nil: undefined }),
      fc.boolean(), async (spec, ownerIndex, chooses, deciders, kind, avatarDecides, ownerLeaves) => {
        const world = await buildWorld(s, spec);
        const owner = world.people[ownerIndex % world.people.length]!;
        const projectId = world.projects[0]!;
        const others = world.people.filter((person) => person !== owner);
        // Their personal Authorizer (a Reviewer may decide), chosen for their items in this organization — or not.
        const personal = await makeAvatar(s, world, owner, projectId, { callableBy: [`user:${owner}`], roles: ['confirm', 'do'] }, 'viewer');
        if (personal && chooses) await s.store.kvSet(personalAvatarKey(owner, world.organizationId), personal.id);
        // Another Authorizer (the organization's or a project's, an admin's): it never decides for a person's items.
        const another = others.length ? await makeAvatar(s, world, world.owner === owner ? others[0]! : world.owner, projectId,
          { callableBy: ['@everyone'] }, 'maintainer') : undefined;
        const ownersTask = world.tasks.find((task) => task.person === owner && !task.parentId);
        if (ownerLeaves && owner !== world.owner) await s.store.deprovisionOrganizationUser(world.organizationId, owner);
        const member = await s.store.hasOrganizationMembershipAsync(world.organizationId, owner);
        // A person's card: their own task's payment is their Money row, which no Authorizer decides; someone else's task's is
        // Lending at the card, which their table routes to their Authorizer only when it says so (once Sharing's `decides`).
        const spendTask = world.tasks.find((task) => task.person !== owner) ?? world.tasks[0];
        const cardId = unique('card');
        if (kind === 'spend' && avatarDecides) await applyLegacySharing(autonomyFor(s.store).deps.tables, owner, itemPlace(cardId), 'money', { decides: 'avatar' },
          { by: `user:${owner}`, mayLoosen: true });
        const avatarMay = kind === 'spend' ? avatarDecides === true && !!spendTask && spendTask.person !== owner : avatarDecides !== false;
        const action = kind === 'decide-personal'
          ? { kind: 'decide-personal', owner, organizationId: world.organizationId, label: 'GitHub', ...(avatarDecides === undefined ? {} : { avatarDecides }) }
          : kind === 'credential'
            ? { kind: 'decide-request', type: 'credential', verb: 'approve', organizationId: world.organizationId,
              request: { id: unique('vreq'), taskId: ownersTask?.id ?? world.tasks[0]?.id ?? 'task', status: 'pending', mode: 'use', ownerUserId: owner,
                label: 'GitHub' } as unknown as CredentialAccessRequest }
            : { kind: 'decide-request', type: 'spend', verb: 'approve', organizationId: world.organizationId,
              request: { id: unique('pay'), taskId: spendTask?.id ?? 'task', projectId },
              card: { id: cardId, scope: 'user', scopeId: owner, label: 'Visa' } };
        for (const decider of deciders) {
          let bearer: string | undefined;
          let expected = false;
          switch (decider) {
            case 'owner': bearer = await world.session(owner); expected = member; break;
            case 'owner-agent': if (ownersTask) bearer = (await turnToken(s, world, ownersTask.id).catch(() => undefined))?.token; break;
            case 'org-owner': if (world.owner !== owner) bearer = await world.session(world.owner); break;
            case 'admin': { const admin = others.find((person) => person !== world.owner); if (admin) bearer = await world.session(admin); break; }
            case 'other': if (others.length) bearer = await world.session(others.at(-1)!); break;
            case 'chosen-decide': if (personal) {
              bearer = await forkToken(s, world, personal.id, (await avatarFork(s, personal.id, projectId, owner, 'decide')).id);
              expected = chooses && member && avatarMay;
            } break;
            case 'chosen-decide-for-other': if (personal && others.length)
              bearer = await forkToken(s, world, personal.id, (await avatarFork(s, personal.id, projectId, others[0], 'decide')).id); break;
            case 'chosen-do': if (personal) bearer = await forkToken(s, world, personal.id, (await avatarFork(s, personal.id, projectId, owner, 'do')).id); break;
            case 'other-avatar-decide': if (another) bearer = await forkToken(s, world, another.id, (await avatarFork(s, another.id, projectId, owner, 'decide')).id); break;
            case 'no-person': bearer = (await noPersonTask(s, world, projectId)).token; break;
          }
          if (!bearer) continue;
          const principal = await s.engine.principal(bearer);
          if (!principal) continue; // a token that no longer verifies decides nothing (property 2)
          const decision = await s.engine.authorize(principal, action as never);
          judged++;
          expect(decision.allow, `${decider} deciding ${kind} for ${owner} (member ${member}, chosen ${chooses}, avatarDecides ${avatarDecides}): ${JSON.stringify(decision.reasons)}`)
            .toBe(expected);
        }
        // An approval of a person's own credential "for this task" holds exactly while they — or the Authorizer they
        // chose — could decide it now: the one rule every approval check shares (approvals.ts → approverHoldsNow).
        const someTask = ownersTask?.id ?? world.tasks[0]?.id;
        if (kind === 'credential' && someTask) {
          const item = await VaultItems.personal(s.store, undefined, owner).save({ type: 'login', label: 'GitHub', domains: ['github.com'] });
          const stands = (by: string) => approvalHolds(s.store, { capability: `use-credential:item:${item.id}`, by, kind: 'credential' },
            { taskId: someTask, organizationId: world.organizationId });
          expect(await stands(`user:${owner}`), `${owner}'s own approval (member ${member})`).toBe(member);
          if (personal) expect(await stands(`avatar:${personal.id}`), `their Authorizer's (chosen ${chooses}, member ${member})`).toBe(chooses && member);
          if (another) expect(await stands(`avatar:${another.id}`), 'another Authorizer\'s').toBe(false);
          for (const other of others) expect(await stands(`user:${other}`), `${other}'s, for ${owner}'s item`).toBe(false);
          judged++;
        }
      }), options(name, 50));
    process.stderr.write(`[authz properties ${name}] 3: ${judged} owner-only decisions\n`);
  }, 180_000);

  it('4. a task for nobody calls an Authorizer only when Everyone may; its own person always may; Callable by is live', async () => {
    const s = await services(open);
    let judged = 0;
    await fc.assert(fc.asyncProperty(worldSpec, fc.array(callerSpec, { minLength: 1, maxLength: 2 }), fc.array(mutation, { maxLength: 2 }),
      async (spec, avatars, changes) => {
        const world = await buildWorld(s, spec);
        const made: string[] = [];
        for (const a of avatars) {
          const callableBy = a.callableBy.map((selector) => selector.startsWith('user:') ? `user:${world.people[Number(selector.slice(5)) % world.people.length]}`
            : selector.startsWith('team:') ? (world.teams[Number(selector.slice(5))] ? `team:${world.teams[Number(selector.slice(5))]}` : '@project') : selector);
          const avatar = await makeAvatar(s, world, world.people[a.by % world.people.length]!, world.projects[a.project % world.projects.length]!,
            { callableBy: [...new Set(callableBy)] });
          if (avatar) made.push(avatar.id);
        }
        // Callers: every person's task and sub-task, and a task for nobody in each project; principals resolved once, as a turn's are.
        const callers: Array<{ projectId: string; principal: NonNullable<Awaited<ReturnType<AuthorizationEngine['principal']>>> }> = [];
        for (const task of world.tasks) {
          const turn = await turnToken(s, world, task.id).catch(() => undefined);
          const principal = turn && await s.engine.principal(turn.token);
          if (principal) callers.push({ projectId: task.projectId, principal });
        }
        for (const projectId of world.projects) callers.push({ projectId, principal: (await s.engine.principal((await noPersonTask(s, world, projectId)).token))! });
        const check = async (label: string) => {
          for (const id of made) {
            const avatar = (await s.store.getAvatar(id))!;
            for (const caller of callers) {
              const decision = await s.engine.authorize(caller.principal, { kind: 'call-avatar', avatar, projectId: caller.projectId } as never);
              const person = caller.principal.person;
              const expected = caller.projectId === avatar.projectId && await callableOracle(s, world, avatar, person);
              judged++;
              expect(decision.allow, `${label}: ${caller.principal.kind} for ${person ?? 'nobody'} calling ${JSON.stringify(avatar.callableBy)} (own person ${avatar.ownerUserId}): ${JSON.stringify(decision.reasons)}`).toBe(expected);
              if (!person) expect(decision.allow).toBe(avatar.callableBy.includes('@everyone') && caller.projectId === avatar.projectId);
              if (caller.projectId === avatar.projectId) expect(await avatarCallableBy(s.store, avatar, person)).toBe(expected);
            }
          }
        };
        await check('as made');
        for (const change of changes) { const what = await mutate(s, world, change); if (what) await check(`after ${what}`); }
      }), options(name, 50));
    process.stderr.write(`[authz properties ${name}] 4: ${judged} Authorizer calls\n`);
  }, 180_000);

  /** A credential request one of a world's tasks asks (of the organization's item, the project's own, or none yet),
   * and everyone who might read it: each person's session and every task's running turn. */
  async function credentialAsk(s: Services, spec: WorldSpec, asker: number, bound: 'org' | 'project' | 'unbound', changes: Mutation[]) {
    const world = await buildWorld(s, spec);
    if (!world.tasks.length) return undefined;
    const asking = world.tasks[asker % world.tasks.length]!;
    const vault = new VaultItems(s.store, undefined, undefined, world.organizationId);
    const asked = await vault.request({ taskId: asking.id, projectId: asking.projectId, caps: [], mode: 'use',
      ...(bound === 'org' ? { itemId: world.orgItem.id } : bound === 'project' ? { itemId: world.projectItem.id } : { domain: 'unknown.example' }) });
    if (!asked.requestId) return undefined; // granted outright (its policy or its grant): nothing to decide
    for (const change of changes) await mutate(s, world, change);
    const request = (await vault.requests()).find((candidate) => candidate.id === asked.requestId)!;
    const readers: Array<{ label: string; token: string; role: 'person' | 'asking' | 'parent' | 'other' }> = [];
    for (const person of world.people) readers.push({ label: `session ${person}`, token: await world.session(person, asking.projectId), role: 'person' });
    for (const task of world.tasks) {
      const turn = await turnToken(s, world, task.id).catch(() => undefined);
      const role = task.id === asking.id ? 'asking' : task.id === asking.parentId ? 'parent' : 'other';
      if (turn) readers.push({ label: `${role} agent ${task.id}`, token: turn.token, role });
    }
    const can = (token: string, capability: string, scope: Record<string, string> = {}) =>
      s.engine.can(token, capability, { organizationId: world.organizationId, ...scope });
    return { world, asking, request, readers, can };
  }

  it.skipIf(postgres)('5. "shown" equals "works": credentialDecisionView\'s buttons are the engine\'s approve/deny/dismiss', async () => {
    const s = await services(open);
    let judged = 0;
    await fc.assert(fc.asyncProperty(worldSpec, fc.nat(5), fc.constantFrom('org' as const, 'project' as const, 'unbound' as const), fc.array(mutation, { maxLength: 1 }),
      async (spec, asker, bound, changes) => {
        const ask = await credentialAsk(s, spec, asker, bound, changes);
        if (!ask) return;
        const { world, asking, request, readers, can } = ask;
        for (const reader of readers) {
          const record = await s.tokens.verify(reader.token);
          if (!record) continue;
          const view = await s.api.credentialDecisionView(reader.token, record, request, world.organizationId);
          const principal = await s.engine.principalOf(record, reader.token);
          const judge = async (verb: 'approve' | 'deny' | 'dismiss') => (await s.engine.authorize(principal,
            { kind: 'decide-request', type: 'credential', request, organizationId: world.organizationId, verb } as never)).allow;
          judged++;
          expect({ approve: !!view.mayApprove, deny: !!view.mayDeny, dismiss: !!view.mayDismiss }, reader.label)
            .toEqual({ approve: await judge('approve'), deny: await judge('deny'), dismiss: await judge('dismiss') });
          // And what that is, from the capabilities alone (not the rule's code):
          const decides = await can(reader.token, 'credential:read') && (await can(reader.token, 'credential:write')
            || await can(reader.token, PROJECT_OWNER_CAPABILITY, { projectId: asking.projectId }));
          const reveals = bound === 'org' ? await can(reader.token, 'credential:reveal')
            : bound === 'project' ? await can(reader.token, 'credential:reveal') || await can(reader.token, PROJECT_OWNER_CAPABILITY, { projectId: world.projectItem.ownerProjectId! })
            : true;
          expect(!!view.mayApprove, `${reader.label} approve`).toBe(decides && reveals);
          expect(!!view.mayDeny, `${reader.label} deny`).toBe(decides || reader.role === 'parent');
          if (reader.role === 'asking') expect(!!view.mayDismiss, 'its own request').toBe(false);
        }
      }), options(name, 20));
    process.stderr.write(`[authz properties ${name}] 5: ${judged} request views\n`);
  }, 180_000);

  /**
   * 5b. The asking task's parent may decline its sub-task's vault request (SPEC §8.2; a decline widens nothing),
   * whatever it holds in the vault. Found as a shadow disagreement (seed 20261203; minimal): an Administrator
   * makes a Viewer task and a sub-task of it; the sub-task asks for the organization's item; the parent's turn
   * was shown no Deny — the engine's credential rule refused anyone without credential:read before its parent
   * step, while the legacy view showed Deny (and the legacy route refused it: an old disagreement of its own).
   * Fixed in the rule (rules/requests.ts): the parent step comes first, so view and route both allow it.
   */
  it.skipIf(postgres)('5b. a parent without credential:read may decline its sub-task\'s vault request', async () => {
    const s = await services(open);
    const parentOfViewer = worldSpec.map((spec) => ({ ...spec, tasks: [{ by: 0, project: 0, level: 'viewer' as const, scope: 'projects' as const, sub: true }, ...spec.tasks] }));
    try {
      await fc.assert(fc.asyncProperty(parentOfViewer, fc.constantFrom('org' as const, 'project' as const, 'unbound' as const), async (spec, bound) => {
        const ask = await credentialAsk(s, spec, 1, bound, []);
        if (!ask) return;
        for (const reader of ask.readers.filter((candidate) => candidate.role === 'parent')) {
          const record = (await s.tokens.verify(reader.token))!;
          const view = await s.api.credentialDecisionView(reader.token, record, ask.request, ask.world.organizationId);
          expect(!!view.mayDeny, `${reader.label} declining its sub-task's request`).toBe(true);
        }
      }), options(name, 20));
    } finally {
      const found = takeDisagreements();
      expect(found.map((outcome) => outcome.site)).toEqual([]);
    }
  }, 180_000);

  /**
   * 5c. Shown = works for an app's question (decide-request `elicitation`): for every reader — people, every task's
   * agent (the asking one too), an Avatār's decide and do forks — the card's `mayDecide` (GET …/elicitations) is
   * what Accept then does (POST), explain says the same for Decline as the route does, and a person's "You" item
   * shows what their card shows (an agent's none: a "You" item is a person's ask).
   */
  it.skipIf(postgres)('5c. "shown" equals "works": an app\'s question — the card\'s mayDecide is what Accept and Decline do', async () => {
    const s = await services(open);
    const gateway = await gatewayOf(s);
    let judged = 0, acceptedOk = 0, declinedOk = 0;
    try {
      await fc.assert(fc.asyncProperty(worldSpec, elicitationShape, async (spec, shape) => {
        const world = await buildWorld(s, spec);
        if (!world.tasks.length) return;
        const asking = world.tasks[shape.asker % world.tasks.length]!;
        const avatar = await makeAvatar(s, world, world.owner, asking.projectId, { callableBy: ['@everyone'] });
        const accountId = unique('conn_');
        await setElicitationPolicy(s.store, { connectionId: accountId, organizationId: world.organizationId, policy: shape.policy, by: 'user:test', from: 'ask' });
        const deciders: McpElicitation['deciders'] = shape.deciders === 'owner' ? { userId: world.people[shape.owner % world.people.length]! }
          : shape.deciders === 'project' ? { capability: PROJECT_OWNER_CAPABILITY, projectId: asking.projectId } : { capability: 'organization:edit' as never };
        const card = () => elicitationCard(s, world, asking, { deciders, accountId, personOnly: shape.personOnly,
          ...(shape.routed && avatar ? { routed: avatar.id } : {}) });
        for (const reader of await everyReader(s, world, asking.projectId, avatar?.id)) {
          if (!(await s.tokens.verify(reader.token))) continue;
          const accept = await card();
          const listed = await gateway.call('GET', `/api/tasks/${asking.id}/elicitations`, reader.as);
          if (listed.status === 404 || listed.status === 403) continue; // a task it cannot read: nothing shown, nothing to do
          expect(listed.status, `${reader.label}: ${JSON.stringify(listed.body)}`).toBe(200);
          const shown = (listed.body as any[]).find((view) => view.id === accept.id);
          const accepted = await gateway.call('POST', `/api/tasks/${asking.id}/elicitations/${accept.id}`, reader.as,
            { action: 'accept', content: { confirm: true } });
          expect([200, 403], `${reader.label} accept: ${JSON.stringify(accepted.body)}`).toContain(accepted.status);
          expect(shown.mayDecide, `${reader.label} (${JSON.stringify(shape)}): shown ${shown.mayDecide}, accept ${accepted.status} ${JSON.stringify(accepted.body)}`)
            .toBe(accepted.status === 200);
          if (!shown.mayDecide) expect(shown.waitingOn, reader.label).toBeTruthy();
          if (accepted.status === 200) acceptedOk++;
          const decline = await card();
          const todos = await s.api.listTodos(reader.token, asking.id).catch(() => undefined);
          const item = todos?.items.find((candidate: any) => candidate.kind === 'elicitation' && candidate.requestId === decline.id) as any;
          if (item) expect(item.mayDecide, `${reader.label} "You" item`).toBe(reader.kind === 'person' && shown.mayDecide);
          const explained = await gateway.call('GET', `/api/authorization/explain?request=elicitation:${decline.id}&verb=deny&taskId=${asking.id}`, reader.as);
          const declined = await gateway.call('POST', `/api/tasks/${asking.id}/elicitations/${decline.id}`, reader.as, { action: 'decline' });
          expect(explained.body?.allow, `${reader.label} decline: explain ${JSON.stringify(explained.body)}, route ${declined.status}`).toBe(declined.status === 200);
          if (declined.status === 200) declinedOk++;
          for (const id of [accept.id, decline.id]) await s.store.kvDelete(`${ELICITATION_PREFIX}${asking.id}:${id}`);
          judged++;
        }
      }), options(name, 12));
    } finally { await gateway.close(); }
    process.stderr.write(`[authz properties ${name}] 5c: ${judged} readers of app questions (${acceptedOk} accepted, ${declinedOk} declined)\n`);
    expect(acceptedOk).toBeGreaterThan(0);
    expect(declinedOk).toBeGreaterThan(0);
  }, 600_000);

  /**
   * 5d. Shown = works for a task waiting on people (decide-request `confirmation`): for every reader, the task
   * view's Confirm (in Review) or Open PR (a hold) — `humanSignals` — is what the signal then does, and explain
   * agrees; the to-do list's question (`mayDecide`) is the same Confirm in Review, and in a hold who it asks
   * (a question stays with them: #1704).
   */
  it.skipIf(postgres)('5d. "shown" equals "works": a task waiting on people — its Confirm or Open PR, and its question, are what the routes do', async () => {
    const s = await services(open);
    let judged = 0, answered = 0, asMaintainer = 0;
    await fc.assert(fc.asyncProperty(worldSpec, waitShape, async (spec, shape) => {
      const world = await buildWorld(s, spec);
      const { task, publish, projectId } = await waitingTask(s, world, shape);
      for (const reader of await everyReader(s, world, projectId)) {
        const record = await s.tokens.verify(reader.token);
        if (!record) continue;
        await publish();
        const todos = await s.api.listTodos(reader.token, task.id).catch(() => undefined);
        if (!todos) continue; // a task it cannot read
        const question = todos.items.find((item: any) => item.wait && item.kind === 'question') as any;
        expect(question, reader.label).toBeTruthy();
        const shown = (await s.api.getTaskView(reader.token, task.id))?.humanSignals?.[shape.signal];
        expect(shown, reader.label).toBeTruthy();
        const principal = await s.engine.principalOf(record, reader.token);
        const answers = await s.engine.authorize(principal, { kind: 'decide-request', type: 'confirmation', verb: 'approve',
          organizationId: world.organizationId, request: { taskId: task.id }, signal: shape.signal === 'confirm' ? 'confirm' : 'answer' } as never);
        const outcome: 'done' | Error = await s.api.signalTask(reader.token, task.id, shape.signal).then(() => 'done' as const, (error: Error) => error);
        if (outcome !== 'done') expect(outcome instanceof CapabilityError, `${reader.label}: ${outcome.message}`).toBe(true);
        expect(shown!.allow, `${reader.label} (${JSON.stringify(shape)}): shown ${JSON.stringify(shown)}, ${shape.signal} ${outcome === 'done' ? 'done' : outcome.message}`)
          .toBe(outcome === 'done');
        expect(question.mayDecide, `${reader.label} question`).toBe(answers.allow);
        if (!shown!.allow && outcome !== 'done' && /waits? on/i.test(outcome.message)) expect(shown!.waitingOn).toBeTruthy();
        await publish();
        const explained = await s.engine.authorize(principal, { kind: 'decide-request', type: 'confirmation', verb: 'approve',
          organizationId: world.organizationId, request: { taskId: task.id }, signal: shape.signal } as never);
        expect(explained.allow, `${reader.label} explain`).toBe(outcome === 'done');
        if (outcome === 'done') answered++;
        if (shown!.asMaintainer) asMaintainer++;
        judged++;
      }
    }), options(name, 20));
    process.stderr.write(`[authz properties ${name}] 5d: ${judged} readers of waits on people (${answered} answered, ${asMaintainer} as maintainers)\n`);
    expect(answered).toBeGreaterThan(0);
  }, 600_000);

  it.skipIf(postgres)('6. a decision is recorded as the one who decided: an agent\'s principal is its own, never its person\'s (#1071)', async () => {
    const s = await services(open);
    let judged = 0;
    await fc.assert(fc.asyncProperty(worldSpec, callerSpec, async (spec, a) => {
      const world = await buildWorld(s, spec);
      const avatar = await makeAvatar(s, world, world.people[a.by % world.people.length]!, world.projects[0]!, { callableBy: ['@everyone'] });
      const bearers: Array<{ token: string; expect: (principal: { kind: string; id: string; person?: string; interactive: boolean }) => void }> = [];
      for (const person of world.people) bearers.push({ token: await world.session(person), expect: (p) => {
        expect(p).toMatchObject({ kind: 'person', id: `user:${person}`, person, interactive: true });
      } });
      for (const task of world.tasks) {
        const turn = await turnToken(s, world, task.id).catch(() => undefined);
        if (turn) bearers.push({ token: turn.token, expect: (p) => {
          expect(p.id).toBe(`task-agent:${task.id}:do`);
          expect(p.interactive).toBe(false);
          expect(p.kind).toBe('task-agent');
          expect(p.person).toBe(task.person);
        } });
      }
      if (avatar) for (const calledFor of [world.people[0]!, undefined]) {
        const fork = await avatarFork(s, avatar.id, world.projects[0]!, calledFor, 'decide');
        bearers.push({ token: await forkToken(s, world, avatar.id, fork.id), expect: (p) => {
          expect(p).toMatchObject({ kind: 'avatar', id: `avatar:${avatar.id}`, interactive: false });
        } });
      }
      const nobody = await noPersonTask(s, world, world.projects[0]!);
      bearers.push({ token: nobody.token, expect: (p) => expect(p).toMatchObject({ kind: 'no-person-task', id: `task-agent:${nobody.task.id}:do` }) });
      const { decidingPrincipal } = await import('../src/platform/decision-maker.js');
      for (const bearer of bearers) {
        const principal = (await s.engine.principal(bearer.token))!;
        bearer.expect(principal);
        if (principal.kind !== 'person') expect(principal.id.startsWith('user:')).toBe(false);
        // The one place decisions are recorded (decidingPrincipal) says the same.
        expect(decidingPrincipal(principal.token)).toBe(principal.id);
        judged++;
      }
    }), options(name, 40));
    process.stderr.write(`[authz properties ${name}] 6: ${judged} principals\n`);
  }, 180_000);

  it.skipIf(postgres)('7. the engine never allows more than TokenAuthority.check for a plain capability', async () => {
    const s = await services(open);
    let judged = 0;
    await fc.assert(fc.asyncProperty(worldSpec, fc.array(mutation, { maxLength: 2 }), fc.subarray(PROBES, { minLength: 2, maxLength: 4 }),
      fc.subarray([0, 1, 2, 3, 4, 5], { minLength: 2, maxLength: 3 }), async (spec, changes, probes, scopeKinds) => {
        const world = await buildWorld(s, spec);
        const bearers: string[] = [];
        for (const person of world.people) bearers.push(await world.session(person), await world.session(person, world.projects[0]));
        for (const task of world.tasks) { const turn = await turnToken(s, world, task.id).catch(() => undefined); if (turn) bearers.push(turn.token); }
        bearers.push((await noPersonTask(s, world, world.projects[0]!)).token);
        const all = [{}, { organizationId: world.organizationId }, ...world.projects.map((projectId) => ({ projectId })),
          ...world.tasks.slice(0, 2).map((task) => ({ taskId: task.id }))];
        const scopes = scopeKinds.map((index) => all[index % all.length]!);
        const compare = async () => {
          for (const bearer of bearers) for (const capability of probes) for (const scope of scopes) {
            const engine = await s.engine.authorize(bearer, capability as never, scope);
            const token = await s.tokens.check(bearer, capability as never, scope);
            judged++;
            expect(engine.allow, `${capability} in ${JSON.stringify(scope)}`).toBe(token.ok);
            expect((await s.engine.check(bearer, capability as never, scope)).ok).toBe(token.ok);
          }
        };
        await compare();
        for (const change of changes) if (await mutate(s, world, change)) await compare();
      }), options(name, 12));
    process.stderr.write(`[authz properties ${name}] 7: ${judged} capability checks\n`);
  }, 180_000);

  it.skipIf(postgres)('8. a sub-task never exceeds its parent (its authority and its scope), whatever the parent loses', async () => {
    const s = await services(open);
    let judged = 0;
    const withSubTasks = worldSpec.map((spec) => ({ ...spec, tasks: spec.tasks.map((task) => ({ ...task, sub: true })) }));
    await fc.assert(fc.asyncProperty(withSubTasks, fc.option(fc.subarray(['task:signal', 'review:approve', 'github:actions:write'], { minLength: 1 }), { nil: undefined }),
      fc.array(mutation, { maxLength: 2 }), async (spec, approved, changes) => {
        const world = await buildWorld(s, spec);
        // Approved for a parent since (a permission request): its sub-task holds it through the parent.
        const first = world.tasks.find((task) => !task.parentId);
        if (approved && first) await s.store.kvSet(`permission:grant:${first.id}`, JSON.stringify({ do: approved }));
        const check = async (label: string) => {
          for (const child of world.tasks.filter((task) => task.parentId)) {
            const parent = await taskAuthorityNow(s.store, s.authorization, (await s.store.getTask(child.parentId!))!);
            const own = await taskAuthorityNow(s.store, s.authorization, (await s.store.getTask(child.id))!);
            for (const capability of own.capabilities)
              expect(allows(parent.capabilities, capability), `${label}: sub-task ${child.id} holds ${capability}, its parent not`).toBe(true);
            if (parent.scope !== 'organization' && parent.scope !== 'global') {
              expect(own.scope === 'organization' || own.scope === 'global', `${label}: scope`).toBe(false);
              for (const projectId of own.projectIds ?? []) expect([...(parent.projectIds ?? []), child.projectId]).toContain(projectId);
            }
            judged++;
          }
        };
        await check('as made');
        for (const change of changes) { const what = await mutate(s, world, change); if (what) await check(`after ${what}`); }
      }), options(name, 60));
    process.stderr.write(`[authz properties ${name}] 8: ${judged} sub-tasks\n`);
  }, 180_000);

  it.skipIf(postgres)('9. an Authorizer\'s fork never exceeds the Authorizer, nor the Authorizer\'s backing person now', async () => {
    const s = await services(open);
    let judged = 0;
    await fc.assert(fc.asyncProperty(worldSpec, callerSpec, fc.constantFrom(...LEVELS), fc.array(mutation, { maxLength: 2 }),
      async (spec, a, level, changes) => {
        const world = await buildWorld(s, spec);
        const backer = world.people[a.by % world.people.length]!;
        const projectId = world.projects[a.project % world.projects.length]!;
        const avatar = await makeAvatar(s, world, backer, projectId, { callableBy: ['@everyone'] }, level);
        if (!avatar) return;
        // Forks people start (their own sessions), and the decision forks tavya starts.
        const forks: string[] = [];
        for (const person of world.people) {
          const fork = await s.api.createTask(await world.session(person, projectId), { projectId, workflow: 'just-do', draft: true, prompt: 'help',
            params: { 'agent:do': { provider: 'mock', resumeFrom: { taskId: avatar.id, role: 'do' } } } }).catch(() => undefined);
          if (fork && (fork.params._authorization as { principal?: string } | undefined)?.principal === `avatar:${avatar.id}`) forks.push(fork.id);
        }
        forks.push((await avatarFork(s, avatar.id, projectId, world.people[0], 'decide')).id);
        const check = async (label: string) => {
          const record = (await s.store.getAvatar(avatar.id))!;
          const avatarNow = await avatarAuthorizationCapabilities(s.store, s.authorization, record, projectId);
          const backerNow = await personCaps(s, world, backer, projectId);
          for (const forkId of forks) {
            const now = await taskAuthorityNow(s.store, s.authorization, (await s.store.getTask(forkId))!);
            for (const capability of now.capabilities) {
              expect(allows(avatarNow, capability), `${label}: fork holds ${capability} beyond its Authorizer`).toBe(true);
              expect(allows(backerNow, capability), `${label}: fork holds ${capability} beyond ${backer}, who backs the Authorizer`).toBe(true);
            }
            judged++;
          }
        };
        await check('as made');
        for (const change of changes) { const what = await mutate(s, world, change); if (what) await check(`after ${what}`); }
      }), options(name, 30));
    process.stderr.write(`[authz properties ${name}] 9: ${judged} forks\n`);
  }, 180_000);

  it('10. only an Authorizer\'s forks share its budget pool, never a task it merely approved (#1189, generalized)', async () => {
    const s = await services(open);
    let judged = 0;
    const shape = fc.record({ principal: fc.constantFrom('avatar', 'other-avatar', 'person', 'none'), forks: fc.constantFrom('avatar', 'other-avatar', 'none'),
      child: fc.boolean() });
    await fc.assert(fc.asyncProperty(fc.array(shape, { minLength: 1, maxLength: 5 }), async (shapes) => {
      const organization = await s.store.createOrganization({ name: unique('Org'), ownerUserId: unique('own') });
      const projectId = (await s.store.createProject(unique('P'), {}, organization.id)).id;
      const make = (title: string, params: Record<string, unknown>, parentTaskId?: string) => s.store.createTask({ projectId, title, workflow: 'just-do',
        workflowVersion: '1', ...(parentTaskId ? { parentTaskId } : {}), params: { prompt: '', ...params } });
      const avatar = await make('Atlas', { draft: true, avatar: { callableBy: ['@project'] } });
      const other = await make('Hermes', { draft: true, avatar: { callableBy: ['@project'] } });
      const id = (which: string) => which === 'avatar' ? avatar.id : which === 'other-avatar' ? other.id : undefined;
      for (const shape of shapes) {
        const principal = shape.principal === 'person' ? 'user:dana' : id(shape.principal) ? `avatar:${id(shape.principal)}` : undefined;
        const forks = id(shape.forks);
        const task = await make('Task', { ...(forks ? { 'agent:do': { resumeFrom: { taskId: forks, role: 'do' } } } : {}),
          _authorization: { capabilities: ['use-card:*'], ...(principal ? { principal } : {}) } });
        const isFork = !!forks && principal === `avatar:${forks}`;
        const family = await s.store.paymentBudgetFamily(task.id);
        expect(family.ancestorIds, JSON.stringify(shape)).toEqual(isFork ? [forks] : []);
        expect((await s.store.paymentBudgetFamily(avatar.id)).taskIds.includes(task.id)).toBe(isFork && forks === avatar.id);
        if (shape.child) {
          const child = await make('Sub-task', { _authorization: { capabilities: ['use-card:*'] } }, task.id);
          expect((await s.store.paymentBudgetFamily(child.id)).ancestorIds).toEqual(isFork ? [task.id, forks] : [task.id]);
        }
        judged++;
      }
    }), options(name, 100));
    process.stderr.write(`[authz properties ${name}] 10: ${judged} budget families\n`);
  }, 120_000);
});

// ── Running turns and revocation ─────────────────────────────────────────────────

interface RunningTurn { task: BuiltTask; token: string; beyond: string[]; before: Map<string, boolean>; foreign: string; beforeForeign: Map<string, boolean> }

/** Every person's task with a turn running: its token minted, and each probe checked once (as a turn would) —
 * in its project, and on a task of someone else's there (the organization owner's). */
async function runningTurns(s: Services, world: World): Promise<RunningTurn[]> {
  const turns: RunningTurn[] = [];
  const foreign = new Map<string, string>();
  for (const projectId of world.projects) foreign.set(projectId, (await s.store.createTask({ projectId, title: 'Someone else\'s', workflow: 'just-do',
    workflowVersion: '1', createdBy: { kind: 'user', userId: world.owner }, params: { prompt: 'theirs' } })).id);
  for (const task of world.tasks) {
    const turn = await turnToken(s, world, task.id).catch(() => undefined);
    if (!turn) continue;
    const before = new Map<string, boolean>(), beforeForeign = new Map<string, boolean>();
    const other = foreign.get(task.projectId)!;
    for (const capability of probesOf(world)) before.set(capability, (await s.engine.check(turn.token, capability as never, { projectId: task.projectId })).ok);
    for (const capability of OWN_TASK_PROBES)
      beforeForeign.set(capability, (await s.engine.check(turn.token, capability as never, { projectId: task.projectId, taskId: other })).ok);
    turns.push({ task, token: turn.token, beyond: turn.beyond, before, foreign: other, beforeForeign });
  }
  return turns;
}

/** The probes a task's own work needs (task:manage-own covers them on its own tasks only). */
const OWN_TASK_PROBES = PROBES.filter((capability) => OWN_TASK_CAPABILITIES.has(capability));

/** What `person` holds (or could grant) of `capability` in `projectId`, now. In the project (not on a given task),
 * task:manage-own counts for a task capability: on their own tasks they still have it. */
async function personHolds(s: Services, world: World, person: string, projectId: string, capability: string, onTask = false): Promise<boolean> {
  if (await s.store.kvGet(`account-closed:${person}`)) return false;
  if (!(await s.store.hasOrganizationMembershipAsync(world.organizationId, person))) return false;
  if (isCredential(capability)) return couldGrantCredential(s, world, person, projectId, capability);
  const held = await personCaps(s, world, person, projectId);
  return allows(held, capability) || (!onTask && OWN_TASK_CAPABILITIES.has(capability) && allows(held, 'task:manage-own'));
}

/** Invariant 2 after one revocation: what the person lost, each task and each running turn lost at the next check. */
async function assertRevoked(s: Services, world: World, turns: RunningTurn[], what: string,
  options: { credentials: boolean; foreign?: boolean }): Promise<number> {
  const owner = (await s.engine.principal(await world.session(world.owner)))!;
  let lost = 0;
  for (const turn of turns) {
    const others = new Set(await approvedByOthers(s, world, turn.task.id));
    const withdrawn = await s.tokens.verify(turn.token) === undefined;
    // Its own delegation withdrawn, its person's account closed or removed from the organization: the token itself is dead.
    // (Withdrawing a parent's delegation leaves a sub-task's, which is handed up: Store.revokeHumanDelegations.)
    if (what === `revoked ${turn.task.id}'s delegation` || what === `closed ${turn.task.person}'s account`
      || what === `removed ${turn.task.person} from the organization`) {
      expect(withdrawn, `${what}: ${turn.task.id}'s running turn still verifies`).toBe(true);
    }
    for (const capability of probesOf(world)) {
      if (!options.credentials && isCredential(capability)) continue;
      if (!turn.before.get(capability) || others.has(capability)) continue;
      if (await personHolds(s, world, turn.task.person, turn.task.projectId, capability)) continue;
      lost++;
      const task = (await s.store.getTask(turn.task.id))!;
      const now = await taskAuthorityNow(s.store, s.authorization, task);
      if (!withdrawn) {
        // The next turn holds what its delegation lets it: never a capability its person lost.
        expect(allows(now.capabilities, capability), `${what}: ${task.id}'s next turn still holds ${capability}`).toBe(false);
        expect((await taskCan(s, owner, task.id, capability)).allow, `${what}: task-can ${capability}`).toBe(false);
      }
      const check = await s.engine.check(turn.token, capability as never, { projectId: turn.task.projectId });
      expect(check.ok, `${what}: ${task.id}'s running turn still holds ${capability} (beyondPerson: ${turn.beyond.includes(capability)})`).toBe(false);
    }
    // On someone else's task: what its person may do there now (task:manage-own does not reach it).
    if (options.foreign) for (const capability of OWN_TASK_PROBES) {
      if (!turn.beforeForeign.get(capability) || others.has(capability)) continue;
      if (await personHolds(s, world, turn.task.person, turn.task.projectId, capability, true)) continue;
      lost++;
      const check = await s.engine.check(turn.token, capability as never, { projectId: turn.task.projectId, taskId: turn.foreign });
      expect(check.ok, `${what}: ${turn.task.id}'s running turn still holds ${capability} on someone else's task`).toBe(false);
    }
  }
  return lost;
}

// ── The eight bugs of the week, as fixed examples ───────────────────────────────────

describe('the eight bugs of the week (fixed examples)', () => {
  /** An organization: its owner (Super-administrator), an Administrator, a Developer; a CEO task, a lead it made, and the lead's sub-task. */
  async function organization() {
    const s = await services(() => storeBackends[0]!.open());
    const { store, authorization, tokens, api } = s;
    store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }, { id: 'admin', name: 'Grace Admin' }, { id: 'dev', name: 'Dana Dev' }]);
    const org = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const site = await store.createProject('Site', {}, org.id);
    const apps = await store.createProject('Apps', {}, org.id);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', org.id);
    for (const userId of ['admin', 'dev']) await store.setOrganizationMembership(org.id, userId, 'member');
    await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(org.id), profileId: 'administrator' });
    for (const project of [site, apps]) await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    const session = async (userId: string, projectId?: string) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, projectId, org.id), projectId, undefined, org.id)).token;
    const view = (taskId: string) => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
    const ownerCaps = await authorization.capabilities('user:owner', apps.id, org.id);
    const devCaps = await authorization.capabilities('user:dev', site.id, org.id);
    const ceo = await store.createTask({ projectId: apps.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run it', _authorization: { level: 'superadmin', scope: 'organization',
        organizationId: org.id, principal: 'user:owner', capabilities: ownerCaps } } });
    const lead = await store.createTask({ projectId: site.id, title: 'Lead', workflow: 'software-dev', workflowVersion: '1.30.0', parentTaskId: ceo.id,
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' }, params: { prompt: 'lead', _authorization: { level: 'developer', scope: 'projects',
        projectIds: [site.id, apps.id], organizationId: org.id, principal: 'user:owner', capabilities: devCaps } } });
    const child = await store.createTask({ projectId: site.id, title: 'Child', workflow: 'software-dev', workflowVersion: '1.30.0', parentTaskId: lead.id,
      createdBy: { kind: 'task-agent', taskId: lead.id, role: 'do' }, params: { prompt: 'child',
        _authorization: { profileId: DELEGATED_PROFILE, principal: `task:${lead.id}`, capabilities: devCaps } } });
    for (const task of [ceo, lead, child]) await view(task.id);
    const agentOf = async (taskId: string, caps: string[], scope: { projectId?: string; projectIds?: string[] } = {}) =>
      (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner', organizationId: org.id, ...scope,
        ceiling: caps, grantorCaps: caps })).token;
    const ask = async () => (await api.requestPermission(await agentOf(child.id, [...devCaps, 'task:escalate'], { projectIds: [site.id, apps.id] }),
      { capabilities: ['github:actions:write'], reason: 'Build the iOS app on CI.' })).requestId!;
    return { ...s, org, site, apps, session, view, ownerCaps, devCaps, ceo, lead, child, agentOf, ask };
  }

  it('#1071: a decision is recorded as the agent that took it, not the person it acts for', async () => {
    const f = await organization();
    const id = await f.ask();
    // The CEO's agent acts for the owner (its token's principal is user:owner), and holds the permission organization-wide.
    const ceo = await f.agentOf(f.ceo.id, f.ownerCaps);
    const principal = (await f.engine.principal(ceo))!;
    expect(principal).toMatchObject({ kind: 'task-agent', id: `task-agent:${f.ceo.id}:do`, person: 'owner', interactive: false });
    const decided = await f.api.resolvePermissionRequest(ceo, { organizationId: f.org.id, requestId: id, action: 'approve' });
    expect(decided.resolution!.by).toBe(`task-agent:${f.ceo.id}:do`);
    expect(decided.resolution!.by).not.toBe('user:owner');
    // Owner-only items follow the same principal: the owner's agent is not the owner.
    expect((await f.engine.authorize(principal, { kind: 'decide-personal', owner: 'owner', organizationId: f.org.id } as never)).allow).toBe(false);
    expect((await f.engine.authorize(await f.session('owner'), { kind: 'decide-personal', owner: 'owner', organizationId: f.org.id } as never)).allow).toBe(true);
  });

  it('#1081: a person\'s grant is live, not a 30-day clock (a lapsed delegation is re-made while they act; never once withdrawn)', async () => {
    const f = await organization();
    const task = await f.api.createTask(await f.session('dev', f.site.id), { projectId: f.site.id, workflow: 'just-do', prompt: 'deploy', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.site.id] } });
    const delegationId = (task.params._authorization as { delegationId: string }).delegationId;
    // No clock: the delegation it was given holds with no expiry a turn could reach.
    const row = await f.store.humanDelegationRow(delegationId);
    expect(row!.expiresAt - Date.now()).toBeGreaterThan(365 * 24 * 60 * 60 * 1000);
    // Deleted by the old 30-day sweep: its next turn re-makes it, and acts for Dana with what Dana holds now.
    await (f.store as any).db.prepare('DELETE FROM human_delegations WHERE id=?').run(delegationId);
    expect(await f.tokens.withdrawal(delegationId)).toBe('lapsed');
    const world = { organizationId: f.org.id } as World;
    const turn = await turnToken(f, world, task.id);
    expect((await f.store.getTask(task.id))!.params._authorization).not.toMatchObject({ delegationId });
    expect((await f.engine.principal(turn.token))).toMatchObject({ kind: 'task-agent', person: 'dev' });
    expect((await f.engine.check(turn.token, 'task:create', { projectId: f.site.id })).ok).toBe(true);
    // Live, both ways: lowered to Viewer, the same turn loses what Dana lost at its next check, and so does the next turn.
    await f.authorization.revoke('system:test', 'user:dev', projectScope(f.site.id));
    await f.authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(f.site.id), profileId: 'viewer' });
    expect((await f.engine.check(turn.token, 'task:create', { projectId: f.site.id })).ok).toBe(false);
    expect((await taskCan(f, (await f.engine.principal(await f.session('owner')))!, task.id, 'task:create')).allow).toBe(false);
    // Withdrawn by hand, a delegation is never re-made.
    const restored = (await f.store.getTask(task.id))!.params._authorization as { delegationId: string };
    await f.tokens.revokeTaskDelegation(task.id);
    expect(await f.tokens.withdrawal(restored.delegationId)).toBe('revoked');
    await expect(turnToken(f, world, task.id)).rejects.toThrow();
  });

  it('#1093: anyone who holds the permission may decide a request for it, not only those it was routed to', async () => {
    const f = await organization();
    const id = await f.ask();
    const stored = (await new PermissionRequests(f.store, f.org.id).requests({ taskId: f.child.id })).find((request) => request.id === id)!;
    expect(stored.recipients ?? []).not.toContain('admin');
    const admin = await f.session('admin');
    const asAdmin = (await f.engine.principal(admin))!;
    const decides = (verb: string) => f.engine.authorize(asAdmin, { kind: 'decide-request', type: 'permission', request: stored,
      task: f.child, organizationId: f.org.id, verb } as never);
    expect((await decides('approve')).allow).toBe(true);
    const [shown] = await f.api.listPermissionRequests(admin, { organizationId: f.org.id, taskId: f.child.id });
    expect(shown).toMatchObject({ mayApprove: true, mayDeny: true });
    // Someone who does not hold it is refused, told who can, and shown no button.
    const dev = await f.session('dev', f.site.id);
    const [devView] = await f.api.listPermissionRequests(dev, { organizationId: f.org.id, taskId: f.child.id });
    expect(devView).toMatchObject({ mayApprove: false, mayDeny: false });
    await expect(f.api.resolvePermissionRequest(dev, { organizationId: f.org.id, requestId: id, action: 'approve' })).rejects.toThrow(/Grace Admin/);
    expect(await f.api.resolvePermissionRequest(admin, { organizationId: f.org.id, requestId: id, action: 'approve' }))
      .toMatchObject({ status: 'granted', resolution: { by: 'user:admin' } });
  });

  it('#1160: approving another task\'s project access keeps that task\'s GitHub account, whatever the approver\'s', async () => {
    const f = await organization();
    const owner = (await f.tokens.mintPrincipal('user:owner', ['*'], undefined, undefined, f.org.id)).token;
    const docs = await f.store.createProject('admin_docs', {}, f.org.id);
    const authorized = async (task: TaskRecord, scope: { organizationId?: string; projectIds?: string[] }, account: string, entry: Record<string, unknown>) => {
      const delegation = (await f.tokens.delegateHuman(owner, { taskId: task.id, organizationId: f.org.id, ...scope, externalIdentities: { githubAccountId: account } }))!;
      await f.store.patchTaskParams(task.id, { _authorization: { ...entry, delegationId: delegation.id }, _githubAccountId: account });
      await f.view(task.id);
      return delegation;
    };
    const ceo = await f.store.createTask({ projectId: f.apps.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run it' } });
    await authorized(ceo, { organizationId: f.org.id }, 'tshangdas', { level: 'superadmin', scope: 'organization', organizationId: f.org.id,
      principal: 'user:owner', capabilities: f.ownerCaps });
    const asking = await f.store.createTask({ projectId: f.site.id, title: 'Asks', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'check' } });
    const before = await authorized(asking, { projectIds: [f.site.id] }, 'abhimanyu', { level: 'developer', profileId: 'developer', scope: 'projects',
      projectIds: [f.site.id], organizationId: f.org.id, principal: 'user:owner', capabilities: f.devCaps });
    const agentOf = async (taskId: string, caps: string[], scope: { organizationId?: string; projectIds?: string[] }) => tokensOf(taskId, caps, scope);
    const tokensOf = async (taskId: string, caps: string[], scope: { organizationId?: string; projectIds?: string[] }) => f.tokens.mint({ taskId,
      profileId: 'do', role: 'do', principal: 'user:owner', organizationId: f.org.id, ...scope, ceiling: caps, grantorCaps: caps,
      delegationId: ((await f.store.getTask(taskId))!.params._authorization as { delegationId: string }).delegationId });
    const asked = await f.api.requestPermission((await agentOf(asking.id, [...f.devCaps, 'task:escalate'], { projectIds: [f.site.id] })).token,
      { projectIds: [docs.id], reason: 'Retry the filters.' });
    const ceoAgent = (await agentOf(ceo.id, f.ownerCaps, { organizationId: f.org.id })).token;
    expect((await f.tokens.verify(ceoAgent))?.externalIdentities).toEqual({ githubAccountId: 'tshangdas' });
    // The approver's own account is not the asking task's, and that refuses nothing (githubAccountRefusal, keepsGithubAccountOf).
    const request = (await new PermissionRequests(f.store, f.org.id).requests({ taskId: asking.id })).find((r) => r.id === asked.requestId)!;
    expect((await f.engine.authorize((await f.engine.principal(ceoAgent))!, { kind: 'decide-request', type: 'permission', request,
      task: (await f.store.getTask(asking.id))!, organizationId: f.org.id, verb: 'approve' } as never)).allow).toBe(true);
    expect((await f.api.resolvePermissionRequest(ceoAgent, { organizationId: f.org.id, requestId: asked.requestId!, action: 'approve' })).status).toBe('granted');
    const after = (await f.store.getTask(asking.id))!;
    expect(after.params._githubAccountId).toBe('abhimanyu');
    const stored = after.params._authorization as { projectIds: string[]; delegationId: string };
    expect(stored.projectIds).toEqual([f.site.id, docs.id]);
    expect(stored.delegationId).not.toBe(before.id);
    const turn = await agentOf(asking.id, f.devCaps, { projectIds: [f.site.id, docs.id] });
    expect(turn.record.externalIdentities).toEqual({ githubAccountId: 'abhimanyu' });
    expect((await f.engine.check(turn.token, 'project:read', { projectId: docs.id })).ok).toBe(true);
  });

  it('#1177: an Authorizer call-in mints its own token, and Callable by Everyone covers tasks for nobody', async () => {
    const f = await organization();
    const owner = await f.session('owner', f.site.id);
    const make = (callableBy: string[]) => f.api.createTask(owner, { projectId: f.site.id, workflow: 'just-do', draft: true, title: unique('Judge'),
      prompt: 'You approve.', authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.site.id] }, params: { avatar: { callableBy } } });
    const everyone = (await f.store.getAvatar((await make(['@everyone'])).id))!;
    const project = (await f.store.getAvatar((await make(['@project'])).id))!;
    const world = { organizationId: f.org.id } as World;
    const nobody = await noPersonTask(f, world, f.site.id);
    const forNobody = (await f.engine.principal(nobody.token))!;
    expect(forNobody.kind).toBe('no-person-task');
    expect((await f.engine.authorize(forNobody, { kind: 'call-avatar', avatar: everyone, projectId: f.site.id } as never)).allow).toBe(true);
    expect((await f.engine.authorize(forNobody, { kind: 'call-avatar', avatar: project, projectId: f.site.id } as never)).allow).toBe(false);
    // The asking task's own turn has just ended its token (an ask withdrew it): the call-in still starts its fork, with a token of its own.
    await f.tokens.revokeTaskDelegation(nobody.task.id);
    await f.tokens.revoke(nobody.token);
    expect(await f.tokens.verify(nobody.token)).toBeUndefined();
    const started = await (f.api as any).callAvatar(everyone, 'decide', 'Decide', 'Decide the request.', { taskId: nobody.task.id, type: 'avatar.test', payload: {} });
    expect(started).toBe(true);
    const fork = (await f.store.listTasks(f.site.id)).find((task) => task.params._avatarRole === 'decide'
      && (task.params['agent:do'] as { resumeFrom?: { taskId?: string } } | undefined)?.resumeFrom?.taskId === everyone.id);
    expect(fork?.params._authorization).toMatchObject({ principal: `avatar:${everyone.id}` });
  });

  it('#1188: what the organization\'s Authorizer approves in another project of its organization holds there', async () => {
    const f = await organization();
    const { project: ceoProject } = await f.store.ensureOrganizationCoordinatorProject(f.org.id);
    await f.store.setProjectMembership(ceoProject.id, { kind: 'user', userId: 'owner' }, 'owner');
    const owner = await f.session('owner');
    const { JUDGE_TEMPLATE_ID } = await import('../src/domain/judge.js');
    const judge = await f.api.runStoreTask(owner, f.site.id, JUDGE_TEMPLATE_ID, { scope: 'organization' });
    // A task in Site whose authority the organization's judge approved (as its decision fork stores it).
    const approved = await f.store.createTask({ projectId: f.site.id, title: 'Tune the settings', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'tune', _authorization: { principal: `avatar:${judge.id}`, calledFor: 'owner',
        level: 'maintainer', scope: 'projects', projectIds: [f.site.id], capabilities: await f.authorization.capabilities('user:owner', f.site.id, f.org.id) } } });
    expect((await f.store.getTask(judge.id))!.projectId).not.toBe(f.site.id);
    expect((await authorizingAvatar(f.store, approved, `avatar:${judge.id}`))?.id).toBe(judge.id);
    const reader = (await f.engine.principal(owner))!;
    for (const capability of ['project:read', 'task:read', 'project:settings:write'])
      expect((await taskCan(f, reader, approved.id, capability)).allow, capability).toBe(true);
    // Gone, it backs nothing (fails closed).
    await f.api.deleteTask(owner, judge.id);
    expect((await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(approved.id))!)).capabilities).toEqual([]);
    expect((await taskCan(f, reader, approved.id, 'project:read')).allow).toBe(false);
  });

  it('#1189: only an Authorizer\'s forks share its budget pool, not the tasks it approved', async () => {
    const f = await organization();
    const make = (title: string, params: Record<string, unknown>, parentTaskId?: string) => f.store.createTask({ projectId: f.site.id, title,
      workflow: 'just-do', workflowVersion: '1', ...(parentTaskId ? { parentTaskId } : {}), params: { prompt: '', ...params } });
    const avatar = await make('Atlas', { draft: true, avatar: { callableBy: ['@project'] }, _authorization: { capabilities: ['use-card:*'] } });
    const approved = await make('Approved', { _authorization: { capabilities: ['use-card:*'], principal: `avatar:${avatar.id}`, calledFor: 'dev' } });
    const child = await make('Its sub-task', { _authorization: { capabilities: ['use-card:*'] } }, approved.id);
    const fork = await make('Fork', { 'agent:do': { resumeFrom: { taskId: avatar.id, role: 'do' } },
      _authorization: { capabilities: ['use-card:*'], principal: `avatar:${avatar.id}` } });
    expect(await f.store.paymentBudgetFamily(approved.id)).toEqual({ taskIds: expect.arrayContaining([approved.id, child.id]), ancestorIds: [] });
    expect((await f.store.paymentBudgetFamily(approved.id)).taskIds).toHaveLength(2);
    expect((await f.store.paymentBudgetFamily(avatar.id)).taskIds.sort()).toEqual([avatar.id, fork.id].sort());
    expect((await f.store.paymentBudgetFamily(fork.id)).ancestorIds).toEqual([avatar.id]);
  });

  /**
   * Open item of #1209 (wiki features/permission-engine § Approvals): what someone approved for a task — a
   * request_permission ask, a vault credential "for this task" — is their authority lent to it, so it holds while
   * they could still give it: lowering the approver ends it at the next check, mid-turn too. Before, an approved
   * permission stayed for the task's whole life whatever happened to its approver.
   */
  /**
   * The approver bound for credentials is one rule (approverHoldsNow, task #1215's review): a person's own item
   * approved "for this task" holds while its owner — or the Authorizer they chose — could still decide it, the
   * vault's owner rule (`VaultItems.ownerDecided`), whatever they hold; any other item while its approver could
   * decide it in the item's own project. Found in review: a Developer's approval of their own login read as
   * "can no longer approve it" through `extensionCaps` and the turn's token while the vault's request check
   * said it held, because the bound judged every credential by credential:reveal.
   */
  it('a person\'s own credential approved for a task holds while its owner (or the Authorizer they chose) could decide it', async () => {
    const f = await organization();
    const personal = VaultItems.personal(f.store, undefined, 'dev');
    const login = await personal.save({ type: 'login', label: 'Dev GitHub', domains: ['github.com'], policy: { use: 'ask', reveal: 'ask' } });
    const viaAuthorizer = await personal.save({ type: 'login', label: 'Dev GitLab', domains: ['gitlab.com'], policy: { use: 'ask', reveal: 'ask' } });
    // A task of someone else's (Grace's) uses Dana's logins; Dana is a Developer: no credential:reveal anywhere.
    const task = await f.api.createTask(await f.session('admin', f.site.id), { projectId: f.site.id, workflow: 'just-do', prompt: 'push', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.site.id] } });
    await f.view(task.id);
    // A task's vault, as a gateway request or a turn of it builds one.
    const forTask = () => new VaultItems(f.store, undefined, undefined, f.org.id, undefined, f.site.id, { taskId: task.id });
    const vault = forTask();
    const allow = async (itemId: string, by: string) => {
      const asked = await vault.request({ taskId: task.id, caps: [], itemId, mode: 'use', why: 'push the fix' });
      expect(asked.status).toBe('needs_approval');
      await vault.resolve(asked.requestId!, { action: 'task', by });
      // The one-shot pass the resolve left is spent by the first use.
      expect((await vault.access([], task.id, (await vault.decisionItem(itemId))!, 'use', { consume: true })).status).toBe('granted');
    };
    // Dana allows her GitHub login; the Authorizer she chose allows her GitLab one.
    await allow(login.id, 'user:dev');
    const authorizer = await f.store.createTask({ projectId: f.site.id, title: 'Dana’s Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'Decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'dev' } });
    await f.store.kvSet(personalAvatarKey('dev', f.org.id), authorizer.id);
    await allow(viaAuthorizer.id, `avatar:${authorizer.id}`);

    // A person's own item approved "for this task" is answered by the decided request (never a task extension:
    // `resolve`), which the vault holds by its owner rule; the one rule every approval check shares
    // (`approvalHolds` → `approverHoldsNow`, connected as production connects it) must say the same.
    const holds = async (item: VaultItem, by: string) => {
      const cap = `use-credential:item:${item.id}`;
      const fresh = forTask();
      expect(await fresh.extensionCaps(task.id)).not.toContain(cap);
      return {
        // (Once its owner has left, the organization no longer finds the item: ask with the one Dana saved.)
        vault: (await fresh.access([], task.id, (await fresh.decisionItem(item.id)) ?? item, 'use')).status === 'granted',
        rule: await approvalHolds(f.store, { capability: cap, by, kind: 'credential' }, { taskId: task.id, organizationId: f.org.id }),
      };
    };
    const byAuthorizer = `avatar:${authorizer.id}`;
    expect(await holds(login, 'user:dev')).toEqual({ vault: true, rule: true });
    expect(await holds(viaAuthorizer, byAuthorizer)).toEqual({ vault: true, rule: true });
    // Someone else (an Administrator) answers nothing for Dana's items, by either check.
    expect((await approvalHolds(f.store, { capability: `use-credential:item:${login.id}`, by: 'user:admin', kind: 'credential' },
      { taskId: task.id, organizationId: f.org.id }))).toBe(false);

    // Dana chooses no Authorizer any more: what it allowed ends; what she allowed herself stays.
    await f.store.kvDelete(personalAvatarKey('dev', f.org.id));
    expect(await holds(viaAuthorizer, byAuthorizer)).toEqual({ vault: false, rule: false });
    expect(await holds(login, 'user:dev')).toEqual({ vault: true, rule: true });
    // Dana leaves the organization: her own approval ends too.
    await f.store.deprovisionOrganizationUser(f.org.id, 'dev');
    expect(await holds(login, 'user:dev')).toEqual({ vault: false, rule: false });
  });

  it('a project\'s own credential approved for its task holds while its approver maintains that project', async () => {
    const f = await organization();
    const world = { organizationId: f.org.id } as World;
    await f.store.setOrganizationMembership(f.org.id, 'maint', 'member');
    await f.authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(f.site.id), profileId: 'maintainer' });
    const vault = new VaultItems(f.store, undefined, undefined, f.org.id);
    const key = await vault.save({ type: 'api-key', label: 'Site deploy key', domains: ['deploy.example'], ownerProjectId: f.site.id, policy: { use: 'ask', reveal: 'ask' } });
    const cap = `use-credential:item:${key.id}`;
    const task = await f.api.createTask(await f.session('dev', f.site.id), { projectId: f.site.id, workflow: 'just-do', prompt: 'deploy', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.site.id] } });
    await f.view(task.id);
    const asked = await vault.request({ taskId: task.id, caps: [], itemId: key.id, mode: 'use', why: 'deploy' });
    await vault.resolve(asked.requestId!, { action: 'task', by: 'user:maint' });
    expect((await vault.access([], task.id, (await vault.get(key.id))!, 'use', { consume: true })).status).toBe('granted');
    const nextTurn = async () => allows((await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(task.id))!)).capabilities, cap);
    const turn = await turnToken(f, world, task.id);
    expect(await nextTurn()).toBe(true);
    expect((await new VaultItems(f.store, undefined, undefined, f.org.id).access([], task.id, (await vault.get(key.id))!, 'use')).status).toBe('granted');
    expect((await f.engine.check(turn.token, cap as never, { projectId: f.site.id })).ok).toBe(true);
    // No longer a maintainer of the project that owns it: the approval ends.
    await f.authorization.revoke('system:test', 'user:maint', projectScope(f.site.id));
    await f.authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(f.site.id), profileId: 'developer' });
    expect(await nextTurn()).toBe(false);
    expect((await new VaultItems(f.store, undefined, undefined, f.org.id).access([], task.id, (await vault.get(key.id))!, 'use')).status).toBe('needs_approval');
    expect((await f.engine.check(turn.token, cap as never, { projectId: f.site.id })).ok).toBe(false);
  });

  it('approvals hold while their approver could still give them, mid-turn too', async () => {
    const f = await organization();
    const world = { organizationId: f.org.id } as World;
    const reader = (await f.engine.principal(await f.session('owner')))!;
    const task = await f.api.createTask(await f.session('dev', f.site.id), { projectId: f.site.id, workflow: 'just-do', prompt: 'ship', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.site.id] } });
    await f.view(task.id);
    const wanted = 'project:settings:write';
    expect(allows(await f.authorization.capabilities('user:dev', f.site.id, f.org.id), wanted)).toBe(false);
    const ask = async (capability: string) => (await f.api.requestPermission(await f.agentOf(task.id, [...f.devCaps, 'task:escalate'], { projectId: f.site.id }),
      { capabilities: [capability], reason: 'Set the deploy hook.' })).requestId!;
    // Grace (Administrator) approves it; the owner approves another.
    await f.api.resolvePermissionRequest(await f.session('admin'), { organizationId: f.org.id, requestId: await ask(wanted), action: 'approve' });
    await f.api.resolvePermissionRequest(await f.session('owner'), { organizationId: f.org.id, requestId: await ask('github:actions:write'), action: 'approve' });
    // And, as a Super-administrator, a credential for this task.
    await f.authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(f.org.id), profileId: 'superadmin' });
    const vault = new VaultItems(f.store, undefined, undefined, f.org.id);
    const key = await vault.save({ type: 'api-key', label: 'Deploy key', domains: ['deploy.example'], policy: { use: 'ask', reveal: 'ask' } });
    const credential = `use-credential:item:${key.id}`;
    const asked = await vault.request({ taskId: task.id, caps: [], itemId: key.id, mode: 'use' });
    await vault.resolve(asked.requestId!, { action: 'task', by: 'user:admin' });

    const authorityNow = async () => (await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(task.id))!)).capabilities;
    const turn = await turnToken(f, world, task.id);
    for (const capability of [wanted, 'github:actions:write', credential]) {
      expect(allows(await authorityNow(), capability)).toBe(true);
      expect((await f.engine.check(turn.token, capability as never, { projectId: f.site.id })).ok).toBe(true);
    }
    expect((await taskCan(f, reader, task.id, wanted)).allow).toBe(true);
    // Its first use spends the one-shot pass the approval left; later ones are answered by the approval itself.
    expect((await vault.access(await authorityNow(), task.id, (await vault.get(key.id))!, 'use', { consume: true })).status).toBe('granted');
    expect((await vault.access(await authorityNow(), task.id, (await vault.get(key.id))!, 'use')).status).toBe('granted');

    // Grace becomes a project Viewer: what she approved ends, mid-turn and at the next turn; the owner's stays.
    await f.authorization.revoke('system:test', 'user:admin', organizationScope(f.org.id));
    await f.authorization.grant('system:test', { principalId: 'user:admin', scopeKey: projectScope(f.site.id), profileId: 'viewer' });
    for (const capability of [wanted, credential]) {
      const checked = await f.engine.check(turn.token, capability as never, { projectId: f.site.id });
      expect(checked.ok).toBe(false);
      expect(checked.reason).toMatch(/whoever approved it for this task can no longer grant it/);
      expect(allows(await authorityNow(), capability)).toBe(false);
    }
    expect((await taskCan(f, reader, task.id, wanted)).allow).toBe(false);
    expect((await vault.access(await authorityNow(), task.id, (await vault.get(key.id))!, 'use')).status).toBe('needs_approval');
    expect((await f.engine.check(turn.token, 'github:actions:write' as never, { projectId: f.site.id })).ok).toBe(true);
    expect(allows(await authorityNow(), 'github:actions:write')).toBe(true);
    // Given back, it holds again: nothing was deleted, only bounded.
    await f.authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(f.org.id), profileId: 'administrator' });
    expect((await f.engine.check(turn.token, wanted as never, { projectId: f.site.id })).ok).toBe(true);
  });

  it('#1195: credential grants survive each turn, while their person could still grant them', async () => {
    const f = await organization();
    const vault = new VaultItems(f.store, undefined, undefined, f.org.id);
    const key = await vault.save({ type: 'ssh-key', label: 'Production SSH', domains: ['prod.example'], policy: { use: 'auto', reveal: 'auto' } });
    const cap = `use-credential:item:${key.id}`;
    const task = await f.api.createTask(await f.session('admin', f.site.id), { projectId: f.site.id, workflow: 'just-do', prompt: 'deploy', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.site.id] }, credentialGrants: [cap] });
    const reader = (await f.engine.principal(await f.session('owner')))!;
    const world = { organizationId: f.org.id } as World;
    // A Developer level never holds use-credential:… — the grant is layered on top of it, and each turn keeps it.
    expect(allows((await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(task.id))!)).capabilities, cap)).toBe(true);
    expect((await taskCan(f, reader, task.id, cap)).allow).toBe(true);
    const turn = await turnToken(f, world, task.id);
    expect((await f.engine.check(turn.token, cap as never, { projectId: f.site.id })).ok).toBe(true);
    expect(await vault.covered((await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(task.id))!)).capabilities, task.id, key)).toBe(true);
    // Once the Administrator could no longer grant it (lowered to a project Maintainer), the next turn drops it.
    await f.authorization.revoke('system:test', 'user:admin', organizationScope(f.org.id));
    await f.authorization.grant('system:test', { principalId: 'user:admin', scopeKey: projectScope(f.site.id), profileId: 'maintainer' });
    expect((await taskCan(f, reader, task.id, cap)).allow).toBe(false);
    expect((await f.engine.check((await turnToken(f, world, task.id)).token, cap as never, { projectId: f.site.id })).ok).toBe(false);
  });
});

describe('who decides an app\'s question and a task\'s wait (fixed examples)', () => {
  const twoPeople = (): WorldSpec => ({ projects: 1, teams: [],
    people: [{ grants: ['maintainer'], member: [true], teams: [] }, { grants: ['developer'], member: [true], teams: [] }],
    tasks: [{ by: 2, project: 0, level: 'developer', scope: 'projects', sub: false }, { by: 1, project: 0, level: 'maintainer', scope: 'projects', sub: false }] });

  it('an agent answers an app\'s question only for an approval its account makes automatic, never its own task\'s', async () => {
    const s = await services(() => storeBackends[0]!.open());
    const gateway = await gatewayOf(s);
    try {
      const world = await buildWorld(s, twoPeople());
      const [asking, other] = world.tasks;
      const dev = world.people[2]!;
      s.store.connectUserNames(() => [{ id: dev, name: 'Dana Dev' }]);
      const accountId = unique('conn_');
      await setElicitationPolicy(s.store, { connectionId: accountId, organizationId: world.organizationId, policy: 'auto', by: `user:${dev}`, from: 'ask' });
      const card = () => elicitationCard(s, world, asking!, { deciders: { userId: dev }, accountId });
      const own = (await turnToken(s, world, asking!.id)).token;
      const theirs = (await turnToken(s, world, other!.id)).token;
      const first = await card();
      const mine = await gateway.call('POST', `/api/tasks/${asking!.id}/elicitations/${first.id}`, own, { action: 'accept' });
      expect(mine.status).toBe(403);
      expect(mine.body.error).toBe('This task\'s own agent can\'t answer Mail\'s request: it is the one being checked. It waits for Dana Dev.');
      expect((await gateway.call('GET', `/api/tasks/${asking!.id}/elicitations`, own)).body.find((view: any) => view.id === first.id))
        .toMatchObject({ mayDecide: false, waitingOn: 'Dana Dev' });
      // Another task's agent: Accept (what tavya would send anyway), never Decline.
      expect((await gateway.call('GET', `/api/tasks/${asking!.id}/elicitations`, theirs)).body.find((view: any) => view.id === first.id))
        .toMatchObject({ mayDecide: true });
      const declined = await gateway.call('POST', `/api/tasks/${asking!.id}/elicitations/${first.id}`, theirs, { action: 'decline' });
      expect(declined.status).toBe(403);
      expect(declined.body.error).toMatch(/^Mail's account approves automatically: an agent may only accept its request, with what tavya would send\. Dana Dev can\.$/);
      const explained = await gateway.call('GET', `/api/authorization/explain?request=elicitation:${first.id}&verb=deny`, theirs);
      expect(explained.body).toMatchObject({ allow: false, whoCanGrant: 'Dana Dev' });
      expect((await gateway.call('POST', `/api/tasks/${asking!.id}/elicitations/${first.id}`, theirs, { action: 'accept' })).body)
        .toMatchObject({ status: 'accepted', decidedAs: 'auto' });
      // Its "You" item is a person's ask: no agent decides it there.
      const second = await card();
      const item = (await s.api.listTodos(theirs, asking!.id)).items.find((candidate: any) => candidate.requestId === second.id) as any;
      expect(item).toMatchObject({ mayDecide: false, waitingOn: 'Dana Dev' });
      const own2 = (await s.api.listTodos(await world.session(dev, asking!.projectId), asking!.id)).items.find((candidate: any) => candidate.requestId === second.id);
      expect(own2).toMatchObject({ mayDecide: true });
    } finally { await gateway.close(); }
  }, 120_000);

  it('an Avatār answers an app\'s question as the fork tavya started to decide it, while its account lets it', async () => {
    const s = await services(() => storeBackends[0]!.open());
    const gateway = await gatewayOf(s);
    try {
      const world = await buildWorld(s, twoPeople());
      const [asking] = world.tasks;
      const avatar = (await makeAvatar(s, world, world.owner, asking!.projectId, { callableBy: ['@everyone'] }))!;
      const accountId = unique('conn_');
      await setElicitationPolicy(s.store, { connectionId: accountId, organizationId: world.organizationId, policy: 'avatar', by: 'user:test', from: 'ask' });
      const decide = await forkToken(s, world, avatar.id, (await readingFork(s, avatar.id, asking!.projectId, world.owner, 'decide')).id);
      const doFork = await forkToken(s, world, avatar.id, (await readingFork(s, avatar.id, asking!.projectId, world.owner, 'do')).id);
      expect((await s.tokens.verify(decide))?.caps).toContain('task:read');
      const card = await elicitationCard(s, world, asking!, { deciders: { capability: PROJECT_OWNER_CAPABILITY, projectId: asking!.projectId }, accountId, routed: avatar.id });
      // Any other fork carries the Avatār's principal too, and proves nothing.
      const other = await gateway.call('POST', `/api/tasks/${asking!.id}/elicitations/${card.id}`, doFork, { action: 'accept', content: { confirm: true } });
      expect(other.status).toBe(403);
      expect(other.body.error).toMatch(/^Only Authorizer .+ \(or .+\) can answer Mail's request: its account's answer policy is "Let the Authorizer decide"\./);
      expect((await gateway.call('GET', `/api/authorization/explain?request=elicitation:${card.id}&verb=approve`, decide)).body)
        .toMatchObject({ allow: true, steps: [expect.objectContaining({ rule: 'elicitation.avatar', ok: true })] });
      expect((await gateway.call('POST', `/api/tasks/${asking!.id}/elicitations/${card.id}`, decide, { action: 'accept', content: { confirm: true } })).body)
        .toMatchObject({ status: 'accepted', decidedAs: 'avatar', decidedBy: `avatar:${avatar.id}` });
      // Once the account asks its people again, the Avatār no longer decides.
      const later = await elicitationCard(s, world, asking!, { deciders: { capability: PROJECT_OWNER_CAPABILITY, projectId: asking!.projectId }, accountId, routed: avatar.id });
      await setElicitationPolicy(s.store, { connectionId: accountId, organizationId: world.organizationId, policy: 'ask', by: 'user:test', from: 'avatar' });
      const refused = await gateway.call('POST', `/api/tasks/${asking!.id}/elicitations/${later.id}`, decide, { action: 'accept', content: { confirm: true } });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/^Mail's account no longer lets the Authorizer decide; it waits for .+\.$/);
    } finally { await gateway.close(); }
  }, 120_000);

  it('a maintainer the wait does not name confirms it as a maintainer, recorded so; a developer and the maintainer\'s agent are refused', async () => {
    const s = await services(() => storeBackends[0]!.open());
    const world = await buildWorld(s, twoPeople());
    const [maintainer, dev] = [world.people[1]!, world.people[2]!];
    s.store.connectUserNames(() => [{ id: dev, name: 'Dana Dev' }, { id: maintainer, name: 'Max Maintainer' }]);
    // Waits on the maintainer: the developer is below maintainer, so is told what is missing and who can.
    const theirs = await waitingTask(s, world, { creator: 1, signal: 'confirm', audience: ['@creator'] });
    const devSession = await world.session(dev, world.projects[0]);
    await expect(s.api.signalTask(devSession, theirs.task.id, 'confirm'))
      .rejects.toThrow(/^It waits on Max Maintainer\. To confirm it for them, you need to be a maintainer of this project; .*Max Maintainer.* can\.$/);
    const devView = (await s.api.getTaskView(devSession, theirs.task.id))!;
    expect(devView.humanSignals?.confirm).toEqual({ allow: false, waitingOn: 'Max Maintainer' });
    // Waits on Dana: her maintainer confirms it in one step, shown as such first.
    const { task, publish } = await waitingTask(s, world, { creator: 2, signal: 'confirm', audience: ['@creator'] });
    const session = await world.session(maintainer, world.projects[0]);
    const view = (await s.api.getTaskView(session, task.id))!;
    expect(view.humanSignals?.confirm).toEqual({ allow: true, waitingOn: 'Dana Dev', asMaintainer: true });
    const review = (await s.api.listTodos(session, task.id)).items.find((item: any) => item.kind === 'review') as any;
    expect(review).toMatchObject({ mayDecide: true, asMaintainer: true, waitingOn: 'Dana Dev' });
    const principal = (await s.engine.principal(session))!;
    const explained = await s.engine.explain(principal, await s.engine.authorize(principal, { kind: 'decide-request', type: 'confirmation', verb: 'approve',
      organizationId: world.organizationId, request: { taskId: task.id } } as never));
    expect(explained).toMatchObject({ allow: true });
    // The maintainer's agent stands in for them only where they are named: never by rank.
    const agent = (await turnToken(s, world, world.tasks.find((t) => t.person === maintainer)!.id)).token;
    await expect(s.api.signalTask(agent, task.id, 'confirm')).rejects.toThrow('This is waiting on Dana Dev; only they can answer it.');
    await publish();
    await expect(s.api.signalTask(session, task.id, 'confirm')).resolves.toBeUndefined();
    // Recorded as the maintainer's decision for those it waited on; landing still merges as Dana (#1112: github-pr.test.ts).
    expect((await s.store.eventsSince(task.id, 0)).filter((event) => event.type === 'task.confirmation-voted').at(-1)?.payload)
      .toMatchObject({ userId: maintainer, audience: ['@creator'], satisfied: true, asMaintainer: true });
    expect((await s.store.eventsSince(task.id, 0)).filter((event) => event.type === 'task.transition-requested').at(-1)?.payload)
      .toMatchObject({ signal: 'confirm', by: `user:${maintainer}`, person: `user:${maintainer}` });
  }, 60_000);

  it('a person whose authority over the project is a site-wide grant, not a membership, confirms as a maintainer would', async () => {
    const s = await services(() => storeBackends[0]!.open());
    const world = await buildWorld(s, twoPeople());
    const dev = world.people[2]!;
    // The operator: God everywhere, a member of no organization here (the owner on Niṣāda's tasks, #1704).
    const operator = unique('op');
    await s.authorization.grant('system:test', { principalId: `user:${operator}`, scopeKey: 'global', profileId: 'god' });
    expect(await s.store.organizationMembership(world.organizationId, operator)).toBeFalsy();
    s.store.connectUserNames(() => [{ id: dev, name: 'Dana Dev' }]);
    const { task } = await waitingTask(s, world, { creator: 2, signal: 'confirm', audience: ['@creator'] });
    const session = await world.session(operator, world.projects[0]);
    expect((await s.api.getTaskView(session, task.id))!.humanSignals?.confirm).toEqual({ allow: true, waitingOn: 'Dana Dev', asMaintainer: true });
    await expect(s.api.signalTask(session, task.id, 'confirm')).resolves.toBeUndefined();
    expect((await s.store.eventsSince(task.id, 0)).filter((event) => event.type === 'task.confirmation-voted').at(-1)?.payload)
      .toMatchObject({ userId: operator, asMaintainer: true });
  }, 60_000);

  it('a question stays with the people it asks: a maintainer may open the held proposal, not answer for them', async () => {
    const s = await services(() => storeBackends[0]!.open());
    const world = await buildWorld(s, twoPeople());
    const [maintainer, dev] = [world.people[1]!, world.people[2]!];
    s.store.connectUserNames(() => [{ id: dev, name: 'Dana Dev' }, { id: maintainer, name: 'Max Maintainer' }]);
    const { task } = await waitingTask(s, world, { creator: 2, signal: 'openPr', audience: ['@creator'] });
    const session = await world.session(maintainer, world.projects[0]);
    const question = (await s.api.listTodos(session, task.id)).items.find((item: any) => item.wait) as any;
    expect(question).toMatchObject({ mayDecide: false, waitingOn: 'Dana Dev' });
    expect((await s.api.getTaskView(session, task.id))!.humanSignals?.openPr).toEqual({ allow: true, waitingOn: 'Dana Dev', asMaintainer: true });
    await expect(s.api.signalTask(session, task.id, 'openPr')).resolves.toBeUndefined();
  }, 60_000);
});
