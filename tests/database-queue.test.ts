import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, expect, it, vi } from 'vitest';
import { DatabaseQueue } from '../src/store/database-queue.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
afterEach(() => vi.useRealTimers());

it('removes expired requests, recovers capacity, and never executes their writes', async () => {
  vi.useFakeTimers();
  const queue = new DatabaseQueue({ maxPending: 2, waitTimeoutMs: 100 });
  const blocked = gate();
  const active = queue.enqueue(() => blocked.promise);
  const write = vi.fn(async () => {});
  const expired = expect(queue.enqueue(write)).rejects.toMatchObject({ status: 503, name: 'DatabaseQueueTimeoutError' });
  await expect(queue.enqueue(write)).rejects.toMatchObject({ name: 'DatabaseCapacityError' });
  await vi.advanceTimersByTimeAsync(100);
  await expired;
  expect(queue.pending).toBe(1);
  expect(queue.waiting).toBe(0);
  const retained = queue.enqueue(async () => 'committed');
  blocked.release();
  await active;
  expect(await retained).toBe('committed');
  expect(write).not.toHaveBeenCalled();
  expect(queue.pending).toBe(0);
  await queue.close();
});

it('does not time out an admitted write and clears its waiting deadline', async () => {
  vi.useFakeTimers();
  const queue = new DatabaseQueue({ waitTimeoutMs: 100 });
  const first = gate();
  const second = gate();
  const active = queue.enqueue(() => first.promise);
  const next = queue.enqueue(() => second.promise);
  await vi.advanceTimersByTimeAsync(90);
  first.release();
  await active;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(queue.pending).toBe(1);
  second.release();
  await next;
  await queue.close();
});

it('preserves each caller context across serialized work and failures', async () => {
  const queue = new DatabaseQueue();
  const context = new AsyncLocalStorage<string>();
  const blocked = gate();
  const first = context.run('first', () => queue.enqueue(async () => {
    await blocked.promise;
    expect(context.getStore()).toBe('first');
    throw new Error('failed first');
  }));
  const failure = expect(first).rejects.toThrow('failed first');
  const second = context.run('second', () => queue.enqueue(async () => {
    await Promise.resolve();
    return context.getStore();
  }));
  blocked.release();
  await failure;
  expect(await second).toBe('second');
  expect(context.getStore()).toBeUndefined();
  await queue.close();
});

it('stops admission and drains accepted work when closing', async () => {
  const queue = new DatabaseQueue();
  const blocked = gate();
  const first = queue.enqueue(() => blocked.promise);
  const next = queue.enqueue(async () => 'saved');
  let closed = false;
  const closing = queue.close().then(() => { closed = true; });
  await expect(queue.enqueue(async () => {})).rejects.toThrow('closing');
  expect(closed).toBe(false);
  blocked.release();
  await first;
  expect(await next).toBe('saved');
  await closing;
  expect(closed).toBe(true);
  expect(queue.pending).toBe(0);
});

it('admits up to its concurrency at once and the rest in order as they finish', async () => {
  const queue = new DatabaseQueue({ concurrency: 2 });
  const gates = [gate(), gate(), gate()];
  const started: number[] = [];
  const runs = gates.map((g, i) => queue.enqueue(async () => { started.push(i); await g.promise; return i; }));
  await vi.waitFor(() => expect(started).toEqual([0, 1]));
  expect(queue.pending).toBe(3);
  expect(queue.waiting).toBe(1);
  gates[1]!.release();
  await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
  gates[0]!.release(); gates[2]!.release();
  expect(await Promise.all(runs)).toEqual([0, 1, 2]);
  await queue.close();
  expect(queue.pending).toBe(0);
});

// tavya-error 2b61171469404794: a burst is not an overload. Transactions
// queued far beyond 256 at once, each quick, are all served within the wait.
it('serves a burst of quick transactions far beyond 256 instead of refusing it', async () => {
  const queue = new DatabaseQueue({ concurrency: 2 });
  const done = await Promise.all(Array.from({ length: 1_000 }, (_, i) => queue.enqueue(async () => i)));
  expect(done).toHaveLength(1_000);
  expect(queue.pending).toBe(0);
  await queue.close();
});

// tavya-error 67fdc0137fcaceba: a process whose event loop stood still past
// the wait has not been kept waiting by the work ahead of it.
it('admits a waiting transaction after the event loop stood still past its wait', async () => {
  const queue = new DatabaseQueue({ waitTimeoutMs: 200 });
  const active = queue.enqueue(() => new Promise<void>(resolve => setTimeout(resolve, 30)));
  const next = queue.enqueue(async () => 'committed');
  const end = Date.now() + 700;
  while (Date.now() < end) { /* a synchronous step */ }
  expect(await next).toBe('committed');
  await active;
  await queue.close();
});

it('says what a transaction waited behind when its wait runs out', async () => {
  vi.useFakeTimers();
  const queue = new DatabaseQueue({ waitTimeoutMs: 1_000, concurrency: 2 });
  const blocked = gate();
  const running = [queue.enqueue(() => blocked.promise), queue.enqueue(() => blocked.promise)];
  const refused = queue.enqueue(async () => {}).then(() => undefined, (error: unknown) => error as Error);
  const behind = queue.enqueue(async () => {}).then(() => undefined, (error: unknown) => error as Error);
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await refused)!.message).toBe('database request expired before execution: waited 1.0 s behind 2 running (longest 1.0 s), 1 more waiting');
  expect((await behind)!.name).toBe('DatabaseQueueTimeoutError');
  blocked.release();
  await Promise.all(running);
  await queue.close();
});
