import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import { Store } from '../src/store/db.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities, PARK_STALL_MS } from '../src/activities/core.js';
import type { TaskView } from '../src/domain/types.js';

// tavya-error 9b2585d1a9b1b931 (2026-12-23): an Agent37 world restored with
// 9.2 GB of untracked files paused, and its park had to save them all first.
// The park activity had a fixed 30 minutes; every save took longer, so every
// attempt was killed and the next began again from nothing. The world ran on
// for hours, and Free computer was refused as busy because the park held it.

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function waitingWorld(save: (checkContinue: () => Promise<void>) => Promise<void>) {
  const store = await Store.create(':memory:');
  cleanups.push(() => store.close());
  const project = await store.createProject('Big world');
  const task = await store.createTask({ projectId: project.id, title: 'Paused', workflow: 'software-dev',
    workflowVersion: '1.30.0', params: { prompt: 'work' } });
  const handle = { id: task.id, kind: 'container', root: '/workspace', branch: 'task', base: 'main' };
  let parked = false;
  const worlds = { get: () => ({ parkable: true }), status: vi.fn(async () => parked ? 'parked' : 'ready'),
    park: vi.fn(async () => { parked = true; return handle; }) };
  const checkpoint = vi.fn(async (_handle: unknown, options: { checkContinue: () => Promise<void> }) => {
    await save(options.checkContinue);
    return { id: 'checkpoint', generation: 1 };
  });
  const core = makeCoreActivities({ store, worlds: worlds as any, adapters: new Map(),
    profiles: new ProfileResolver(store, 'mock'), checkpoints: { checkpoint } as any });
  const heartbeat = vi.fn();
  vi.spyOn(Context, 'current').mockImplementation(() => ({
    info: { activityId: 'park', attempt: 1, workflowExecution: { workflowId: task.id, runId: 'run-1' } },
    heartbeat, cancellationSignal: new AbortController().signal,
  }) as any);
  vi.useFakeTimers();
  const view = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'waiting',
    waitingFor: { kind: 'timer', until: Date.now() + 7 * 24 * 60 * 60_000 }, messages: [], actions: [], updatedAt: Date.now(),
    state: {}, world: handle } as TaskView;
  const fence = await core.publishView(task.id, view, undefined, { separateLifecycle: true });
  return { store, task, worlds, heartbeat, park: () => core.parkWaitingWorld(task.id, view, fence!) };
}

it('keeps a save that makes progress alive past 30 minutes, and parks the world when it is done', async () => {
  // 45 minutes of reading, a file a minute.
  const f = await waitingWorld(async (checkContinue) => {
    for (let minute = 0; minute < 45; minute++) { await checkContinue(); await new Promise((resolve) => setTimeout(resolve, 60_000)); }
  });
  const park = f.park();
  await vi.advanceTimersByTimeAsync(44 * 60_000);
  const beats = f.heartbeat.mock.calls.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.heartbeat.mock.calls.length).toBeGreaterThan(beats);
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  await park;
  expect(f.worlds.park).toHaveBeenCalledOnce();
  expect((await f.store.eventsOfType(f.task.id, 'world.parked'))).toHaveLength(1);
});

it('stops heartbeating a save that has made no progress for the stall limit, so Temporal ends it', async () => {
  let release!: () => void;
  const f = await waitingWorld(async (checkContinue) => {
    await checkContinue();
    await new Promise<void>((resolve) => { release = resolve; }); // a read that never answers
  });
  const park = f.park();
  await vi.advanceTimersByTimeAsync(PARK_STALL_MS - 60_000);
  const beats = f.heartbeat.mock.calls.length;
  expect(beats).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(60_000 + 10_000);
  const atStall = f.heartbeat.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(f.heartbeat.mock.calls.length).toBe(atStall);
  release();
  await vi.advanceTimersByTimeAsync(1_000);
  await park;
});

it('bounds the park activity by its heartbeat, not by a 30-minute wall clock', async () => {
  vi.resetModules();
  const options: Array<Record<string, unknown>> = [];
  vi.doMock('@temporalio/workflow', () => ({
    patched: () => true, isCancellation: () => false,
    proxyActivities: (given: Record<string, unknown>) => { options.push(given); return {}; },
  }));
  try {
    await import('../src/workflows/view-publication.js');
    const park = options.find((given) => given.heartbeatTimeout);
    expect(park).toMatchObject({ heartbeatTimeout: '30 seconds' });
    const hours = /^(\d+) hours$/.exec(String(park!.startToCloseTimeout));
    expect(Number(hours?.[1] ?? 0)).toBeGreaterThanOrEqual(6);
  } finally { vi.doUnmock('@temporalio/workflow'); vi.resetModules(); }
});
