import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { avatarForRole } from '../src/platform/avatars.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import type { AuthorizationSelection, TaskRecord } from '../src/domain/types.js';

/**
 * Who calls an authorized agent (wiki features/avatars § Who calls an authorized agent): Callable
 * by lists people. A task is judged as the person it acts for — the person of
 * its delegation, whose authority it uses — however many agents stand between
 * them, the same when it is made and on every turn after. A fork an authorized agent
 * backs is judged as the person it was forked for, never as the authorized agent's own
 * person; a task tavya started for nobody calls no authorized agent.
 */
async function fixture() {
  const store = await Store.create(':memory:');
  store.connectUserNames(() => [{ id: 'owner', name: 'Olivia Owner' }, { id: 'dev', name: 'Dana Dev' }, { id: 'lead', name: 'Lee Lead' }]);
  await store.claimPersonalOrganization('owner');
  for (const userId of ['dev', 'lead']) await store.setOrganizationMembership('org_personal', userId, 'member');
  const project = await store.createProject('Callers');
  for (const userId of ['dev', 'lead']) await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:lead', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const caps = (principal: string) => authorization.capabilities(principal, project.id, 'org_personal');
  const tokenFor = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`, await caps(`user:${userId}`),
    project.id, undefined, 'org_personal')).token;
  const client = { workflow: {
    getHandle: () => ({ executeUpdate: async (_name: string, opts: { args: unknown[] }) => ({ applied: Object.keys(opts.args[0] as object) }),
      query: async () => [], signal: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const maintainer: AuthorizationSelection = { level: 'maintainer', scope: 'projects', projectIds: [project.id] };
  const developer: AuthorizationSelection = { level: 'developer', scope: 'projects', projectIds: [project.id] };
  const owner = await tokenFor('owner');
  /** The owner's authorized agent: Project maintainer, saved without running. */
  const saveAvatar = async (avatar: Record<string, unknown> = {}, title = 'Atlas', by = 'owner') => api.createTask(
    by === 'owner' ? owner : await tokenFor(by), { projectId: project.id, draft: true,
      title, prompt: `You are ${title}.`, authorization: by === 'owner' ? maintainer : developer, params: { avatar } });
  const forkSpec = (avatarId: string) => ({ 'agent:do': { provider: 'mock', resumeFrom: { taskId: avatarId, role: 'do' } } });
  /** The token a task's main agent works with, minted as a turn mints it:
   * its delegation's person, or — backed by an authorized agent — the authorized agent. */
  const agentToken = async (task: TaskRecord) => {
    const stored = (await store.getTask(task.id))!.params._authorization as { principal?: string; delegationId?: string; capabilities?: string[] };
    const held = stored.capabilities ?? [];
    return (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do',
      principal: stored.principal?.startsWith('avatar:') ? stored.principal : `task-agent:${task.id}:do`,
      projectId: project.id, organizationId: 'org_personal', ceiling: held, grantorCaps: held,
      ...(stored.delegationId ? { delegationId: stored.delegationId } : {}) })).token;
  };
  /** A task at work, so its agent may ask for things. */
  const atWork = async (task: TaskRecord) => store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow,
    stage: 'do', status: 'active', messages: [], actions: [], state: {} } as any);
  return { store, project, authorization, tokens, tokenFor, api, maintainer, developer, owner, saveAvatar, forkSpec, agentToken, atWork };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const principalOf = (task: TaskRecord) => (task.params._authorization as { principal?: string }).principal;
const liveAvatar = (f: Fixture, task: TaskRecord) => avatarForRole(f.store, { taskId: task.id, projectId: task.projectId,
  agents: { do: task.params['agent:do'] as any } }, 'do');
const holds = async (f: Fixture, task: TaskRecord, capability: string) =>
  (await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(task.id))!)).capabilities.includes(capability as any);

describe('who calls an authorized agent', () => {
  it('judges an agent’s task as its person, through any chain of agents', async () => {
    const f = await fixture();
    const avatar = await f.saveAvatar({ callableBy: ['user:dev'] });
    const parent = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, draft: true, prompt: 'Plan the release' });
    // dev's agent makes a task, whose agent makes one forking the authorized agent.
    const child = await f.api.createTask(await f.agentToken(parent), { projectId: f.project.id, draft: true, prompt: 'Cut it' });
    expect(child.createdBy).toEqual({ kind: 'task-agent', taskId: parent.id, role: 'do' });
    const grandchild = await f.api.createTask(await f.agentToken(child), { projectId: f.project.id, draft: true,
      prompt: 'Ship it', params: f.forkSpec(avatar.id) });
    expect(principalOf(grandchild)).toBe(`avatar:${avatar.id}`);
    expect(await f.store.taskPersonUserId(grandchild.id)).toBe('dev');
    // The same person on every turn after.
    expect(await liveAvatar(f, grandchild)).toMatchObject({ id: avatar.id });
    expect(await holds(f, grandchild, 'review:approve')).toBe(true);
  });

  it('judges a task as the person whose authority it acts with, when that is not who created it', async () => {
    const f = await fixture();
    // A CEO-like task: the owner made it, dev started it with dev's authority.
    const coordinator = await f.api.createTask(f.owner, { projectId: f.project.id, draft: true, prompt: 'Run the project' });
    await f.api.setTaskAuthorization(await f.tokenFor('dev'), coordinator.id, f.developer);
    expect(await f.store.taskCreatorUserId(coordinator.id)).toBe('owner');
    expect(await f.store.taskPersonUserId(coordinator.id)).toBe('dev');
    const forDev = await f.saveAvatar({ callableBy: ['user:dev'] }, 'Dev’s');
    const forOwner = await f.saveAvatar({ callableBy: ['user:owner'] }, 'Owner’s');
    const token = await f.agentToken((await f.store.getTask(coordinator.id))!);
    // Made for dev: dev's authorized agent backs it, when made and on every turn.
    const backed = await f.api.createTask(token, { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(forDev.id) });
    expect(principalOf(backed)).toBe(`avatar:${forDev.id}`);
    expect(await liveAvatar(f, backed)).toMatchObject({ id: forDev.id });
    expect(await holds(f, backed, 'review:approve')).toBe(true);
    // Not the owner's, though the owner created the task it came from.
    const plain = await f.api.createTask(token, { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(forOwner.id) });
    expect(principalOf(plain)).not.toBe(`avatar:${forOwner.id}`);
    expect(await liveAvatar(f, plain)).toBeUndefined();
  });

  it('keeps a fork someone else authorized on the authorized agent they may call', async () => {
    const f = await fixture();
    const avatar = await f.saveAvatar({ callableBy: ['user:lead'] });
    // dev may not call it: dev's fork is an ordinary one…
    const draft = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(avatar.id) });
    expect(principalOf(draft)).toBe('user:dev');
    // …until lead, who may, authorizes it: then it acts for lead, on every turn.
    await f.api.setTaskAuthorization(await f.tokenFor('lead'), draft.id, f.developer);
    const authorized = (await f.store.getTask(draft.id))!;
    expect(principalOf(authorized)).toBe(`avatar:${avatar.id}`);
    expect(await f.store.taskPersonUserId(draft.id)).toBe('lead');
    expect(await liveAvatar(f, authorized)).toMatchObject({ id: avatar.id });
    expect(await holds(f, authorized, 'task:create')).toBe(true);
    // Calling it withdrawn from lead withdraws it from the fork.
    await f.store.patchTaskParams(avatar.id, { avatar: { callableBy: ['user:dev'] } });
    expect(await holds(f, authorized, 'task:create')).toBe(false);
  });

  it('judges a fork an authorized agent backs as the person who forked it, not as the authorized agent’s person', async () => {
    const f = await fixture();
    const atlas = await f.saveAvatar({ callableBy: ['@project'] });
    const forDev = await f.saveAvatar({ callableBy: ['user:dev'] }, 'Dev’s');
    const ownerOnly = await f.saveAvatar({ callableBy: ['user:owner'] }, 'Owner’s');
    const fork = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(atlas.id) });
    expect(principalOf(fork)).toBe(`avatar:${atlas.id}`);
    expect(await f.store.taskPersonUserId(fork.id)).toBe('dev');
    const token = await f.agentToken(fork);
    // Its agent's tasks are dev's: dev's authorized agent backs them…
    const backed = await f.api.createTask(token, { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(forDev.id) });
    expect(principalOf(backed)).toBe(`avatar:${forDev.id}`);
    expect(await liveAvatar(f, backed)).toMatchObject({ id: forDev.id });
    // …and the owner's — Atlas's own person — does not: no trust passed on from authorized agent to authorized agent.
    // Forking it is an ordinary fork, which acts with Atlas's authority, for dev.
    const plain = await f.api.createTask(token, { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(ownerOnly.id) });
    expect(principalOf(plain)).toBe(`avatar:${atlas.id}`);
    expect(await f.store.taskPersonUserId(plain.id)).toBe('dev');
    expect(await liveAvatar(f, plain)).toBeUndefined();
    expect(await holds(f, plain, 'task:create')).toBe(true);
    // Atlas no longer callable by dev: it holds nothing.
    await f.store.patchTaskParams(atlas.id, { avatar: { callableBy: ['user:lead'] } });
    expect(await holds(f, plain, 'task:create')).toBe(false);
  });

  it('refuses a request routed to an authorized agent in plain words naming the person checked', async () => {
    const f = await fixture();
    const avatar = await f.saveAvatar({ callableBy: ['user:owner'] });
    const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, draft: true, prompt: 'x' });
    await f.atWork(task);
    await expect(f.api.requestPermission(await f.agentToken(task), { capabilities: ['review:approve'], reason: 'Approve it',
      audience: [`avatar:${avatar.id}`] })).rejects.toThrow('Authorized agent "Atlas" can\'t be called for this task: it acts for Dana Dev, who isn\'t on its Callable by list');
  });

  it('lets a task tavya started for nobody call no authorized agent, and says so', async () => {
    const f = await fixture();
    const avatar = await f.saveAvatar({ callableBy: ['@project'] });
    // GitHub recovery: made by tavya, for no person.
    const { token: system } = await f.tokens.mintPrincipal('system:github-recovery', ['*'], f.project.id, 60_000, 'org_personal');
    const repair = await f.api.createTask(system, { projectId: f.project.id, draft: true, prompt: 'Repair the workflow' });
    expect(await f.store.taskPersonUserId(repair.id)).toBeUndefined();
    const forked = await f.api.createTask(system, { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(avatar.id) });
    expect(principalOf(forked)).not.toBe(`avatar:${avatar.id}`);
    expect(await liveAvatar(f, forked)).toBeUndefined();
    await f.atWork(repair);
    const held = await f.authorization.capabilities('user:dev', f.project.id, 'org_personal');
    const agent = (await f.tokens.mint({ taskId: repair.id, profileId: 'do', role: 'do', principal: 'system:github-recovery',
      projectId: f.project.id, organizationId: 'org_personal', ceiling: held, grantorCaps: held })).token;
    await expect(f.api.requestPermission(agent, { capabilities: ['review:approve'], reason: 'Approve the fix',
      audience: [`avatar:${avatar.id}`] })).rejects.toThrow('Authorized agent "Atlas" can\'t be called for this task: no person is behind it, and its Callable by isn\'t Everyone');
  });

  it('Callable by Everyone: any task calls it, one tavya started for nobody too; Everyone stands alone', async () => {
    const f = await fixture();
    const avatar = await f.saveAvatar({ callableBy: ['user:dev', '@everyone'] });
    expect((await f.store.getTask(avatar.id))!.params.avatar).toMatchObject({ callableBy: ['@everyone'] });
    const { token: system } = await f.tokens.mintPrincipal('system:github-recovery', ['*'], f.project.id, 60_000, 'org_personal');
    const repair = await f.api.createTask(system, { projectId: f.project.id, draft: true, prompt: 'Repair the workflow' });
    expect(await f.store.taskPersonUserId(repair.id)).toBeUndefined();
    // Its fork acts for it, live, with no person behind it.
    const forked = await f.api.createTask(system, { projectId: f.project.id, draft: true, prompt: 'x', params: f.forkSpec(avatar.id) });
    expect(principalOf(forked)).toBe(`avatar:${avatar.id}`);
    expect((await liveAvatar(f, forked))?.id).toBe(avatar.id);
    // And it may decide its agent's requests.
    await f.atWork(repair);
    const held = await f.authorization.capabilities('user:dev', f.project.id, 'org_personal');
    const agent = (await f.tokens.mint({ taskId: repair.id, profileId: 'do', role: 'do', principal: 'system:github-recovery',
      projectId: f.project.id, organizationId: 'org_personal', ceiling: held, grantorCaps: held })).token;
    expect((await f.api.permissionGrantorsFor(agent, { capabilities: ['review:approve'] })).avatars.map((candidate) => candidate.id)).toEqual([avatar.id]);
  });

  it('routes a request to the project’s judge for the person a task acts for', async () => {
    const f = await fixture();
    // lead's authorized agent (whoever makes one may always call it), callable by dev.
    const judge = await f.saveAvatar({ callableBy: ['user:dev'], roles: ['confirm'] }, 'Judge', 'lead');
    // The owner created it; dev's authority runs it: dev's authorized agent decides its requests.
    const task = await f.api.createTask(f.owner, { projectId: f.project.id, draft: true, prompt: 'x' });
    await f.api.setTaskAuthorization(await f.tokenFor('dev'), task.id, f.developer);
    await f.atWork(task);
    const targets = await f.api.permissionGrantorsFor(await f.agentToken((await f.store.getTask(task.id))!), { capabilities: ['task:create'] });
    expect(targets.avatars.map((avatar) => avatar.id)).toEqual([judge.id]);
  });
});
