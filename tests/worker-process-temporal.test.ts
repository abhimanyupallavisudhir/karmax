import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { startDevServer } from '../src/temporal/dev-server.js';
import { makeClient } from '../src/temporal/client.js';
import { WorkerProcessManager } from '../src/temporal/worker-process.js';
import { bump, finish, countQuery, pingWorkflow, pingStallWorkflow } from '../src/workflows/ping.js';
import { temporal } from '@temporalio/proto';
import { queryCoordinator } from '../src/activities/coordinator-query.js';

const test = process.platform === 'linux' ? it : it.skip;
test('resumes durable workflow history in a replacement supervised worker process', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-worker-process-home-'));
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const { client, close } = await makeClient({ address: server.address, namespace: server.namespace });
  const queue = `isolated-worker-${crypto.randomUUID()}`;
  const workers: WorkerProcessManager[] = [];
  const create = () => {
    const worker = new WorkerProcessManager({
      entrypoint: fileURLToPath(new URL('./fixtures/temporal-worker-process.ts', import.meta.url)),
      execArgv: ['--import', 'tsx', '--max-old-space-size=512'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, KARMAX_HOME: home,
        KARMAX_TASK_QUEUE: queue, WORKER_FIXTURE_TEMPORAL_ADDRESS: server.address },
    });
    workers.push(worker);
    return worker;
  };
  try {
    const first = create();
    await first.start();
    const handle = await client.workflow.start(pingWorkflow, {
      taskQueue: queue, workflowId: crypto.randomUUID(), args: ['isolated'],
    });
    expect(await handle.query(countQuery)).toBe(0);
    await handle.signal(bump, 3);
    await expect.poll(() => handle.query(countQuery), { timeout: 5_000 }).toBe(3);
    await first.stop();
    expect(first.failure).toBeUndefined();
    const second = create();
    await second.start();
    // A query right after the replacement can wait out the old worker's sticky
    // queue past its deadline on a busy runner (CI #4943): wait as production does.
    expect(await queryCoordinator(() => handle.query(countQuery), { budgetMs: 75_000 })).toBe(3);
    await handle.signal(bump, 4);
    await handle.signal(finish);
    expect(await handle.result()).toMatchObject({ started: 'isolated', count: 7 });
    await second.stop();
    expect(second.failure).toBeUndefined();
  } finally {
    for (const worker of workers) await worker.stop();
    await close();
    await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 150_000);

// RT-35: the child reports its workflow thread's heap and cache, and under
// pressure on that heap it rolls to a smaller cache instead of aborting; the
// evicted workflows replay on their next task and carry on.
test('shrinks the workflow cache under workflow-heap pressure and keeps every workflow running', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-worker-process-home-'));
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const { client, close } = await makeClient({ address: server.address, namespace: server.namespace });
  const queue = `governed-worker-${crypto.randomUUID()}`;
  const worker = new WorkerProcessManager({
    entrypoint: fileURLToPath(new URL('./fixtures/temporal-worker-process.ts', import.meta.url)),
    execArgv: ['--import', 'tsx', '--max-old-space-size=512'],
    heartbeatIntervalMs: 100,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, KARMAX_HOME: home,
      KARMAX_TASK_QUEUE: queue, WORKER_FIXTURE_TEMPORAL_ADDRESS: server.address,
      // Any heap use counts as pressure, so the governor acts at its first chance.
      KARMAX_MAX_CACHED_WORKFLOWS: '40', KARMAX_HEAP_CHECK_MS: '100', KARMAX_HEAP_HIGH_WATERMARK: '0.0001' },
  });
  try {
    await worker.start();
    const handles = await Promise.all(['a', 'b', 'c'].map(name => client.workflow.start(pingWorkflow, {
      taskQueue: queue, workflowId: `${name}-${crypto.randomUUID()}`, args: [name] })));
    for (const handle of handles) await handle.signal(bump, 2);
    for (const handle of handles) await expect.poll(() => handle.query(countQuery), { timeout: 10_000 }).toBe(2);
    await expect.poll(() => worker.heap?.workflowCache, { timeout: 15_000 })
      .toEqual({ cached: expect.any(Number), limit: 10, shrinks: 1 });
    const heap = worker.heap!;
    // The thread is its own isolate, sized by the same flag as its process.
    expect(heap.workflows!.limitBytes).toBeGreaterThan(500 * 2 ** 20);
    expect(heap.workflows!.limitBytes).toBeLessThan(640 * 2 ** 20);
    expect(heap.workflows!.usedBytes).toBeGreaterThan(0);
    // At the floor it stops shrinking, and the evicted workflows still work.
    for (const handle of handles) await handle.signal(bump, 3);
    for (const handle of handles) await handle.signal(finish);
    for (const handle of handles) expect(await handle.result()).toMatchObject({ count: 5 });
    expect(worker.heap!.workflowCache).toMatchObject({ limit: 10, shrinks: 1 });
    await worker.stop();
    expect(worker.failure).toBeUndefined();
  } finally {
    await worker.stop();
    await close();
    await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 90_000);

// Task #826: a deploy stopped the worker holding a GitHub check, and Temporal
// retried it only at its 5-minute start-to-close; the task's Confirm waited
// all that time. A stopping worker reports what it abandons, so the next one
// runs it again at once.
test('a worker stopped mid-activity hands the activity to the next worker at once', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-worker-process-home-'));
  const server = await startDevServer({ headless: true, logLevel: 'never' });
  const { client, close } = await makeClient({ address: server.address, namespace: server.namespace });
  const queue = `stopped-worker-${crypto.randomUUID()}`;
  const workers: WorkerProcessManager[] = [];
  const create = () => {
    const worker = new WorkerProcessManager({
      entrypoint: fileURLToPath(new URL('./fixtures/temporal-worker-process.ts', import.meta.url)),
      execArgv: ['--import', 'tsx', '--max-old-space-size=512'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, KARMAX_HOME: home,
        KARMAX_TASK_QUEUE: queue, WORKER_FIXTURE_TEMPORAL_ADDRESS: server.address },
    });
    workers.push(worker);
    return worker;
  };
  try {
    const first = create();
    await first.start();
    const handle = await client.workflow.start(pingStallWorkflow, {
      taskQueue: queue, workflowId: crypto.randomUUID(), args: [120_000] });
    await expect.poll(async () => (await handle.describe()).raw.pendingActivities?.[0]?.state, { timeout: 10_000 })
      .toBe(temporal.api.enums.v1.PendingActivityState.PENDING_ACTIVITY_STATE_STARTED);
    const stopped = Date.now();
    await first.stop();
    expect(first.failure).toBeUndefined();
    const second = create();
    await second.start();
    expect(await handle.result()).toBe(2);
    expect(Date.now() - stopped).toBeLessThan(30_000);
    await second.stop();
  } finally {
    for (const worker of workers) await worker.stop();
    await close();
    await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
