import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/common';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { git, gitOrThrow } from '../src/world/git.js';

// tavya-error 17ae45333697ebd9 end to end: real Temporal, a worktree world
// holding a writable resource. Publishing its data at Finish found no room on
// the disk, and the task stopped asking a person to Retry, which could only
// fail again. Now a publication tavya gave a bigger computer waits for it and
// publishes again by itself; one that nothing bigger can hold stops Out of
// disk (Bigger disk), and the bigger disk is its Retry, not a turn of the agent.

let h: Harness;
beforeAll(async () => { h = await bootHarness('mock'); }, 60_000);
afterAll(async () => { await h?.stop(); });

const view = (handle: { query<T>(name: string): Promise<T> }) => handle.query<any>('view');

async function started(name: string) {
  const repo = await h.makeRepo(name);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'raw_data/\n');
  await git(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-qm', 'ignore the data']);
  const project = await h.store.createProject(name, { repos: [repo] });
  const data = await h.store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'Raw data', driver: 'volume@1', target: { kind: 'path', path: 'raw_data' }, access: 'write',
    isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  await h.resources.importFiles(data.id, [{ path: 'index.txt', data: Buffer.from('v1\n') }]);
  const prompt = ['@write raw_data/index.txt ::two\\n', '@write done.txt :: done', '@run git add done.txt && git commit -qm done'].join('\n');
  const task = await h.store.createTask({ projectId: project.id, title: name, workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt } });
  const handle = await h.client.workflow.start('softwareDev@1.30.0', {
    taskQueue: TASK_QUEUE, workflowId: task.id,
    args: [{ taskId: task.id, projectId: project.id, title: name, prompt, base: 'main', target: 'main', waitMinuteMs: 1000,
      project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }],
  });
  await expect.poll(async () => { const current = await view(handle); return `${current.stage}/${current.waitingFor?.kind}`; },
    { timeout: 120_000 }).toBe('review/human');
  const published = async () => {
    const revision = (await h.store.getResourceAttachment(data.id))!.currentRevisionId!;
    const files = (await h.resources.verifyRevision(project.id, data.id, revision, 0, 100)).files;
    return files.map((file) => file.path);
  };
  return { task, handle, data, published };
}

/** Publication fails as `failures` say, in turn, then works. */
function failing(...failures: ApplicationFailure[]) {
  const settle = h.resources.settleReview.bind(h.resources);
  let calls = 0;
  h.resources.settleReview = async (taskId, work) => {
    const failure = failures[calls++];
    if (failure) throw failure;
    return settle(taskId, work);
  };
  return { calls: () => calls, restore: () => { h.resources.settleReview = settle; } };
}

it('waits while its computer moves to the bigger disk publishing needs, then publishes by itself', async () => {
  const { task, handle } = await started('no-room-moving');
  const stub = failing(ApplicationFailure.create({ type: 'world-disk-outgrown', nonRetryable: true,
    message: 'raw_data: fetching its top-level files (50 GB) needs more room than the 47 GB free. Moving to a bigger computer: needed ~100 GB, up from 70 GB.' }));
  try {
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 180_000 }).toBe('done');
    expect(stub.calls()).toBe(2);
    const waits = (await h.store.eventsOfType(task.id, 'view.updated')).map((event: any) => event.payload);
    expect(waits).toContainEqual(expect.objectContaining({ status: 'waiting', waitingFor: 'retry', waitingSummary: 'Moving to a bigger computer' }));
    expect(waits.some((payload: any) => /Could not publish resources/.test(payload.error ?? ''))).toBe(false);
    const current = await view(handle);
    expect(current.messages.some((m: any) => /bigger disk/.test(m.text ?? ''))).toBe(false);
  } finally { stub.restore(); }
}, 300_000);

it('stops Out of disk when nothing bigger is allowed, and the bigger disk publishes it, not the agent', async () => {
  const { task, handle, published } = await started('no-room-stopped');
  const stub = failing(ApplicationFailure.create({ type: 'world-disk-full', nonRetryable: true,
    message: 'raw_data: fetching its top-level files (50 GB) needs more room than the 47 GB free. It needs about 100 GB of disk; no computer this task may use has more than 70 GB.' }));
  try {
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 180_000 }).toBe('escalated');
    const stopped = await view(handle);
    expect(stopped).toMatchObject({ status: 'blocked', outOfDisk: true });
    expect(stopped.error).toMatch(/^Could not publish resources: raw_data: .* no computer this task may use has more than 70 GB\. Nothing was lost; it publishes by itself once its disk is bigger, or Retry\.$/);
    expect(stopped.error).not.toMatch(/Retry publishes again/);
    // The sweep (or Bigger disk) gave it a bigger one.
    await expect.poll(async () => (await h.store.taskMetadataAsync(task.id))?.lastView?.outOfDisk, { timeout: 30_000 }).toBe(true);
    expect(await h.api.resumeOutOfDisk(task.id, '[tavya bigger disk] The disk is now 100 GB.')).toBe(true);
    await expect.poll(async () => (await view(handle)).stage, { timeout: 180_000 }).toBe('done');
    expect(stub.calls()).toBe(2);
    expect(await published()).toEqual(['index.txt']);
    const done = await view(handle);
    expect(done.messages.some((m: any) => /bigger disk/.test(m.text ?? ''))).toBe(false);
  } finally { stub.restore(); }
}, 300_000);
