/**
 * A deploy lets running agent turns finish (wiki planned/deploy-drain), on a
 * real Temporal server: the old worker stops polling and keeps its turn, a new
 * worker takes the queue beside it, and the turn ends on the old one with no
 * retry. A turn still running at the drain's end stops and resumes on the new
 * worker within seconds, not after the 2-minute heartbeat timeout a killed
 * worker costs. Before the drain, a deploy ended the old worker's turns, and
 * every one of them was retried (41 in a week on tavya.io, #1366).
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';

let h: Harness;
beforeAll(async () => {
  // How long a stopped worker's running activities live on. A release that
  // drains keeps its process for the drain: production's managed worker shuts
  // down with a 45-minute grace (src/temporal/worker-pool.ts). A release before
  // the drain exits 3.5 s after SIGTERM (src/main.ts), taking its activities
  // along; in one test process, a 1-second grace ends them the same way.
  const drains = await import('../src/temporal/drain-signals.js').then(() => true, () => false);
  h = await bootHarness('mock', undefined, { shutdownGraceTime: drains ? '45 minutes' : '1 second' });
}, 120_000);
afterAll(async () => { await h?.stop(); }, 180_000);

const VERSION = '1.30.0';

async function startTask(name: string, prompt: string) {
  const repo = await h.makeRepo(name);
  const project = await h.store.createProject(name, { repos: [repo] });
  const task = await h.store.createTask({ projectId: project.id, title: name, workflow: 'software-dev', workflowVersion: VERSION, params: { prompt } });
  const handle = await h.client.workflow.start(`softwareDev@${VERSION}`, {
    taskQueue: TASK_QUEUE, workflowId: task.id,
    args: [{ taskId: task.id, projectId: project.id, title: name, prompt, base: 'main', target: 'main',
      project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }],
  });
  return { task, handle };
}
const view = async (handle: Awaited<ReturnType<typeof startTask>>['handle']) => handle.query<any>('view');
const said = async (handle: Awaited<ReturnType<typeof startTask>>['handle'], text: string) =>
  ((await view(handle)).messages as { role: string; text?: string }[]).some((message) => message.role === 'agent' && message.text?.includes(text));
const resumed = async (taskId: string) => (await h.store.eventsOfType(taskId, 'turn.resumed')).length;

it('a turn running at a deploy finishes on the old worker instead of being retried', async () => {
  const { task, handle } = await startTask('drain-finishes', '@sleep 6000\n@say finished where it started');
  await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 30_000 }).toBe('running');

  const { oldRun } = await h.deploy();
  // The new worker serves the queue: work that starts after the deploy runs there.
  const after = await startTask('after-deploy', '@say served by the new release');
  await expect.poll(() => said(after.handle, 'served by the new release'), { timeout: 30_000 }).toBe(true);

  // Within seconds, mostly. A query Temporal had handed to the old worker as it
  // stopped polling goes unanswered until it times out, so the turn's ask for
  // follow-ups (bounded: FOLLOW_UP_QUERY_DEADLINE_MS) and this test's own view
  // queries can each stand still for up to a minute (wiki planned/deploy-drain).
  await expect.poll(() => said(handle, 'finished where it started'), { timeout: 90_000 }).toBe(true);
  expect(await resumed(task.id)).toBe(0);
  // Its last activity done, the old worker stops by itself.
  expect(await Promise.race([oldRun.then(() => 'stopped'), new Promise((resolve) => setTimeout(() => resolve('still running'), 20_000))]))
    .toBe('stopped');
}, 240_000);

it('a turn still running at the drain\'s end resumes on the new worker within seconds', async () => {
  const { task, handle } = await startTask('drain-deadline', '@sleep 600000');
  await expect.poll(async () => (await view(handle)).agentTurn?.state, { timeout: 30_000 }).toBe('running');
  const { old, oldRun } = await h.deploy();
  const ended = Date.now();
  old.endDrain();
  await expect.poll(() => resumed(task.id), { timeout: 90_000 }).toBe(1);
  // A killed worker's turn waits out its 2-minute heartbeat timeout first. One
  // loaded CI runner took 31 s to record the resume (CI run 50435397084), so the
  // bound is half that timeout: a turn left to the heartbeat cannot meet it.
  expect(Date.now() - ended).toBeLessThan(60_000);
  await oldRun;
}, 180_000);
