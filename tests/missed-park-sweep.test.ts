import { describe, expect, it, vi } from 'vitest';
import { WorldRegistry } from '../src/world/registry.js';
import { MISSED_PARK_IDLE_MS, WorldLifecycleManager } from '../src/world/runners.js';
import { branchUnpublished, checkpointStale } from '../src/world/checkpoint-staleness.js';
import type { TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * tavya#1599: the waiting-world park gave up when something held the world
 * for a moment, and nothing parked the world later: an E2B sandbox ran on
 * through a 7-day timer. The lifecycle sweep is the safety net: it parks a
 * waiting task's world left ready and idle for over 30 minutes, and says so.
 */
describe.each(storeBackends)('the sweep parks a waiting task\'s world that a park missed ($name)', ({ open }) => {
  async function fixture(options: { idleMs?: number; view?: Partial<TaskView> } = {}) {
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
    const since = Date.now();
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'timer', detail: 'Waiting 10080 min', until: since + 7 * 86_400_000 }, world: handle, state: {},
      messages: [], actions: [], updatedAt: since, ...options.view } as TaskView);
    const worlds = new WorldRegistry();
    let parked = false;
    const park = vi.fn(async () => { parked = true; return handle; });
    worlds.register({ kind: 'e2b', capabilities: { remote: true }, parkable: true, open: vi.fn(), park,
      status: async () => parked ? 'parked' : 'ready' } as any);
    const runners = { release: vi.fn(async (id: string) => store.releaseWorldLease(id)), acquire: vi.fn(), reconcileWorldLeases: vi.fn() };
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 60_000, undefined, runners as any);
    const sweep = () => (lifecycle as any).parkMissedWaits(since + (options.idleMs ?? MISSED_PARK_IDLE_MS + 60_000));
    const swept = async () => (await store.eventsSince(task.id, 0)).filter(event => event.type === 'world.park-swept');
    return { store, project, task, handle, lease, worlds, park, runners, sweep, swept };
  }

  it('parks it, frees its lease, and records world.park-swept with the wait and the idle time', async () => {
    const f = await fixture();
    // The world was last used before the wait began: idle as long as the wait.
    await f.sweep();
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    expect((await f.store.worldLease(f.lease.id))?.state).not.toBe('active');
    expect((await f.store.currentWorld(f.handle.id))?.meta?.worldLeaseId).toBeFalsy();
    expect((await f.swept()).map(event => event.payload)).toEqual([expect.objectContaining({
      task: f.task.id, waitingFor: 'timer', idleMs: expect.any(Number) })]);
    expect(((await f.swept())[0]!.payload as any).idleMs).toBeGreaterThanOrEqual(MISSED_PARK_IDLE_MS);
    // No checkpoint and no push were made: hibernation must save it first, not trust older state.
    expect(await checkpointStale(f.store, f.handle)).toBe(true);
    expect(await branchUnpublished(f.store, f.handle)).toBeTruthy();
  });

  it('leaves a world idle for less than 30 minutes to the task\'s own park', async () => {
    const f = await fixture({ idleMs: MISSED_PARK_IDLE_MS - 60_000 });
    await f.sweep();
    expect(f.park).not.toHaveBeenCalled();
    expect(await f.swept()).toEqual([]);
  });

  it.each([
    ['a task at work', { status: 'active', waitingFor: undefined }],
    ['a job wait', { waitingFor: { kind: 'job', detail: 'Waiting for job-0000000a', until: Date.now() + 60_000 } }],
    ['a wait for a model login (jobs may still run there)', { waitingFor: { kind: 'account', detail: 'Held for higher-priority work' } }],
    ['a turn about to start', { waitingFor: { kind: 'agentSlot', detail: 'Starting agent' } }],
  ] as const)('leaves alone the world of %s', async (_name, view) => {
    const f = await fixture({ view: view as Partial<TaskView> });
    await f.sweep();
    expect(f.park).not.toHaveBeenCalled();
    expect(await f.store.worldState(f.handle.id)).toBe('ready');
  });

  it('leaves alone a world something holds, or another lease uses', async () => {
    const held = await fixture();
    const release = await held.worlds.holdAccess(held.handle.id, 'GET /api/tasks/:id/files');
    await held.sweep();
    release();
    expect(held.park).not.toHaveBeenCalled();

    const borrowed = await fixture();
    await borrowed.store.requestWorldLease({ runnerPoolId: 'test', organizationId: borrowed.project.organizationId!,
      projectId: borrowed.project.id, taskId: borrowed.task.id, worldId: borrowed.handle.id });
    await borrowed.sweep();
    expect(borrowed.park).not.toHaveBeenCalled();
    expect(await borrowed.swept()).toEqual([]);
  });

  it('runs as a step of every sweep', async () => {
    const f = await fixture();
    const lifecycle = new WorldLifecycleManager(f.store, f.worlds, {} as any, 60_000, undefined, f.runners as any);
    await lifecycle.sweep(Date.now() + MISSED_PARK_IDLE_MS + 60_000);
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.swept()).toHaveLength(1);
  });
});
