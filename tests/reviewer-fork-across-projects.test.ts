import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
import { newId } from '../src/util/id.js';
import { AppGrants } from '../src/auth/app-grants.js';

/**
 * The organization's CEO makes a task in one of the organization's projects
 * and has a fork of itself review it (a Review layer resuming the CEO's agent).
 * The task's own Authorization names only its project: the Reviewer is given
 * the CEO's project, as an authority of its own granted by the CEO, so the task
 * is not (#1219, #1221 were given Maintainer in the CEO project for this).
 * Real Temporal, activities and git; the mock agent; the turn's own check that
 * it may read the conversation it forks (activities/core.ts) runs as in
 * production.
 */
describe('a CEO fork reviewing a task in another project (real Temporal + git, mock agent)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    await h.store.setOrganizationMembership('org_personal', 'owner', 'owner');
    await h.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
    await h.store.setOrganizationMembership('org_personal', 'dev', 'member');
  }, 60_000);
  afterAll(async () => { await h?.stop(); });

  const project = async (name: string) => {
    const repo = await h.makeRepo(newId(name.toLowerCase()));
    return h.store.createProject(newId(name), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  };
  /** The CEO, finished, so a fork of it reviews at once (a working one is asked itself). */
  const ceoTask = async (projectId: string) => {
    const ceo = await h.store.createTask({ projectId, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'Run the firm.',
        _authorization: { level: 'superadmin', scope: 'organization', organizationId: 'org_personal', principal: 'user:owner', capabilities: [] } } });
    await h.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ stage: 'done', status: 'done',
      messages: [{ id: 'm1', role: 'user', text: 'Run the firm.', ts: 1 }, { id: 'm2', role: 'assistant', text: 'I made "Build it" in Work.', ts: 2 }] }), ceo.id);
    return ceo;
  };
  /** The CEO's own turn token, as turnAuthority mints it: organization-wide, for its person. */
  const ceoToken = async (taskId: string) => {
    const held = await h.authorization.capabilities('user:owner', undefined, 'org_personal');
    return (await h.tokens.mint({ taskId, profileId: 'superadmin', role: 'do', participant: 'do', principal: 'user:owner',
      organizationId: 'org_personal', ceiling: held, grantorCaps: held } as any)).token;
  };
  const review = (taskId: string) => ({ layers: [{ kind: 'agent', provider: 'mock', live: true,
    resumeFrom: { role: 'do', taskId }, prompt: '@confirm confirm' }] });

  it('starts it with only its own project and the fork reviews it to Done', async () => {
    const [ceoProject, work] = [await project('CEO'), await project('Work')];
    const ceo = await ceoTask(ceoProject.id);
    const task = await h.api.createTask(await ceoToken(ceo.id), { projectId: work.id, title: 'Build it',
      prompt: 'Build it.\n@write a.txt :: one',
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [work.id] }, params: { confirm: review(ceo.id) } });
    expect((task.params._authorization as any).projectIds).toEqual([work.id]);
    expect((task.params._agentAuthorization as any).confirm).toMatchObject({ projectIds: [work.id, ceoProject.id], principal: 'user:owner' });
    const handle = h.client.workflow.getHandle(task.id);
    try {
      expect((await handle.result()).stage).toBe('done');
      const view = (await h.store.getTask(task.id))!.lastView as any;
      expect(view.participants.find((p: any) => p.key === 'confirm')?.spec).toMatchObject({ resumeFrom: { taskId: ceo.id } });
      expect(view.messages.some((m: any) => m.author === 'confirm')).toBe(true);
      expect(await h.store.eventsOfType(task.id, 'session.fork-failed')).toEqual([]);
      expect((await h.store.eventsOfType(task.id, 'session.forked')).map((e: any) => e.payload.role)).toContain('confirm');
    } finally {
      await handle.signal('cancel').catch(() => undefined);
    }
  }, 120_000);

  it('refuses someone who cannot read the CEO project, and makes no task', async () => {
    const [ceoProject, work] = [await project('CEO'), await project('Work')];
    await h.authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(work.id), profileId: 'maintainer' });
    const ceo = await ceoTask(ceoProject.id);
    const held = await h.authorization.capabilities('user:dev', work.id, 'org_personal');
    // dev's own session (an app grant with no limit), as the console or CLI mints it.
    const grants = new AppGrants(h.store);
    h.tokens.connectIdentitySessions((sessionId, userId) => grants.live(sessionId, userId)); // the harness runs no identity service
    const grant = await grants.create({ userId: 'dev', kind: 'cli', clientId: 'tavya-cli', name: 'laptop' });
    const dev = (await h.tokens.mintPrincipal('user:dev', held, work.id, undefined, 'org_personal', grant.id)).token;
    await expect(h.api.createTask(dev, { projectId: work.id, title: 'Build it', prompt: 'Build it.',
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [work.id] }, params: { confirm: review(ceo.id) } }))
      .rejects.toThrow(/^You can’t fork #\d+: you can’t read tasks’ conversations in a project you can’t see\./);
    expect(await h.store.listTasks(work.id)).toEqual([]);
  }, 60_000);
});
