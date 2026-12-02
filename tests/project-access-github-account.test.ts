import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { DELEGATED_PROFILE } from '../src/platform/delegation.js';
import type { TaskView } from '../src/domain/types.js';

/**
 * preq_mx58rn8b74704fd930 (2026-12-01): #1149 asked for access to admin_docs.
 * The organization CEO, which holds that access, approved it and was told
 * "an agent cannot substitute a delegated GitHub account". Approving re-makes
 * the asking task's permission to act for its person from the approver's
 * bearer, and that put #1149's own GitHub account (@abhimanyu) against the
 * CEO's (@tshangdas, the owner's Active account when the CEO started). A grant
 * of access never changes which account the task acts as, and must not depend
 * on the approver's.
 */
async function fixture() {
  const store = await Store.create(':memory:');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }, { id: 'admin', name: 'Grace Admin' }]);
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const ceoProject = await store.createProject('Plans', {}, organization.id);
  const karmax = await store.createProject('karmax', {}, organization.id);
  const docs = await store.createProject('admin_docs', {}, organization.id);
  const authorization = await AuthorizationService.create(store);
  await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
  await store.setOrganizationMembership(organization.id, 'admin', 'member');
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
  await store.setOrganizationMembership(organization.id, 'dev', 'member');
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(karmax.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const delivered: Array<{ taskId: string; message: any }> = [];
  const client = { workflow: { getHandle: (id: string) => ({
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
    terminate: async () => undefined,
    executeUpdate: async () => undefined,
    query: async (name: string) => {
      const view = name === 'view' ? (await store.getTask(id))?.lastView : undefined;
      if (!view) throw new Error('no live query');
      return view;
    },
    signal: async (_name: string, message: any) => { delivered.push({ taskId: id, message }); },
  }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const owner = (await tokens.mintPrincipal('user:owner', ['*'], undefined, undefined, organization.id)).token;
  const view = (taskId: string) => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev', stage: 'do',
    status: 'active', messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
  const ownerCaps = await authorization.capabilities('user:owner', ceoProject.id, organization.id);
  const devCaps = await authorization.capabilities('user:dev', karmax.id, organization.id);

  /** A task the owner authorized while `account` was their Active GitHub account. */
  const authorized = async (task: { id: string; params: Record<string, unknown> }, scope: { organizationId?: string; projectIds?: string[] },
    account: string, entry: Record<string, unknown>) => {
    const delegation = (await tokens.delegateHuman(owner, { taskId: task.id, organizationId: organization.id, ...scope,
      externalIdentities: { githubAccountId: account } }))!;
    await store.patchTaskParams(task.id, { _authorization: { ...entry, delegationId: delegation.id }, _githubAccountId: account });
    await view(task.id);
    return delegation;
  };

  // The CEO: organization-wide, the owner's authority, still on @tshangdas.
  const ceo = await store.createTask({ projectId: ceoProject.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run it', coordinator: { wakeHours: 24 } } });
  const ceoDelegation = await authorized(ceo, { organizationId: organization.id }, 'tshangdas',
    { level: 'owner', scope: 'organization', organizationId: organization.id, principal: 'user:owner', capabilities: ownerCaps });
  // #1149: a developer in karmax, on @abhimanyu (the owner's Active account when it was made).
  const asking = await store.createTask({ projectId: karmax.id, title: 'Live-check elicitation', workflow: 'software-dev',
    workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'check' } });
  const askingDelegation = await authorized(asking, { projectIds: [karmax.id] }, 'abhimanyu', { level: 'developer', profileId: 'developer',
    scope: 'projects', projectIds: [karmax.id], organizationId: organization.id, principal: 'user:owner', capabilities: devCaps });

  /** The token a task's turn would mint from its own delegation, as the workflow does. */
  const agentOf = async (taskId: string, caps: string[], scope: { organizationId?: string; projectIds?: string[] }) => {
    const task = (await store.getTask(taskId))!;
    return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner', organizationId: organization.id, ...scope,
      ceiling: caps, grantorCaps: caps, delegationId: (task.params._authorization as { delegationId: string }).delegationId }));
  };
  const ceoAgent = async () => (await agentOf(ceo.id, ownerCaps, { organizationId: organization.id })).token;
  const ask = async (taskId = asking.id, scope = { projectIds: [karmax.id] }) => {
    const asker = (await agentOf(taskId, [...devCaps, 'task:escalate'], scope)).token;
    const asked = await api.requestPermission(asker, { projectIds: [docs.id], reason: 'Retry admin_docs #6 filters.' });
    expect(asked.status).toBe('needs_approval');
    return asked.requestId!;
  };
  const resolve = (token: string, requestId: string) =>
    api.resolvePermissionRequest(token, { organizationId: organization.id, requestId, action: 'approve' });
  const listed = async (token: string, taskId = asking.id) =>
    (await api.listPermissionRequests(token, { organizationId: organization.id, taskId }))[0]!;
  return { store, organization, ceoProject, karmax, docs, authorization, tokens, api, owner, ceo, ceoDelegation, asking,
    askingDelegation, ownerCaps, devCaps, agentOf, ceoAgent, ask, resolve, listed, delivered, view };
}

describe('approving another task\'s project access keeps its GitHub account (preq_mx58rn8b74704fd930)', () => {
  it('lets the CEO, on another of the owner\'s accounts, approve it; the task keeps its own account', async () => {
    const f = await fixture();
    try {
      const id = await f.ask();
      const ceo = await f.ceoAgent();
      expect((await f.tokens.verify(ceo))?.externalIdentities).toEqual({ githubAccountId: 'tshangdas' });
      expect(await f.listed(ceo)).toMatchObject({ mayApprove: true });

      const decided = await f.resolve(ceo, id);
      expect(decided.status).toBe('granted');

      const task = (await f.store.getTask(f.asking.id))!;
      expect(task.params._githubAccountId).toBe('abhimanyu');
      const authorization = task.params._authorization as { projectIds: string[]; delegationId: string };
      expect(authorization.projectIds).toEqual([f.karmax.id, f.docs.id]);
      expect(authorization.delegationId).not.toBe(f.askingDelegation.id);
      // Its next turn reaches admin_docs, as @abhimanyu, never the CEO's account.
      const turn = await f.agentOf(f.asking.id, f.devCaps, { projectIds: [f.karmax.id, f.docs.id] });
      expect(turn.record.externalIdentities).toEqual({ githubAccountId: 'abhimanyu' });
      expect(turn.record.humanSubject?.userId).toBe('owner');
      // What it makes from now on acts as it does.
      expect((await f.tokens.deriveHumanDelegation(authorization.delegationId, { taskId: 'its-sub-task', projectIds: [f.docs.id],
        organizationId: f.organization.id })).externalIdentities).toEqual({ githubAccountId: 'abhimanyu' });
      // Withdrawing the task's own permission still withdraws it.
      await f.tokens.revokeTaskDelegation(f.asking.id);
      expect(await f.tokens.delegationCovers(authorization.delegationId, { projectIds: [f.karmax.id, f.docs.id],
        organizationId: f.organization.id })).toBe(false);
    } finally { await f.store.close(); }
  });

  it('keeps a sub-task\'s account too when the CEO adds a project to it alone', async () => {
    const f = await fixture();
    try {
      const child = await f.store.createTask({ projectId: f.karmax.id, title: 'Child', workflow: 'software-dev', workflowVersion: '1.30.0',
        parentTaskId: f.asking.id, createdBy: { kind: 'task-agent', taskId: f.asking.id, role: 'do' }, params: { prompt: 'work' } });
      const derived = await f.tokens.deriveHumanDelegation(f.askingDelegation.id, { taskId: child.id, projectIds: [f.karmax.id],
        organizationId: f.organization.id });
      await f.store.patchTaskParams(child.id, { _githubAccountId: 'abhimanyu',
        _authorization: { profileId: DELEGATED_PROFILE, principal: `task:${f.asking.id}`, capabilities: f.devCaps, delegationId: derived.id } });
      await f.view(child.id);
      const id = await f.ask(child.id);

      expect((await f.resolve(await f.ceoAgent(), id)).status).toBe('granted');

      const task = (await f.store.getTask(child.id))!;
      expect(task.params._githubAccountId).toBe('abhimanyu');
      const delegationId = (task.params._authorization as { delegationId: string }).delegationId;
      expect(delegationId).not.toBe(derived.id);
      const turn = await f.agentOf(child.id, f.devCaps, { projectIds: [f.karmax.id, f.docs.id] });
      expect(turn.record.externalIdentities).toEqual({ githubAccountId: 'abhimanyu' });
    } finally { await f.store.close(); }
  });

  it('still refuses an agent that would move a task to another account, saying so and naming who can', async () => {
    const f = await fixture();
    try {
      const id = await f.ask();
      // The task's pin no longer matches what its own permission carries:
      // nothing proves @abhimanyu is its account, so only a person may re-make it.
      const other = await f.tokens.delegateHuman(f.owner, { taskId: f.ceo.id, organizationId: f.organization.id,
        externalIdentities: { githubAccountId: 'abhimanyu' } });
      await f.store.patchTaskParams(f.asking.id, { _authorization: {
        ...(await f.store.getTask(f.asking.id))!.params._authorization as object, delegationId: other!.id } });
      const ceo = await f.ceoAgent();
      const message = 'You cannot grant this: approving it as an agent would move'
        + ` #${f.asking.num} to another GitHub account than its own. Ada Owner or Grace Admin can.`;
      await expect(f.resolve(ceo, id)).rejects.toThrow(message);
      expect(await f.listed(ceo)).toMatchObject({ mayApprove: false });
      expect((await new PermissionRequests(f.store, f.organization.id).requests({ taskId: f.asking.id }))[0]!.status).toBe('pending');
      // A person who holds it may.
      expect((await f.resolve(f.owner, id)).status).toBe('granted');
      expect((await f.store.getTask(f.asking.id))!.params._githubAccountId).toBe('abhimanyu');
    } finally { await f.store.close(); }
  });
});

describe('which GitHub account an agent may give a delegation it makes', () => {
  async function setup() {
    const store = await Store.create(':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Site', {}, organization.id);
    const tokens = new TokenAuthority(store);
    const human = (await tokens.mintPrincipal('user:owner', ['*'], undefined, undefined, organization.id)).token;
    const scope = { projectIds: [project.id], organizationId: organization.id };
    const agentDelegation = (await tokens.delegateHuman(human, { taskId: 'ceo', ...scope, externalIdentities: { githubAccountId: 'tshangdas' } }))!;
    const agent = (await tokens.mint({ taskId: 'ceo', profileId: 'do', principal: 'user:owner', ...scope, ceiling: ['*'],
      grantorCaps: ['*'], delegationId: agentDelegation.id })).token;
    const target = (await tokens.delegateHuman(human, { taskId: 'target', ...scope, externalIdentities: { githubAccountId: 'abhimanyu' } }))!;
    return { store, tokens, agent, target, scope };
  }

  it('keeps the receiving task\'s own account, proved by that task\'s delegation', async () => {
    const f = await setup();
    try {
      const kept = (await f.tokens.delegateHuman(f.agent, { taskId: 'target', ...f.scope,
        externalIdentities: { githubAccountId: 'abhimanyu' }, keepsGithubAccountOf: f.target.id }))!;
      expect(kept).toMatchObject({ externalIdentities: { githubAccountId: 'abhimanyu' }, githubAccountKeptFrom: f.target.id });
      expect(await f.tokens.delegationCovers(kept.id, f.scope)).toBe(true);
    } finally { await f.store.close(); }
  });

  it('refuses any other account in plain words: another task\'s, or one the task does not have', async () => {
    const f = await setup();
    try {
      const refusal = 'an agent acting as GitHub account tshangdas cannot make a task act as GitHub account abhimanyu: '
        + 'that is not the account the task already has';
      // Another task's delegation proves nothing about this one.
      await expect(f.tokens.delegateHuman(f.agent, { taskId: 'elsewhere', ...f.scope,
        externalIdentities: { githubAccountId: 'abhimanyu' }, keepsGithubAccountOf: f.target.id })).rejects.toThrow(refusal);
      // Nor does the task's own delegation, for an account it does not carry.
      await expect(f.tokens.delegateHuman(f.agent, { taskId: 'target', ...f.scope,
        externalIdentities: { githubAccountId: 'mallory' }, keepsGithubAccountOf: f.target.id })).rejects.toThrow('cannot make a task act as GitHub account mallory');
      await expect(f.tokens.delegateHuman(f.agent, { taskId: 'target', ...f.scope,
        externalIdentities: { githubAccountId: 'abhimanyu' } })).rejects.toThrow(refusal);
    } finally { await f.store.close(); }
  });
});
