import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { allows } from '../src/platform/capabilities.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { actorPrincipal, identityAuditDetail, requireHumanSubject, requireInteractiveHuman,
  resolveCallerIdentity } from '../src/platform/identity.js';

describe('delegated human identity authority', () => {
  let store: Store;
  let tokens: TokenAuthority;

  beforeEach(async () => {
    store = (await Store.create(':memory:'));
    tokens = new TokenAuthority(store);
  });
  afterEach(async () => {
    vi.useRealTimers();
    (await store.close());
  });

  it('keeps Developer denied while Maintainer explicitly carries repository:write', async () => {
    const authorization = (await AuthorizationService.create(store));
    expect(allows((await authorization.profile('developer'))!.capabilities, 'repository:write')).toBe(false);
    expect(allows((await authorization.profile('maintainer'))!.capabilities, 'repository:write')).toBe(true);
  });

  it('mints an agent actor with a verified human subject and pinned external identity', async () => {
    const human = (await tokens.mintPrincipal('user:alice', ['repository:write'], 'p1', 60_000, 'o1'));
    const delegation = (await tokens.delegateHuman(human.token, {
      taskId: 't1', projectId: 'p1', organizationId: 'o1',
      externalIdentities: { githubAccountId: '42' },
    }))!;
    const agent = (await tokens.mint({
      taskId: 't1', profileId: 'do', role: 'do', principal: 'user:alice', projectId: 'p1', organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: delegation.id,
    }));

    const identity = resolveCallerIdentity(agent.record);
    expect(identity).toMatchObject({
      actor: { kind: 'task-agent', taskId: 't1', profileId: 'do', role: 'do' },
      humanSubject: { kind: 'user', userId: 'alice', presence: 'delegated' },
      externalIdentities: { githubAccountId: '42' },
    });
    expect(requireHumanSubject(identity).userId).toBe('alice');
    expect(() => requireInteractiveHuman(identity)).toThrow(expect.objectContaining({
      message: expect.stringMatching(/interactive human session/i), status: 401,
    }));
    expect(actorPrincipal(identity.actor)).toBe('task-agent:t1:do');
    expect(identityAuditDetail(identity)).toMatchObject({ humanSubject: { userId: 'alice' } });
  });

  it('never infers delegation from a generic principal and rejects user/account substitution', async () => {
    const undelegated = (await tokens.mint({ taskId: 't0', profileId: 'do', principal: 'user:alice',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'] }));
    expect(undelegated.record.humanSubject).toBeUndefined();
    expect(() => requireHumanSubject(resolveCallerIdentity(undelegated.record))).toThrow(/verified human subject/i);

    const human = (await tokens.mintPrincipal('user:alice', ['repository:write'], 'p1', 60_000, 'o1'));
    const root = (await tokens.delegateHuman(human.token, { taskId: 't1', projectId: 'p1', organizationId: 'o1',
      externalIdentities: { githubAccountId: '42' } }))!;
    const agent = (await tokens.mint({ taskId: 't1', profileId: 'do', principal: 'user:alice', projectId: 'p1', organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: root.id }));

    await expect((async () => (await tokens.delegateHuman(agent.token, { taskId: 't2', projectId: 'p1', organizationId: 'o1',
      externalIdentities: { githubAccountId: '99' } })))()).rejects.toThrow(/cannot make a task act as GitHub account 99/);
    // Host code may give an agent-created task the person's own active account
    // (KarmaxApi.newTaskGithubAccount); the derived delegation then holds.
    const chosen = (await tokens.delegateHuman(agent.token, { taskId: 't3', projectId: 'p1', organizationId: 'o1',
      externalIdentities: { githubAccountId: '99' }, githubAccountChosenByPerson: true }))!;
    const chosenAgent = (await tokens.mint({ taskId: 't3', profileId: 'do', principal: 'user:alice', projectId: 'p1',
      organizationId: 'o1', ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: chosen.id }));
    expect(chosenAgent.record.externalIdentities).toEqual({ githubAccountId: '99' });
    // A sub-task's derivation shares its parent's account, chosen or not.
    expect((await tokens.deriveHumanDelegation(chosen.id, { taskId: 't4', projectId: 'p1', organizationId: 'o1' }))
      .externalIdentities).toEqual({ githubAccountId: '99' });
    await expect((async () => (await tokens.delegateHuman(agent.token, { taskId: 't2', projectId: 'p2', organizationId: 'o1',
      externalIdentities: { githubAccountId: '42' } })))()).rejects.toThrow(/scoped to project p1/i);
    await expect((async () => (await tokens.delegateHuman(agent.token, { taskId: 't2', projectId: 'p1', organizationId: 'o2',
      externalIdentities: { githubAccountId: '42' } })))()).rejects.toThrow(/scoped to organization o1/i);
    await expect((async () => (await tokens.mint({ taskId: 'forged', profileId: 'do', principal: 'user:bob', projectId: 'p1', organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: root.id })))()).rejects.toThrow(/task-mismatched/i);

    const bobHuman = (await tokens.mintPrincipal('user:bob', ['repository:write'], 'p1', 60_000, 'o1'));
    const bobDelegation = (await tokens.delegateHuman(bobHuman.token, {
      taskId: 'bob-parent', projectId: 'p1', organizationId: 'o1',
    }))!;
    const bobParent = (await tokens.mint({ taskId: 'bob-parent', profileId: 'do', principal: 'user:bob',
      projectId: 'p1', organizationId: 'o1', ceiling: ['repository:write'], grantorCaps: ['repository:write'],
      delegationId: bobDelegation.id }));
    const aliceChild = (await tokens.deriveHumanDelegation(root.id, {
      taskId: 'alice-child', projectId: 'p1', organizationId: 'o1',
    }));
    await expect((async () => (await tokens.mint({ taskId: 'alice-child', profileId: 'do', principal: 'task:bob-parent',
      projectId: 'p1', organizationId: 'o1', ceiling: ['repository:write'], grantorCaps: ['repository:write'],
      parentTokenId: bobParent.record.id, delegationId: aliceChild.id })))()).rejects.toThrow(/does not descend/i);
  });

  it('widens only an interactive human after durable authorization has been verified', async () => {
    const human = (await tokens.mintPrincipal('user:alice', ['task:create'], 'p1', 60_000, 'o1'));
    await expect((async () => (await tokens.delegateHuman(human.token, {
      taskId: 'admin-task', organizationId: 'o1',
    })))()).rejects.toThrow(/scoped to project p1/i);

    const delegation = (await tokens.delegateAuthorizedInteractiveHuman(human.token, {
      taskId: 'admin-task', organizationId: 'o1',
    }))!;
    const agent = (await tokens.mint({
      taskId: 'admin-task', profileId: 'do', role: 'do', principal: 'user:alice', organizationId: 'o1',
      ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: delegation.id,
    }));
    expect(agent.record.humanSubject).toMatchObject({ userId: 'alice', presence: 'delegated' });

    await expect((async () => (await tokens.delegateAuthorizedInteractiveHuman(agent.token, {
      taskId: 'forged-child', organizationId: 'o1',
    })))()).rejects.toThrow(/requires an interactive human/i);
  });

  it('attenuates derived tokens and invalidates them with parent revocation, never with time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const human = (await tokens.mintPrincipal('user:alice', ['repository:write'], 'p1', 60_000, 'o1'));
    const root = (await tokens.delegateHuman(human.token, { taskId: 't1', projectId: 'p1', organizationId: 'o1' }))!;
    const parent = (await tokens.mint({ taskId: 't1', profileId: 'do', role: 'do', principal: 'user:alice',
      projectId: 'p1', organizationId: 'o1', ceiling: ['repository:write'], grantorCaps: ['repository:write'],
      delegationId: root.id, ttlMs: 5_000 }));
    const childDelegation = (await tokens.deriveHumanDelegation(root.id, {
      taskId: 't2', projectId: 'p1', organizationId: 'o1',
    }));
    expect(childDelegation.expiresAt).toBe(root.expiresAt);
    const child = (await tokens.mint({ taskId: 't2', profileId: 'do', role: 'do', principal: 'task:t1',
      projectId: 'p1', organizationId: 'o1', ceiling: ['repository:*', 'settings:write'],
      grantorCaps: ['*'], parentTokenId: parent.record.id, delegationId: childDelegation.id, ttlMs: 10_000 }));
    expect(child.record.caps).toEqual(['repository:write']);
    expect(child.record.humanSubject?.userId).toBe('alice');

    (await tokens.revoke(parent.token));
    expect((await tokens.verify(child.token))).toBeUndefined();

    const replacement = (await tokens.mint({ taskId: 't1', profileId: 'do', principal: 'user:alice', projectId: 'p1', organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: root.id, ttlMs: 10_000 }));
    expect((await tokens.verify(replacement.token))).toBeDefined();
    // The token's own lifetime ends it; the delegation it stands on has none.
    vi.advanceTimersByTime(10_001);
    expect((await tokens.verify(replacement.token))).toBeUndefined();
    vi.advanceTimersByTime(365 * 86_400_000);
    expect((await tokens.mint({ taskId: 't1', profileId: 'do', principal: 'user:alice', projectId: 'p1', organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: root.id })).record.humanSubject?.userId).toBe('alice');
  });

  // Task #618: deleting a throwaway project an agent had also been granted revoked the
  // delegation its live task token stands on, so every call of the running turn failed
  // `unauthorized` although #610 had kept the token itself.
  it('keeps an agent working when a throwaway project it was also granted is deleted', async () => {
    const home = (await store.createProject('Home')), doomed = (await store.createProject('Throwaway'));
    const own = (await store.createTask({ projectId: home.id, title: 'Agent', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'p' } }));
    const canary = (await store.createTask({ projectId: doomed.id, title: 'Canary', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'p' } }));
    const organizationId = home.organizationId!, projectIds = [home.id, doomed.id];
    const human = (await tokens.mintPrincipal('user:alice', ['task:read'], undefined, 60_000, organizationId));
    const delegation = (await tokens.delegateHuman(human.token, { taskId: own.id, projectIds, organizationId }))!;
    const canaryDelegation = (await tokens.deriveHumanDelegation(delegation.id, { taskId: canary.id, projectIds: [doomed.id], organizationId }));
    const primary = (await tokens.deriveHumanDelegation(delegation.id, { taskId: own.id, projectId: doomed.id, organizationId }));
    const turn = (scope: string[]) => tokens.mint({ taskId: own.id, profileId: 'do', role: 'do', principal: 'user:alice',
      projectIds: scope, organizationId, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId: delegation.id });
    const agent = (await turn(projectIds));

    (await store.deleteProject(doomed.id));

    expect((await tokens.verify(agent.token))?.humanSubject?.userId).toBe('alice');
    expect((await tokens.verify((await turn([home.id])).token))).toBeDefined();
    expect((await store.getHumanDelegation(canaryDelegation.id))).toBeUndefined();
    expect((await store.getHumanDelegation(primary.id))).toBeUndefined();
  });

  it('preserves ordinary interactive browser identity', async () => {
    const human = (await tokens.mintPrincipal('user:alice', ['repository:write']));
    const identity = resolveCallerIdentity(human.record, 'alice');
    expect(requireInteractiveHuman(identity)).toMatchObject({ userId: 'alice', presence: 'interactive' });
    expect(resolveCallerIdentity(human.record, 'bob').humanSubject).toBeUndefined();
  });

  // #835: a run of an automation held a delegation for `projectId: p1`; the
  // task its agent created got one for `projectIds: [p1]` — the same single
  // project — and every turn of it failed "task-mismatched human delegation".
  it('treats projectId and a one-project projectIds as the same scope along a delegation chain', async () => {
    const human = (await tokens.mintPrincipal('user:alice', ['repository:write'], 'p1', 60_000, 'o1'));
    const run = (await tokens.delegateHuman(human.token, { taskId: 'run', projectId: 'p1', organizationId: 'o1' }))!;
    const runAgent = (await tokens.mint({ taskId: 'run', profileId: 'do', principal: 'user:alice', projectIds: ['p1'], organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: run.id }));
    const created = (await tokens.delegateHuman(runAgent.token, { taskId: 'created', projectIds: ['p1'], organizationId: 'o1' }))!;
    const agent = (await tokens.mint({ taskId: 'created', profileId: 'do', principal: 'user:alice', projectIds: ['p1'], organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: created.id }));
    expect(agent.record.humanSubject).toMatchObject({ userId: 'alice', presence: 'delegated' });
    expect((await tokens.delegationCovers(created.id, { projectId: 'p1', organizationId: 'o1' }))).toBe(true);

    // Still no wider than its parent: a child naming another project is refused.
    const now = Date.now();
    (await store.putHumanDelegation('dlg_wider', { id: 'dlg_wider', taskId: 'wider', humanUserId: 'alice', projectIds: ['p1', 'p2'],
      organizationId: 'o1', parentDelegationId: run.id, issuedAt: now, expiresAt: run.expiresAt }, run.expiresAt));
    await expect(tokens.mint({ taskId: 'wider', profileId: 'do', principal: 'user:alice', projectIds: ['p1'], organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: 'dlg_wider' })).rejects.toThrow(/task-mismatched/i);
    (await store.putHumanDelegation('dlg_unscoped', { id: 'dlg_unscoped', taskId: 'unscoped', humanUserId: 'alice',
      organizationId: 'o1', parentDelegationId: run.id, issuedAt: now, expiresAt: run.expiresAt }, run.expiresAt));
    await expect(tokens.mint({ taskId: 'unscoped', profileId: 'do', principal: 'user:alice', projectId: 'p1', organizationId: 'o1',
      ceiling: ['repository:write'], grantorCaps: ['repository:write'], delegationId: 'dlg_unscoped' })).rejects.toThrow(/task-mismatched/i);
  });
});
