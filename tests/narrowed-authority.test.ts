import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority, connectLiveAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';

/**
 * Task #1307 (#1269's "delegation is scoped to selected projects"). The end
 * to end sequence is tests/avatar-project-access-workflow.test.ts; these are
 * its regressions, without Temporal:
 * - an approver cannot grant beyond its own authority: an authorized agent whose reach
 *   is one project is not asked for another, and its approval is refused,
 *   naming who can, with nothing recorded;
 * - the owner's own approval re-makes the task's permission to act for them
 *   across every project, so its next turn's token reaches them;
 * - a task an authorized agent approved may ask for more (only a fork of one may not);
 * - `narrowToDelegation`, what a turn keeps when its grant outreaches its person's permission.
 */
async function fixture() {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-narrowed-'));
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }, { id: 'dev', name: 'Dana Dev' }, { id: 'admin', name: 'Grace Admin' }]);
  const tavya = await store.createProject('tavya');
  const lvpm = await store.createProject('lvpm');
  const thesis = await store.createProject('thesis');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  // Dana: a developer in tavya alone. Grace: an administrator of the organization.
  for (const userId of ['dev', 'admin']) await store.setOrganizationMembership('org_personal', userId, 'member');
  await store.setProjectMembership(tavya.id, { kind: 'user', userId: 'dev' }, 'member');
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(tavya.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope('org_personal'), profileId: 'administrator' });
  const tokens = new TokenAuthority(store);
  // Production's live checks: a delegation holds while its person acts there; a turn's token is bound by them.
  connectLiveAuthority(tokens, authorization);
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  const person = async (userId: string, projectId?: string) => (await tokens.mintPrincipal(`user:${userId}`,
    await authorization.capabilities(`user:${userId}`, projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
  const owner = (projectId?: string) => person('owner', projectId);
  /** `userId`'s (the owner's) Developer task in tavya, under way. */
  const ownersTask = async (userId = 'owner') => {
    const task = await api.createTask(await person(userId, tavya.id), { projectId: tavya.id, prompt: 'Showcase', draft: true,
      authorization: { level: 'developer', scope: 'projects', projectIds: [tavya.id] } });
    await store.patchTaskParams(task.id, { draft: false });
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {} } as any);
    return (await store.getTask(task.id))!;
  };
  /** The token its turn mints, as `turnAuthority` does: its stored grant, its scope with the projects
   * approved for it, its delegation, bound by its person but in the approved projects. */
  const turn = async (taskId: string, principal?: string) => {
    const stored = (await store.getTask(taskId))!.params._authorization as { capabilities: string[]; projectIds: string[];
      approvedProjectIds?: string[]; delegationId?: string; principal: string };
    const caps = [...stored.capabilities, 'task:escalate'];
    const approved = stored.approvedProjectIds ?? [];
    return tokens.mint({ taskId, profileId: 'do', role: 'do', principal: principal ?? stored.principal,
      projectIds: [...new Set([...stored.projectIds, ...approved])], organizationId: 'org_personal',
      ceiling: caps, grantorCaps: caps, ...(stored.delegationId ? { delegationId: stored.delegationId,
        beyondPerson: ['task:escalate'], ...(approved.length ? { beyondPersonProjects: approved } : {}) } : {}) });
  };
  return { store, tavya, lvpm, thesis, authorization, tokens, api, owner, person, ownersTask, turn,
    close: async () => { await store.close(); fs.rmSync(contentDir, { recursive: true, force: true }); } };
}

describe('approving project access for a task (#1269)', () => {
  it('never asks an authorized agent for more than it holds, refuses its approval naming who can, and records nothing', async () => {
    const f = await fixture();
    try {
      // tavya's own authorized agent: Project maintainer of tavya, nothing in lvpm.
      const judge = await f.api.runStoreTask(await f.owner(), f.tavya.id, JUDGE_TEMPLATE_ID);
      const task = await f.ownersTask();
      const before = (await f.store.getTask(task.id))!.params._authorization;
      const asked = await f.api.requestPermission((await f.turn(task.id)).token, { projectIds: [f.lvpm.id], reason: 'Read the paper.' });
      expect(asked.audience).not.toContain(`avatar:${judge.id}`);
      const [request] = await new PermissionRequests(f.store, 'org_personal').requests({ taskId: task.id });
      expect(request).toMatchObject({ status: 'pending' });
      expect(request!.recipients).toContain('owner');
      expect(request!.avatarRecipients ?? []).toEqual([]);

      // Were it to try, with its full authority: refused, in plain words, naming the owner.
      const authority = await taskAuthorityNow(f.store, f.authorization, (await f.store.getTask(judge.id))!);
      const avatar = (await f.tokens.mint({ taskId: judge.id, profileId: 'do', role: 'do', principal: `avatar:${judge.id}`,
        projectIds: [f.tavya.id], organizationId: 'org_personal', ceiling: authority.capabilities, grantorCaps: authority.capabilities })).token;
      await expect(f.api.resolvePermissionRequest(avatar, { organizationId: 'org_personal', requestId: request!.id, action: 'approve' }))
        .rejects.toThrow(/You cannot grant this: it needs .* in lvpm .*Ada Owner( or Grace Admin)? can\./);
      expect((await new PermissionRequests(f.store, 'org_personal').requests({ taskId: task.id }))[0]!.status).toBe('pending');
      expect((await f.store.getTask(task.id))!.params._authorization).toEqual(before);
    } finally { await f.close(); }
  });

  it('the owner\'s own approval makes the task act for them in every project, and its next turn\'s token reaches them all', async () => {
    const f = await fixture();
    try {
      const task = await f.ownersTask();
      const asked = await f.api.requestPermission((await f.turn(task.id)).token, { projectIds: [f.lvpm.id, f.thesis.id], reason: 'Read the papers.' });
      expect(await f.api.resolvePermissionRequest(await f.owner(f.tavya.id), { organizationId: 'org_personal', requestId: asked.requestId!, action: 'approve' }))
        .toMatchObject({ status: 'granted' });
      const stored = (await f.store.getTask(task.id))!.params._authorization as Record<string, unknown>;
      expect(stored).toMatchObject({ principal: 'user:owner', projectIds: [f.tavya.id, f.lvpm.id, f.thesis.id] });
      expect(await f.tokens.delegationCovers(String(stored.delegationId), { projectIds: [f.tavya.id, f.lvpm.id, f.thesis.id],
        organizationId: 'org_personal' })).toBe(true);
      const next = await f.turn(task.id);
      expect(next.record).toMatchObject({ projectIds: [f.tavya.id, f.lvpm.id, f.thesis.id], humanSubject: { userId: 'owner' } });
    } finally { await f.close(); }
  });

  it('a request for projects the stored grant names but its delegation does not is not "already granted": approving re-makes the delegation', async () => {
    const f = await fixture();
    try {
      const task = await f.ownersTask();
      const stored = (await f.store.getTask(task.id))!.params._authorization as Record<string, unknown>;
      // #1269's shape: the grant says tavya and lvpm, its person's delegation tavya alone.
      await f.store.patchTaskParams(task.id, { _authorization: { ...stored, projectIds: [f.tavya.id, f.lvpm.id] } });
      const selection = { level: 'developer', scope: 'projects' as const, projectIds: [f.tavya.id, f.lvpm.id] };
      const request = await new PermissionRequests(f.store, 'org_personal').request({ taskId: task.id, projectId: f.tavya.id, role: 'do',
        capabilities: [], projectIds: [f.lvpm.id], baseAuthorization: selection, audience: ['user:owner'], recipients: ['owner'],
        reason: 'Its permission from Ada Owner reaches only tavya.', requestedBy: 'system:authority' });
      const decided = await f.api.resolvePermissionRequest(await f.owner(f.tavya.id), { organizationId: 'org_personal', requestId: request.id, action: 'approve' });
      expect(decided.status).toBe('granted');
      const delegationId = String(((await f.store.getTask(task.id))!.params._authorization as Record<string, unknown>).delegationId);
      expect(delegationId).not.toBe(String(stored.delegationId));
      expect(await f.tokens.delegationCovers(delegationId, { projectIds: [f.tavya.id, f.lvpm.id], organizationId: 'org_personal' })).toBe(true);
    } finally { await f.close(); }
  });

  it('a task an authorized agent approved may ask for more projects; a fork of an authorized agent may not', async () => {
    const f = await fixture();
    try {
      const judge = await f.api.runStoreTask(await f.owner(), f.tavya.id, JUDGE_TEMPLATE_ID);
      const task = await f.ownersTask();
      const stored = (await f.store.getTask(task.id))!.params._authorization as Record<string, unknown>;
      // Approved by the authorized agent: backed by it, acting for no one's delegation (as setTaskAuthorization stores it).
      const { delegationId: _gone, ...rest } = stored;
      await f.store.patchTaskParams(task.id, { _authorization: { ...rest, principal: `avatar:${judge.id}`, calledFor: 'owner' } });
      const backed = await f.turn(task.id, `avatar:${judge.id}`);
      expect(await f.api.requestPermission(backed.token, { projectIds: [f.lvpm.id], reason: 'Read the paper.' }))
        .toMatchObject({ status: 'needs_approval', projectIds: [f.lvpm.id] });

      const fork = await f.store.createTask({ projectId: f.tavya.id, title: 'Decide', workflow: 'just-do', workflowVersion: '1.0.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'decide', 'agent:do': { resumeFrom: { taskId: judge.id, role: 'do' } },
          _authorization: { ...rest, principal: `avatar:${judge.id}`, calledFor: 'owner' } } });
      const forkToken = await f.turn(fork.id, `avatar:${judge.id}`);
      await expect(f.api.requestPermission(forkToken.token, { projectIds: [f.lvpm.id], reason: 'More.' }))
        .rejects.toThrow(/update the authorized agent’s authorization before expanding its project access/);
    } finally { await f.close(); }
  });
});

/**
 * The CEO's review of #1307's first answer: an authorized agent's approval must not
 * change whose task it is. Approving re-made the task's authorization from
 * the authorized agent's bearer, which acts for nobody: #1269 then held no delegation of
 * the owner's, so Sign out everywhere missed it, sub-tasks lost its person and
 * GitHub account, and the owner's live authority no longer bounded it.
 */
describe('an approval never changes whose task it is', () => {
  /** The organization's authorized agent (Super-administrator, organization-wide), and a call of it to decide `requestId`. */
  async function organizationJudge(f: Awaited<ReturnType<typeof fixture>>) {
    const { project: ceo } = await f.store.ensureOrganizationCoordinatorProject('org_personal');
    await f.store.setProjectMembership(ceo.id, { kind: 'user', userId: 'owner' }, 'owner');
    const judge = await f.api.runStoreTask(await f.owner(), f.tavya.id, JUDGE_TEMPLATE_ID, { scope: 'organization' });
    const decide = async () => {
      const decider = (await f.store.listTasks(ceo.id)).filter((task) => task.params._avatarRole === 'decide').at(-1)!;
      const authority = await taskAuthorityNow(f.store, f.authorization, decider);
      return (await f.tokens.mint({ taskId: decider.id, profileId: 'do', role: 'do', principal: `avatar:${judge.id}`,
        organizationId: 'org_personal', ceiling: authority.capabilities, grantorCaps: authority.capabilities })).token;
    };
    return { judge, decide };
  }

  it('an authorized agent\'s approval widens the owner\'s permission: still theirs for sign-out, personal items, GitHub and sub-tasks', async () => {
    const f = await fixture();
    try {
      const { judge, decide } = await organizationJudge(f);
      const task = await f.ownersTask();
      await f.store.patchTaskParams(task.id, { _githubAccountId: 'abhimanyu' });
      const before = (await f.store.getTask(task.id))!.params._authorization as Record<string, any>;
      const asked = await f.api.requestPermission((await f.turn(task.id)).token, { projectIds: [f.lvpm.id, f.thesis.id], reason: 'Read the papers.' });
      expect(asked.audience).toEqual([`avatar:${judge.id}`]);
      expect(await f.api.resolvePermissionRequest(await decide(), { organizationId: 'org_personal', requestId: asked.requestId!, action: 'approve' }))
        .toMatchObject({ status: 'granted' });

      const after = (await f.store.getTask(task.id))!;
      const stored = after.params._authorization as Record<string, any>;
      // Its own selection and principal are as the owner gave them; the authorized agent's projects are recorded beside them.
      expect(stored).toMatchObject({ principal: 'user:owner', level: 'developer', projectIds: [f.tavya.id], approvedProjectIds: [f.lvpm.id, f.thesis.id] });
      expect(stored.calledFor).toBeUndefined();
      expect(after.params._githubAccountId).toBe('abhimanyu');
      expect(await f.store.taskPersonUserId(task.id)).toBe('owner');
      // Its delegation: the owner's, widened from the one it had, by the authorized agent's approval.
      const delegation = (await f.store.getHumanDelegation(stored.delegationId)) as Record<string, any>;
      expect(delegation).toMatchObject({ humanUserId: 'owner', taskId: task.id, projectIds: [f.tavya.id, f.lvpm.id, f.thesis.id],
        widenedFrom: before.delegationId, widenedBy: { requestId: asked.requestId } });
      // Its next turn: the owner's, in all three projects.
      const next = await f.turn(task.id);
      expect(next.record).toMatchObject({ principal: 'user:owner', humanSubject: { userId: 'owner' }, projectIds: [f.tavya.id, f.lvpm.id, f.thesis.id] });
      expect((await f.tokens.check(next.token, 'project:read', { projectId: f.lvpm.id, organizationId: 'org_personal' })).ok).toBe(true);
      // A sub-task it makes acts for the owner too, in what it was given.
      expect(await f.tokens.deriveHumanDelegation(stored.delegationId, { taskId: 'its-sub-task', projectIds: [f.lvpm.id], organizationId: 'org_personal' }))
        .toMatchObject({ humanUserId: 'owner' });
      // The owner's personal items see it as theirs (Store.taskPersonUserId, above); Sign out everywhere stops it.
      expect((await f.api.personAutomations('owner', 'everywhere')).stopping.map((row) => row.id)).toContain(task.id);
      // Withdrawing the delegation it widened withdraws the widened one too.
      await f.store.revokeHumanDelegation(before.delegationId);
      expect(await f.tokens.delegationCovers(stored.delegationId, { projectIds: [f.tavya.id], organizationId: 'org_personal' })).toBe(false);
    } finally { await f.close(); }
  });

  it('another person\'s approval keeps the task its person\'s, who then works in a project they cannot reach themself', async () => {
    const f = await fixture();
    try {
      const task = await f.ownersTask('dev');
      const asked = await f.api.requestPermission((await f.turn(task.id)).token, { projectIds: [f.lvpm.id], reason: 'Read the paper.' });
      expect(await f.api.resolvePermissionRequest(await f.person('admin'), { organizationId: 'org_personal', requestId: asked.requestId!, action: 'approve' }))
        .toMatchObject({ status: 'granted' });
      const stored = (await f.store.getTask(task.id))!.params._authorization as Record<string, any>;
      expect(stored).toMatchObject({ principal: 'user:dev', approvedProjectIds: [f.lvpm.id] });
      expect(await f.store.taskPersonUserId(task.id)).toBe('dev');
      const next = await f.turn(task.id);
      expect(next.record).toMatchObject({ humanSubject: { userId: 'dev' }, personBound: { userId: 'dev', beyondProjects: [f.lvpm.id] } });
      // In lvpm it holds what Grace approved; in tavya, what Dana holds now.
      const check = (capability: string, projectId: string) => f.tokens.check(next.token, capability, { projectId, organizationId: 'org_personal' });
      expect((await check('project:read', f.lvpm.id)).ok).toBe(true);
      expect((await check('project:read', f.tavya.id)).ok).toBe(true);
      // Dana's task, not Grace's: Grace's Sign out everywhere does not stop it; Dana's does.
      expect((await f.api.personAutomations('admin', 'everywhere')).stopping.map((row) => row.id)).not.toContain(task.id);
      expect((await f.api.personAutomations('dev', 'everywhere')).stopping.map((row) => row.id)).toContain(task.id);
    } finally { await f.close(); }
  });

  it('an authorized agent approving a held task\'s authorization keeps it acting for the person whose agent asked', async () => {
    const f = await fixture();
    try {
      const { judge, decide } = await organizationJudge(f);
      const parent = await f.ownersTask();
      // Its agent makes a task that asks to start as a Maintainer in tavya.
      const held = await f.api.createTask((await f.turn(parent.id)).token, { projectId: f.tavya.id, prompt: 'Tune the settings',
        holdForAuthorization: true, authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.tavya.id] } });
      expect(held.authorizationRequest?.audience).toEqual([`avatar:${judge.id}`]);
      expect(await f.store.taskPersonUserId(held.id)).toBe('owner');
      await f.api.resolveAuthorizationRequest(await decide(), { organizationId: 'org_personal', requestId: held.authorizationRequest!.id, action: 'approve' });
      const stored = (await f.store.getTask(held.id))!.params._authorization as Record<string, any>;
      // Granted by the authorized agent (bounded by it every turn), for the owner: their delegation, not none.
      expect(stored).toMatchObject({ principal: `avatar:${judge.id}`, level: 'maintainer' });
      expect(await f.store.getHumanDelegation(stored.delegationId)).toMatchObject({ humanUserId: 'owner', taskId: held.id, projectIds: [f.tavya.id] });
      expect(await f.store.taskPersonUserId(held.id)).toBe('owner');
    } finally { await f.close(); }
  });

  it('the person\'s own approval re-makes their permission as before, bound by them everywhere', async () => {
    const f = await fixture();
    try {
      const task = await f.ownersTask();
      const asked = await f.api.requestPermission((await f.turn(task.id)).token, { projectIds: [f.lvpm.id], reason: 'Read the paper.' });
      await f.api.resolvePermissionRequest(await f.owner(f.tavya.id), { organizationId: 'org_personal', requestId: asked.requestId!, action: 'approve' });
      const stored = (await f.store.getTask(task.id))!.params._authorization as Record<string, any>;
      expect(stored).toMatchObject({ principal: 'user:owner', projectIds: [f.tavya.id, f.lvpm.id] });
      expect(stored.approvedProjectIds).toBeUndefined();
      expect(((await f.store.getHumanDelegation(stored.delegationId)) as Record<string, any>).widenedFrom).toBeUndefined();
    } finally { await f.close(); }
  });
});

describe('TokenAuthority.narrowToDelegation', () => {
  it('keeps what the delegation reaches, says what it cut off, and leaves a withdrawn or foreign one to mint', async () => {
    const f = await fixture();
    try {
      const task = await f.ownersTask();
      const delegationId = String(((await f.store.getTask(task.id))!.params._authorization as Record<string, unknown>).delegationId);
      const org = 'org_personal';
      expect(await f.tokens.narrowToDelegation(delegationId, { projectIds: [f.tavya.id, f.lvpm.id, f.thesis.id], organizationId: org }, f.tavya.id))
        .toEqual({ scope: { projectId: f.tavya.id, organizationId: org }, lost: { projectIds: [f.lvpm.id, f.thesis.id] } });
      // An organization-wide grant: the delegation's projects, the rest of the organization cut off.
      expect(await f.tokens.narrowToDelegation(delegationId, { organizationId: org }, f.tavya.id))
        .toEqual({ scope: { projectId: f.tavya.id, organizationId: org }, lost: { projectIds: [], wider: 'organization' } });
      // Nothing of it reached: the task's own project, which it does reach.
      expect((await f.tokens.narrowToDelegation(delegationId, { projectIds: [f.lvpm.id], organizationId: org }, f.tavya.id))?.scope)
        .toEqual({ projectId: f.tavya.id, organizationId: org });
      // Another organization's scope, or a withdrawn delegation: not narrowed (mint says why).
      expect(await f.tokens.narrowToDelegation(delegationId, { projectIds: [f.tavya.id], organizationId: 'org_other' }, f.tavya.id)).toBeUndefined();
      await f.tokens.revokeTaskDelegation(task.id);
      expect(await f.tokens.narrowToDelegation(delegationId, { projectIds: [f.tavya.id, f.lvpm.id], organizationId: org }, f.tavya.id)).toBeUndefined();
    } finally { await f.close(); }
  });
});
