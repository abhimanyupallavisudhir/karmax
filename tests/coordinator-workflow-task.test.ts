import { it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker';
import { startDevServer } from '../src/temporal/dev-server.js';
import { makeClient } from '../src/temporal/client.js';
import { makeCoordinatorActivities } from '../src/activities/coordinator.js';
import { accountCoordinatorId, mergeQueueId } from '../src/coordinators/names.js';

/**
 * tavya-error 96e3847f19e1b000 (2026-12-16 02:47 UTC): after a deploy restarted
 * the worker, the account coordinator's replay (1.8 MB of history, 15-22 s on a
 * busy worker) outlasted Temporal's default 10 s workflow-task timeout six times
 * in a row. Until a workflow task completed, every query was refused with
 * "FAILED_PRECONDITION: Unable to query workflow due to Workflow Task in failed
 * state", and `prepareAgentTurn` → `accountPoolSize` failed its five attempts
 * within ~15 s: two tasks stopped for a person. Two faults, two tests:
 * coordinators ran at Temporal's 10 s (only task starts named a longer one),
 * and a query refused for a moment failed the turn at once.
 */
it('every coordinator runs with a 60 s workflow-task timeout, and one started at 10 s gains it as it continues', async () => {
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const native = await NativeConnection.connect({ address: server.address });
  const { client, close } = await makeClient({ address: server.address, namespace: server.namespace });
  const taskQueue = 'coordinator-task-timeout';
  const worker = await Worker.create({
    connection: native, namespace: server.namespace, taskQueue,
    workflowBundle: await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('./fixtures/coordinators.ts', import.meta.url)) }),
    maxCachedWorkflows: 4, maxConcurrentWorkflowTaskExecutions: 2, maxConcurrentActivityTaskExecutions: 2,
    activities: { isTaskAlive: async () => true },
  });
  const running = worker.run();
  const timeoutOf = async (workflowId: string) =>
    Number((await client.workflow.getHandle(workflowId).describe()).raw.executionConfig?.defaultWorkflowTaskTimeout?.seconds);
  try {
    // Started the way tavya starts them: signal-with-start from an activity, naming no timeout.
    const activities = makeCoordinatorActivities({ client, taskQueue });
    await activities.registerAccounts([{ id: 'login', configHome: '/tmp/login', provider: 'mock', kind: 'login' }]);
    await activities.enqueueMerge('domain', 'task');
    expect(await timeoutOf(accountCoordinatorId())).toBe(60);
    expect(await timeoutOf(mergeQueueId('domain'))).toBe(60);

    // A merge queue started before this change, at Temporal's 10 s. A fresh
    // queue rotates at once into the bounded-history policy, as production's do
    // when their history fills: the next run must not inherit the 10 s.
    const old = await client.workflow.start('mergeQueue', {
      taskQueue, workflowId: mergeQueueId('old'), args: [{ domain: 'old' }], workflowTaskTimeout: '10s' });
    expect(await timeoutOf(old.workflowId)).toBe(10);
    await expect.poll(async () => (await client.workflow.getHandle(old.workflowId).describe()).runId !== old.firstExecutionRunId,
      { timeout: 20_000 }).toBe(true);
    expect(await timeoutOf(old.workflowId)).toBe(60);
  } finally {
    worker.shutdown();
    await running;
    await close();
    await native.close();
    await server.stop();
  }
}, 120_000);

it('a turn waits out a coordinator whose workflow task is failing instead of failing with it', async () => {
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const native = await NativeConnection.connect({ address: server.address });
  const { client, close } = await makeClient({ address: server.address, namespace: server.namespace });
  const taskQueue = 'coordinator-failing-task';
  const start = async (fixture: string) => {
    const w = await Worker.create({
      connection: native, namespace: server.namespace, taskQueue,
      workflowBundle: await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL(`./fixtures/${fixture}.ts`, import.meta.url)) }),
      maxCachedWorkflows: 4, maxConcurrentWorkflowTaskExecutions: 2, maxConcurrentActivityTaskExecutions: 2,
      // A stopped worker's cached runs move to the shared queue this soon.
      stickyQueueScheduleToStartTimeout: '1s',
      activities: { isTaskAlive: async () => true },
    });
    const run = w.run();
    let stopped = false;
    return async () => { if (!stopped) { stopped = true; w.shutdown(); await run; } };
  };
  let stop: (() => Promise<void>) | undefined;
  try {
    const activities = makeCoordinatorActivities({ client, taskQueue });
    const login = { id: 'login', configHome: '/tmp/login', provider: 'mock', kind: 'login' as const };
    // A coordinator that has been answering, as production's had for days,
    // started (as they were) at Temporal's 10 s workflow-task timeout: the SDK
    // reports only a task's first failure, so retries come as that times out.
    stop = await start('coordinators');
    const handle = await client.workflow.start('accountCoordinator', {
      taskQueue, workflowId: accountCoordinatorId(), workflowTaskTimeout: '10s',
      args: [{ state: { accounts: [], queue: [], granted: [], processed: 0, historyPolicyVersion: 2 } }] });
    await activities.registerAccounts([login]);
    await expect.poll(async () => ((await handle.query('accounts')) as { accounts: unknown[] }).accounts.length,
      { timeout: 20_000 }).toBe(1);
    // Then its workflow tasks stop completing (production: each replay
    // outlasted the 10 s timeout); the next signal makes one.
    await stop();
    stop = await start('coordinator-failing-task');
    await activities.registerAccounts([login]);
    // What the deploy's turns met: the coordinator refuses to answer.
    const refusal = async () => {
      const error = await handle.query('accounts').then(() => undefined, (e: { cause?: { code?: number; details?: string } }) => e);
      return error?.cause?.details;
    };
    await expect.poll(refusal, { timeout: 60_000, interval: 1_000 }).toMatch(/Workflow Task in failed state/);

    // A turn asks now; the coordinator recovers a few seconds later, at its
    // next workflow task after a healthy worker is back.
    const asked = activities.accountPoolSize();
    const outcome = asked.then(() => 'answered', () => 'failed');
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await Promise.race([outcome, 'pending'])).toBe('pending');
    await stop();
    stop = await start('coordinators');
    expect(await asked).toBe(1);
  } finally {
    await stop?.();
    await close();
    await native.close();
    await server.stop();
  }
}, 120_000);
