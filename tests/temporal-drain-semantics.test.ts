/**
 * What the deploy drain (wiki planned/deploy-drain) relies on Temporal for,
 * checked on a real server: a worker that shut down (stopped polling) keeps
 * heartbeating the activities it runs, long past their heartbeat timeout, and
 * reports their results and failures; and how long a workflow cached on it
 * waits before another worker takes its next task (the sticky queue's fallback).
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import { NativeConnection, Worker, bundleWorkflowCode, type WorkflowBundle } from '@temporalio/worker';
import { startDevServer } from '../src/temporal/dev-server.js';
import { makeClient } from '../src/temporal/client.js';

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
  // The activity is running on the old worker.
  await expect.poll(async () => (await handle.describe()).raw.pendingActivities?.length ?? 0, { timeout: 20_000 }).toBe(1);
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
