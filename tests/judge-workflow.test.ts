import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
import { recordJudge } from '../src/platform/judge.js';
import { newId } from '../src/util/id.js';

/**
 * The project's authorized agent from the Task store only approves requests (owner,
 * 2026-12-02; wiki features/avatars § The judge) — real Temporal, activities
 * and gateway, the mock agent. A task under way whose Responder and Reviewer
 * forked it (made while it still answered and reviewed) runs them as the
 * role's plain default agent from its next turn: the developer's reach, none
 * of the authorized agent's, and nobody waits for a person. Its requests leg is in
 * tests/judge.test.ts: the decision is an API call.
 */
describe('the project’s authorized agent approves only: Responder and Reviewer forks of it run as plain agents (real Temporal + gateway, mock agent)', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  beforeAll(async () => {
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    gateway = await h.startGateway();
    // The agents' platform tools reach this gateway, as a turn's do in production.
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    for (const userId of ['owner', 'dev']) await h.store.setOrganizationMembership('org_personal', userId, 'member');
    await h.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    await gateway?.close();
    await h?.stop();
  });

  const tokenFor = async (userId: string, projectId: string) => (await h.tokens.mintPrincipal(`user:${userId}`,
    await h.authorization.capabilities(`user:${userId}`, projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
  const view = async (taskId: string) => h.client.workflow.getHandle(taskId).query<any>('view');
  const said = (v: any, author: string) => v.messages.filter((m: any) => m.author === author).map((m: any) => String(m.text)).join('\n');
  /** What its my_authorization call said it holds. */
  const held = (text: string): string[] => {
    const line = text.split('\n').reverse().find((candidate) => candidate.startsWith('my_authorization: '));
    return line ? JSON.parse(line.slice('my_authorization: '.length)).capabilities : [];
  };

  /**
   * A project with a developer, and a task of theirs under way whose Responder
   * and Reviewer fork an authorized agent with a Project maintainer's reach — as the
   * store's authorized agent's routes did — resting; then that authorized agent is the project's
   * judge, approving requests only, as it is now.
   */
  async function underWay(prompt: string, routes: { responder?: string; confirm?: string }) {
    const repo = await h.makeRepo(newId('judged'));
    const project = await h.store.createProject(newId('Judged'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
    await h.store.setProjectMembership(project.id, { kind: 'user', userId: 'dev' }, 'member');
    await h.authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    const avatar = await h.api.createTask(await tokenFor('owner', project.id), { projectId: project.id, draft: true, title: 'Approve agent requests',
      prompt: 'Decide for the project.', authorization: { level: 'maintainer', scope: 'projects', projectIds: [project.id] },
      params: { 'agent:do': { provider: 'mock' }, avatar: { callableBy: ['@project'], roles: ['responder', 'confirm'] } } });
    const fork = { kind: 'agent', provider: 'mock', resumeFrom: { taskId: avatar.id, role: 'do' } };
    const task = await h.api.createTask(await tokenFor('dev', project.id), { projectId: project.id, workflow: 'software-dev',
      params: { 'agent:do': { provider: 'mock' }, prompt: 'Start.\n@pause 30',
        responder: { ...fork, prompt: routes.responder ?? '' }, confirm: { layers: [{ ...fork, prompt: routes.confirm ?? '' }] } } });
    await expect.poll(async () => (await view(task.id)).waitingFor?.kind, { timeout: 60_000 }).toBe('timer');
    await h.store.patchTaskParams(avatar.id, { judge: { approves: true }, avatar: { callableBy: ['@project'], roles: ['confirm'] } });
    await recordJudge(h.store, project.id, (await h.store.getTask(avatar.id))!, true);
    await h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text: prompt });
    return { project, avatar, task };
  }
  const skipped = async (taskId: string) => (await h.store.eventsOfType(taskId, 'session.fork-skipped')).map((event) => event.payload);

  it('the Responder answers as the plain default agent: the developer’s reach, none of the authorized agent’s', async () => {
    const { task } = await underWay('Ask now.\n@pause 30 :: input -- May I write a.txt?', { responder: '@tool my_authorization {}' });
    await expect.poll(async () => said(await view(task.id), 'responder'), { timeout: 60_000 }).toMatch(/my_authorization: /);
    const answered = held(said(await view(task.id), 'responder'));
    expect(answered).toContain('task:read');
    expect(answered).not.toContain('project:settings:write');
    expect(await skipped(task.id)).toEqual([expect.objectContaining({ role: 'responder', reason: 'avatar-duty-off' })]);
    await h.client.workflow.getHandle(task.id).cancel();
  }, 120_000);

  it('the Reviewer decides the Review as the plain default agent, and the work lands with no person asked', async () => {
    const { task } = await underWay('Build it.\n@write a.txt :: one', { confirm: '@tool my_authorization {}\n@confirm confirm :: Does what it says.' });
    expect(await h.client.workflow.getHandle(task.id).result()).toMatchObject({ stage: 'done' });
    const reviewed = held(said(await view(task.id), 'confirm'));
    expect(reviewed).toContain('task:read');
    expect(reviewed).not.toContain('project:settings:write');
    expect(await skipped(task.id)).toEqual([expect.objectContaining({ role: expect.stringMatching(/^confirm/), reason: 'avatar-duty-off' })]);
  }, 120_000);
});
