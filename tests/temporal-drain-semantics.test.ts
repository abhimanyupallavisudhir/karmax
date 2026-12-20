/**
 * What the deploy drain (wiki planned/deploy-drain) relies on Temporal for,
 * checked on a real server: a worker that shut down (stopped polling) keeps
 * heartbeating the activities it runs, long past their heartbeat timeout, and
 * reports their results and failures; and how long a workflow cached on it
 * waits before another worker takes its next task (the sticky queue's fallback).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import { NativeConnection, Worker, bundleWorkflowCode, type WorkflowBundle } from '@temporalio/worker';
import { startDevServer } from '../src/temporal/dev-server.js';
import { makeClient } from '../src/temporal/client.js';
import { makeWorker } from '../src/temporal/worker.js';
import { TASK_QUEUE } from '../src/temporal/config.js';

let server: Awaited<ReturnType<typeof startDevServer>>;
let client: Awaited<ReturnType<typeof makeClient>>;
let bundle: WorkflowBundle;
const taskQueue = 'drain-semantics';
beforeAll(async () => {
  server = await startDevServer({ headless: true, logLevel: 'never' });
  client = await makeClient({ address: server.address, namespace: server.namespace });
  bundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('./fixtures/drain-semantics-workflow.ts', import.meta.url)) });
}, 120_000);
afterAll(async () => { await client?.close(); await server?.stop(); }, 60_000);

async function worker(name: string) {
  const connection = await NativeConnection.connect({ address: server.address });
  const w = await Worker.create({
    connection, namespace: server.namespace, taskQueue, workflowBundle: bundle, shutdownGraceTime: '45 minutes',
    maxHeartbeatThrottleInterval: '1 second',
    activities: {
      async beat(ms: number, fail: boolean) {
        const until = Date.now() + ms;
        while (Date.now() < until) { Context.current().heartbeat(); await new Promise((resolve) => setTimeout(resolve, 250)); }
        if (fail) throw new Error(`failed on ${name}`);
        return name;
      },
      async where() { return name; },
    },
  });
  const run = w.run().finally(() => connection.close());
  return { w, run };
}

for (const fail of [false, true]) it(`a stopped worker heartbeats its running activity past the timeout and reports its ${fail ? 'failure' : 'result'}`, async () => {
  const old = await worker('old');
  const handle = await client.client.workflow.start('drainProbe', { taskQueue, workflowId: `probe-${fail}`, args: [8_000, fail] });
  // The activity is running on the old worker, and Temporal has its first heartbeat. Pending alone
  // also counts one only scheduled, or started but not yet heard from: a shutdown then (a busy CI
  // runner) lets it time out at 2 s without ever beating, which is not what this test is about.
  await expect.poll(async () => {
    const [pending] = (await handle.describe()).raw.pendingActivities ?? [];
    return Boolean(pending && Number(pending.state) === 2 /* STARTED */ && pending.lastHeartbeatTime);
  }, { timeout: 20_000 }).toBe(true);
  old.w.shutdown();
  const fresh = await worker('new');
  try {
    // 8 s of work, four times its 2-second heartbeat timeout, all after the shutdown.
    const stopped = Date.now();
    await expect.poll(async () => (await handle.describe()).raw.pendingActivities?.length ?? 0, { timeout: 30_000 }).toBe(0);
    console.log(`[drain semantics] activity settled ${Date.now() - stopped} ms after its worker shut down`);
    const signalled = Date.now();
    await handle.signal('next');
    const result = await handle.result();
    // The workflow was cached on the old worker: its next task waits for the sticky queue to give up on it.
    console.log(`[drain semantics] next workflow task done on the new worker ${Date.now() - signalled} ms after the signal`);
    expect(result).toEqual({ beat: fail ? 'failed: failed on old' : 'old', after: 'new' });
    await old.run;
  } finally {
    fresh.w.shutdown();
    await fresh.run;
  }
}, 120_000);

describe('the end of a drain never runs an activity twice', () => {
  // tavya's own worker (src/temporal/worker.ts, its drain interceptor), with an
  // activity that does not heartbeat and stops itself on no signal: at the
  // drain's end its code goes on, so it must not be failed (and retried on the
  // new worker) while it runs: only once the process exits, which every stop
  // path bounds well inside RETRY_AFTER_EXIT.
  const attempts: { attempt: number; worker: string; start: number; end?: number }[] = [];
  let release = () => {};
  const activities = (worker: string) => ({
    async work(ms: number) {
      const record = { attempt: Context.current().info.attempt, worker, start: Date.now() } as (typeof attempts)[number];
      attempts.push(record);
      // On the new worker the work is quick; on the old one it ends at `ms` or when the test says.
      if (worker === 'old') await new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); release = () => { clearTimeout(timer); resolve(); }; });
      record.end = Date.now();
      return `${worker} attempt ${record.attempt}`;
    },
  });
  const tavyaWorker = async (name: string) => {
    const w = await makeWorker({ address: server.address, namespace: server.namespace }, {}, {
      workflowBundle: bundle, shutdownGraceTime: '45 minutes', activities: activities(name) });
    return { w, run: w.run() };
  };
  const running = async () => expect.poll(() => attempts.filter((a) => a.worker === 'old' && !a.end).length, { timeout: 20_000 }).toBe(1);

  it('lets one running at the drain\'s end finish there', async () => {
    attempts.length = 0;
    const old = await tavyaWorker('old');
    const handle = await client.client.workflow.start('drainWork', { taskQueue: TASK_QUEUE, workflowId: 'drain-work-finishes', args: [8_000] });
    await running();
    await old.w.drain();
    const fresh = await tavyaWorker('new');
    try {
      old.w.endDrain();
      expect(await handle.result()).toBe('old attempt 1');
      expect(attempts.map((a) => `${a.worker}#${a.attempt}`)).toEqual(['old#1']);
      await old.run;
    } finally { fresh.w.shutdown(); await fresh.run; }
  }, 120_000);

  it('retries one still running as the process exits only after it can have stopped', async () => {
    attempts.length = 0;
    const old = await tavyaWorker('old');
    const handle = await client.client.workflow.start('drainWork', { taskQueue: TASK_QUEUE, workflowId: 'drain-work-abandoned', args: [600_000] });
    await running();
    await old.w.drain();
    const fresh = await tavyaWorker('new');
    try {
      old.w.endDrain();
      // Its code still runs: nothing has failed it, and no other attempt started.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(attempts.map((a) => `${a.worker}#${a.attempt}`)).toEqual(['old#1']);
      // The process exits: what still runs is abandoned (src/temporal/worker-pool.ts stop()).
      const abandoned = Date.now();
      old.w.abandonActivities();
      await expect.poll(() => attempts.length, { timeout: 60_000 }).toBe(2);
      const retry = attempts[1]!;
      expect(retry.worker).toBe('new');
      console.log(`[drain semantics] abandoned activity retried ${retry.start - abandoned} ms later`);
      // Every stop path exits within 4.5 s of abandoning; the retry waits RETRY_AFTER_EXIT.
      expect(retry.start - abandoned).toBeGreaterThan(14_000);
      expect(await handle.result()).toBe('new attempt 2');
    } finally { release(); await old.run; fresh.w.shutdown(); await fresh.run; }
  }, 120_000);
});
