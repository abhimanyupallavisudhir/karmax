import { afterAll, beforeAll, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

// A task's Parameters say who created it, whatever their credential: a person
// in the console, the same person through a CLI login, an MCP app or a
// personal token, a task's agent (linked to its task, when the reader may read
// it), or tavya's own automation. The view carries it as `creator`.
let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); });
afterAll(async () => { await f.g.close(); });

async function createDraft(auth: { cookie?: string; bearer?: string }, projectId: string, title: string) {
  const created = await f.call('POST', `/api/projects/${projectId}/tasks`, auth,
    { workflow: 'software-dev', title, params: { prompt: title }, draft: true });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body as { id: string; num?: number };
}
/** As if it had started (no Temporal here): no longer a draft, and its workflow published a view. */
async function start(taskId: string) {
  await f.g.store.clearDraft(taskId);
  await f.g.store.db.prepare('UPDATE tasks SET lastView=? WHERE id=?').run(JSON.stringify({ taskId, title: 'x', workflow: 'software-dev',
    stage: 'do', status: 'active', actions: [], state: {} }), taskId);
}
async function creatorOf(taskId: string, auth: { cookie?: string; bearer?: string } = { cookie: f.cookie }) {
  const view = await f.call('GET', `/api/tasks/${taskId}`, auth);
  expect(view.status, JSON.stringify(view.body)).toBe(200);
  return view.body?.creator;
}

it('names a person who created a task in the console, with no credential beside them', async () => {
  const task = await createDraft({ cookie: f.cookie }, f.site.id, 'From the console');
  expect(await creatorOf(task.id)).toEqual({ createdBy: { kind: 'user', userId: f.user.id } });
  await start(task.id);
  expect(await creatorOf(task.id)).toEqual({ createdBy: { kind: 'user', userId: f.user.id } });
});

it('names the CLI login or personal token a person created a task with', async () => {
  const { access_token } = await f.deviceLogin({}, 'ada-laptop');
  const byCli = await createDraft({ bearer: access_token }, f.site.id, 'From the CLI');
  expect(await creatorOf(byCli.id)).toMatchObject({ createdBy: { kind: 'user', userId: f.user.id },
    via: { kind: 'cli', name: 'ada-laptop', grantId: expect.any(String) } });

  const minted = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'CI', expiresInDays: 7 });
  expect(minted.status, JSON.stringify(minted.body)).toBe(201);
  const byToken = await createDraft({ bearer: minted.body.token }, f.site.id, 'From CI');
  expect(await creatorOf(byToken.id)).toMatchObject({ createdBy: { kind: 'user', userId: f.user.id },
    via: { kind: 'token', name: 'CI', grantId: minted.body.id } });

  // The list record carries it too: a draft's page is its form, which has no view.
  const list = await f.call('GET', `/api/projects/${f.site.id}/tasks`, { cookie: f.cookie });
  const tasks = Array.isArray(list.body) ? list.body : list.body.tasks;
  expect(tasks.find((t: any) => t.id === byCli.id)).toMatchObject({ createdBy: { kind: 'user', userId: f.user.id },
    createdVia: { kind: 'cli', name: 'ada-laptop' } });
});

it("names a task's agent with a link to its task, only for a reader who may read that task", async () => {
  const source = await createDraft({ cookie: f.cookie }, f.docs.id, 'Planner');
  const agent = (await f.g.tokens.mint({ taskId: source.id, profileId: 'claude', role: 'do', principal: `user:${f.user.id}`,
    projectIds: [f.site.id, f.docs.id], organizationId: f.organization.id, ceiling: ['*'], grantorCaps: ['*'] })).token;
  const child = await createDraft({ bearer: agent }, f.site.id, 'Planned by an agent');
  await start(child.id);
  const sourceRecord = await f.g.store.getTask(source.id);
  expect(await creatorOf(child.id)).toEqual({ createdBy: { kind: 'task-agent', taskId: source.id, role: 'do' },
    task: { id: source.id, projectId: f.docs.id, num: sourceRecord!.num, title: 'Planner' } });

  // A login limited to Site still learns an agent created it, not which task.
  const { access_token } = await f.deviceLogin({ projectIds: [f.site.id] }, 'site-only');
  expect(await creatorOf(child.id, { bearer: access_token })).toEqual({
    createdBy: { kind: 'task-agent', taskId: source.id, role: 'do' } });
});

it("records tavya's own automation as the credential", async () => {
  const { token } = await f.g.tokens.mintPrincipal('system:triggers', ['*'], f.site.id, 60_000, f.organization.id);
  const created = await createDraft({ bearer: token }, f.site.id, 'Scheduled');
  expect(await creatorOf(created.id)).toEqual({ via: { kind: 'system', principal: 'system:triggers' } });
});

// An automation tavya installs is for a person, its sponsor (wiki
// features/events-and-automations § Who an automation is for): the repair of
// failed deploys a new project gets is its maker's. It says so, and it stays out
// of their For me until a run asks them something.
it('gives the repair of failed deploys to whoever made the project, quietly', async () => {
  const made = await f.call('POST', `/api/organizations/${f.organization.id}/projects`, { cookie: f.cookie },
    { name: 'Shop' });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const series = (await f.g.store.listTasks(made.body.id)).find((task) => task.params?.template === 'repair-github-workflow')!;
  expect(series.createdBy).toEqual({ kind: 'user', userId: f.user.id });
  expect(await f.g.store.subscribersFor(series.id)).toEqual([]);
  const list = await f.call('GET', `/api/projects/${made.body.id}/tasks`, { cookie: f.cookie });
  expect((Array.isArray(list.body) ? list.body : list.body.tasks).find((t: any) => t.id === series.id)).toMatchObject({
    createdBy: { kind: 'user', userId: f.user.id }, createdVia: { kind: 'system', principal: 'system:github-recovery' } });

  // A run its trigger starts (as spawnRun makes it; tests/automation-sponsor.test.ts fires one for real):
  // its view names whom it is for, and who made it.
  const run = await f.g.store.createTask({ projectId: made.body.id, title: 'Repair GitHub workflow CI', workflow: 'software-dev',
    workflowVersion: series.workflowVersion, params: { prompt: 'x', template: 'repair-github-workflow', runOf: series.id },
    createdBy: series.createdBy, createdVia: { kind: 'system', principal: 'system:triggers' } });
  const runId = run.id;
  expect(await f.g.store.subscribersFor(runId)).toEqual([]);
  await start(runId);
  expect(await creatorOf(runId)).toEqual({ createdBy: { kind: 'user', userId: f.user.id },
    via: { kind: 'system', principal: 'system:triggers' }, sponsoredBy: 'system:github-recovery' });

  const forMe = async () => {
    const found = await f.call('GET', `/api/organizations/${f.organization.id}/search?q=${encodeURIComponent('for:me')}`, { cookie: f.cookie });
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    return (Array.isArray(found.body) ? found.body : found.body.tasks).map((t: any) => t.id);
  };
  const publish = async (v: Record<string, any>) => {
    await f.g.store.saveView(runId, { taskId: runId, title: 'Repair', workflow: 'software-dev', messages: [], actions: [], state: {}, ...v } as never);
    await f.g.store.appendEvent({ taskId: runId, type: 'view.updated', ts: Date.now(), payload: { stage: v.stage, status: v.status,
      waitingFor: v.waitingFor?.kind ?? null, waitingDetail: v.waitingFor?.detail ?? null } });
  };
  // Routine: working and finishing are not hers to hear about.
  await publish({ stage: 'do', status: 'active' });
  expect(await forMe()).not.toContain(runId);
  expect(await f.g.store.listInbox(f.user.id, f.organization.id)).toEqual([]);
  // A Merge only she can confirm is.
  await publish({ stage: 'merge', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'],
    detail: 'Ada, who this task is for, cannot merge these pull requests on GitHub. Ask a listed project member with GitHub merge access to authorize the merge.' } });
  expect(await forMe()).toContain(runId);
  await publish({ stage: 'done', status: 'done' });
  expect(await forMe()).not.toContain(runId);
  expect((await f.g.store.listInbox(f.user.id, f.organization.id)).filter((item) => item.kind === 'update')).toEqual([]);
});

it('never takes whom a task is for from the request: its pull requests merge as them', async () => {
  const other = 'grace';
  const created = await f.call('POST', `/api/projects/${f.site.id}/tasks`, { cookie: f.cookie },
    { workflow: 'software-dev', title: 'Not Grace\'s', params: { prompt: 'x' }, draft: true, createdBy: { kind: 'user', userId: other } });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  expect((await f.g.store.getTask(created.body.id))!.createdBy).toEqual({ kind: 'user', userId: f.user.id });
});
