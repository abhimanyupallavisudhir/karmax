import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import { WorldRegistry } from '../src/world/registry.js';
import { MISSED_PARK, WorldLifecycleManager } from '../src/world/runners.js';
import { checkpointStale } from '../src/world/checkpoint-staleness.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import type { TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * tavya#1599: the waiting-world park gave up when something held the world
 * for a moment, and nothing parked the world later: an E2B sandbox ran on
 * through a 7-day timer. The lifecycle sweep is the safety net: it hands a
 * waiting task's world left ready and idle to the task's own park (here the
 * activity itself; on tavya.io the parkWaitingTaskWorld workflow runs it), which
 * checkpoints and parks it as any park does and says the sweep made it.
 */
afterEach(() => { vi.restoreAllMocks(); });

describe.each(storeBackends)('the sweep parks a waiting task\'s world that a park missed ($name)', ({ open }) => {
  async function fixture(options: { idleMs?: number; view?: Partial<TaskView>; publishedNow?: boolean } = {}) {
    // The task published its wait (and with it the fence its park checks), and
    // its world last changed, this long ago (unless it published just now).
    const since = Date.now() - (options.idleMs ?? MISSED_PARK.idleMs + 60_000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(since);
    const store = await open();
    const project = await store.createProject('Missed parks');
    const task = await store.createTask({ projectId: project.id, title: 'Wait', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'work' } });
    const handle = await store.registerWorld({ id: task.id, kind: 'e2b', root: '/workspace', branch: 'task', base: 'main' }, project.id) as any;
    await store.setWorldState(handle, 'ready');
    await store.createRunnerPool({ id: 'test', organizationId: project.organizationId!, name: 'Test', provider: 'e2b',
      mode: 'customer', capacity: { activeWorlds: 2, cpu: 4, memoryMb: 4096, gpu: 0 }, enabled: true });
    const lease = await store.requestWorldLease({ runnerPoolId: 'test', organizationId: project.organizationId!,
      projectId: project.id, taskId: task.id, worldId: handle.id });
    await store.updateWorldMeta(handle, { worldLeaseId: lease.id });
    const worlds = new WorldRegistry();
    let parked = false;
    const park = vi.fn(async () => { parked = true; return handle; });
    worlds.register({ kind: 'e2b', capabilities: { remote: true }, parkable: true, open: vi.fn(async () => ({ handle }) as any), park,
      status: async () => parked ? 'parked' : 'ready' } as any);
    const runners = { release: vi.fn(async (id: string) => store.releaseWorldLease(id)), acquire: vi.fn(), reconcileWorldLeases: vi.fn() };
    const checkpoint = vi.fn(async () => ({ id: 'checkpoint', generation: 1 }));
    const core = makeCoreActivities({ store, worlds, runners: runners as any, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
      checkpoints: { checkpoint } as any });
    const view = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'timer', detail: 'Waiting 10080 min', until: since + 7 * 86_400_000 }, world: handle, state: {},
      // As the workflows write it: the workflow's history length, not a time.
      messages: [], actions: [], updatedAt: 42, ...options.view } as TaskView;
    if (options.publishedNow) clock.mockRestore();
    await core.publishView(task.id, view, undefined, { separateLifecycle: true });
    clock.mockRestore();
    const parkWaiting = vi.fn((taskId: string, published: any, fence: string, swept: { idleMs: number }) =>
      core.parkWaitingWorld(taskId, published, fence, swept));
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 60_000, undefined, runners as any);
    lifecycle.parkWaiting = parkWaiting;
    const sweep = () => lifecycle.parkMissedWaits();
    const events = async (type: string) => (await store.eventsSince(task.id, 0)).filter(event => event.type === type);
    return { store, project, task, handle, lease, worlds, park, runners, checkpoint, core, view, lifecycle, parkWaiting, sweep, events,
      setParked: () => { parked = true; } };
  }

  it('parks it through the task\'s own park: checkpoint, lease freed, world.parked and world.park-swept', async () => {
    const f = await fixture();
    // The sweep's park runs in a workflow of its own, not the task's run.
    await f.store.patchTaskParams(f.task.id, { _workflowRunId: 'the-task-run' });
    vi.spyOn(Context, 'current').mockReturnValue({ info: { workflowExecution: { runId: 'the-sweep-run' }, activityType: 'parkWaitingWorld' },
      cancellationSignal: new AbortController().signal, heartbeat: () => undefined } as any);
    expect(await f.sweep()).toBe(1);
    expect(f.parkWaiting).toHaveBeenCalledWith(f.task.id, expect.objectContaining({ status: 'waiting', updatedAt: f.view.updatedAt }),
      expect.any(String), { idleMs: expect.any(Number) });
    expect(f.checkpoint).toHaveBeenCalledOnce();
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    expect((await f.store.worldLease(f.lease.id))?.state).not.toBe('active');
    expect((await f.store.currentWorld(f.handle.id))?.meta?.worldLeaseId).toBeFalsy();
    expect(await checkpointStale(f.store, f.handle)).toBe(false);
    expect((await f.events('world.parked')).map(event => event.payload)).toEqual([expect.objectContaining({ reason: 'timer' })]);
    expect((await f.events('world.park-swept')).map(event => event.payload)).toEqual([expect.objectContaining({
      task: f.task.id, waitingFor: 'timer', idleMs: expect.any(Number) })]);
    expect(((await f.events('world.park-swept'))[0]!.payload as any).idleMs).toBeGreaterThanOrEqual(MISSED_PARK.idleMs);
  });

  it('leaves a world idle for less than MISSED_PARK.idleMs to the task\'s own park', async () => {
    const f = await fixture({ idleMs: MISSED_PARK.idleMs - 60_000 });
    expect(await f.sweep()).toBe(0);
    expect(f.parkWaiting).not.toHaveBeenCalled();
  });

  // A task that worked for an hour in a world woken an hour ago has just
  // paused: its own park is under way. The idle time counts from the wait's
  // publication, never from a view's updatedAt (workflow history, not time).
  it('leaves a wait published just now to the task\'s own park, however long ago its world woke', async () => {
    const f = await fixture({ idleMs: 60 * 60_000, publishedNow: true });
    expect(await f.sweep()).toBe(0);
    expect(f.parkWaiting).not.toHaveBeenCalled();
  });

  it.each([
    ['a task at work', { status: 'active', waitingFor: undefined }],
    ['a job wait', { waitingFor: { kind: 'job', detail: 'Waiting for job-0000000a', until: Date.now() + 60_000 } }],
    ['a wait for a model login (jobs may still run there)', { waitingFor: { kind: 'account', detail: 'Held for higher-priority work' } }],
    ['a turn about to start', { waitingFor: { kind: 'agentSlot', detail: 'Starting agent' } }],
    ['a turn running beside the wait', { agentTurn: { turnId: 'turn-1', role: 'do', state: 'running' } }],
    ['a Reviewer at work while the task waits in Review', { stage: 'review', waitingFor: { kind: 'human', audience: ['@creator'] },
      participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 },
        { key: 'confirm', label: 'Reviewer', role: 'confirm', state: 'running', messages: 0 }] }],
  ] as const)('leaves alone the world of %s', async (_name, view) => {
    const f = await fixture({ view: view as Partial<TaskView> });
    expect(await f.sweep()).toBe(0);
    expect(f.park).not.toHaveBeenCalled();
    expect(await f.store.worldState(f.handle.id)).toBe('ready');
  });

  // SPEC §11.1: a branch's pull request is a task of its own whose agents work in its parent's world.
  it('leaves alone a world whose pull request\'s agent is working in it, and parks it once that is idle too', async () => {
    const f = await fixture();
    const pr = await f.store.createTask({ projectId: f.project.id, parentTaskId: f.task.id, title: 'PR', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'review', _shippedFrom: { taskId: f.task.id, checkout: 'karmax' } } } as any);
    const prView = { taskId: pr.id, title: pr.title, workflow: pr.workflow, stage: 'review', status: 'active',
      agentTurn: { turnId: 'turn-pr', role: 'confirm', state: 'running' }, world: { ...f.handle, meta: { ...f.handle.meta, pullRequest: 'karmax' } },
      state: {}, messages: [], actions: [], updatedAt: f.view.updatedAt } as TaskView;
    await f.store.saveView(pr.id, prView);
    expect(await f.sweep()).toBe(0);
    expect(f.park).not.toHaveBeenCalled();
    await f.store.saveView(pr.id, { ...prView, status: 'waiting', agentTurn: undefined, waitingFor: { kind: 'human', audience: ['@creator'] } });
    expect(await f.sweep()).toBe(1);
    expect(f.park).toHaveBeenCalledOnce();
  });

  it('leaves alone a world something holds, or another lease uses', async () => {
    const held = await fixture();
    const release = await held.worlds.holdAccess(held.handle.id, 'GET /api/tasks/:id/files');
    expect(await held.sweep()).toBe(0);
    release();
    expect(held.park).not.toHaveBeenCalled();

    const borrowed = await fixture();
    await borrowed.store.requestWorldLease({ runnerPoolId: 'test', organizationId: borrowed.project.organizationId!,
      projectId: borrowed.project.id, taskId: borrowed.task.id, worldId: borrowed.handle.id });
    expect(await borrowed.sweep()).toBe(0);
    expect(borrowed.park).not.toHaveBeenCalled();
  });

  // The sweep may reach a world the task's own park is still parking (it waited
  // for the operation lock): that park did the accounting and said so.
  it('says nothing when the task\'s own park got there first', async () => {
    const f = await fixture();
    f.setParked();
    expect(await f.sweep()).toBe(1);
    expect(f.park).not.toHaveBeenCalled();
    expect(await f.events('world.parked')).toEqual([]);
    expect(await f.events('world.park-swept')).toEqual([]);
  });

  it('parks nothing once the task has published again', async () => {
    const f = await fixture();
    const fence = await f.store.kvGet(`view-lifecycle:${f.task.id}`);
    await f.core.publishView(f.task.id, { ...f.view, updatedAt: f.view.updatedAt + 1 }, undefined, { separateLifecycle: true });
    await f.core.parkWaitingWorld(f.task.id, { ...f.view } as any, fence as string, { idleMs: MISSED_PARK.idleMs });
    expect(f.park).not.toHaveBeenCalled();
  });

  it('runs as a step of every sweep, and only where a park can run', async () => {
    const f = await fixture();
    await f.lifecycle.sweep();
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.events('world.park-swept')).toHaveLength(1);

    const g = await fixture();
    g.lifecycle.parkWaiting = undefined; // No worker to run it (a store-only tool).
    await g.lifecycle.sweep();
    expect(g.park).not.toHaveBeenCalled();
  });
});
