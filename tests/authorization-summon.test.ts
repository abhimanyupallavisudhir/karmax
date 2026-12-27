import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationGrantError, AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { allows } from '../src/platform/capabilities.js';
import { tasksWithOpenRequests } from '../src/platform/settled-requests.js';
import type { AuthorizationSelection, TaskView } from '../src/domain/types.js';

/** Asking for more authorization than you have: who is summoned, and how an
 * agent is told to proceed (SPEC §8.2). Humans and agents get the same answer. */
async function fixture() {
  const store = await Store.create(':memory:');
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const project = await store.createProject('Site', {}, organization.id);
  const authorization = await AuthorizationService.create(store);
  await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
  for (const userId of ['admin', 'maint', 'dev']) await store.setOrganizationMembership(organization.id, userId, 'member');
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
  await authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const terminated: string[] = [];
  const client = { workflow: {
    getHandle: (id: string) => ({
      describe: async () => ({ runId: 'run', status: { name: 'COMPLETED' } }),
      terminate: async (reason: string) => { terminated.push(reason); },
      executeUpdate: async () => undefined,
      query: async (name: string) => {
        const view = name === 'view' ? (await store.getTask(id))?.lastView : undefined;
        if (!view) throw new Error('no live query');
        return view;
      },
      signal: async () => undefined,
    }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const human = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`,
    await authorization.capabilities(`user:${userId}`, project.id, organization.id), project.id, undefined, organization.id)).token;
  /** The Do agent of a developer's task: only its own token, no human subject. */
  const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev',
    workflowVersion: '1.4.0', createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'work' } });
  const agentOf = async (taskId: string, caps?: string[]) => {
    const held = caps ?? await authorization.capabilities('user:dev', project.id, organization.id);
    return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `task-agent:${taskId}:do`,
      projectId: project.id, organizationId: organization.id, ceiling: held, grantorCaps: held })).token;
  };
  const maintainer: AuthorizationSelection = { level: 'maintainer', scope: 'projects', projectIds: [project.id] };
  return { store, organization, project, authorization, tokens, api, human, agentOf, parent, maintainer, terminated };
}

describe('a Task store entry that needs more than a Developer', () => {
  // "Tag tasks daily" tags other people's tasks: task:edit on the project.
  it('installs for a maintainer with that authority, and tells a Developer whom to ask', async () => {
    const f = await fixture();
    const refused = await f.api.runStoreTask(await f.human('dev'), f.project.id, 'tag-tasks').catch((error) => error);
    expect(refused).toBeInstanceOf(AuthorizationGrantError);
    expect(refused.message).toMatch(/Project maintainer/);
    expect(refused.gap?.summon).toBe('@maintainers');
    expect((await f.store.listTasks(f.project.id)).filter((task) => task.params?.template === 'tag-tasks')).toEqual([]);

    const series = await f.api.runStoreTask(await f.human('maint'), f.project.id, 'tag-tasks');
    const authority = (await f.store.getTask(series.id))!.params._authorization as { level?: string; projectIds?: string[]; capabilities: string[] };
    expect(authority).toMatchObject({ level: 'maintainer', scope: 'projects', projectIds: [f.project.id] });
    expect(allows(authority.capabilities, 'task:edit')).toBe(true);

    // An entry that names no level gets the project's, as any task does.
    const deps = await f.api.runStoreTask(await f.human('dev'), f.project.id, 'update-dependencies');
    expect((await f.store.getTask(deps.id))!.params._authorization).toMatchObject({ level: 'developer' });
  });
});

describe('summoning someone who can grant it', () => {
  it.each([
    [{ level: 'maintainer', scope: 'projects' }, '@maintainers', ['admin', 'maint', 'owner']],
    [{ level: 'administrator', scope: 'organization' }, '@admins', ['admin', 'owner']],
    [{ level: 'superadmin', scope: 'organization' }, '@superadmins', ['owner']],
  ] as const)('asks for %o from %s', async (selection, summon, eligible) => {
    const f = await fixture();
    const authorization = { ...selection, ...(selection.scope === 'projects' ? { projectIds: [f.project.id] } : {}) } as AuthorizationSelection;
    const targets = await f.api.authorizationEscalationTargets(await f.human('dev'), { projectId: f.project.id, authorization });
    expect(targets.summon).toBe(summon);
    const special = targets.special.find((item) => item.selector === summon)!;
    expect([...special.eligibleUserIds].sort()).toEqual(eligible);
    // A level below the summoned one is never offered as a group.
    const order = ['@maintainers', '@admins', '@superadmins'];
    for (const below of order.slice(0, order.indexOf(summon)))
      expect(targets.special.some((item) => item.selector === below)).toBe(false);
    // People stay individually selectable.
    expect(targets.users.map((user) => user.id).sort()).toEqual(eligible);
  });

  it('summons nobody when no one in the organization can grant it', async () => {
    const f = await fixture();
    const targets = await f.api.authorizationEscalationTargets(await f.human('owner'),
      { projectId: f.project.id, authorization: { level: 'god', scope: 'global' } });
    expect(targets.summon).toBeUndefined();
    expect(targets.special).toEqual([]);
  });

  it('routes a summons only to the members who can grant the complete package', async () => {
    const f = await fixture();
    const task = await f.store.createTask({ projectId: f.project.id, title: 'Draft', workflow: 'just-do', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { draft: true, prompt: 'work' } });
    const request = await f.api.requestAuthorization(await f.human('dev'), { projectId: f.project.id,
      target: { kind: 'task', taskId: task.id }, authorization: { level: 'administrator', scope: 'organization' }, audience: ['@admins'] });
    expect([...request.recipients].sort()).toEqual(['admin', 'owner']);
    expect(request.audience).toEqual(['@admins']);
  });
});

describe('an agent granting more than it has', () => {
  it('is refused with what is missing, whom to summon and how to proceed', async () => {
    const f = await fixture();
    const agent = await f.agentOf(f.parent.id);
    const refusal = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'child',
      authorization: f.maintainer }).catch((error) => error);
    expect(refusal).toBeInstanceOf(AuthorizationGrantError);
    expect(refusal).toMatchObject({ status: 403, code: 'authorization_grant_denied',
      gap: { summon: '@maintainers', missingCapabilities: expect.arrayContaining(['project:edit']) } });
    expect(refusal.message).toMatch(/@maintainers/);
    expect(refusal.message).toMatch(/acceptAttenuation/);
    expect(refusal.message).toMatch(/\/api\/authorization-requests/);

    // Cut back to size…
    const limited = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'child',
      authorization: f.maintainer, draft: true, acceptAttenuation: true });
    expect(limited.params._authorization).toMatchObject({ profileAttenuated: true, attenuationAccepted: true });
    // …or summon: save it unaccepted and route the request it created.
    const draft = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'child',
      authorization: f.maintainer, draft: true, allowAttenuation: true });
    const request = await f.api.requestAuthorization(agent, { projectId: f.project.id,
      target: { kind: 'task', taskId: draft.id, queueAfterApproval: true }, authorization: f.maintainer, audience: ['@maintainers'] });
    expect([...request.recipients].sort()).toEqual(['admin', 'maint', 'owner']);
    expect(request.requestedBy).toBe(`task-agent:${f.parent.id}:do`);

    // Only the task's creator routes its request; another task's agent cannot.
    const stranger = await f.store.createTask({ projectId: f.project.id, title: 'Other', workflow: 'software-dev',
      workflowVersion: '1.4.0', createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'other' } });
    await expect(f.api.requestAuthorization(await f.agentOf(stranger.id), { projectId: f.project.id,
      target: { kind: 'task', taskId: draft.id }, authorization: f.maintainer, audience: ['@maintainers'] }))
      .rejects.toThrow(/only the task creator/);
  });

  it('is refused the same way when it edits a task authorization', async () => {
    const f = await fixture();
    const agent = await f.agentOf(f.parent.id);
    const draft = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'child', draft: true });
    const refusal = await f.api.setTaskAuthorization(agent, draft.id, f.maintainer).catch((error) => error);
    expect(refusal).toBeInstanceOf(AuthorizationGrantError);
    expect(refusal.gap).toMatchObject({ summon: '@maintainers' });
    expect(refusal.message).toMatch(/acceptAttenuation/);
  });

  it('asks the summoned level when request_permission names no audience', async () => {
    const f = await fixture();
    await f.store.saveView(f.parent.id, { taskId: f.parent.id, title: 'Parent', workflow: 'software-dev', stage: 'do',
      status: 'active', messages: [], actions: [], state: {}, updatedAt: 1 } as TaskView);
    const requested = await f.api.requestPermission(await f.agentOf(f.parent.id, ['task:escalate', 'task:read']), {
      capabilities: ['organization:member:write'], reason: 'Invite the new contractor.' });
    expect(requested).toMatchObject({ status: 'needs_approval', audience: ['@admins'] });
    expect((await f.store.getTask(f.parent.id))!.lastView).toMatchObject({ waitingFor: { kind: 'human', audience: ['@admins'] } });
  });

  it('lists the level audiences among its escalation targets', async () => {
    const f = await fixture();
    const targets = await f.api.humanEscalationTargets(await f.agentOf(f.parent.id, ['task:escalate']));
    expect(targets.special).toEqual(expect.arrayContaining([
      { selector: '@maintainers', description: expect.stringMatching(/Project maintainer/) },
      { selector: '@admins', description: expect.stringMatching(/Administrator/) },
      { selector: '@superadmins', description: expect.stringMatching(/Super-administrator/) },
    ]));
  });
});

describe('a task waiting for approval', () => {
  /** An agent's follow-up that waits on its own task and asks @maintainers for
   * more authority than the agent holds (task #19 of indike.org). */
  async function waiting() {
    const f = await fixture();
    const agent = await f.agentOf(f.parent.id);
    const draft = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'verify the deploy',
      authorization: f.maintainer, draft: true, allowAttenuation: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.parent.id] }] } } as any);
    expect((await f.store.getTask(draft.id))!.params.triggers).toHaveLength(1);
    const request = await f.api.requestAuthorization(agent, { projectId: f.project.id,
      target: { kind: 'task', taskId: draft.id, queueAfterApproval: true }, authorization: f.maintainer, audience: ['@maintainers'] });
    expect((await f.store.getTask(draft.id))!.params._awaitingApproval).toBe(request.id);
    return { ...f, draft, request };
  }
  const requestsOf = async (f: Awaited<ReturnType<typeof waiting>>) =>
    f.api.listAuthorizationRequests(await f.human('owner'), { organizationId: f.organization.id, taskId: f.draft.id });

  it('is decided by running it: the request no longer asks, and a later approval cannot regrant it', async () => {
    const f = await waiting();
    // A maintainer runs it from its form with only developer authority.
    const maint = await f.human('maint');
    await f.api.setTaskAuthorization(maint, f.draft.id, { level: 'developer', scope: 'projects', projectIds: [f.project.id] });
    await f.api.queueTask(maint, f.draft.id);
    const task = (await f.store.getTask(f.draft.id))!;
    // Its dependency has not finished, so running it arms it rather than starting it.
    expect(task.params).toMatchObject({ triggerState: 'armed', _awaitingApproval: null });
    expect(task.params.draft).toBeFalsy();
    const [request] = await requestsOf(f);
    expect(request).toMatchObject({ status: 'withdrawn', withdrawn: { by: 'user:maint', reason: expect.stringMatching(/ran/i) } });
    const events = await f.store.eventsOfType(f.draft.id, 'authorization.approval-resolved');
    expect(events.at(-1)?.payload).toMatchObject({ requestId: f.request.id, action: 'withdraw' });
    // The stale request cannot raise the task to maintainer after the fact.
    await expect(f.api.resolveAuthorizationRequest(await f.human('owner'),
      { organizationId: f.organization.id, requestId: f.request.id, action: 'approve' })).rejects.toThrow(/withdrawn/);
    expect((await f.store.getTask(f.draft.id))!.params._authorization).toMatchObject({ level: 'developer' });
  });

  it('is armed, not started, when approved before its dependency finishes', async () => {
    const f = await waiting();
    const resolved = await f.api.resolveAuthorizationRequest(await f.human('maint'),
      { organizationId: f.organization.id, requestId: f.request.id, action: 'approve' });
    expect(resolved).toMatchObject({ status: 'granted', queued: true });
    expect((await f.store.getTask(f.draft.id))!.params).toMatchObject({ triggerState: 'armed', _awaitingApproval: null });
  });
});

describe('running a draft its creator could not fully authorize', () => {
  it('grants it with the authority of whoever runs it, when they hold all of it', async () => {
    const f = await fixture();
    const agent = await f.agentOf(f.parent.id);
    const draft = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'child',
      authorization: f.maintainer, draft: true, allowAttenuation: true });
    // Its creator still cannot start what it could not grant…
    const refusal = await f.api.queueTask(agent, draft.id).catch((error) => error);
    expect(refusal).toBeInstanceOf(AuthorizationGrantError);
    expect(refusal.message).toMatch(/"queueAfterApproval":true/);
    expect((await f.store.getTask(draft.id))!.params).toMatchObject({ draft: true,
      _authorization: { principal: `task-agent:${f.parent.id}:do`, attenuationAccepted: false } });
    // …but someone who holds the whole package runs it under their own authority.
    await f.api.queueTask(await f.human('maint'), draft.id);
    const task = (await f.store.getTask(draft.id))!;
    expect(task.params.draft).toBeFalsy();
    expect(task.params._authorization).toMatchObject({ level: 'maintainer', principal: 'user:maint', profileAttenuated: false });
    expect((task.params._authorization as { capabilities: string[] }).capabilities).toContain('project:edit');
  });

  it('runs a weekly draft a sub-task’s agent saved, for the organization owner (pramana)', async () => {
    const f = await fixture();
    // A sub-task's agent merges only into its parent's branch, so it cannot
    // grant a Developer task's merge-into:* and saves the draft limited.
    const held = (await f.authorization.capabilities('user:maint', f.project.id, f.organization.id))
      .filter((capability) => capability !== 'merge-into:*');
    const agent = await f.agentOf(f.parent.id, [...held, 'merge-into:tavya/parent', 'use-credential:item:vi_upload']);
    const draft = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'Process readers’ submissions',
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.project.id] },
      credentialGrants: ['use-credential:item:vi_upload'], draft: true, allowAttenuation: true,
      params: { repeatable: true, triggers: [{ kind: 'schedule', cron: '0 6 * * 1', recurring: true }] } } as any);
    expect(draft.params._authorization).toMatchObject({ profileAttenuated: true, attenuationAccepted: false });
    await f.api.queueTask(await f.human('owner'), draft.id);
    const task = (await f.store.getTask(draft.id))!;
    expect(task.params).toMatchObject({ triggerState: 'armed' });
    expect(task.params._authorization).toMatchObject({ level: 'developer', principal: 'user:owner', profileAttenuated: false });
    expect((task.params._authorization as { capabilities: string[] }).capabilities)
      .toEqual(expect.arrayContaining(['merge-into:*', 'use-credential:item:vi_upload']));
  });

  it('runs a draft a project transfer left without a grantor', async () => {
    const f = await fixture();
    const draft = await f.api.createTask(await f.human('dev'), { projectId: f.project.id, workflow: 'just-do',
      prompt: 'Process readers’ submissions', draft: true });
    // What src/platform/project-transfer.ts stores for every moved draft.
    await f.store.patchTaskParams(draft.id, { _authorization: { profileId: 'developer', level: 'developer', scope: 'projects',
      projectIds: [f.project.id], organizationId: f.organization.id, capabilities: [], principal: 'system:project-transfer',
      profileAttenuated: true, attenuationAccepted: false } });
    await f.api.queueTask(await f.human('owner'), draft.id);
    const task = (await f.store.getTask(draft.id))!;
    expect(task.params.draft).toBeFalsy();
    expect(task.params._authorization).toMatchObject({ level: 'developer', principal: 'user:owner', profileAttenuated: false });
    expect((task.params._authorization as { capabilities: string[] }).capabilities.length).toBeGreaterThan(0);
  });
});

/** An agent that asked for something it no longer needs takes the ask back,
 * so nobody is left with a decision that no longer matters. */
describe('withdrawing a request', () => {
  async function asking() {
    const f = await fixture();
    await f.store.saveView(f.parent.id, { taskId: f.parent.id, title: 'Parent', workflow: 'software-dev', stage: 'do',
      status: 'active', messages: [], actions: [], state: {}, updatedAt: 1 } as TaskView);
    const asked = await f.api.requestPermission(await f.agentOf(f.parent.id, ['task:escalate', 'task:read']), {
      capabilities: ['organization:member:write'], reason: 'Invite the new contractor.' });
    expect(asked).toMatchObject({ status: 'needs_approval', audience: ['@admins'] });
    expect((await f.store.listInbox('admin', f.organization.id)).map((item) => item.kind)).toContain('approval-requested');
    const roleOf = async (role: string) => (await f.tokens.mint({ taskId: f.parent.id, profileId: role, role,
      principal: `task-agent:${f.parent.id}:${role}`, projectId: f.project.id, organizationId: f.organization.id,
      ceiling: ['task:escalate', 'task:read'], grantorCaps: ['task:escalate', 'task:read'] })).token;
    return { ...f, requestId: asked.requestId!, roleOf };
  }

  it('lets the asking agent take back its own: it leaves every inbox and can no longer be approved', async () => {
    const f = await asking();
    const resumed = vi.spyOn(f.api, 'resumeAfterCredentialDecision');
    // A later turn of the same agent: a new token, the same task and role.
    const withdrawn = await f.api.withdrawPermissionRequest(await f.roleOf('do'),
      { requestId: f.requestId, reason: 'The owner invited them already.' });
    expect(withdrawn).toMatchObject({ status: 'withdrawn',
      withdrawn: { by: `task-agent:${f.parent.id}:do`, reason: 'The owner invited them already.' } });
    expect((await f.store.eventsOfType(f.parent.id, 'permission.approval-resolved')).at(-1)?.payload).toMatchObject({
      requestId: f.requestId, action: 'withdraw', reason: 'The owner invited them already.' });
    expect((await f.store.listInbox('admin', f.organization.id)).filter((item) => item.kind === 'approval-requested')).toEqual([]);
    expect((await tasksWithOpenRequests(f.store)).has(f.parent.id)).toBe(false);
    await expect(f.api.resolvePermissionRequest(await f.human('admin'),
      { organizationId: f.organization.id, requestId: f.requestId, action: 'approve' })).rejects.toThrow(/withdrawn/);
    // It knows it withdrew it: nobody tells it so.
    expect(resumed).not.toHaveBeenCalled();
    // Again, or with no reason: it is returned as it is.
    expect(await f.api.withdrawPermissionRequest(await f.roleOf('do'), { requestId: f.requestId }))
      .toMatchObject({ status: 'withdrawn', withdrawn: { reason: 'The owner invited them already.' } });
  });

  it('tells the asking agent when another of its task\'s agents takes it back', async () => {
    const f = await asking();
    const resumed = vi.spyOn(f.api, 'resumeAfterCredentialDecision').mockResolvedValue({ resumed: true, messageId: 'm' });
    const withdrawn = await f.api.withdrawPermissionRequest(await f.roleOf('responder'), { requestId: f.requestId });
    expect(withdrawn).toMatchObject({ status: 'withdrawn', withdrawn: { reason: 'No longer needed' } });
    expect(resumed).toHaveBeenCalledWith(f.parent.id, expect.stringMatching(/withdrawn by this task's responder agent/), 'do');
  });

  it('is only for the task\'s agents (and its creator), and leaves a decided request as it was', async () => {
    const f = await asking();
    const other = await f.store.createTask({ projectId: f.project.id, title: 'Other', workflow: 'software-dev',
      workflowVersion: '1.4.0', createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'work' } });
    await expect(f.api.withdrawPermissionRequest(await f.agentOf(other.id), { requestId: f.requestId }))
      .rejects.toThrow(/Only the task's own agents, or whoever created it/);
    await expect(f.api.withdrawPermissionRequest(await f.human('admin'),
      { requestId: f.requestId, organizationId: f.organization.id })).rejects.toThrow(/Only the task's own agents, or whoever created it/);
    await expect(f.api.withdrawPermissionRequest(await f.agentOf(f.parent.id), { requestId: 'preq_nope' }))
      .rejects.toThrow(/no permission request/);

    await f.api.resolvePermissionRequest(await f.human('admin'),
      { organizationId: f.organization.id, requestId: f.requestId, action: 'deny' });
    expect(await f.api.withdrawPermissionRequest(await f.roleOf('do'), { requestId: f.requestId }))
      .toMatchObject({ status: 'denied' });
  });

  it('takes back what a held draft asked for: the draft stays a draft, and only its creator may', async () => {
    const f = await fixture();
    const agent = await f.agentOf(f.parent.id);
    const draft = await f.api.createTask(agent, { projectId: f.project.id, workflow: 'just-do', prompt: 'deploy',
      authorization: f.maintainer, draft: true, holdForAuthorization: true } as any);
    const asked = await f.api.requestPermission(agent, { taskId: draft.id, reason: 'Deploys.' });
    expect((await f.store.getTask(draft.id))!.params._awaitingApproval).toBe(asked.requestId);

    const stranger = await f.store.createTask({ projectId: f.project.id, title: 'Other', workflow: 'software-dev',
      workflowVersion: '1.4.0', createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'work' } });
    await expect(f.api.withdrawPermissionRequest(await f.agentOf(stranger.id), { requestId: asked.requestId! }))
      .rejects.toThrow(/Only the task's own agents, or whoever created it/);

    const withdrawn = await f.api.withdrawPermissionRequest(await f.agentOf(f.parent.id),
      { requestId: asked.requestId!, reason: 'Someone else deployed.' });
    expect(withdrawn).toMatchObject({ type: 'authorization', status: 'withdrawn',
      withdrawn: { by: `task-agent:${f.parent.id}:do`, reason: 'Someone else deployed.' } });
    const task = (await f.store.getTask(draft.id))!;
    expect(task.params).toMatchObject({ draft: true, _awaitingApproval: null });
    expect((await f.store.eventsOfType(draft.id, 'authorization.approval-resolved')).at(-1)?.payload)
      .toMatchObject({ requestId: asked.requestId, action: 'withdraw' });
    expect((await f.store.listInbox('maint', f.organization.id)).filter((item) => item.kind === 'approval-requested')).toEqual([]);
    await expect(f.api.resolveAuthorizationRequest(await f.human('maint'),
      { organizationId: f.organization.id, requestId: asked.requestId!, action: 'approve' })).rejects.toThrow(/withdrawn/);
    expect((await f.store.getTask(draft.id))!.params._authorization).not.toMatchObject({ level: 'maintainer', attenuated: false });
  });
});
