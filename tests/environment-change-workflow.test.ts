import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { storeBackends } from './helpers/store-backends.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { ProjectEnvironment } from '../src/store/project-environment.js';

/**
 * An environment change rides with its task's Review (wiki
 * features/project-environment), end to end: real Temporal, a worktree world,
 * the mock agent calling propose_environment_change through the gateway,
 * Confirm applying it, Exclude and Cancel leaving the recipe as it was.
 */
describe.each(storeBackends)('an environment change proposed with a Review ($name)', ({ open }) => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  beforeAll(async () => {
    h = await bootHarness('mock', undefined, { store: await open() });
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  }, 120_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    await gateway?.close();
    await h?.stop();
  });

  const view = (handle: { query<T>(name: string): Promise<T> }) => handle.query<any>('view');
  const inReview = (handle: any) => expect.poll(async () => {
    const current = await view(handle);
    return `${current.stage}/${current.waitingFor?.kind}`;
  }, { timeout: 120_000 }).toBe('review/human');
  const call = async (method: string, route: string, body?: unknown) => {
    const session: any = await fetch(`${gateway.url}/api/session`).then((r) => r.json());
    const response = await fetch(`${gateway.url}${route}`, { method, headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };

  async function run(name: string, directives: string[]) {
    const repo = await h.makeRepo(`env-${name}`);
    const project = await h.store.createProject(`Environment ${name}`, { repos: [repo] });
    const environments = new ProjectEnvironment(h.store);
    await environments.setSpec(project.id, { setup: ['echo base-setup'], boot: ['echo boot'] });
    const repoName = path.basename(repo);
    const prompt = [...directives.map((line) => line.replaceAll('{{repo}}', repoName)),
      `@write ${name}.txt :: ${name}`, `@run git add ${name}.txt && git commit -qm ${name}`].join('\n');
    const task = await h.store.createTask({ projectId: project.id, title: name, workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt } });
    const handle = await h.client.workflow.start('softwareDev@1.30.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: name, prompt, base: 'main', target: 'main',
        project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }],
    });
    await inReview(handle);
    const world = (await h.store.currentWorld(task.id))!;
    return { task, handle, environments, project, repoName, world };
  }
  const tool = (args: unknown) => `@tool propose_environment_change ${JSON.stringify(args)}`;

  it('Confirm applies the Install change, Setup and Boot untouched; the Review lists it with its runs', async () => {
    const t = await run('confirm', [tool({ install: { '{{repo}}': ['test -f README.md && touch .installed'] }, why: 'Tests need it' })]);
    // It ran in the repository's checkout, in the task's own computer.
    const checkout = (t.world.repos ?? []).find((repo: any) => repo.name === t.repoName)?.root ?? t.world.root;
    expect(fs.existsSync(path.join(checkout, '.installed'))).toBe(true);
    const listed = await call('GET', `/api/tasks/${t.task.id}/environment-changes`);
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([expect.objectContaining({ via: 'review', status: 'pending',
      checks: [expect.objectContaining({ field: 'install', repository: t.repoName, exitCode: 0, durationMs: expect.any(Number) })],
      diff: expect.stringContaining('+ test -f README.md && touch .installed') })]);
    expect(await t.environments.spec(t.project.id)).toEqual({ setup: ['echo base-setup'], boot: ['echo boot'] });
    await t.handle.signal('confirm');
    expect(await t.handle.result()).toMatchObject({ stage: 'done' });
    expect(await t.environments.spec(t.project.id)).toEqual({ setup: ['echo base-setup'],
      install: { [t.repoName]: ['test -f README.md && touch .installed'] }, boot: ['echo boot'] });
    expect((await call('GET', `/api/tasks/${t.task.id}/environment-changes`)).body[0]).toMatchObject({ status: 'applied' });
  }, 240_000);

  it('an excluded change is not applied on Confirm; a command that fails was never proposed', async () => {
    const t = await run('exclude', [tool({ setup: ['echo base-setup', 'false'] }), tool({ setup: ['echo base-setup', 'echo more'] })]);
    const [change] = (await call('GET', `/api/tasks/${t.task.id}/environment-changes`)).body;
    expect(change).toMatchObject({ change: { setup: ['echo base-setup', 'echo more'] } });
    expect((await call('PUT', `/api/tasks/${t.task.id}/environment-changes/${change.id}/selection`, { excluded: true })).body).toMatchObject({ excluded: true });
    await t.handle.signal('confirm');
    expect(await t.handle.result()).toMatchObject({ stage: 'done' });
    expect((await t.environments.spec(t.project.id))!.setup).toEqual(['echo base-setup']);
    expect((await call('GET', `/api/tasks/${t.task.id}/environment-changes`)).body).toEqual([expect.objectContaining({ status: 'pending', excluded: true })]);
  }, 240_000);

  it('a task cancelled in Review applies nothing', async () => {
    const t = await run('cancel', [tool({ boot: ['echo boot', 'echo late'] })]);
    await t.handle.signal('cancel');
    await t.handle.result().catch(() => undefined);
    expect((await t.environments.spec(t.project.id))!.boot).toEqual(['echo boot']);
    expect((await call('GET', `/api/tasks/${t.task.id}/environment-changes`)).body).toEqual([expect.objectContaining({ status: 'pending' })]);
  }, 240_000);
});
