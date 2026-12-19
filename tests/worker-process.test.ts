import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkerProcessManager } from '../src/temporal/worker-process.js';

const managers: WorkerProcessManager[] = [];
const test = process.platform === 'linux' ? it : it.skip;
afterEach(async () => { for (const manager of managers.splice(0)) await manager.stop(); });
function manager(mode = '', options: Partial<ConstructorParameters<typeof WorkerProcessManager>[0]> = {}) {
  const result = new WorkerProcessManager({
    entrypoint: fileURLToPath(new URL('./fixtures/worker-process.mjs', import.meta.url)),
    env: { PATH: process.env.PATH, WORKER_FIXTURE_MODE: mode },
    execArgv: ['--import', 'tsx', '--max-old-space-size=64'], requestTimeoutMs: 5_000, stopTimeoutMs: 1_000,
    ...options,
  });
  managers.push(result);
  return result;
}

test('waits for readiness and drains accepted refreshes before stopping', async () => {
  const worker = manager();
  expect(worker.isReady).toBe(false);
  await worker.start();
  expect(worker.isReady).toBe(true);
  const packages = [{ type: 'fixture@1', entryFile: '/fixture/one.ts' }];
  const refreshing = worker.refresh(packages);
  packages[0]!.entryFile = '/changed-after-admission.ts';
  const stopping = worker.stop();
  await expect(worker.refresh([])).rejects.toThrow('not accepting');
  await Promise.all([refreshing, stopping, worker.stop()]);
  expect(worker.packages[0]?.entryFile).toBe('/fixture/one.ts');
  expect(worker.isReady).toBe(false);
  expect(worker.failure).toBeUndefined();
  await expect(worker.start()).rejects.toThrow('cannot be started again');
});

test('wakes the supervisor when the child commits events, coalescing a burst (LT-15)', async () => {
  const onEvents = vi.fn();
  const worker = manager('announce', { onEvents });
  await worker.start();
  await vi.waitFor(() => expect(onEvents).toHaveBeenCalledTimes(2), { timeout: 2_000 });
  // The channel is ordered: once a ping sent now is answered, every notice the
  // burst produced has arrived, so an uncoalesced burst would show up here.
  await (worker as any).request('ping');
  expect(onEvents).toHaveBeenCalledTimes(2);
});

test('tells the child which tasks\' follow-up journals changed, so their turns read them now', async () => {
  const worker = manager('journaled');
  await worker.start();
  const journaled: string[] = [];
  (worker as any).child.on('message', (value: any) => { if (value?.type === 'fixture.journaled') journaled.push(value.taskId); });
  worker.journaled('task-a');
  await vi.waitFor(() => expect(journaled).toEqual(['task-a']), { timeout: 2_000 });
  worker.journaled('task-b'); worker.journaled('task-a');
  await vi.waitFor(() => expect(journaled.slice(1).sort()).toEqual(['task-a', 'task-b']), { timeout: 2_000 });
});

test('keeps the previous package set when a refresh is rejected', async () => {
  const worker = manager('reject-refresh');
  const original = [{ type: 'fixture@1', entryFile: '/fixture/one.ts' }];
  await worker.start(original);
  await expect(worker.refresh([{ type: 'fixture@2', entryFile: '/fixture/two.ts' }])).rejects.toThrow('bundle rejected');
  expect(worker.isReady).toBe(true);
  expect(worker.packages).toEqual(original);
});

test('drains a start already accepted when shutdown arrives', async () => {
  const worker = manager();
  const starting = worker.start();
  await Promise.all([starting, worker.stop()]);
  expect(worker.isReady).toBe(false);
  expect(worker.failure).toBeUndefined();
});

test('reports a failed child drain instead of treating its exit as clean', async () => {
  const worker = manager('failed-stop');
  await worker.start();
  await worker.stop();
  expect(worker.isReady).toBe(false);
  expect(worker.failure).toBeInstanceOf(Error);
});

test('a drained child that exits by itself once its activities are done is no failure', async () => {
  const failed = vi.fn();
  const worker = manager('drain', { onFailure: failed });
  await worker.start();
  expect(await worker.drain()).toEqual({ inFlight: 1 });
  await worker.exitedPromise;
  expect(worker.failure).toBeUndefined();
  expect(failed).not.toHaveBeenCalled();
});

test('a drained child that crashes is still a failure', async () => {
  const failed = vi.fn();
  const worker = manager('drain-crash', { onFailure: failed });
  await worker.start();
  await worker.drain();
  await worker.exitedPromise;
  expect(worker.failure?.message).toMatch(/exited before completing/);
  expect(failed).toHaveBeenCalledTimes(1);
});

test('contains a frozen child while the parent event loop keeps progressing', async () => {
  const failed = vi.fn();
  const worker = manager('frozen', { requestTimeoutMs: 300, onFailure: failed });
  const starting = expect(worker.start()).rejects.toThrow('timed out');
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  try { await starting; }
  finally { clearInterval(timer); }
  expect(ticks).toBeGreaterThan(0);
  expect(worker.isReady).toBe(false);
  expect(failed).toHaveBeenCalledTimes(1);
  await worker.stop();
});

test('rejects accepted work when the child exits unexpectedly', async () => {
  const failed = vi.fn();
  const worker = manager('crash-refresh', { onFailure: failed });
  await worker.start();
  await expect(worker.refresh([])).rejects.toThrow(/exited|disconnected/);
  expect(worker.isReady).toBe(false);
  expect(failed).toHaveBeenCalledTimes(1);
  await worker.stop();
});

test('detects a child event loop that freezes after startup without a refresh request', async () => {
  const failed = vi.fn();
  const worker = manager('frozen-idle', {
    heartbeatIntervalMs: 25, heartbeatTimeoutMs: 150, onFailure: failed,
  });
  await worker.start();
  await expect.poll(() => worker.failure?.message, { timeout: 5_000 }).toBe('worker ping timed out');
  expect(worker.isReady).toBe(false);
  expect(failed).toHaveBeenCalledTimes(1);
  await worker.stop();
});

test('keeps a healthy idle worker alive across heartbeat checks', async () => {
  const worker = manager('', { heartbeatIntervalMs: 20, heartbeatTimeoutMs: 500 });
  const request = vi.spyOn(worker as any, 'request');
  await worker.start();
  const answeredPings = () => request.mock.calls.filter(([action], index) => action === 'ping'
    && request.mock.settledResults[index]?.type === 'fulfilled').length;
  await vi.waitFor(() => expect(answeredPings()).toBeGreaterThanOrEqual(3));
  expect(worker.isReady).toBe(true);
  await worker.stop();
  expect(worker.failure).toBeUndefined();
});

test('bounds refresh admission and kills a child that cannot drain on shutdown', async () => {
  const worker = manager('frozen-refresh', { stopTimeoutMs: 150 });
  await worker.start();
  // Observe all accepted results immediately, including the ones that fail
  // after the frozen child is killed, so none become unhandled rejections.
  const accepted = Array.from({ length: 16 }, () => worker.refresh([]).then(() => 'ok', () => 'failed'));
  await expect(worker.refresh([])).rejects.toThrow('admission is full');
  await worker.stop();
  expect(await Promise.all(accepted)).toEqual(Array(16).fill('failed'));
  expect(worker.failure?.message).toBe('worker shutdown timed out');
});

it('can stop before startup and rejects invalid timeouts', async () => {
  const worker = manager();
  await worker.stop();
  await expect(worker.start()).rejects.toThrow('cannot be started again');
  expect(() => manager('', { requestTimeoutMs: -1 })).toThrow('positive');
});

test('kills an event-loop-stalled worker after its supervisor dies', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/worker-process.mjs', import.meta.url));
  const parent = spawn(process.execPath, ['--input-type=module', '-e', `
    import { fork } from 'node:child_process';
    const child = fork(${JSON.stringify(fixture)}, [], {
      execArgv: ['--import', 'tsx', '--max-old-space-size=64'],
      env: { PATH: process.env.PATH, WORKER_FIXTURE_MODE: 'frozen' },
      stdio: ['ignore','ignore','ignore','ipc'],
    });
    child.once('message', () => {
      child.send({type:'worker.request',id:1,action:'start',packages:[]});
      process.send({pid:child.pid});
    });
  `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = once(parent, 'close');
  let childPid: number | undefined;
  const alive = () => {
    if (!childPid) return false;
    try {
      const stat = fs.readFileSync(`/proc/${childPid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] !== 'Z';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  try {
    const [message] = await once(parent, 'message', { signal: AbortSignal.timeout(5_000) });
    childPid = message.pid;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(alive()).toBe(true);
    parent.kill('SIGKILL');
    await closed;
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 5_000, interval: 50 });
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    await closed;
    if (alive()) process.kill(childPid!, 'SIGKILL');
  }
});


test('survives an isolated unhandled asynchronous callback rejection', async () => {
  const onEvents = vi.fn();
  const worker = manager('rejected-callback', { onEvents });
  await worker.start();
  // The fixture announces in a timer after the rejected one, which runs only
  // once the process has handled the unhandled rejection and kept going.
  await vi.waitFor(() => expect(onEvents).toHaveBeenCalled(), { timeout: 2_000 });
  expect(worker.isReady).toBe(true);
  await worker.refresh([]);
  expect(worker.failure).toBeUndefined();
});

test('reports the workflow thread\'s heap and the workflow cache with the heap (RT-35)', async () => {
  const worker = manager('cache-status', { heartbeatIntervalMs: 20, heartbeatTimeoutMs: 500 });
  await worker.start();
  await vi.waitFor(() => expect(worker.heap?.workflowCache).toBeDefined(), { timeout: 2_000 });
  expect(worker.heap!.workflowCache).toEqual({ cached: 3, limit: 250, shrinks: 1 });
  expect(worker.heap!.workflows).toEqual({ usedBytes: 10, limitBytes: 20 });
  expect(worker.heap!.rssBytes).toBeGreaterThan(worker.heap!.usedBytes);
});

test('reports the child’s V8 heap with each heartbeat (Installation → Service limits)', async () => {
  const worker = manager('', { heartbeatIntervalMs: 20, heartbeatTimeoutMs: 500 });
  expect(worker.heap).toBeUndefined();
  await worker.start();
  await vi.waitFor(() => expect(worker.heap).toBeDefined(), { timeout: 2_000 });
  // The child runs with --max-old-space-size=64: the limit is the child's, not ours.
  expect(worker.heap!.limitBytes).toBeGreaterThan(32 * 1024 ** 2);
  expect(worker.heap!.limitBytes).toBeLessThan(256 * 1024 ** 2);
  expect(worker.heap!.usedBytes).toBeGreaterThan(0);
  expect(worker.heap!.usedBytes).toBeLessThan(worker.heap!.limitBytes);
});

test('tolerates a worker whose heartbeat carries no heap (a rolling restart from an older build)', async () => {
  const worker = manager('', { heartbeatIntervalMs: 20, heartbeatTimeoutMs: 500,
    entrypoint: fileURLToPath(new URL('./fixtures/worker-process-legacy.mjs', import.meta.url)) });
  await worker.start();
  await new Promise((resolve) => setTimeout(resolve, 200)); // several heartbeats
  expect(worker.isReady).toBe(true);
  expect(worker.failure).toBeUndefined();
  expect(worker.heap).toBeUndefined();
});
