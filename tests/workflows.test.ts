import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { bootHarness, Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { git } from '../src/world/git.js';
import { newId } from '../src/util/id.js';
import { accountCoordinatorId, mergeQueueId } from '../src/coordinators/names.js';
import { mergeQueueDomains } from '../src/domain/types.js';
import { Store } from '../src/store/db.js';
import { EntitlementQueueReconciler } from '../src/platform/entitlement-queue-reconciler.js';

const view = (h: any) => h.query('view') as Promise<any>;
const baseInput = (taskId: string, repo: string, over: any = {}) => ({
  taskId,
  projectId: 'p1',
  title: over.title ?? 'Task',
  prompt: over.prompt ?? '',
  base: 'main',
  target: 'main',
  project: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false },
  ...over,
});

describe('the v1 workflow family (real Temporal + git, mock agent)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootHarness('mock');
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  it('rotates busy coordinators without dropping their queues or held leases', async () => {
    const cases = [
      { type: 'accountCoordinator', query: 'accounts', input: { state: {
        accounts: [{ id: 'login', provider: 'mock', configHome: '/fixture', status: 'available', maxConcurrent: 1, inUse: 1 }],
        queue: [{ taskId: 'waiting', turnId: 'wait', allowed: ['login'] }],
        granted: [{ taskId: 'holder', turnId: 'held', accountId: 'login', grantedAt: Date.now() }], processed: 1000,
      } } },
      { type: 'mergeQueue', query: 'queue', input: { domain: 'fixture', state: {
        domain: 'fixture', current: 'holder', queue: ['waiting'], processed: 500,
      } } },
    ];
    for (const item of cases) {
      const handle = await h.client.workflow.start(item.type, { taskQueue: TASK_QUEUE,
        workflowId: newId('rotation'), args: [item.input] });
      try {
        await expect.poll(async () => (await handle.describe()).runId, { timeout: 10_000 })
          .not.toBe(handle.firstExecutionRunId);
        const current = await handle.query<any>(item.query);
        if (item.type === 'accountCoordinator') {
          expect(current.waiting).toBe(1);
          expect(current.accounts[0].inUse).toBe(1);
          expect(await handle.query('accountTaskLeases', 'holder')).toEqual(['held']);
        } else expect(current).toMatchObject({ current: 'holder', queue: ['waiting'] });
      } finally { await handle.terminate(); }
    }
  });

  it('software-dev: cancelling Setup aborts provider provisioning and settles promptly', async () => {
    const project = (await h.store.createProject('Blocked setup', { worldProvider: 'blocked-setup' as any }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Cancel setup', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'a' } }));
    let started = false;
    let aborted = false;
    let release!: (error: Error) => void;
    h.worlds.register({
      kind: 'blocked-setup',
      capabilities: { remote: true },
      async create(spec: any) {
        started = true;
        return await new Promise((_resolve, reject) => {
          release = reject;
          spec.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(spec.signal.reason ?? new Error('provisioning cancelled'));
          }, { once: true });
        });
      },
    } as any);
    const handle = await h.client.workflow.start('softwareDev@1.26.0', {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id,
        projectId: project.id,
        title: task.title,
        prompt: 'x',
        base: 'main',
        target: 'main',
        project: { repos: [], worldProvider: 'blocked-setup', defaultBase: 'main', defaultTarget: 'main' },
      }],
    });
    await expect.poll(() => started, { timeout: 10_000 }).toBe(true);
    await handle.signal('cancel');
    const settled = await Promise.race([
      handle.result().then((result) => result.stage === 'cancelled', () => false),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    if (!settled) release?.(new Error('test cleanup'));

    expect(settled).toBe(true);
    expect(aborted).toBe(true);
  }, 30_000);

  it('software-dev: Retry after a failed Setup shows the retried stage at once, while the world is still being made', async () => {
    // pramana#39: after Retry the page kept the old error and "blocked" for the
    // 2.5 minutes a Hetzner world took, so Retry looked dead and was pressed again.
    const { MANIFESTS } = await import('../src/contrib/manifests.js');
    const version = MANIFESTS.find((m) => m.name === 'software-dev')!.version;
    const project = (await h.store.createProject('Flaky setup', { worldProvider: 'flaky-setup' as any }));
    const task = (await h.store.createTask({ projectId: project.id, title: 'Retry setup', workflow: 'software-dev',
      workflowVersion: version, params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'a' } }));
    let failing = true;
    let creates = 0;
    let release!: (error: Error) => void;
    h.worlds.register({
      kind: 'flaky-setup',
      capabilities: { remote: true },
      async create(spec: any) {
        creates++;
        if (failing) throw new Error('provisioning the machine failed: E: Unable to locate package google-chrome-stable');
        return await new Promise((_resolve, reject) => {
          release = reject;
          spec.signal?.addEventListener('abort', () => reject(spec.signal.reason ?? new Error('provisioning cancelled')), { once: true });
        });
      },
    } as any);
    const handle = await h.client.workflow.start(`softwareDev@${version}`, {
      taskQueue: TASK_QUEUE,
      workflowId: task.id,
      args: [{
        taskId: task.id, projectId: project.id, title: task.title, prompt: 'x', base: 'main', target: 'main',
        project: { repos: [], worldProvider: 'flaky-setup', defaultBase: 'main', defaultTarget: 'main' },
      }],
    });
    try {
      await expect.poll(async () => ((await h.store.getTask(task.id))?.lastView as any)?.status, { timeout: 90_000, interval: 500 }).toBe('blocked');
      expect(((await h.store.getTask(task.id))?.lastView as any)?.error).toMatch(/Unable to locate package/);
      failing = false;
      const before = creates;
      await handle.signal('retry');
      await expect.poll(() => creates, { timeout: 10_000 }).toBe(before + 1);
      // The world is still being made: the published view (what the page shows,
      // not the workflow's own state) already says so, with no stale error.
      await expect.poll(async () => { const v = (await h.store.getTask(task.id))?.lastView as any;
        return [v?.stage, v?.status, v?.error ?? null]; }, { timeout: 5_000, interval: 200 }).toEqual(['setup', 'active', null]);
    } finally {
      await handle.signal('cancel').catch(() => undefined);
      release?.(new Error('test cleanup'));
      await handle.result().catch(() => undefined);
    }
  }, 150_000);

  it('just-do: a single agent call, work committed to the branch (no merge)', async () => {
    const repo = await h.makeRepo('jd');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'note', prompt: '@write note.txt :: a quick note' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    await handle.signal('confirm');
    const res = await handle.result();
    expect(res.stage).toBe('done');
    // committed to the task branch, NOT merged to main
    const onBranch = await git(repo, ['show', `tavya/${taskId}:note.txt`]);
    expect(onBranch.stdout).toContain('a quick note');
    const onMain = await git(repo, ['cat-file', '-e', 'main:note.txt']);
    expect(onMain.code).not.toBe(0);
  });

  it('just-do: pauses for a durable job and resumes the agent with its output', async () => {
    const repo = await h.makeRepo('jd-job');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'job', prompt: '@job sleep 3; echo "@write note.txt :: from the job"\n@pause 30 :: last' })],
    });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 15_000 }).toBe('job');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect((await git(repo, ['show', `tavya/${taskId}:note.txt`])).stdout).toContain('from the job');
  }, 60_000);

  it('just-do: a needs-input pause asks for an answer and resumes with it', async () => {
    const repo = await h.makeRepo('jd-ask');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'ask', prompt: '@pause 600 :: input low -- Which note?' })],
    });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 15_000 }).toBe('human');
    expect((await view(handle)).waitingFor).toMatchObject({ detail: 'Which note?', audience: ['@creator'], urgency: 'low' });
    await handle.signal('followUp', { id: 'answer', role: 'user', text: '@write note.txt :: this one', ts: 0 });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect((await git(repo, ['show', `tavya/${taskId}:note.txt`])).stdout).toContain('this one');
  }, 60_000);

  it('just-do: applies resources only after every confirmation layer', async () => {
    const repo = await h.makeRepo('jd-resources');
    const project = await h.store.createProject('Just-do resources', { repos: [repo] });
    const task = await h.store.createTask({ projectId: project.id, title: 'Output', workflow: 'just-do', workflowVersion: '1.7.0', params: { prompt: 'output' } });
    const handle = await h.client.workflow.start('justDo@1.7.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [baseInput(task.id, repo, { projectId: project.id, prompt: '@write note.txt :: output',
        confirm: { layers: [{ kind: 'human' }, { kind: 'human' }] } })],
    });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 15_000 }).toBe('human');
    const world = (await h.store.currentWorld(task.id))!;
    fs.writeFileSync(path.join(world.workdir ?? world.root, 'data.bin'), 'persistent data');
    const candidate = await h.resources.proposePath(task.id, { path: 'data.bin', name: 'Data', target: { kind: 'path', path: 'data.bin' } });
    const before = (await view(handle)).updatedAt;
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).updatedAt).toBeGreaterThan(before);
    expect((await h.store.getResourceCandidate(candidate.candidate.id))?.state).toBe('pending');
    expect((await view(handle)).stage).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect((await h.store.getResourceCandidate(candidate.candidate.id))?.state).toBe('adopted');
  });

  it('just-do: reports finalization while approved output is being saved', async () => {
    const repo = await h.makeRepo('jd-finalizing');
    // Hold the actual commit long enough to observe the public workflow view.
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nsleep 2\n', { mode: 0o755 });
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo@1.7.0', {
      taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [baseInput(taskId, repo, { prompt: '@write note.txt :: saved output' })],
    });
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 15_000 }).toBe('human');
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).state.finalizing, { timeout: 10_000 }).toBe(true);
    const saving = await view(handle);
    expect(saving.status).toBe('active');
    expect(saving.waitingFor).toBeUndefined();
    expect(saving.actions).toEqual([]);
    expect((await handle.result()).stage).toBe('done');
    expect((await view(handle)).state.finalizing).toBeUndefined();
    expect((await git(repo, ['show', `tavya/${taskId}:note.txt`])).stdout).toContain('saved output');
  });

  it('just-do: injects a follow-up sent mid-turn into the live turn (SPEC §5.6)', async () => {
    const repo = await h.makeRepo('jd-mid');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      // A ~3s turn — a window to send a follow-up while the single Do turn runs.
      args: [baseInput(taskId, repo, { title: 'mid', prompt: '@sleep 3000\n@write base.txt :: base' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('do');
    await new Promise((r) => setTimeout(r, 700));
    const followUp = { id: 'm1', role: 'user' as const, text: '@write injected.txt :: from a live follow-up', ts: 0 };
    await handle.signal('followUp', followUp);
    // The API journals every accepted follow-up; the running turn asks the
    // workflow for it only then (LT-13).
    await h.store.appendEvent({ taskId, type: 'conversation.message', ts: Date.now(), payload: { role: 'do', message: followUp } });
    // The follow-up is executed in the SAME turn (in-flight), so the turn reaches Review
    // with BOTH files written and no second Do turn.
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    await handle.signal('confirm');
    const res = await handle.result();
    expect(res.stage).toBe('done');
    const injected = await git(repo, ['show', `tavya/${taskId}:injected.txt`]);
    expect(injected.stdout).toContain('from a live follow-up');
    const base = await git(repo, ['show', `tavya/${taskId}:base.txt`]);
    expect(base.stdout).toContain('base');
  });

  it('just-do: keeps working in parallel, then parks at the turn boundary until collaboration settles', async () => {
    const repo = await h.makeRepo('jd-collaboration');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, {
        title: 'parallel join',
        prompt: '@sleep 3000\n@write own.txt :: requester work',
      })],
    });
    // Temporal buffers a signal sent before its handler is installed. Sending
    // the request immediately makes this a durable ordering test instead of a
    // race to observe a short-lived `do` view on a busy CI runner.
    await handle.signal('collaborationRequested', 'collab-test');

    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 15_000 })
      .toBe('collaboration');
    expect((await view(handle)).stage).toBe('do');

    await handle.signal('collaborationSettled', 'collab-test', {
      id: 'collab-collab-test',
      role: 'user',
      text: '@write joined.txt :: publication arrived',
      ts: Date.now(),
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect((await git(repo, ['show', `tavya/${taskId}:own.txt`])).stdout).toContain('requester work');
    expect((await git(repo, ['show', `tavya/${taskId}:joined.txt`])).stdout).toContain('publication arrived');
  });

  it('script-exec: runs a command and captures its output', async () => {
    const repo = await h.makeRepo('se');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('scriptExec', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'echo', command: 'echo karmax-rocks' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    const v = await view(handle);
    expect(JSON.stringify(v.messages)).toContain('karmax-rocks');
    await handle.signal('confirm');
    const res = await handle.result();
    expect(res.stage).toBe('done');
    expect(res.code).toBe(0);
  });

  // The conversation shows messages in time order, so every message the workflow
  // writes (agent replies, job reminders, command output, review notes) carries the
  // time it was written — never a position in the transcript.
  it('stamps every workflow-written message with the time it was written', async () => {
    const wallClock = (messages: any[], since: number) => {
      const times = messages.map((message) => message.ts);
      expect(times.every((ts) => ts >= since && ts <= Date.now()), JSON.stringify(messages.map((m) => [m.id, m.ts]))).toBe(true);
      expect(times).toEqual([...times].sort((a, b) => a - b));
    };
    const started = Date.now();
    const run = async (type: string, input: any, untilStage = 'review') => {
      const taskId = newId('task');
      const handle = await h.client.workflow.start(type, { taskQueue: TASK_QUEUE, workflowId: taskId,
        args: [baseInput(taskId, await h.makeRepo('ts'), { createdAt: started, ...input })] });
      await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe(untilStage);
      return handle;
    };

    const script = await run('scriptExec', { title: 'echo', command: 'echo stamped' });
    wallClock((await view(script)).messages, started);
    await script.signal('cancel');

    const job = await run('justDo', { title: 'job', prompt: '@job sleep 1; echo "@write note.txt :: from the job"\n@pause 30 :: last' });
    const jobMessages = (await view(job)).messages;
    expect(jobMessages.some((message: any) => message.id.startsWith('wait-'))).toBe(true);
    wallClock(jobMessages, started);
    await job.signal('cancel');

    const dev = await run('softwareDev', { title: 'dev', prompt: '@write a.txt :: first' });
    await dev.signal('followUp', { id: 'again', role: 'user', text: '@write b.txt :: second', ts: Date.now() }, 'do');
    await expect.poll(async () => (await view(dev)).messages.filter((message: any) => message.role === 'agent').length,
      { timeout: 30_000 }).toBe(2);
    wallClock((await view(dev)).messages, started);
    await dev.signal('cancel');
  }, 90_000);

  /** #1060: a needs_input question asked only through pause's message lived in
   * the wait alone, and with it any form it held: gone once the wait ended. */
  it('just-do says a needs_input question in the conversation, without waking its agent', async () => {
    const taskId = newId('task');
    const handle = await h.client.workflow.start('justDo', { taskQueue: TASK_QUEUE, workflowId: taskId,
      args: [{ ...baseInput(taskId, await h.makeRepo('ask'), { title: 'ask', prompt: 'Start.\n@pause 30 :: input -- Which bucket region?' }), waitMinuteMs: 60_000 }] });
    await expect.poll(async () => `${(await view(handle)).waitingFor?.kind}/${(await view(handle)).waitingFor?.detail}`, { timeout: 30_000 })
      .toBe('human/Which bucket region?');
    expect((await view(handle)).messages.at(-1)).toMatchObject({ role: 'agent', text: 'Which bucket region?' });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await view(handle)).waitingFor?.kind).toBe('human');
    await handle.signal('followUp', { id: 'answer', role: 'user', text: 'eu-west-1', ts: Date.now() }, 'do');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    expect((await view(handle)).messages.filter((m: any) => m.text === 'Which bucket region?')).toEqual([expect.objectContaining({ role: 'agent' })]);
    await handle.signal('cancel');
  }, 60_000);

  it('goal: completes and merges without a human review gate', async () => {
    const repo = await h.makeRepo('goal');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('goal', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'reach goal', prompt: '@write goal.txt :: achieved\n@review goal done' })],
    });
    // no confirm sent — goal auto-confirms and merges
    const res = await handle.result();
    expect(res.stage).toBe('done');
    const onMain = await git(repo, ['show', 'main:goal.txt']);
    expect(onMain.stdout).toContain('achieved');
  });

  it('software-dev v1.5: parks a replacement at its originating stage and resumes on request', async () => {
    const repo = await h.makeRepo('stage-human-hold');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.5.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, {
        title: 'Paused task',
        recovery: {
          messages: [{ id: 'm0', role: 'user', text: '@write resumed.txt :: resumed', ts: 0 }],
          seen: 0,
          target: 'main',
          resumeStage: 'do',
          pausedForHuman: true,
        },
      })],
    });

    await expect.poll(async () => `${(await view(handle)).stage}/${(await view(handle)).waitingFor?.kind}`, { timeout: 15_000 })
      .toBe('do/human');
    expect((await view(handle)).state.humanPauseOrigin).toBe('do');

    await handle.signal('retry');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    expect((await view(handle)).state.humanPauseOrigin).toBeUndefined();
    await handle.signal('cancel');
    expect((await handle.result()).stage).toBe('cancelled');
  });

  it('software-dev v1.7: a follow-up releases a Review-origin hold and returns to Do', async () => {
    const repo = await h.makeRepo('stage-human-followup');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.7.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, {
        title: 'Paused review',
        recovery: {
          messages: [{ id: 'm0', role: 'user', text: 'Previous work was reviewed.', ts: 0 }],
          seen: 1,
          target: 'main',
          resumeStage: 'review',
          pausedForHuman: true,
        },
      })],
    });

    await expect.poll(async () => `${(await view(handle)).stage}/${(await view(handle)).waitingFor?.kind}`, { timeout: 15_000 })
      .toBe('review/human');
    await handle.signal('followUp', {
      id: 'revision',
      role: 'user',
      text: '@write revised.txt :: resumed from review feedback',
      ts: 1,
    }, 'do');

    await expect.poll(async () => {
      const current = await view(handle);
      return current.stage === 'review'
        && current.messages.some((message: any) => message.role === 'agent' && /wrote revised/.test(message.text));
    }, { timeout: 20_000 }).toBe(true);
    expect((await view(handle)).state.humanPauseOrigin).toBeUndefined();
    expect(fs.readFileSync(path.join((await view(handle)).worldPath, 'revised.txt'), 'utf8'))
      .toContain('resumed from review feedback');
    await handle.signal('cancel');
    expect((await handle.result()).stage).toBe('cancelled');
  });

  it('software-dev v1.7: Confirm releases a Review-origin hold and approves it once', async () => {
    const repo = await h.makeRepo('stage-human-confirm');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.7.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, {
        title: 'Paused approval',
        recovery: {
          messages: [{ id: 'm0', role: 'user', text: 'The preserved work is approved.', ts: 0 }],
          seen: 1,
          target: 'main',
          resumeStage: 'review',
          pausedForHuman: true,
        },
      })],
    });

    await expect.poll(async () => `${(await view(handle)).stage}/${(await view(handle)).waitingFor?.kind}`, { timeout: 15_000 })
      .toBe('review/human');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  });

  it('goal: a clean partial return triggers another turn until explicit completion', async () => {
    const repo = await h.makeRepo('goal-persist');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('goal@1.3.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'persist', prompt: '@write persisted.txt :: first pass\n@incomplete' })],
    });
    expect((await handle.result()).stage).toBe('done');
    const finalView = await view(handle);
    expect(finalView.messages.map((m: any) => m.text).join('\n')).toMatch(/call signal_completion/i);
    const onMain = await git(repo, ['show', 'main:persisted.txt']);
    expect(onMain.stdout).toContain('first pass');
  });

  it('switches Software Dev at Review to Goal without approving the partial Review', async () => {
    const repo = await h.makeRepo('switch-to-goal');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev@1.3.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'finish autonomously', prompt: '@write switched.txt :: achieved\n@review first pass' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    const changed = await handle.executeUpdate('changeWorkflow', { args: ['goal'] }) as any;
    expect(changed.workflow).toBe('goal');
    // The switch injects a continuation and goes back through Do; it does not
    // treat the already-waiting Software Dev review as implicitly confirmed.
    const res = await handle.result();
    expect(res.stage).toBe('done');
    const finalView = await view(handle);
    expect(finalView.workflow).toBe('goal');
    expect(finalView.messages.map((m: any) => m.text).join('\n')).toMatch(/entire task is complete/i);
    const onMain = await git(repo, ['show', 'main:switched.txt']);
    expect(onMain.stdout).toContain('achieved');
  });

  it('switches Goal back to Software Dev during Do and restores the Review gate', async () => {
    const repo = await h.makeRepo('switch-to-dev');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('goal@1.3.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'restore review', prompt: '@sleep 1500\n@write reviewed.txt :: ready' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('do');
    const changed = await handle.executeUpdate('changeWorkflow', { args: ['software-dev'] }) as any;
    expect(changed.workflow).toBe('software-dev');
    // Review is briefly active while it brings in newer published data, then waits.
    await expect.poll(async () => { const v = await view(handle); return `${v.stage}/${v.status}`; }, { timeout: 15_000 }).toBe('review/waiting');
    const atReview = await view(handle);
    expect(atReview.workflow).toBe('software-dev');
    expect(atReview.status).toBe('waiting');
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
  });

  it('accepts an in-flight authorization edit while running, freezes it once terminal', async () => {
    const repo = await h.makeRepo('auth-inflight');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, {
        title: 'retune authorization',
        prompt: '@write auth.txt :: ok\n@review authorization edit',
        grant: ['task:signal'],
        grantPrincipal: 'user:creator',
        authorizationProfile: 'reader',
      })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    // Re-point the live grant: later turns mint their scoped token from this.
    const applied = await handle.executeUpdate('updateAuthorization', {
      args: [{ grant: ['task:signal', 'use-credential:item:cred-1'], grantPrincipal: 'user:editor', authorizationProfile: 'developer' }],
    }) as any;
    expect(applied).toEqual({ applied: true });
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    // Frozen once the execution has finished — no live grant to re-point.
    await expect(handle.executeUpdate('updateAuthorization', {
      args: [{ grant: ['task:signal'], grantPrincipal: 'user:editor', authorizationProfile: 'developer' }],
    })).rejects.toThrow();
  });

  it('merge-only: reviews and merges an existing branch (the dogfooded gate)', async () => {
    const repo = await h.makeRepo('mo');
    // build an existing feature branch with work
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.writeFileSync(path.join(repo, 'feat.txt'), 'feature work\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'feat']);
    await git(repo, ['checkout', '-q', 'main']);

    const taskId = newId('task');
    const handle = await h.client.workflow.start('mergeOnly', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'merge feature', branch: 'feature', target: 'main' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 15_000 }).toBe('review');
    await handle.signal('confirm');
    const res = await handle.result();
    expect(res.stage).toBe('done');
    const onMain = await git(repo, ['show', 'main:feat.txt']);
    expect(onMain.stdout).toContain('feature work');
  });

  /** A repo with `main` plus a `feature` branch carrying one extra commit. */
  const repoWithFeature = async (name: string) => {
    const repo = await h.makeRepo(name);
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(repo, 'feat.txt'), 'feature work\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'feat']);
    await git(repo, ['checkout', '-q', 'main']);
    return repo;
  };

  /** Park a merge-queue domain by seeding its singleton coordinator with a slot
   *  already leased to a task that never releases it. */
  const holdMergeDomain = async (domain: string) =>
    h.client.workflow.start('mergeQueue', {
      taskQueue: TASK_QUEUE,
      workflowId: mergeQueueId(domain),
      args: [{ domain, state: { domain, queue: [], current: 'held', processed: 0 } }],
    });

  // Both behaviors below are pinned to mergeOnly@1.6.0, where the deterministic
  // protocol was introduced. Current 1.7 keeps that protocol and changes only
  // the manifest/input Agent wiring. These behaviors are deliberately NOT
  // retrofitted onto older pins: each changes the commands a workflow task emits
  // at a point older executions already recorded, which would be a
  // NonDeterminismError on replay.
  // The `keeps the pre-1.5 shape` test below is the other half of that contract.
  // (1.6.0, not 1.5.0: master published its own 1.5.0 concurrently — see SPEC §4.5.)
  it('merge-only 1.6: cancelling while queued for a merge slot releases the world instead of leaking it', async () => {
    const repo = await repoWithFeature('mo-cancel');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('mergeOnly@1.6.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'merge feature', branch: 'feature', target: 'main' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    const parked = await view(handle);
    const worldRoot = parked.worldPath ?? parked.world.root;
    expect(fs.existsSync(worldRoot)).toBe(true);

    // Hold the domain this task will queue on so it cannot merge straight through.
    const domain = `${parked.world.repos?.[0]?.localPath ?? parked.world.repo}:main`;
    const holder = await holdMergeDomain(domain);
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 20_000 }).toBe('mergeSlot');
    expect((await view(handle)).stage).toBe('merge');

    // Cancel from the queue. This exit used to return `cancelled` without ever
    // calling destroyWorld — for a cloud world, a leaked billable sandbox.
    await handle.signal('cancel');
    expect((await handle.result()).stage).toBe('cancelled');
    expect(fs.existsSync(worldRoot)).toBe(false);
    // …and the slot it was waiting on was handed back, not left queued.
    expect(((await holder.query('queue')) as any).queue).toEqual([]);
    // nothing landed on main
    expect((await git(repo, ['cat-file', '-e', 'main:feat.txt'])).code).not.toBe(0);
    await holder.terminate('test done');
  });

  it('merge-only 1.6: a confirm that arrives before the Review gate does not pre-approve it', async () => {
    const repo = await repoWithFeature('mo-latch');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('mergeOnly@1.6.0', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'early confirm', branch: 'feature', target: 'main' })],
    });
    // Fire the confirm immediately — before the world even exists, so it predates
    // the gate. `confirmSignal` sets the latch at ANY stage; without the clear on
    // entry to Review the branch merged completely unreviewed.
    await handle.signal('confirm');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    // Still parked on a human at the gate, and nothing merged.
    await new Promise((r) => setTimeout(r, 1_500));
    const v = await view(handle);
    expect(v.stage).toBe('review');
    expect(v.waitingFor?.kind).toBe('human');
    expect((await git(repo, ['cat-file', '-e', 'main:feat.txt'])).code).not.toBe(0);
    // The Review gate advertises exactly Approve + Cancel — no dead "Request
    // changes" action (there is no Do stage to send work back to).
    expect(v.actions.map((a: any) => a.name).sort()).toEqual(['cancel', 'confirm']);

    // A confirm sent while the gate IS open still works.
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect((await git(repo, ['show', 'main:feat.txt'])).stdout).toContain('feature work');
  });

  it('merge-only pre-1.5: keeps the pre-1.5 confirm-latch shape, so in-flight executions still replay', async () => {
    const repo = await repoWithFeature('mo-latch-legacy');
    const taskId = newId('task');
    // The bare `mergeOnly` type is the 1.1.0 entry point. An execution pinned here
    // recorded its Review gate returning INSTANTLY for a confirm that predated the
    // gate; if the 1.5.0 clear leaked onto this version the gate would park instead,
    // emitting no command where history has one — a NonDeterminismError that wedges
    // the execution for good. So the old (buggier) behavior is the CORRECT behavior
    // here, and this test exists to keep anyone from "fixing" it retroactively.
    const handle = await h.client.workflow.start('mergeOnly', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'early confirm', branch: 'feature', target: 'main' })],
    });
    await handle.signal('confirm');
    expect((await handle.result()).stage).toBe('done');
    expect((await git(repo, ['show', 'main:feat.txt'])).stdout).toContain('feature work');
  });

  // Asserted, not skip-guarded. This once carried
  // `it.skipIf(!BUNDLED_QUALIFIED.has(...))` from when the export did not yet
  // exist; now that it does, that guard could only ever hide a regression which
  // dropped the export, turning a failure into a silent skip.
  it(
    'merge-only 1.6: serializes on EVERY repo domain, not just repo[0]',
    async () => {
      const repo = await repoWithFeature('mo-domains');
      // A real project makes the world multi-repo: karmax attaches the project
      // wiki companion checkout alongside the development repo, and the wiki pins
      // its own target branch — precisely the case the old single ad-hoc domain
      // key merged unserialized.
      const project = (await h.store.createProject('MergeOnly domains',
        { repos: [repo], defaultBase: 'main', defaultTarget: 'main' }));
      const task = (await h.store.createTask({ projectId: project.id, title: 'merge feature',
        workflow: 'merge-only', workflowVersion: '1.5.0', params: { prompt: '' } as any }));
      const taskId = task.id;
      const handle = await h.client.workflow.start('mergeOnly@1.6.0', {
        taskQueue: TASK_QUEUE,
        workflowId: taskId,
        args: [{
          ...baseInput(taskId, repo, { title: 'merge feature', branch: 'feature', target: 'main' }),
          projectId: project.id,
        }],
      });
      await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
      const v = await view(handle);
      const domains = mergeQueueDomains(v.world, 'main', project.id);
      expect(domains.length).toBeGreaterThan(1);
      expect(v.state.mergeDomains).toEqual(domains); // same keys software-dev computes
      // The one domain the old ad-hoc `repo[0]` key would never have locked.
      const adHoc = `${v.world.repos?.[0]?.localPath ?? v.world.repo}:main`;
      const unlocked = domains.filter((d: string) => d !== adHoc);
      expect(unlocked.length).toBeGreaterThan(0);

      const holder = await holdMergeDomain(unlocked[0]!);
      await handle.signal('confirm');
      // Old behavior: blows straight past this domain and merges within a second.
      await new Promise((r) => setTimeout(r, 4_000));
      const queued = await view(handle);
      expect(queued.stage).toBe('merge');
      expect(queued.waitingFor?.kind).toBe('mergeSlot');
      expect((await git(repo, ['cat-file', '-e', 'main:feat.txt'])).code).not.toBe(0);

      // Release the held slot → it acquires the rest and merges.
      await holder.signal('release', { taskId: 'held' });
      expect((await handle.result()).stage).toBe('done');
      expect((await git(repo, ['show', 'main:feat.txt'])).stdout).toContain('feature work');
      await holder.terminate('test done');
    },
  );

  it('account coordinator: leases account capacity and frees it on return', async () => {
    // a grantee workflow that simply exists to receive the grant signal
    const grantee = newId('task');
    const ping = await h.client.workflow.start('pingWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId: grantee,
      args: ['x'],
    });
    const coord = await h.client.workflow.start('accountCoordinator', {
      taskQueue: TASK_QUEUE,
      workflowId: accountCoordinatorId(),
      args: [{ state: { accounts: [{ id: 'acct1', configHome: '/tmp/ch', provider: 'claude', maxConcurrent: 1, inUse: 0, status: 'available' }], queue: [], processed: 0 } }],
    });
    await coord.signal('leaseAccount', { taskId: grantee, turnId: 't1', provider: 'claude' });
    await expect.poll(async () => ((await coord.query('accounts')) as any).accounts[0].inUse, { timeout: 10_000 }).toBe(1);
    const used = ((await coord.query('accounts')) as any).accounts[0];
    expect(used.status).toBe('available');
    expect(used.provider).toBe('claude');
    await coord.signal('returnAccount', { accountId: 'acct1' });
    await expect.poll(async () => ((await coord.query('accounts')) as any).accounts[0].inUse, { timeout: 10_000 }).toBe(0);

    await ping.signal('finish');
    await ping.result();
    await coord.terminate('test done');
  });

  it('leases an account per turn when a pool is registered, then returns it', async () => {
    const { makeCoordinatorActivities } = await import('../src/activities/coordinator.js');
    const coordClient = makeCoordinatorActivities({ client: h.client, taskQueue: TASK_QUEUE });
    // Register a pool (creates the singleton coordinator via the new signal path).
    await coordClient.registerAccounts([{ id: 'mock:work', configHome: '/tmp/karmax-ch-work', provider: 'mock', maxConcurrent: 2 }]);
    const coord = h.client.workflow.getHandle(accountCoordinatorId());
    await expect.poll(async () => ((await coord.query('accounts')) as any).accounts.length, { timeout: 10_000 }).toBe(1);

    const repo = await h.makeRepo('leased');
    const taskId = newId('task');
    const handle = await h.client.workflow.start('softwareDev', {
      taskQueue: TASK_QUEUE,
      workflowId: taskId,
      args: [baseInput(taskId, repo, { title: 'Leased', prompt: 'Do it.\n@write a.txt :: hi\n@review done' })],
    });
    await expect.poll(async () => (await view(handle)).stage, { timeout: 20_000 }).toBe('review');
    await handle.signal('confirm');
    const result = await handle.result();
    expect(result.stage).toBe('done');

    // The do-turn leased the account and returned it (inUse back to 0, still available).
    const acct = ((await coord.query('accounts')) as any).accounts[0];
    expect(acct.provider).toBe('mock');
    expect(acct.status).toBe('available');
    await expect.poll(async () => ((await coord.query('accounts')) as any).accounts[0].inUse, { timeout: 10_000 }).toBe(0);
    await coord.terminate('test done');
  });

  it('merge queue reorders: prioritize (top), move-to-bottom, and drag (insert-before)', async () => {
    const { mergeQueueId } = await import('../src/coordinators/names.js');
    const domain = 'repo:main';
    // Seed with a held slot so the coordinator parks instead of draining the queue.
    const wf = await h.client.workflow.start('mergeQueue', {
      taskQueue: TASK_QUEUE,
      workflowId: mergeQueueId(domain),
      args: [{ domain, state: { domain, queue: ['t1', 't2', 't3'], current: 'held', processed: 0 } }],
    });
    const q = async () => ((await wf.query('queue')) as any).queue as string[];
    expect(await q()).toEqual(['t1', 't2', 't3']);

    // Move to top (the old "Prioritize").
    await wf.signal('prioritize', { taskId: 't3' });
    await expect.poll(q, { timeout: 10_000 }).toEqual(['t3', 't1', 't2']);

    // Move to bottom (reorder with no anchor).
    await wf.signal('reorderQueue', { taskId: 't3' });
    await expect.poll(q, { timeout: 10_000 }).toEqual(['t1', 't2', 't3']);

    // Drag: place t1 immediately before t3.
    await wf.signal('reorderQueue', { taskId: 't1', beforeTaskId: 't3' });
    await expect.poll(q, { timeout: 10_000 }).toEqual(['t2', 't1', 't3']);

    // Unknown anchor → falls to the bottom.
    await wf.signal('reorderQueue', { taskId: 't2', beforeTaskId: 'gone' });
    await expect.poll(q, { timeout: 10_000 }).toEqual(['t1', 't3', 't2']);

    await wf.terminate('test done');
  });

  /** tavya-error 74182cbb9ce13d59, end to end: a task waiting behind a GitHub
   *  fallback holder publishes no merge domain, and Move to top on it answered
   *  a 500. Through the real gateway and coordinator it now moves, a wrong
   *  domain is a 409 naming the right one, and no coordinator is created. */
  it('reorders a task the coordinator holds even when its view names no domain', async () => {
    const domain = 'github:acme/app:main';
    const project = await h.store.createProject('Fallback landing', {});
    const queued = async (title: string, state: Record<string, unknown>) => {
      const task = await h.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.21.0', params: { prompt: 'x' } as any });
      await h.store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: 'merge', status: 'waiting',
        messages: [], transcripts: [], actions: [], updatedAt: 1, targetBranch: 'main', state,
        landing: { participants: { 'acme/app#1': { key: 'acme/app#1', repo: 'app', slug: 'acme/app', number: 1, target: 'main', domain, owner: 'karmax', state: 'ready' } } } } as any);
      return task.id;
    };
    const holder = await queued('Holder', { mergeDomains: [domain] });
    const first = await queued('First', { mergeDomains: [] });
    const waiter = await queued('Waiter', { mergeDomains: [] });
    const wf = await h.client.workflow.start('mergeQueue', { taskQueue: TASK_QUEUE, workflowId: mergeQueueId(domain),
      args: [{ domain, state: { domain, queue: [first, waiter], current: holder, processed: 0 } }] });
    const gateway = await h.startGateway();
    try {
      const token = (await h.tokens.mintPrincipal('user:queue', ['task:*', 'queue:*'], project.id, 60_000)).token;
      const post = (path: string, body: unknown) => fetch(`${gateway.url}${path}?projectId=${project.id}`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const q = async () => ((await wf.query('queue')) as any).queue as string[];

      expect((await post('/api/queue/prioritize', { domain, taskId: waiter })).status).toBe(200);
      await expect.poll(q, { timeout: 10_000 }).toEqual([waiter, first]);
      expect((await post('/api/queue/move', { domain, taskId: waiter })).status).toBe(200);
      await expect.poll(q, { timeout: 10_000 }).toEqual([first, waiter]);
      expect((await post('/api/queue/prioritize', { taskId: waiter })).status).toBe(200); // domain left out
      await expect.poll(q, { timeout: 10_000 }).toEqual([waiter, first]);

      const wrong = await post('/api/queue/prioritize', { domain: 'acme/app:main', taskId: first });
      expect(wrong.status).toBe(409);
      expect(((await wrong.json()) as { error: string }).error).toContain(`"${domain}"`);
      await expect(h.client.workflow.getHandle(mergeQueueId('acme/app:main')).describe()).rejects.toThrow();
    } finally {
      await gateway.close();
      await wf.terminate('test done');
    }
  });

  it('agent queue owns capacity and supports durable waiting-order changes', async () => {
    const { agentQueueId } = await import('../src/coordinators/names.js');
    const held = [
      { taskId: 'running-1', turnId: 'running-1#0', role: 'do' },
      { taskId: 'running-2', turnId: 'running-2#0', role: 'confirm' },
    ];
    const waiting = [
      { taskId: 't1', turnId: 't1#0', role: 'do' },
      { taskId: 't2', turnId: 't2#0', role: 'merge' },
      { taskId: 't3', turnId: 't3#0', role: 'resolve' },
    ];
    const wf = await h.client.workflow.start('agentQueue', {
      taskQueue: TASK_QUEUE,
      workflowId: `${agentQueueId()}:reorder-test`,
      args: [{ capacity: 2, state: { capacity: 2, current: held, queue: waiting, processed: 0 } }],
    });
    const q = async () => await wf.query('agentQueue') as any;
    expect((await q()).queue.map((x: any) => x.turnId)).toEqual(['t1#0', 't2#0', 't3#0']);

    await wf.signal('reorderQueue', { turnId: 't3#0', beforeTurnId: 't1#0' });
    await expect.poll(async () => (await q()).queue.map((x: any) => x.turnId), { timeout: 10_000 }).toEqual(['t3#0', 't1#0', 't2#0']);

    await wf.signal('setAgentCapacity', { capacity: 1 });
    await expect.poll(async () => (await q()).capacity, { timeout: 10_000 }).toBe(1);
    expect((await q()).current).toHaveLength(2); // shrinking never kills running turns

    await wf.signal('setAgentCapacity', { capacity: 0 });
    await wf.signal('releaseAgentSlot', { taskId: held[0]!.taskId, turnId: held[0]!.turnId });
    await expect.poll(async () => {
      const view = await q();
      return [view.capacity, view.current.map((x: any) => x.turnId), view.queue.map((x: any) => x.turnId)];
    }, { timeout: 10_000 }).toEqual([
      0,
      [held[1]!.turnId],
      [waiting[2]!.turnId, waiting[0]!.turnId, waiting[1]!.turnId],
    ]);
    await wf.signal('releaseAgentSlot', { taskId: held[1]!.taskId, turnId: held[1]!.turnId });
    await expect.poll(async () => (await q()).current).toHaveLength(0);
    expect((await q()).queue).toHaveLength(3); // blocked admission never promotes queued work

    await wf.signal('setAgentCapacity', { capacity: 1 });
    await expect.poll(async () => (await q()).current.map((x: any) => x.turnId)).toEqual([waiting[2]!.turnId]);
    await wf.terminate('test done');
  });

  it('promotes an existing hosted queue when member or plan recovery restores capacity', async () => {
    const { agentQueueId } = await import('../src/coordinators/names.js');
    const scenarios = [
      { name: 'free member removal', plan: 'free' as const, expectedCapacity: 5,
        recover: async (store: Store, organizationId: string) => {
          (await store.removeOrganizationMembership(organizationId, 'second'));
          (await store.removeOrganizationMembership(organizationId, 'third'));
        } },
      { name: 'individual member removal', plan: 'individual' as const, expectedCapacity: 10,
        recover: async (store: Store, organizationId: string) => {
          (await store.removeOrganizationMembership(organizationId, 'second'));
          (await store.removeOrganizationMembership(organizationId, 'third'));
        } },
      { name: 'Team plan restoration', plan: 'free' as const, expectedCapacity: 30,
        recover: async (store: Store, organizationId: string) => {
          (await store.setOrganizationPlan(organizationId, 'team'));
        } },
    ];

    for (const scenario of scenarios) {
      const store = (await Store.create(':memory:', { hosted: true }));
      const organization = (await store.createOrganization({ name: scenario.name, ownerUserId: 'owner' }));
      (await store.setOrganizationPlan(organization.id, 'team'));
      (await store.setOrganizationMembership(organization.id, 'second', 'member'));
      (await store.setOrganizationMembership(organization.id, 'third', 'member'));
      (await store.setOrganizationPlan(organization.id, scenario.plan));
      const waiting = Array.from({ length: 35 }, (_, index) => ({
        taskId: `${scenario.name}-${index}`,
        turnId: `${scenario.name}-${index}#0`,
        role: 'do',
      }));
      const wf = await h.client.workflow.start('agentQueue', {
        taskQueue: TASK_QUEUE,
        workflowId: agentQueueId(organization.id),
        args: [{ capacity: 0, state: { capacity: 0, current: [], queue: waiting, processed: 0 } }],
      });
      const reconciler = new EntitlementQueueReconciler({ store, client: h.client, intervalMs: 0 });
      try {
        (await reconciler.start());
        await expect.poll(async () => (await wf.query('agentQueue') as any).capacity, { timeout: 10_000 }).toBe(0);

        // No admission, release, cancel, or other queue mutation follows this
        // entitlement recovery. The store notification must refresh the queue.
        (await scenario.recover(store, organization.id));
        await expect.poll(async () => {
          const view = await wf.query('agentQueue') as any;
          return [view.capacity, view.current.length, view.queue.length];
        }, { timeout: 10_000 }).toEqual([
          scenario.expectedCapacity,
          scenario.expectedCapacity,
          waiting.length - scenario.expectedCapacity,
        ]);
      } finally {
        await reconciler.stop();
        await wf.terminate('test done');
        (await store.close());
      }
    }
  });

  it('acknowledges queued turns without a blocking Update and rotates with an active lease', async () => {
    const { agentQueueId } = await import('../src/coordinators/names.js');
    const receiver = await h.client.workflow.start('mergeQueue', {
      taskQueue: TASK_QUEUE,
      workflowId: 'agent-v2-receiver',
      args: [{ domain: 'agent-v2-receiver' }],
    });
    const held = { taskId: 'already-running', turnId: 'already-running#0', role: 'do' };
    const waiting = { taskId: 'agent-v2-receiver', turnId: 'agent-v2-receiver#0', role: 'merge' };
    const wf = await h.client.workflow.start('agentQueue', {
      taskQueue: TASK_QUEUE,
      workflowId: `${agentQueueId()}:v2-test`,
      args: [{
        capacity: 1,
        state: { capacity: 1, current: [held], queue: [], processed: 49, modern: true },
      }],
    });
    const initialRunId = (await wf.describe()).runId;

    await wf.signal('requestAgentSlotV2', waiting);
    await expect(wf.executeUpdate('requestAgentSlotV2', { args: [waiting] })).resolves.toEqual({
      granted: false,
      position: 1,
      capacity: 1,
    });
    expect((await wf.query('agentQueue') as any).queue.map((x: any) => x.turnId)).toEqual([waiting.turnId]);

    await wf.signal('releaseAgentSlot', { taskId: held.taskId, turnId: held.turnId });
    await expect.poll(async () => (await wf.query('agentQueue') as any).current.map((x: any) => x.turnId))
      .toEqual([waiting.turnId]);
    await expect.poll(async () => (await wf.describe()).runId).not.toBe(initialRunId);
    expect((await wf.query('agentQueue') as any).current.map((x: any) => x.turnId)).toEqual([waiting.turnId]);

    await wf.terminate('test done');
    await receiver.terminate('test done');
  });

  it('admits a burst through one blocking update per waiter', async () => {
    const { agentQueueId } = await import('../src/coordinators/names.js');
    const wf = await h.client.workflow.start('agentQueue', {
      taskQueue: TASK_QUEUE,
      workflowId: `${agentQueueId()}:burst-test`,
      args: [{ capacity: 2 }],
    });
    const items = Array.from({ length: 5 }, (_, i) => ({
      taskId: `burst-${i}`,
      turnId: `burst-${i}#0`,
      role: 'do',
    }));
    for (const item of items) await wf.signal('leaseAgentSlot', item);
    const waits = items.map((item) =>
      wf.executeUpdate('waitAgentSlot', { args: [{ taskId: item.taskId, turnId: item.turnId }] }) as Promise<boolean>);

    await expect.poll(async () => {
      const view = await wf.query('agentQueue') as any;
      return [view.current.map((x: any) => x.turnId), view.queue.map((x: any) => x.turnId)];
    }, { timeout: 10_000 }).toEqual([
      ['burst-0#0', 'burst-1#0'],
      ['burst-2#0', 'burst-3#0', 'burst-4#0'],
    ]);
    await expect(Promise.all(waits.slice(0, 2))).resolves.toEqual([true, true]);

    await wf.signal('releaseAgentSlot', { taskId: 'burst-0', turnId: 'burst-0#0' });
    await wf.signal('releaseAgentSlot', { taskId: 'burst-1', turnId: 'burst-1#0' });
    await expect(Promise.all(waits.slice(2, 4))).resolves.toEqual([true, true]);
    await wf.signal('releaseAgentSlot', { taskId: 'burst-2', turnId: 'burst-2#0' });
    await wf.signal('releaseAgentSlot', { taskId: 'burst-3', turnId: 'burst-3#0' });
    await expect(waits[4]).resolves.toBe(true);

    await wf.signal('setAgentCapacity', { capacity: 1 });
    const cancelled = { taskId: 'burst-cancelled', turnId: 'burst-cancelled#0', role: 'do' };
    await wf.signal('leaseAgentSlot', cancelled);
    const cancelledWait = wf.executeUpdate('waitAgentSlot', {
      args: [{ taskId: cancelled.taskId, turnId: cancelled.turnId }],
    }) as Promise<boolean>;
    await expect.poll(async () => (await wf.query('agentQueue') as any).queue.map((x: any) => x.turnId))
      .toContain(cancelled.turnId);
    await wf.signal('cancelAgentSlot', { taskId: cancelled.taskId, turnId: cancelled.turnId });
    await expect(cancelledWait).resolves.toBe(false);

    await wf.terminate('test done');
  });
});

it('replays task histories recorded before the September workflow review fixes', async () => {
  const { Worker, bundleWorkflowCode } = await import('@temporalio/worker');
  const { temporal } = await import('@temporalio/proto');
  const { fileURLToPath } = await import('node:url');
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('../src/workflows/index.ts', import.meta.url)) });
  // Software Dev was recorded from fb5d3463 with stub activities through recovery, Review and cancellation.
  // The child-settlement pair was recorded from 253e5cc2, before WF-31: a parent
  // whose child was held for human input and then cancelled, and the child's
  // replaced run.
  // The sub-task-params pair was recorded from 2e2a006a, before PL-11 let
  // create_sub_task carry params: a parent spawning a child whose Do turn ran
  // and raised to it, then cancelled.
  for (const name of ['review-legacy-justDo', 'review-legacy-mergeOnly', 'review-legacy-softwareDev',
    'child-settlement-prechange-parent-history', 'child-settlement-prechange-child-history',
    'subtask-params-prechange-parent-history', 'subtask-params-prechange-child-history']) {
    const history = temporal.api.history.v1.History.fromObject(JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')));
    await Worker.runReplayHistory({ workflowBundle }, history);
  }
}, 60_000);
