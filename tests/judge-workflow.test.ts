import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
import { JUDGE_TEMPLATE_ID, type JudgeDuties } from '../src/domain/judge.js';
import { newId } from '../src/util/id.js';

/**
 * The project's Avatār from the Task store at work (wiki features/avatars §
 * The judge), each "Does" switch on its own — real Temporal, activities and
 * gateway, the mock agent: the route a switch sets forks the Avatār, the fork
 * acts with the Avatār's authority (a developer's task, a Project maintainer's
 * reach: `project:settings:write`) and does the job — answers, or decides the
 * Review — while the other routes stay the project's own. Its requests leg
 * (`approves`) is in tests/judge.test.ts: the decision is an API call.
 */
describe('the project’s Avatār at work, one switch at a time (real Temporal + gateway, mock agent)', () => {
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

  /** A project with a developer, and its Avatār doing only `duties`. */
  async function judged(duties: Partial<JudgeDuties>) {
    const repo = await h.makeRepo(newId('judged'));
    const project = await h.store.createProject(newId('Judged'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
    await h.store.setProjectMembership(project.id, { kind: 'user', userId: 'dev' }, 'member');
    await h.authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    const judge = await h.api.runStoreTask(await tokenFor('owner', project.id), project.id, JUDGE_TEMPLATE_ID,
      { params: { 'agent:do': { provider: 'mock' }, judge: { approves: false, answers: false, reviews: false, ...duties } } });
    return { project, judge };
  }
  /** The mock agent takes its script from the instructions of the route that
   * calls it in: add one to the route the switch set (it still forks the Avatār). */
  async function script(projectId: string, key: 'responder' | 'confirm', lines: string) {
    const common: Record<string, any> = { ...(await h.store.getSettings(projectId, '__common__')) };
    const spec = key === 'responder' ? common.responder : common.confirm.layers[0];
    spec.prompt = `${spec.prompt}\n${lines}`;
    await h.store.setSettings(projectId, '__common__', common);
  }
  const view = async (taskId: string) => h.client.workflow.getHandle(taskId).query<any>('view');
  const said = (v: any, author: string) => v.messages.filter((m: any) => m.author === author).map((m: any) => String(m.text)).join('\n');
  /** What its my_authorization call said it holds. */
  const held = (text: string): string[] => {
    const line = text.split('\n').reverse().find((candidate) => candidate.startsWith('my_authorization: '));
    return line ? JSON.parse(line.slice('my_authorization: '.length)).capabilities : [];
  };
  const forksJudge = (v: any, key: string, judgeId: string) => v.participants.some((p: any) => p.key === key && p.spec?.resumeFrom?.taskId === judgeId);

  it('Answers questions alone: the project’s Responder is a fork of it that answers with its authority; it reviews nothing', async () => {
    const { project, judge } = await judged({ answers: true });
    // (Its answer is what its tool said: the mock's reply when it says nothing else.)
    await script(project.id, 'responder', '@tool my_authorization {}');
    // Its agent asks the task's usual input route — the project's Responder.
    const task = await h.api.createTask(await tokenFor('dev', project.id), { projectId: project.id, workflow: 'software-dev',
      params: { 'agent:do': { provider: 'mock' }, prompt: 'Start.\n@write a.txt :: one\n@pause 30 :: input -- May I write a.txt?' } });
    await expect.poll(async () => said(await view(task.id), 'responder'), { timeout: 60_000 }).toMatch(/my_authorization: /);
    const v = await view(task.id);
    expect(forksJudge(v, 'responder', judge.id)).toBe(true);
    // It answered, as the Avatār: a Project maintainer's reach in a developer's task.
    expect(held(said(v, 'responder'))).toContain('project:settings:write');
    // Reviewing is still the project's own (a person): no Reviewer forks it.
    expect(forksJudge(v, 'confirm', judge.id)).toBe(false);
    await h.client.workflow.getHandle(task.id).cancel();
  }, 120_000);

  it('Reviews work alone: the project’s Review is a fork of it that decides it with its authority; it answers nothing', async () => {
    const { project, judge } = await judged({ reviews: true });
    await script(project.id, 'confirm', '@tool my_authorization {}\n@confirm confirm :: Does what it says.');
    const task = await h.api.createTask(await tokenFor('dev', project.id), { projectId: project.id, workflow: 'software-dev',
      params: { 'agent:do': { provider: 'mock' }, prompt: 'Build it.\n@write a.txt :: one' } });
    // Its decision lands the work: no person was asked.
    expect(await h.client.workflow.getHandle(task.id).result()).toMatchObject({ stage: 'done' });
    const v = await view(task.id);
    expect(forksJudge(v, 'confirm', judge.id)).toBe(true);
    expect(held(said(v, 'confirm'))).toContain('project:settings:write');
    expect(forksJudge(v, 'responder', judge.id)).toBe(false);
  }, 120_000);

  it('switching Answers questions off takes its authority from a Responder already forking it, at its next turn; a new task can no longer name it', async () => {
    const { project, judge } = await judged({ answers: true });
    await script(project.id, 'responder', '@tool my_authorization {}');
    const dev = await tokenFor('dev', project.id);
    // Made while it answers: the route forks it. Its agent rests before asking.
    const task = await h.api.createTask(dev, { projectId: project.id, workflow: 'software-dev',
      params: { 'agent:do': { provider: 'mock' }, prompt: 'Start.\n@pause 30' } });
    await expect.poll(async () => (await view(task.id)).waitingFor?.kind, { timeout: 60_000 }).toBe('timer');
    expect(forksJudge(await view(task.id), 'responder', judge.id)).toBe(true);
    await h.api.updateArmedParams(await tokenFor('owner', project.id), judge.id,
      { judge: { approves: false, answers: false, reviews: false } }, { keepArmed: false });
    // Now it asks: its copy of the route still names the Avatār, but the
    // Responder is the project's default agent again, as the route put back is
    // — the developer's reach, none of the Avatār's.
    await h.client.workflow.getHandle(task.id).signal('followUp', { id: 'f1', role: 'user', ts: Date.now(), text: 'Ask now.\n@pause 30 :: input -- May I write a.txt?' });
    await expect.poll(async () => said(await view(task.id), 'responder'), { timeout: 60_000 }).toMatch(/my_authorization: /);
    const answered = held(said(await view(task.id), 'responder'));
    expect(answered).toContain('task:read');
    expect(answered).not.toContain('project:settings:write');
    expect((await h.store.eventsOfType(task.id, 'session.fork-skipped')).map((event) => event.payload))
      .toEqual([expect.objectContaining({ role: 'responder', reason: 'avatar-duty-off' })]);
    await h.client.workflow.getHandle(task.id).cancel();
    // And no new task may fork it as a Responder.
    await expect(h.api.createTask(dev, { projectId: project.id, workflow: 'software-dev', params: { 'agent:do': { provider: 'mock' }, prompt: 'x',
      responder: { kind: 'agent', resumeFrom: { taskId: judge.id, role: 'do' } } } })).rejects.toThrow(/can't be forked as a Responder/);
  }, 120_000);
});
