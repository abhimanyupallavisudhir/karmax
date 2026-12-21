import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { normalizeAuthorizer } from '../src/domain/task-authorizer.js';
import {
  authorizerNominees, listAutoApprovals, setOrganizationAutoApprove, setPersonAutoApprove, taskAuthorizerField,
} from '../src/platform/task-authorizer.js';
import { migrateJudgesToAuthorizerField, TASK_AUTHORIZER_MIGRATION_KEY } from '../src/platform/task-authorizer-migration.js';
import type { TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A task's Authorizer (wiki features/task-authorizer): who decides its requests
 * for more. Its creator by default; a request none of them can grant goes to
 * everyone who can, exactly as before the field; "Approve all I hold" approves
 * at once for a task acting for its person, never for anyone else's.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe.each(storeBackends)('task Authorizer ($name)', ({ open }) => {
  async function fixture() {
    const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-task-authorizer-'));
    dirs.push(contentDir);
    const store = await open();
    store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }, { id: 'maint', name: 'Max Maintainer' }, { id: 'dev', name: 'Dana Dev' }]);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Site', {}, organization.id);
    const other = await store.createProject('Ops', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    for (const userId of ['maint', 'dev']) await store.setOrganizationMembership(organization.id, userId, 'member');
    for (const userId of ['maint', 'dev']) await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
    await authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
    const tokens = new TokenAuthority(store);
    const client = { workflow: {
      getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
        cancel: async () => undefined, describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), result: async () => undefined,
        query: async (name: string) => {
          const view = name === 'view' ? (await store.getTask(id))?.lastView : undefined;
          if (!view) throw new Error('no live query');
          return view;
        } }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
    const human = async (userId: string, projectId: string | undefined = project.id) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, projectId, organization.id), projectId, undefined, organization.id)).token;
    /** A task created by a person, as it is once started: a view in Do and its start record. */
    const started = async (userId: string, authorizer?: string[] | null, projectId = project.id) => {
      const task = await store.createTask({ projectId, title: `${userId}'s task`, workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId }, params: { prompt: 'work' } });
      await view(task.id);
      // `null`: started before the field existed (a start record without it).
      await store.claimTaskStart(task.id, authorizer === null ? { base: 'main' } : { authorizer: authorizer ?? ['@creator'] }, 'start');
      return (await store.getTask(task.id))!;
    };
    const view = (taskId: string, status = 'active', stage = 'do') => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev',
      stage, status, messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
    /** The Do agent of a task, with its person's capabilities as its ceiling (a narrower `caps` when given). */
    const agent = async (taskId: string, userId: string, caps?: string[]) => {
      const held = caps ?? await authorization.capabilities(`user:${userId}`, project.id, organization.id);
      return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `task-agent:${taskId}:do`,
        projectId: project.id, organizationId: organization.id, ceiling: held, grantorCaps: held })).token;
    };
    const events = async (taskId: string, type: string) => (await store.eventsSince(taskId, 0)).filter((event) => event.type === type);
    const permissions = () => new PermissionRequests(store, organization.id);
    return { store, organization, project, other, authorization, tokens, api, human, started, view, agent, events, permissions };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  /** A developer-level ceiling: what a task its person attenuated to Developer holds. */
  const developerCaps = async (f: Fixture) => f.authorization.capabilities('user:dev', f.project.id, f.organization.id);

  it('validates selectors', () => {
    expect(normalizeAuthorizer(['@creator', 'authorizer:task_x', 'user:u1', '@team:leads', 'task:t1', '@creator']))
      .toEqual(['@creator', 'avatar:task_x', 'user:u1', '@team:leads', 'task:t1']);
    expect(normalizeAuthorizer('@admins, user:u2')).toEqual(['@admins', 'user:u2']);
    expect(() => normalizeAuthorizer([])).toThrow(/at least one/);
    expect(() => normalizeAuthorizer(['@everyone'])).toThrow(/not a person, team or agent/);
    expect(() => normalizeAuthorizer(['user:'])).toThrow(/not a person/);
  });

  it('defaults to the creator for a new task; a task started before the field has none', async () => {
    const f = await fixture();
    const draft = await f.store.createTask({ projectId: f.project.id, title: 'Draft', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'x', draft: true } });
    expect(await f.api.taskAuthorizer(draft)).toEqual(['@creator']);
    expect(await f.api.taskAuthorizer(await f.started('dev'))).toEqual(['@creator']);
    expect(await f.api.taskAuthorizer(await f.started('dev', null))).toBeUndefined();
    // Ran, but no start record at all (from before start records): none either.
    const old = await f.store.createTask({ projectId: f.project.id, title: 'Old', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'x' } });
    await f.view(old.id);
    expect(await taskAuthorizerField(f.store, (await f.store.getTask(old.id))!)).toBeUndefined();
    // Task defaults reach a task not started yet.
    await f.store.setSettings(f.project.id, '__common__', { authorizer: ['user:maint'] });
    expect(await f.api.taskAuthorizer(draft)).toEqual(['user:maint']);
  });

  it('(f) a task with no field routes exactly as before', async () => {
    const f = await fixture();
    const legacy = await f.started('dev', null);
    const asked = await f.api.requestPermission(await f.agent(legacy.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve my release' });
    // The summon: the lowest level that can (maintainers), as before the field.
    expect(asked.audience).toEqual(['@maintainers']);
    const [request] = await f.permissions().requests({ taskId: legacy.id });
    expect(request!.authorizerRoute).toBeUndefined();
    expect(request!.recipients.sort()).toEqual(['maint', 'owner']);
  });

  it('asks the creator when they can grant it; falls back to everyone who can when they cannot', async () => {
    const f = await fixture();
    // The maintainer's task, attenuated to Developer: its creator holds review:approve.
    const own = await f.started('maint');
    const asked = await f.api.requestPermission(await f.agent(own.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(asked.audience).toEqual(['user:maint']);
    let [request] = await f.permissions().requests({ taskId: own.id });
    expect(request).toMatchObject({ status: 'pending', recipients: ['maint'], authorizerRoute: { field: ['@creator'], asked: ['user:maint'] } });
    // A developer's task: its creator can't grant it, so everyone who can is asked.
    const devs = await f.started('dev');
    const fallback = await f.api.requestPermission(await f.agent(devs.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(fallback.audience).toEqual(['@maintainers']);
    [request] = await f.permissions().requests({ taskId: devs.id });
    expect(request!.authorizerRoute).toEqual({ field: ['@creator'], asked: [], fallback: true, unable: ['user:dev'] });
  });

  it('asks every able Authorizer at once, never one that cannot grant it', async () => {
    const f = await fixture();
    const task = await f.started('dev', ['user:dev', 'user:maint', 'user:owner']);
    const asked = await f.api.requestPermission(await f.agent(task.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(asked.audience!.sort()).toEqual(['user:maint', 'user:owner']);
  });

  it('"Approve all I hold" approves at once for a task acting for the person, quietly, recorded as theirs, and revocable', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, true);
    const task = await f.started('maint');
    const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)),
      { capabilities: ['review:approve'], reason: 'Approve' });
    expect(result).toMatchObject({ status: 'granted', approvedAutomatically: true });
    const [request] = await f.permissions().requests({ taskId: task.id });
    expect(request).toMatchObject({ status: 'granted', resolution: { action: 'approve', by: 'user:maint' },
      authorizerRoute: { asked: ['user:maint'], auto: { userId: 'maint' } } });
    expect(await f.permissions().extensionCaps(task.id)).toContain('review:approve');
    // Nobody was asked: no approval-requested event, so no inbox row or notification.
    expect(await f.events(task.id, 'permission.approval-requested')).toEqual([]);
    expect(await f.events(task.id, 'permission.approval-resolved')).toHaveLength(1);
    const [record] = await listAutoApprovals(f.store, 'maint', f.organization.id);
    expect(record).toMatchObject({ kind: 'permission', requestId: request!.id, taskId: task.id, userId: 'maint' });
    // Revoked by its person: the capability leaves the task.
    const revoked = await f.api.revokeAutoApproval(await f.human('maint'), request!.id);
    expect(revoked.revoked?.by).toBe('user:maint');
    expect(await f.permissions().extensionCaps(task.id)).not.toContain('review:approve');
    expect((await f.permissions().requests({ taskId: task.id }))[0]).toMatchObject({ status: 'revoked' });
    // A developer who may not edit the task cannot revoke someone's approval.
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, true);
    const again = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)),
      { capabilities: ['review:approve'], reason: 'Approve again' });
    expect(again.status).toBe('granted');
    const second = (await f.permissions().requests({ taskId: task.id, status: 'granted' }))[0]!;
    await expect(f.api.revokeAutoApproval(await f.human('dev'), second.id)).rejects.toThrow(/Only the person|edit/);
  });

  it('never approves beyond what the person holds', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, true);
    const task = await f.started('maint');
    // Organization-wide authority the maintainer does not hold: fallback to whoever can, nothing automatic.
    const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)),
      { capabilities: ['organization:edit'], reason: 'Change the organization' });
    expect(result.status).toBe('needs_approval');
    const [request] = await f.permissions().requests({ taskId: task.id });
    expect(request).toMatchObject({ status: 'pending', authorizerRoute: { fallback: true, unable: ['user:maint'] } });
    expect(await listAutoApprovals(f.store, 'maint', f.organization.id)).toEqual([]);
  });

  it('(a) a task acting for someone else that names an opted-in person asks them, never approves automatically', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'owner', f.organization.id, true);
    const task = await f.started('dev', ['user:owner']);
    const result = await f.api.requestPermission(await f.agent(task.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(result.status).toBe('needs_approval');
    expect(result.audience).toEqual(['user:owner']);
    const [request] = await f.permissions().requests({ taskId: task.id });
    expect(request).toMatchObject({ status: 'pending', recipients: ['owner'] });
    expect(request!.authorizerRoute?.auto).toBeUndefined();
    expect(await f.events(task.id, 'permission.approval-requested')).toHaveLength(1);
  });

  it('(d) the organization switching it off stops automatic approvals at once, pending requests included', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, true);
    const task = await f.started('maint');
    const token = await f.agent(task.id, 'maint', await developerCaps(f));
    await setOrganizationAutoApprove(f.store, f.organization.id, false, 'user:owner');
    const result = await f.api.requestPermission(token, { capabilities: ['review:approve'], reason: 'Approve' });
    expect(result.status).toBe('needs_approval');
    expect(result.audience).toEqual(['user:maint']);
    // Pending stays pending (no retroactive approval), and the next one is not automatic either.
    const later = await f.api.requestPermission(token, { capabilities: ['task:edit'], reason: 'Edit' });
    expect(later.status).toBe('needs_approval');
    expect((await f.permissions().requests({ taskId: task.id })).every((request) => request.status === 'pending')).toBe(true);
    // Allowed again: the person's own opt-in, kept meanwhile, applies to new requests.
    await setOrganizationAutoApprove(f.store, f.organization.id, true, 'user:owner');
    expect((await f.api.requestPermission(token, { capabilities: ['task:signal'], reason: 'Signal' })).status).toBe('granted');
  });

  it('covers GitHub repository grants', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'owner', f.organization.id, true);
    const task = await f.started('owner');
    const result = await f.api.requestPermission(await f.agent(task.id, 'owner', await developerCaps(f)),
      { capabilities: ['repository:write:acme/site'], reason: 'Push the fix' });
    expect(result).toMatchObject({ status: 'granted', approvedAutomatically: true });
  });

  it('@creator is the creating agent while it answers, then the person that task acted for', async () => {
    const f = await fixture();
    const ceo = await f.started('owner');
    const child = await f.store.createTask({ projectId: f.project.id, title: 'Child', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' }, params: { prompt: 'x' } });
    let nominees = await authorizerNominees(f.store, child, ['@creator']);
    expect(nominees.tasks).toEqual([ceo.id]);
    expect([...nominees.users.keys()]).toEqual([]);
    // The creating task ended: its person, never an agent that cannot answer.
    await f.view(ceo.id, 'done', 'done');
    nominees = await authorizerNominees(f.store, child, ['@creator']);
    expect(nominees.tasks).toEqual([]);
    expect([...nominees.users.keys()]).toEqual(['owner']);
    // In Review it cannot answer either.
    await f.view(ceo.id, 'active', 'confirm');
    expect((await authorizerNominees(f.store, child, ['@creator'])).users.has('owner')).toBe(true);
  });

  it('a creating agent that holds it is asked', async () => {
    const f = await fixture();
    const ceo = await f.started('owner');
    await f.store.patchTaskParams(ceo.id, { _authorization: { level: 'owner', scope: 'organization', organizationId: f.organization.id,
      principal: 'user:owner', capabilities: await f.authorization.capabilities('user:owner', f.project.id, f.organization.id) } });
    const child = await f.store.createTask({ projectId: f.project.id, title: 'Child', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' }, params: { prompt: 'x' } });
    await f.view(child.id);
    await f.store.claimTaskStart(child.id, { authorizer: ['@creator'] }, 'start');
    const result = await f.api.requestPermission(await f.agent(child.id, 'owner', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(result.audience).toEqual([`task:${ceo.id}`]);
  });

  it('@creator walks the creator chain: every working agent above it, nearest first, the person only once none works (#1610)', async () => {
    const f = await fixture();
    const ceo = await f.started('owner');
    const b = await f.store.createTask({ projectId: f.project.id, title: 'B', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' }, params: { prompt: 'x' } });
    const c = await f.store.createTask({ projectId: f.project.id, title: 'C', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'task-agent', taskId: b.id, role: 'do' }, params: { prompt: 'x' } });
    // B ended, the CEO works: the CEO, not the person.
    await f.view(b.id, 'done', 'done');
    let nominees = await authorizerNominees(f.store, c, ['@creator']);
    expect(nominees).toMatchObject({ tasks: [ceo.id], chain: [ceo.id] });
    expect([...nominees.users.keys()]).toEqual([]);
    // Both work: nearest first.
    await f.view(b.id);
    expect((await authorizerNominees(f.store, c, ['@creator'])).chain).toEqual([b.id, ceo.id]);
    // A task also named by `task:` is asked whenever it can grant, not only as the nearest.
    expect((await authorizerNominees(f.store, c, ['@creator', `task:${ceo.id}`])).chain).toEqual([b.id]);
    // None works: the person they acted for.
    await f.view(b.id, 'done', 'done');
    await f.view(ceo.id, 'done', 'done');
    nominees = await authorizerNominees(f.store, c, ['@creator']);
    expect(nominees.tasks).toEqual([]);
    expect(nominees.chain).toBeUndefined();
    expect([...nominees.users.keys()]).toEqual(['owner']);
  });

  it('asks only the nearest working agent above that can grant it; none can, everyone who can, as before', async () => {
    const f = await fixture();
    const ownerAuthority = async () => ({ _authorization: { level: 'owner', scope: 'organization', organizationId: f.organization.id,
      principal: 'user:owner', capabilities: await f.authorization.capabilities('user:owner', f.project.id, f.organization.id) } });
    const developerAuthority = async () => ({ _authorization: { level: 'developer', scope: 'organization', organizationId: f.organization.id,
      principal: 'user:owner', capabilities: await developerCaps(f) } });
    const ceo = await f.started('owner');
    const b = await f.store.createTask({ projectId: f.project.id, title: 'B', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' }, params: { prompt: 'x' } });
    await f.view(b.id);
    const child = async () => {
      const c = await f.store.createTask({ projectId: f.project.id, title: 'C', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'task-agent', taskId: b.id, role: 'do' }, params: { prompt: 'x' } });
      await f.view(c.id);
      await f.store.claimTaskStart(c.id, { authorizer: ['@creator'] }, 'start');
      return c;
    };
    const ask = async () => {
      const c = await child();
      const result = await f.api.requestPermission(await f.agent(c.id, 'owner', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve' });
      const [request] = await f.permissions().requests({ taskId: c.id });
      return { result, request: request! };
    };
    // B can't grant it, the CEO above can: the CEO alone.
    await f.store.patchTaskParams(b.id, await developerAuthority());
    await f.store.patchTaskParams(ceo.id, await ownerAuthority());
    let { result } = await ask();
    expect(result.audience).toEqual([`task:${ceo.id}`]);
    // Both can: B, the nearest, alone.
    await f.store.patchTaskParams(b.id, await ownerAuthority());
    ({ result } = await ask());
    expect(result.audience).toEqual([`task:${b.id}`]);
    // Neither can: everyone who can, as before the chain.
    await f.store.patchTaskParams(b.id, await developerAuthority());
    await f.store.patchTaskParams(ceo.id, await developerAuthority());
    const none = await ask();
    expect(none.result.audience).toEqual(['@maintainers']);
    expect(none.request.authorizerRoute).toMatchObject({ field: ['@creator'], asked: [], fallback: true });
    expect(none.request.authorizerRoute!.unable).toEqual(expect.arrayContaining([`task:${b.id}`, `task:${ceo.id}`]));
  });

  it('(b) a task’s own agents cannot change its Authorizer; (c) nor name a task they may not edit; nor someone without task:edit', async () => {
    const f = await fixture();
    const task = await f.started('dev');
    await expect(f.api.setTaskAuthorizer(await f.agent(task.id, 'dev'), task.id, ['user:owner'])).rejects.toThrow(/own agents/);
    // The owner's task: a developer may not edit it, so may not name it, nor set its Authorizer.
    const owners = await f.started('owner');
    await expect(f.api.setTaskAuthorizer(await f.human('dev'), task.id, [`task:${owners.id}`])).rejects.toThrow(/may not edit it/);
    await expect(f.api.setTaskAuthorizer(await f.human('dev'), owners.id, ['user:dev'])).rejects.toThrow();
    // A task naming itself.
    await expect(f.api.setTaskAuthorizer(await f.human('dev'), task.id, [`task:${task.id}`])).rejects.toThrow(/its own Authorizer/);
    // Someone outside the organization.
    await expect(f.api.setTaskAuthorizer(await f.human('dev'), task.id, ['user:stranger'])).rejects.toThrow(/not a member/);
    // Its creator may; the owner may name their own task.
    expect(await f.api.setTaskAuthorizer(await f.human('dev'), task.id, ['user:maint'])).toMatchObject({ authorizer: ['user:maint'] });
    expect((await f.api.setTaskAuthorizer(await f.human('owner'), task.id, [`task:${owners.id}`])).authorizer).toEqual([`task:${owners.id}`]);
    // null: back to what it started with.
    expect(await f.api.setTaskAuthorizer(await f.human('dev'), task.id, null)).toMatchObject({ authorizer: null, effective: ['@creator'] });
  });

  it('a task a trigger started: its own agents are agents too, whoever granted their authority (tavya-error 8575fa6d74aa8edf)', async () => {
    const f = await fixture();
    const task = await f.started('dev');
    const held = await f.authorization.capabilities('user:dev', f.project.id, f.organization.id);
    // `system:triggers` passes from a trigger's task to every task its agents create.
    const { token, record } = await f.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'system:triggers',
      projectId: f.project.id, organizationId: f.organization.id, ceiling: held, grantorCaps: held });
    expect(record).toMatchObject({ kind: 'agent', actor: { kind: 'task-agent', taskId: task.id, role: 'do' } });
    await expect(f.api.setTaskAuthorizer(token, task.id, ['user:owner'])).rejects.toThrow(/own agents/);
    // Only tavya's own calls about a task say so.
    const call = await f.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'system:avatar-call', bearer: 'system',
      projectId: f.project.id, organizationId: f.organization.id, ceiling: [], grantorCaps: [] });
    expect(call.record).toMatchObject({ kind: 'system', actor: { kind: 'system', principal: 'system:avatar-call' } });
    await expect(f.tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:dev', bearer: 'system',
      ceiling: [], grantorCaps: [] })).rejects.toThrow(/system principal/);
  });

  it('a held task’s authorization goes to its Authorizer, and an opted-in person acting for it approves at once', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, true);
    const parent = await f.started('maint');
    // Its agent, attenuated to Developer, creates a task needing Project maintainer.
    const token = await f.agent(parent.id, 'maint', await developerCaps(f));
    const held = await f.api.createTask(token, { projectId: f.project.id, prompt: 'child', holdForAuthorization: true,
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] }, params: { authorizer: ['user:maint'] } } as any);
    expect(held.authorizationRequest).toBeDefined();
    const record = (await listAutoApprovals(f.store, 'maint', f.organization.id))[0];
    expect(record).toMatchObject({ kind: 'authorization', taskId: held.id });
    expect((await f.store.getTask(held.id))!.params._authorization).toMatchObject({ level: 'maintainer' });
  });

  it('(e, h) the judge migration names each approving Authorizer in its scope, once, and its tasks still go to it', async () => {
    const f = await fixture();
    const judge = await f.api.runStoreTask(await f.human('owner'), f.project.id, JUDGE_TEMPLATE_ID);
    // Installing it already names it (the migration covers those installed before).
    expect((await f.store.getSettings(f.project.id, '__common__'))?.authorizer).toEqual([`avatar:${judge.id}`]);
    await f.store.setSettings(f.project.id, '__common__', {});
    const first = await migrateJudgesToAuthorizerField(f.store);
    expect(first?.settings).toEqual([{ scopeKey: f.project.id, judgeId: judge.id }]);
    expect((await f.store.getSettings(f.project.id, '__common__'))?.authorizer).toEqual([`avatar:${judge.id}`]);
    expect(await f.store.kvGet(TASK_AUTHORIZER_MIGRATION_KEY)).toBeTruthy();
    // Idempotent: a second boot does nothing, and a row someone changed since is left alone.
    await f.store.setSettings(f.project.id, '__common__', { authorizer: ['user:maint'] });
    expect(await migrateJudgesToAuthorizerField(f.store)).toBeUndefined();
    await f.store.kvDelete(TASK_AUTHORIZER_MIGRATION_KEY);
    const rerun = await migrateJudgesToAuthorizerField(f.store);
    expect(rerun?.settings).toEqual([]);
    expect(rerun?.kept).toEqual([{ scopeKey: f.project.id, judgeId: judge.id, authorizer: ['user:maint'] }]);
    // A developer's new task there goes to the Authorizer, as before the field.
    await f.store.setSettings(f.project.id, '__common__', { authorizer: [`avatar:${judge.id}`] });
    const draft = await f.api.createTask(await f.human('dev'), { projectId: f.project.id, prompt: 'Merge the release', draft: true });
    await f.view(draft.id);
    const asked = await f.api.requestPermission(await f.agent(draft.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve my release' });
    expect(asked.audience).toEqual([`avatar:${judge.id}`]);
    // And a task from before the field, with no field, too (its fallback is today's routing).
    const legacy = await f.started('dev', null);
    const legacyAsked = await f.api.requestPermission(await f.agent(legacy.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(legacyAsked.audience).toEqual([`avatar:${judge.id}`]);
  });
});
