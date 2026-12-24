import { expect, it } from 'vitest';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { startStubTaskWorker } from './helpers/stub-task-worker.js';

// pramana #191 (2026-11-09): `createWorld` had a 30-minute start-to-close for
// everything world setup does, restoring the project's data included, and a
// 31 GB restore needed about that long on its own. Temporal's limit is now a
// backstop for a worker that hangs; the activity enforces setup's own budget
// (src/world/setup-clock.ts) and its heartbeat still finds a dead worker.
it('schedules world setup with a backstop start-to-close and a one-minute heartbeat', async () => {
  let seen: { startToCloseTimeoutMs?: number; heartbeatTimeoutMs?: number } | undefined;
  const env = await startStubTaskWorker({
    publishView: async () => 'fence', recordEvent: async () => {}, restoreChildTasks: async () => [],
    createWorld: async () => {
      const info = Context.current().info;
      seen = { startToCloseTimeoutMs: info.startToCloseTimeoutMs, heartbeatTimeoutMs: info.heartbeatTimeoutMs };
      throw new Error('enough');
    },
    parkWaitingWorld: async () => {}, prepareAgentTurn: async () => ({ accountPool: 0 }), agentUsesHostCapacity: async () => false,
    pendingServiceConnections: async () => 0, pendingRelayAsk: async () => null, suspendWorldForRecovery: async () => {}, closePrs: async () => [], destroyWorld: async () => {},
  });
  const workflowId = 'world-setup-timeout';
  try {
    await env.client.workflow.start('softwareDev@1.30.0', { taskQueue: env.taskQueue, workflowId, args: [{
      taskId: workflowId, projectId: 'fixture', title: 'Setup', prompt: 'Start.', project: { repos: ['/fixture'], remote: 'pr' },
    }] });
    await expect.poll(() => seen, { timeout: 30_000, interval: 50 }).toBeDefined();
    expect(seen!.startToCloseTimeoutMs).toBe(12 * 60 * 60_000);
    expect(seen!.heartbeatTimeoutMs).toBe(60_000);
  } finally {
    await env.client.workflow.getHandle(workflowId).signal('cancel').catch(() => undefined);
    await env.client.workflow.getHandle(workflowId).terminate('test over').catch(() => undefined);
    await env.stop();
  }
}, 120_000);

// pramana #316 (2026-12-23): 18 setups of 30 minutes each, every one failing
// the same way, before a person heard. World setup now stops the second time it
// fails the same way (src/world/setup-repeats.ts); the workflow then asks a
// person at once with that line: no outage waits, no Resolve turn.
it('stops for a person at once when setup fails the same way again, saying what failed and what to do', async () => {
  const line = 'Setup failed twice in a row at "Restoring project data": restoring the project\'s data made no progress for 10 minutes. '
    + 'Give it less of the project\'s data (Parameters → Data) or a faster computer, then Retry.';
  let setups = 0;
  const views: any[] = [];
  const resolves: unknown[] = [];
  const env = await startStubTaskWorker({
    publishView: async (_taskId: string, view: any) => { views.push(view); return 'fence'; }, recordEvent: async () => {}, restoreChildTasks: async () => [],
    createWorld: async () => { setups++; throw ApplicationFailure.create({ message: line, type: 'world-setup-repeated', nonRetryable: true }); },
    autoResolve: async (args: unknown) => { resolves.push(args); return { resolved: false }; },
    parkWaitingWorld: async () => {}, prepareAgentTurn: async () => ({ accountPool: 0 }), agentUsesHostCapacity: async () => false,
    pendingServiceConnections: async () => 0, pendingRelayAsk: async () => null, suspendWorldForRecovery: async () => {}, closePrs: async () => [], destroyWorld: async () => {},
  });
  const workflowId = 'world-setup-repeated';
  try {
    await env.client.workflow.start('softwareDev@1.30.0', { taskQueue: env.taskQueue, workflowId, args: [{
      taskId: workflowId, projectId: 'fixture', title: 'Setup', prompt: 'Start.', project: { repos: ['/fixture'], remote: 'pr' },
    }] });
    await expect.poll(() => views.find((view) => view.status === 'blocked'), { timeout: 30_000, interval: 50 }).toBeDefined();
    const blocked = views.find((view) => view.status === 'blocked');
    expect(blocked).toMatchObject({ error: line, waitingFor: { kind: 'human' } });
    expect(setups).toBe(1);
    expect(resolves).toEqual([]);
    expect(views.some((view) => view.waitingFor?.kind === 'retry')).toBe(false);
  } finally {
    await env.client.workflow.getHandle(workflowId).signal('cancel').catch(() => undefined);
    await env.client.workflow.getHandle(workflowId).terminate('test over').catch(() => undefined);
    await env.stop();
  }
}, 120_000);
