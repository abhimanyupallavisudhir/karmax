import { it, expect } from 'vitest';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { Worker } from '@temporalio/worker';
import { startStubTaskWorker, historyChain } from './helpers/stub-task-worker.js';
import { MANIFESTS } from '../src/contrib/manifests.js';

// A cancel is final (karmax#1737): whatever fails after a run accepted one,
// the task ends cancelled, never failed. Two ways it ended failed in
// production, both reproduced here on a real Temporal server with stub
// activities, and both replayed from their histories.
const world = { id: 'cancel-fixture', kind: 'memory', root: '/fixture', branch: 'task', base: 'main' };
const version = MANIFESTS.find((m) => m.name === 'software-dev')!.version;

const quiet = {
  recordEvent: async () => {}, parkWaitingWorld: async () => {},
  restoreChildTasks: async () => [], prepareAgentTurn: async () => ({ accountPool: 0 }),
  agentUsesHostCapacity: async () => false, releaseTaskRun: async () => 'unpinned', adoptTaskRun: async () => true,
  pendingServiceConnections: async () => 0, pendingRelayAsk: async () => null,
  buildReview: async () => ({ summary: 'fixture', changedFiles: [] }),
  closePrs: async () => [],
};

/** Heartbeat until the workflow cancels this activity. */
async function untilCancelled(): Promise<void> {
  const context = Context.current();
  while (!context.cancellationSignal.aborted) {
    context.heartbeat();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// xatra#21 (2026-12-24): a person cancelled during Setup; the Agent37 provider
// stopped provisioning and its activity failed with a plain error ("…
// provisioning … failed: CANCELLED") instead of a cancellation, so the run
// published `failed`, and the API, finding the task already terminal, kept it.
it('a cancel during Setup ends cancelled when the stopped provisioning fails with a plain error', async () => {
  const views: any[] = [];
  let provisioning = false;
  const env = await startStubTaskWorker({
    ...quiet,
    publishView: async (_taskId: string, view: any) => { views.push(view); return 'fence'; },
    createWorld: async () => {
      provisioning = true;
      await untilCancelled();
      throw new Error('provisioning the Agent37 machine failed: CANCELLED');
    },
    runAgentTurn: async () => { throw new Error('no turn may start after a cancel'); },
    suspendWorldForRecovery: async () => {}, destroyWorld: async () => {},
  }, 'cancel-setup');
  const workflowId = 'cancel-during-setup';
  try {
    const handle = await env.client.workflow.start(`softwareDev@${version}`, { taskQueue: env.taskQueue, workflowId, args: [{
      taskId: workflowId, projectId: 'fixture', title: 'Cancelled in Setup', prompt: 'Do it.',
      project: { repos: ['/fixture'], remote: 'pr' },
    }] });
    await expect.poll(() => provisioning, { timeout: 30_000 }).toBe(true);
    await handle.signal('cancel');
    const result = await handle.result();
    expect(result).toMatchObject({ stage: 'cancelled' });
    expect(views.some((view) => view.status === 'failed')).toBe(false);
    expect(views.at(-1)).toMatchObject({ stage: 'cancelled', status: 'cancelled', state: { cancelled: true } });
    expect(views.at(-1).state.failedFrom).toBeUndefined();
    for (const run of await historyChain(env.client, workflowId))
      await Worker.runReplayHistory({ workflowBundle: env.workflowBundle }, run.history, run.runId);
  } finally {
    await env.stop();
  }
}, 120_000);

// pramana#276/#277 (2026-12-16/17): the cancel was accepted and the run
// published `cancelled`, then parking its world (abort's clean-up) timed out,
// and the run's failure handler published `failed` over it.
it('a cancel stays cancelled when the clean-up after it fails', async () => {
  const views: any[] = [];
  let turns = 0;
  let cleanups = 0;
  const cleanupFails = async () => {
    cleanups++;
    throw ApplicationFailure.nonRetryable('activity StartToClose timeout', 'Timeout');
  };
  const env = await startStubTaskWorker({
    ...quiet,
    publishView: async (_taskId: string, view: any) => { views.push(view); return 'fence'; },
    createWorld: async () => world,
    runAgentTurn: async () => {
      turns++;
      await untilCancelled();
      throw Context.current().cancellationSignal.reason;
    },
    suspendWorldForRecovery: cleanupFails, destroyWorld: cleanupFails,
  }, 'cancel-cleanup');
  const workflowId = 'cancel-cleanup-fails';
  try {
    const handle = await env.client.workflow.start(`softwareDev@${version}`, { taskQueue: env.taskQueue, workflowId, args: [{
      taskId: workflowId, projectId: 'fixture', title: 'Cancelled while working', prompt: 'Do it.',
      project: { repos: ['/fixture'], remote: 'pr' },
    }] });
    await expect.poll(() => turns, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    await handle.signal('cancel');
    const result = await handle.result();
    expect(result).toMatchObject({ stage: 'cancelled' });
    expect(cleanups).toBeGreaterThanOrEqual(1);
    expect(views.some((view) => view.status === 'failed')).toBe(false);
    expect(views.at(-1)).toMatchObject({ stage: 'cancelled', status: 'cancelled', state: { cancelled: true } });
    for (const run of await historyChain(env.client, workflowId))
      await Worker.runReplayHistory({ workflowBundle: env.workflowBundle }, run.history, run.runId);
  } finally {
    await env.stop();
  }
}, 120_000);
