import * as __asyncCollections from '../src/util/async-collections.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { accountKey, waiters, wakeFullKey } from '../src/world/compute-queue.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorldBusy } from '../src/world/shared-coordination.js';
import { WorldAccessService } from '../src/world/access.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities, PARK_IN_USE_WAIT } from '../src/activities/core.js';
import { lifecyclePublication } from '../src/domain/view-publication.js';
import { saveFailure } from '../src/world/save-failure.js';
import type { TaskView } from '../src/domain/types.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
const stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); (await __asyncCollections.forEach(stores.splice(0), async store => (await store.close()))); });
async function fixture(kind: 'memory' | 'e2b' | 'hetzner' = 'memory') {
  const store = (await Store.create(':memory:')); stores.push(store);
  const project = (await store.createProject('Lifecycle'));
  const task = (await store.createTask({ projectId: project.id, title: 'Wait', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'work' } }));
  const handle = (await store.registerWorld({ id: task.id, kind, root: '/workspace', branch: 'task', base: 'main' }, project.id)) as any;
  const worlds = new WorldRegistry();
  let parked = false;
  const open = vi.fn(async () => { parked = false; return { handle } as any; });
  const park = vi.fn(async () => { parked = true; return handle; });
  worlds.register({ kind, capabilities: { remote: kind !== 'memory' }, parkable: true, parkStopsProcesses: kind === 'hetzner', open, park,
    status: async () => parked ? 'parked' : 'ready' } as any);
  const checkpoint = vi.fn(async () => ({ id: 'checkpoint', generation: 1 }));
  const runners = { release: vi.fn(async (id: string) => (await store.releaseWorldLease(id))), acquire: vi.fn() };
  const core = makeCoreActivities({ store, worlds, runners: runners as any, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
    checkpoints: { checkpoint } as any });
  const view = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'waiting',
    waitingFor: { kind: 'human', audience: ['@creator'] }, world: handle, state: {}, messages: [], actions: [], updatedAt: 1 } as TaskView;
  const publish = (next = view) => core.publishView(task.id, next, undefined, { separateLifecycle: true });
  return { store, project, task, handle, worlds, checkpoint, core, view, publish, open, park, runners, setParked: () => { parked = true; } };
}

/** A cloud world opened by the cancel holds the lease its task had (as the E2B case below). */
async function leased(f: Awaited<ReturnType<typeof fixture>>, provider = 'hetzner') {
  await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider,
    mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
  const lease = await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
    projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id });
  await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id });
  return lease;
}

describe('cancelled-world recovery', () => {
  it('checkpoints and parks the current cancelled generation', async () => {
    const f = await fixture();
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    await f.core.suspendWorldForRecovery(f.handle);
    expect(f.checkpoint).toHaveBeenCalledOnce();
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
  });

  it.each(['generation', 'run', 'active', 'access', 'hibernated'])('leaves an obsolete or busy cancellation intact: %s', async change => {
    const f = await fixture();
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    let release: (() => void) | undefined;
    if (change === 'generation') await f.store.registerWorld({ ...f.handle, generation: 2 }, f.project.id);
    if (change === 'active') await f.store.saveView(f.task.id, { ...f.view, status: 'active' });
    if (change === 'hibernated') await f.store.setWorldState(f.handle, 'hibernated');
    if (change === 'run') {
      await f.store.patchTaskParams(f.task.id, { _workflowRunId: 'replacement' });
      vi.spyOn(Context, 'current').mockReturnValue({ info: { workflowExecution: { runId: 'old' } } } as any);
    }
    if (change === 'access') release = await f.worlds.holdAccess(f.handle.id);
    try { await f.core.suspendWorldForRecovery(f.handle); }
    finally { release?.(); }
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect(f.park).not.toHaveBeenCalled();
    if (change === 'access') expect(await f.store.eventsOfType(f.task.id, 'world.suspend_failed')).toHaveLength(1);
  });

  // A paused E2B sandbox keeps its processes: a job left running would resume
  // with the world, cancelled or not.
  it('stops a cancelled cloud world\'s jobs before parking it, even without repositories', async () => {
    const f = await fixture('e2b');
    await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'e2b',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    const lease = await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id });
    await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id });
    const steps: string[] = [];
    const exec = vi.fn(async (_command: string, args: string[]) => {
      if (args[2] === 'karmax-job-stop') { steps.push(`stop ${args.slice(3).join(' ')}`); return { code: 0, stdout: 'stopped job-0000000a 2\n', stderr: '' }; }
      return { code: 0, stdout: 'job-0000000a\n', stderr: '' };
    });
    f.open.mockImplementation(async () => ({ handle: f.handle, exec }) as any);
    f.park.mockImplementation(async () => { steps.push('park'); f.setParked(); return f.handle; });
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    await f.core.suspendWorldForRecovery(f.handle);
    expect(steps).toEqual(['stop job-0000000a', 'park']);
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
  });

  // pramana#60, #61, #75 (2026-10-16): waking a parked Hetzner world to suspend
  // it met the project's full CPU limit and left the world ready with a lease,
  // so nothing parked or hibernated it again and it kept its volume.
  it('leaves a parked VM world parked: parking already did what suspending does', async () => {
    const f = await fixture('hetzner');
    await f.store.setWorldState(f.handle, 'parked');
    f.setParked();
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    await f.core.suspendWorldForRecovery(f.handle);
    expect([f.open, f.park, f.checkpoint, f.runners.acquire].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0]);
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    expect(await f.store.eventsOfType(f.task.id, 'world.suspended')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ alreadyParked: true }) })]);
  });

  // pramana #204 (2026-12-07, task #1297): the cancel's save woke its 16-CPU Fly
  // machine, failed on a full disk, and left it running with no lease.
  it('stops the machine and keeps its disk when the cancel\'s save fails, and says why on the task', async () => {
    const f = await fixture('hetzner');
    const lease = await leased(f);
    const destroy = vi.fn();
    (f.worlds.get('hetzner') as any).destroy = destroy;
    f.checkpoint.mockRejectedValue(new Error('saving the resource failed (restic exit 1): write /tmp/restic-temp-pack-1: no space left on device'));
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    await f.core.suspendWorldForRecovery(f.handle);
    // Stopped, its disk kept: a park, never a destroy.
    expect(f.park).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    expect((await f.store.eventsOfType(f.task.id, 'world.suspend_failed')).map((event: any) => event.payload))
      .toEqual([expect.objectContaining({ stopped: true, error: expect.stringMatching(/no space left on device/) })]);
    expect((await f.store.eventsOfType(f.task.id, 'world.parked')).at(-1)?.payload).toMatchObject({ reason: 'save-failed' });
    expect(await saveFailure(f.store, f.handle)).toMatchObject({ generation: 1, error: expect.stringMatching(/no space left on device/) });
    // Nothing holds it: its lease is given back.
    expect((await f.store.worldLease(lease.id))?.state).not.toBe('active');
  });

  it('grows a full disk once and saves again before it gives up', async () => {
    const f = await fixture('hetzner');
    await leased(f);
    await f.store.updateWorldMeta(f.handle, { projectId: f.project.id, machine: { cpu: 16, memoryMb: 32768, diskGb: 180 }, computer: { diskGb: 180 } });
    const resize = vi.fn(async (_handle: any, to: { diskGb: number }) => ({ disk: 'grown', restart: false, machine: { cpu: 16, memoryMb: 32768, diskGb: to.diskGb } }));
    (f.worlds.get('hetzner') as any).resize = resize;
    f.checkpoint.mockRejectedValueOnce(new Error('Fatal: unable to save snapshot: no space left on device'));
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    await f.core.suspendWorldForRecovery(f.handle);
    expect(resize).toHaveBeenCalledOnce();
    // #1268's rule (domain/disk-growth.ts): without project data, twice the disk that filled.
    expect(resize.mock.calls[0]![1].diskGb).toBe(360);
    expect(f.checkpoint).toHaveBeenCalledTimes(2);
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    expect(await f.store.eventsOfType(f.task.id, 'world.suspend_failed')).toEqual([]);
    expect((await f.store.eventsOfType(f.task.id, 'world.resized')).at(-1)?.payload).toMatchObject({ reason: 'save-out-of-disk', to: { diskGb: 360 } });
    expect(await saveFailure(f.store, f.handle)).toBeUndefined();
    // Another failure is not a full disk: nothing grows, the machine stops all the same.
    const g = await fixture('hetzner');
    await leased(g);
    const growG = vi.fn();
    (g.worlds.get('hetzner') as any).resize = growG;
    g.checkpoint.mockRejectedValue(new Error('could not persist branch for repo: remote refused'));
    await g.store.saveView(g.task.id, { ...g.view, status: 'cancelled', stage: 'cancelled' });
    await g.core.suspendWorldForRecovery(g.handle);
    expect(growG).not.toHaveBeenCalled();
    expect(await g.store.worldState(g.handle.id)).toBe('parked');
  });

  it('rechecks cancellation after slow checkpointing', async () => {
    const f = await fixture(), entered = deferred(), finish = deferred();
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    f.checkpoint.mockImplementation(async () => { entered.resolve(); await finish.promise; return { id: 'checkpoint', generation: 1 }; });
    const suspend = f.core.suspendWorldForRecovery(f.handle);
    await entered.promise;
    await f.store.saveView(f.task.id, { ...f.view, status: 'active' });
    finish.resolve(); await suspend;
    expect(f.park).not.toHaveBeenCalled();
  });
});

describe('separate waiting-world maintenance', () => {
  it('persists status without checkpoint work, then runs checkpoint and park independently', async () => {
    const f = (await fixture());
    const fence = await f.publish();
    expect((await f.store.taskMetadata(f.task.id))?.lastView?.status).toBe('waiting');
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect(f.park).not.toHaveBeenCalled();
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    expect(f.checkpoint).toHaveBeenCalledOnce();
    expect(f.park).toHaveBeenCalledOnce();
    expect((await f.store.worldState(f.task.id))).toBe('parked');
  });

  // tavya#1599 (2026-12-19, after PR1 of #1371 made hasActiveAccess see other
  // accessors of the same container): an access overlapping the park's check
  // cancelled the park for good, with no event and no retry, and nothing else
  // parks a waiting task's ready world (2 of 128 E2B waits; tavya#1621's
  // sandbox stayed up through a 7-day timer).
  it('parks once an access that overlapped the wait has ended, instead of giving up silently', async () => {
    const f = (await fixture('e2b'));
    const fence = await f.publish();
    const release = await f.worlds.holdAccess(f.handle.id);
    const parking = f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(f.park).not.toHaveBeenCalled(); // never under the access
    release();
    await parking;
    expect(f.park).toHaveBeenCalledOnce();
    expect((await f.store.worldState(f.task.id))).toBe('parked');
    const parked = (await f.store.eventsSince(f.task.id, 0)).filter(event => event.type === 'world.parked');
    expect(parked.map(event => event.payload)).toEqual([expect.objectContaining({ waitedForAccessMs: expect.any(Number), heldBy: ['unnamed'] })]);
  });

  it('does not hold the world\'s operation lock while it waits, so the accessor it waits for can finish', async () => {
    const f = (await fixture('e2b'));
    const fence = await f.publish();
    // An accessor pins the world first, then needs its operation lock (as openWorld and WorldAccessService do).
    const release = await f.worlds.holdAccess(f.handle.id);
    const parking = f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    await new Promise(resolve => setTimeout(resolve, 300));
    await Promise.race([f.worlds.withOperation(f.handle.id, async () => undefined),
      new Promise((_, reject) => setTimeout(() => reject(new Error('the park held the operation lock while waiting')), 2_000))]);
    release();
    await parking;
    expect(f.park).toHaveBeenCalledOnce();
  });

  it('says so when the world stays in use for the whole wait, and leaves it running', async () => {
    const f = (await fixture('e2b'));
    const fence = await f.publish();
    const wait = { ...PARK_IN_USE_WAIT };
    Object.assign(PARK_IN_USE_WAIT, { ms: 500, roundMs: 50 });
    const release = await f.worlds.holdAccess(f.handle.id, 'GET /api/tasks/:id/agent-diagnostics');
    try { await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!); }
    finally { release(); Object.assign(PARK_IN_USE_WAIT, wait); }
    expect(f.park).not.toHaveBeenCalled();
    const deferred = (await f.store.eventsSince(f.task.id, 0)).filter(event => event.type === 'world.park-deferred');
    // What held it is named, so the next miss can be traced.
    expect(deferred.map(event => event.payload)).toEqual([expect.objectContaining({ reason: 'in-use',
      heldBy: ['GET /api/tasks/:id/agent-diagnostics'], waitedMs: expect.any(Number) })]);
  });

  // The task's workflow awaits this park before its timers run on
  // (publishTaskView): a park that waited 20 minutes for an access held up a
  // timed pause, a sub-task's news and every other publication of the task
  // (aa63a4bb2, CEO review). A world still held is the sweep's.
  it('never waits for an access past the end of the wait it parks for, so a timed pause resumes on time', async () => {
    const f = (await fixture('e2b'));
    const pause = { ...f.view, waitingFor: { kind: 'timer' as const, detail: 'Waiting 1 min', until: Date.now() + 700 } };
    const fence = await f.publish(pause);
    const release = await f.worlds.holdAccess(f.handle.id, 'GET /api/tasks/:id/terminal');
    const started = Date.now();
    try { await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(pause), fence!); }
    finally { release(); }
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(f.park).not.toHaveBeenCalled();
    const deferred = (await f.store.eventsSince(f.task.id, 0)).filter(event => event.type === 'world.park-deferred');
    expect(deferred.map(event => event.payload)).toEqual([expect.objectContaining({ reason: 'in-use', heldBy: ['GET /api/tasks/:id/terminal'] })]);
  });

  it('waits for an access at most a minute, whatever the wait', () => {
    expect(PARK_IN_USE_WAIT.ms).toBeLessThanOrEqual(60_000);
  });

  it('keeps the world running while its agent waits on a job, even while asking for input, but parks a timed pause', async () => {
    const f = (await fixture());
    const onJob = { ...f.view, waitingFor: { kind: 'job' as const, detail: 'Waiting for job-0000000a', until: Date.now() + 60_000 } };
    const jobFence = await f.publish(onJob);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(onJob), jobFence!);
    expect(f.park).not.toHaveBeenCalled();

    // An agent asking for input while its job runs is a human wait, but the job still needs the world.
    const asking = { ...f.view, waitingFor: { kind: 'human' as const, detail: 'Which region?', audience: ['@creator'],
      jobs: ['job-0000000a'], until: Date.now() + 60_000 } };
    const askFence = await f.publish(asking);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(asking), askFence!);
    expect(f.park).not.toHaveBeenCalled();

    const paused = { ...f.view, waitingFor: { kind: 'timer' as const, detail: 'Waiting 30 min', until: Date.now() + 60_000 } };
    const pauseFence = await f.publish(paused);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(paused), pauseFence!);
    expect(f.park).toHaveBeenCalledOnce();
  });

  // rw-data#3 (2026-11-19): a pause on jobs ended while every login was held
  // for higher-priority work; parking on that wait stopped the VM and killed
  // the jobs on each resume.
  it('keeps a VM running while its turn waits for a login and its jobs run; parks it once they have ended', async () => {
    const f = await fixture('hetzner');
    await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'hetzner',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    const lease = await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id });
    await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id });
    let jobState = 'running';
    const exec = vi.fn(async (_command: string, args: string[]) => {
      if (args[2] === 'karmax-job-status') {
        const boundary = args[3];
        return { code: 0, stdout: `${boundary} job-0000000a ${jobState === 'running' ? 'running 1795000000' : 'exited 0 1795000000 1795000100'}\nCollect\nrun\n${boundary} end\n`, stderr: '' };
      }
      return { code: 0, stdout: 'job-0000000a\n', stderr: '' };
    });
    f.open.mockImplementation(async () => ({ handle: f.handle, exec }) as any);
    const login = { ...f.view, waitingFor: { kind: 'account' as const, provider: 'claude', detail: 'Held for higher-priority work' } };
    let fence = await f.publish(login);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(login), fence!);
    expect(f.park).not.toHaveBeenCalled();
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect((await f.store.eventsOfType(f.task.id, 'world.park-deferred')).map(e => e.payload))
      .toEqual([{ reason: 'jobs-running', jobs: ['job-0000000a'] }]);

    jobState = 'exited';
    fence = await f.publish(login);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(login), fence!);
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
  });

  // A world held by an access is waited for, not rejected (tavya#1599): see
  // 'says so when the world stays in use for the whole wait' above.
  it.each(['publication', 'status', 'generation', 'run'])('rejects an obsolete world: %s', async change => {
    const f = (await fixture());
    const fence = await f.publish();
    if (change === 'publication') await f.publish();
    if (change === 'status') (await f.store.saveView(f.task.id, { ...f.view, status: 'active' }));
    if (change === 'generation') (await f.store.registerWorld({ ...f.handle, generation: 2 }, f.project.id));
    if (change === 'run') {
      (await f.store.patchTaskParams(f.task.id, { _workflowRunId: 'new-run' }));
      vi.spyOn(Context, 'current').mockReturnValue({ heartbeat() {}, cancellationSignal: new AbortController().signal,
        info: { workflowExecution: { runId: 'old-run' } } } as any);
    }
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect(f.park).not.toHaveBeenCalled();
  });

  // Canary of task #610: after a move (or a resize, or a recovery) the task's world is a
  // newer generation, here on another provider, that its workflow never hears of. It
  // never parked again, so a Hetzner server ran on and the sweep never hibernated it.
  async function moved() {
    const f = (await fixture('e2b'));
    let parked = false;
    const park = vi.fn(async (handle: any) => { parked = true; return handle; });
    f.worlds.register({ kind: 'hetzner', capabilities: { remote: true }, parkable: true, open: async (handle: any) => ({ handle }),
      park, status: async () => parked ? 'parked' : 'ready' } as any);
    const restored = (await f.store.registerWorld({ ...f.handle, kind: 'hetzner', provider: 'hetzner', generation: 2 }, f.project.id)) as any;
    // A task started straight from creation (an agent's create_task, a trigger) has no
    // run pin; the platform then addresses its workflow id's only live run.
    const sameRun = async (runId: string, pinned = true) => {
      if (pinned) (await f.store.patchTaskParams(f.task.id, { _workflowRunId: 'run' }));
      vi.spyOn(Context, 'current').mockReturnValue({ heartbeat() {}, cancellationSignal: new AbortController().signal,
        info: { workflowExecution: { runId } } } as any);
    };
    return { ...f, hetznerPark: park, restored, sameRun };
  }

  it.each([['pinned', true], ['unpinned', false]])('parks the world its own run restored, though the workflow still holds the one it created (%s)', async (_kind, pinned) => {
    const f = await moved();
    await f.sameRun('run', pinned);
    const paused = { ...f.view, waitingFor: { kind: 'timer' as const, detail: 'Waiting 30 min', until: Date.now() + 60_000 } };
    const fence = await f.publish(paused);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(paused), fence!);
    expect(f.park).not.toHaveBeenCalled();
    expect(f.hetznerPark).toHaveBeenCalledOnce();
    expect(f.hetznerPark.mock.calls[0]![0]).toMatchObject({ kind: 'hetzner', generation: 2 });
    expect(await f.store.worldStateSnapshot(f.restored.id)).toMatchObject({ generation: 2, state: 'parked' });
    expect((await f.store.eventsOfType(f.task.id, 'world.parked')).at(-1)?.payload).toMatchObject({ provider: 'hetzner' });
  });

  it('leaves a newer world alone when another run asks', async () => {
    const f = await moved();
    await f.sameRun('older-run');
    const paused = { ...f.view, waitingFor: { kind: 'timer' as const, detail: 'Waiting 30 min', until: Date.now() + 60_000 } };
    const fence = await f.publish(paused);
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(paused), fence!);
    expect(f.hetznerPark).not.toHaveBeenCalled();
    expect(f.park).not.toHaveBeenCalled();
  });

  it.each([['pinned', true], ['unpinned', false]])('suspends the world its own run restored when the task is cancelled (%s)', async (_kind, pinned) => {
    const f = await moved();
    await f.sameRun('run', pinned);
    await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'hetzner',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    const lease = await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id });
    await f.store.updateWorldMeta(f.restored, { worldLeaseId: lease.id });
    const exec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    f.worlds.register({ ...f.worlds.get('hetzner'), open: async (handle: any) => ({ handle, exec }) } as any);
    await f.store.saveView(f.task.id, { ...f.view, status: 'cancelled', stage: 'cancelled' });
    await f.core.suspendWorldForRecovery(f.handle);
    expect(await f.store.eventsOfType(f.task.id, 'world.suspend_failed')).toEqual([]);
    expect(f.hetznerPark).toHaveBeenCalledOnce();
    expect(await f.store.worldStateSnapshot(f.restored.id)).toMatchObject({ generation: 2, state: 'parked' });
  });

  // pramana#137 (2026-11-09): a branch's pull request reached Review while the
  // task's agent was still working. The pull request's wait parked the world
  // they share, which on a VM stops the machine and every process in it: the
  // agent died mid-turn and the task answered nothing for hours.
  async function withPullRequest() {
    const f = await fixture('hetzner');
    const pr = await f.store.createTask({ projectId: f.project.id, title: 'Pull request', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: '', _shippedFrom: { taskId: f.task.id, checkout: 'docs' } }, parentTaskId: f.task.id });
    const prView = { ...f.view, taskId: pr.id, title: pr.title, stage: 'review',
      world: { ...f.handle, meta: { ...f.handle.meta, pullRequest: pr.id } } } as TaskView;
    const parkFor = async () => {
      const fence = await f.core.publishView(pr.id, prView, undefined, { separateLifecycle: true });
      await f.core.parkWaitingWorld(pr.id, lifecyclePublication(prView), fence!);
    };
    return { ...f, pr, parkFor };
  }

  it("leaves the task's world running when a pull request waits for review while the task's agent works", async () => {
    const f = await withPullRequest();
    await f.store.saveView(f.task.id, { ...f.view, status: 'active', waitingFor: undefined,
      agentTurn: { turnId: 'turn', role: 'do', provider: 'claude', state: 'running' } } as TaskView);
    await f.parkFor();
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect(f.park).not.toHaveBeenCalled();
    expect(await f.store.worldState(f.task.id)).toBe('ready');

    // About to start a turn, or its agent's job still running: the world is in use.
    for (const waitingFor of [{ kind: 'agentSlot' as const, detail: 'Starting agent' }, { kind: 'job' as const, detail: 'Waiting for job-0000000a' }]) {
      await f.store.saveView(f.task.id, { ...f.view, waitingFor } as TaskView);
      await f.parkFor();
    }
    expect(f.park).not.toHaveBeenCalled();
  });

  it("parks the task's world for a pull request's wait once the task itself waits, and says so on the task", async () => {
    const f = await withPullRequest();
    await f.store.saveView(f.task.id, { ...f.view, waitingFor: { kind: 'timer', detail: 'Waiting 240 min', until: Date.now() + 60_000 } } as TaskView);
    await f.parkFor();
    expect(f.park).toHaveBeenCalledOnce();
    expect(await f.store.worldState(f.task.id)).toBe('parked');
    expect((await f.store.eventsOfType(f.task.id, 'world.parked')).at(-1)?.payload).toMatchObject({ provider: 'hetzner', pullRequest: f.pr.id });
    expect(await f.store.eventsOfType(f.pr.id, 'world.parked')).toEqual([]);
  });

  it('rechecks a publication changed while checkpointing', async () => {
    const f = (await fixture()), started = deferred(), finish = deferred();
    f.checkpoint.mockImplementation(async () => { started.resolve(); await finish.promise; return { id: 'checkpoint', generation: 1 }; });
    const fence = await f.publish();
    const maintenance = f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    await started.promise;
    await f.publish({ ...f.view, status: 'active', updatedAt: 2 });
    finish.resolve(); await maintenance;
    expect(f.park).not.toHaveBeenCalled();
  });

  it('opens after a park already in flight has finished, including resource preparation', async () => {
    const f = (await fixture()), started = deferred(), finish = deferred();
    f.park.mockImplementation(async () => { started.resolve(); await finish.promise; f.setParked(); return f.handle; });
    const fence = await f.publish();
    const maintenance = f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    await started.promise;
    const prepare = vi.fn(async world => world);
    const access = new WorldAccessService(f.store, f.worlds, undefined, { prepare } as any);
    const opening = access.open(f.task.id, f.handle);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.open).not.toHaveBeenCalled();
    finish.resolve(); await maintenance;
    const opened = await opening;
    expect(f.open).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    await opened.release(false);
    expect(f.worlds.activeAccessCount(f.handle.id)).toBe(0);
  });

  it('lets an existing accessor release capacity while another waits for admission', async () => {
    const f = (await fixture()), waiting = deferred(), capacity = deferred();
    f.worlds.register({ ...f.worlds.get('memory'), capabilities: { remote: true } } as any);
    let count = 0;
    const runners = { acquire: vi.fn(async () => {
      if (++count === 2) { waiting.resolve(); await capacity.promise; }
      return { leaseId: `lease-${count}`, runnerPoolId: 'test' };
    }), release: vi.fn(() => { capacity.resolve(); }) };
    const access = new WorldAccessService(f.store, f.worlds, runners as any);
    const first = await access.open(f.task.id, f.handle, { dedicated: true });
    const pending = access.open(f.task.id, f.handle, { dedicated: true });
    await waiting.promise;
    await first.release();
    const second = await pending;
    expect(f.park).not.toHaveBeenCalled();
    await second.release(false);
    expect(f.worlds.activeAccessCount(f.handle.id)).toBe(0);
  });

  it('heartbeats while queued and honors cancellation before touching the provider', async () => {
    const f = (await fixture()), entered = deferred(), finish = deferred();
    const holding = f.worlds.withOperation(f.handle.id, async () => { entered.resolve(); await finish.promise; });
    await entered.promise;
    const cancellation = new AbortController();
    const heartbeat = vi.fn();
    vi.spyOn(Context, 'current').mockReturnValue({ heartbeat, cancellationSignal: cancellation.signal,
      info: { workflowExecution: { runId: 'run' } } } as any);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const fence = await f.publish();
      const maintenance = f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
      const rejected = expect(maintenance).rejects.toThrow('cancelled');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(heartbeat).toHaveBeenCalledTimes(4);
      cancellation.abort(new Error('cancelled'));
      finish.resolve(); await holding; await rejected;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(heartbeat).toHaveBeenCalledTimes(4);
      expect(f.park).not.toHaveBeenCalled();
    } finally { finish.resolve(); vi.useRealTimers(); }
  });

  it('finishes lease cleanup after a crash that left the provider parked', async () => {
    const f = (await fixture());
    (await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'memory',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const lease = (await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id }));
    (await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id }));
    const fence = await f.publish();
    f.runners.release.mockImplementationOnce(() => { throw new Error('worker interrupted'); });
    await expect(f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!)).rejects.toThrow('worker interrupted');
    expect((await f.store.worldLease(lease.id)).state).toBe('active');
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    expect((await f.store.worldLease(lease.id)).state).toBe('released');
    expect((await f.store.currentWorld(f.handle.id))?.meta?.worldLeaseId).toBeNull();
    expect(f.park).toHaveBeenCalledOnce();
    expect(f.checkpoint).toHaveBeenCalledOnce();
  });

  it('reacquires transient admission when a park releases the lease it intended to borrow', async () => {
    const f = (await fixture()), started = deferred(), finish = deferred();
    f.worlds.register({ ...f.worlds.get('memory'), capabilities: { remote: true } } as any);
    (await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'memory',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const acquire = async () => (await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id }));
    const lease = (await acquire());
    (await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id }));
    f.runners.acquire.mockImplementation(async () => ({ leaseId: (await acquire()).id, runnerPoolId: 'test' }));
    const fence = await f.publish();
    f.park.mockImplementation(async () => { started.resolve(); await finish.promise; f.setParked(); return f.handle; });
    const maintenance = f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    await started.promise;
    // The checkpoint has already opened the provider; count only new access.
    f.open.mockClear();
    const service = new WorldAccessService(f.store, f.worlds, f.runners as any);
    const opening = service.open(f.task.id, f.handle);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.open).not.toHaveBeenCalled();
    finish.resolve(); await maintenance;
    const access = await opening;
    expect(access.runnerLeaseId).toBeDefined();
    expect(access.runnerLeaseId).not.toBe(lease.id);
    expect((await f.store.worldLease(access.runnerLeaseId!)).state).toBe('active');
    expect(f.runners.acquire).toHaveBeenCalledOnce();
    await access.release(false);
    expect((await f.store.activeWorldLeaseCount(f.handle.id))).toBe(0);
  });

  it('reacquires a workflow lease released by a park already in flight before opening', async () => {
    const f = (await fixture('e2b')), started = deferred(), finish = deferred();
    (await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'e2b',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const acquire = async () => (await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id }));
    const lease = (await acquire());
    (await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id }));
    f.runners.acquire.mockImplementation(async () => ({ leaseId: (await acquire()).id, runnerPoolId: 'test' }));
    const ctx = { heartbeat() {}, cancellationSignal: new AbortController().signal,
      info: { attempt: 1, workflowExecution: { runId: 'run', workflowId: f.task.id }, activityId: 'turn',
        currentAttemptScheduledTimestampMs: Date.now() } };
    vi.spyOn(Context, 'current').mockReturnValue(ctx as any);
    // No checkpoint in this fixture: exercise the park/open transition itself.
    const core = makeCoreActivities({ store: f.store, worlds: f.worlds, runners: f.runners as any,
      adapters: new Map(), profiles: new ProfileResolver(f.store, 'mock') });
    const fence = await core.publishView(f.task.id, f.view, undefined, { separateLifecycle: true });
    f.park.mockImplementation(async () => { started.resolve(); await finish.promise; f.setParked(); return f.handle; });
    const maintenance = core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    await started.promise;
    f.open.mockImplementation(async () => {
      const id = (await f.store.currentWorld(f.handle.id))?.meta?.worldLeaseId as string;
      expect(id).not.toBe(lease.id);
      expect((await f.store.worldLease(id))?.state).toBe('active');
      throw new Error('verified metered open');
    });
    const turn = core.runAgentTurn({ taskId: f.task.id, role: 'do', agentTurnId: `${f.task.id}#1`, messages: [],
      worldHandle: f.handle, task: { taskId: f.task.id, projectId: f.project.id, title: f.task.title, prompt: 'work',
        project: {}, workflow: 'just-do', agents: { do: { provider: 'mock' } } } } as any);
    const rejected = expect(turn).rejects.toThrow('verified metered open');
    await new Promise(resolve => setImmediate(resolve));
    expect(f.open).not.toHaveBeenCalled();
    finish.resolve(); await maintenance; await rejected;
    expect(f.runners.acquire).toHaveBeenCalledOnce();
    expect(f.open).toHaveBeenCalledOnce();
  });

  it('returns a world that failed to wake to parked, with its lease released (pramana#59/#60)', async () => {
    const f = await fixture('hetzner');
    await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'hetzner',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    await f.store.setWorldState(f.handle, 'parked');
    let taken: string | undefined;
    f.runners.acquire.mockImplementation(async () => {
      taken = (await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
        projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id })).id;
      return { leaseId: taken, runnerPoolId: 'test' };
    });
    f.open.mockImplementation(async () => { throw new Error('Hetzner\'s start_server 1 failed: Unknown Error (unknown_error)'); });
    vi.spyOn(Context, 'current').mockReturnValue({ heartbeat() {}, cancellationSignal: new AbortController().signal,
      info: { attempt: 1, workflowExecution: { runId: 'run', workflowId: f.task.id }, activityId: 'turn',
        currentAttemptScheduledTimestampMs: Date.now() } } as any);
    const failed = await f.core.runAgentTurn({ taskId: f.task.id, role: 'do', agentTurnId: `${f.task.id}#1`, messages: [],
      worldHandle: f.handle, task: { taskId: f.task.id, projectId: f.project.id, title: f.task.title, prompt: 'work',
        project: {}, workflow: 'just-do', agents: { do: { provider: 'mock' } } } } as any).then(() => undefined, (error) => error);
    expect(failed).toMatchObject({ type: 'world-infra', nonRetryable: false });
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    expect((await f.store.worldLease(taken!))?.state).not.toBe('active');
    expect((await f.store.currentWorld(f.handle.id))?.meta?.worldLeaseId ?? null).toBeNull();
  });

  // pramana#56: Return to Review woke a parked Hetzner world for checkProposal,
  // Hetzner refused (the project's CPU limit was full), and the failure reached
  // the workflow as a plain "ProviderCapacityFull" error, which failed the task.
  it('reports a world that cannot wake for any activity as infrastructure to wait out', async () => {
    const f = await fixture('hetzner');
    await f.store.setWorldState(f.handle, 'parked');
    f.runners.acquire.mockImplementation(async () => ({ leaseId: (await f.store.requestWorldLease({ runnerPoolId: 'test-cap',
      organizationId: f.project.organizationId!, projectId: f.project.id, taskId: f.task.id, worldId: f.handle.id })).id,
    runnerPoolId: 'test-cap' }));
    await f.store.createRunnerPool({ id: 'test-cap', organizationId: f.project.organizationId!, name: 'Test', provider: 'hetzner',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    f.open.mockImplementation(async () => { throw new ProviderCapacityFull("Hetzner refused a 16-CPU server: this Hetzner project's limit on shared CPUs is full"); });
    vi.spyOn(Context, 'current').mockReturnValue({ heartbeat() {}, cancellationSignal: new AbortController().signal } as any);
    const failed = await f.core.checkProposal(f.handle).then(() => undefined, (error) => error);
    expect(failed).toBeInstanceOf(ApplicationFailure);
    expect(failed).toMatchObject({ type: 'world-capacity', nonRetryable: true });
    expect(failed.message).toContain('shared CPUs is full');
    expect(await f.store.worldState(f.handle.id)).toBe('parked');
    // It waits its turn for the account, and how long it has waited is kept,
    // so the lifecycle sweep moves it once that lasts (relocateStuckWakes).
    expect((await waiters(f.store)).find((waiter) => waiter.taskId === f.task.id)?.accounts)
      .toHaveProperty([accountKey(f.project.organizationId!, 'hetzner')]);
    expect(JSON.parse((await f.store.kvGet(wakeFullKey(f.handle.id)))!)).toMatchObject({ generation: f.handle.generation ?? 1 });
  });

  it('propagates maintenance failure without repeating the authoritative publication', async () => {
    const f = (await fixture());
    const fence = await f.publish();
    f.park.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!)).rejects.toThrow('provider unavailable');
    await f.core.parkWaitingWorld(f.task.id, lifecyclePublication(f.view), fence!);
    expect((await f.store.eventsSince(f.task.id, 0)).filter(e => e.type === 'view.updated')).toHaveLength(1);
    expect((await f.store.worldState(f.task.id))).toBe('parked');
  });
});

// pramana#79 (2026-10-17): publishing woke a parked Hetzner world, Hetzner's IP
// limit was full, and the publication escalated at once with Hetzner's raw JSON.
describe('resource work on a world the provider cannot start', () => {
  it('is infrastructure to wait out, in its own words', async () => {
    const store = await Store.create(':memory:');
    const full = () => Object.assign(new ProviderCapacityFull("Hetzner refused a new server: this Hetzner project's limit on public IP addresses is full"),
      { cause: new Error('Hetzner POST /servers failed (403): {"error":{"code":"resource_limit_exceeded"}}') });
    const resources = { settleReview: async () => { throw full(); }, takeDeliveries: async () => { throw full(); },
      integratePublished: async () => { throw full(); }, stageCandidates: async () => { throw full(); },
      openingWith: (_open: unknown, work: () => Promise<unknown>) => work() };
    const core = makeCoreActivities({ store, worlds: new WorldRegistry(), adapters: new Map(),
      profiles: new ProfileResolver(store, 'mock'), resources: resources as any });
    for (const run of [() => core.settleResourceReview('task'), () => core.refreshResourceForks('task'),
      () => core.integratePublishedResources('task'), () => core.stageResourceCandidates('task')]) {
      const failed = await run().then(() => undefined, (error: unknown) => error);
      expect(failed).toBeInstanceOf(ApplicationFailure);
      expect(failed).toMatchObject({ type: 'world-capacity', nonRetryable: true });
      expect((failed as Error).message).toContain('limit on public IP addresses is full');
    }
    await store.close();
  });
});

// pramana#155 (2026-11-01): publishing waited for a world another process held
// (waking or parking it, scanning a huge resource), timed out, and stopped the
// task for a person ("file lock admission timed out").
describe('resource work on a world another operation keeps busy', () => {
  it('is infrastructure to wait out, in its own words', async () => {
    const store = await Store.create(':memory:');
    const busy = () => new WorldBusy(20 * 60_000);
    const resources = { settleReview: async () => { throw busy(); }, takeDeliveries: async () => { throw busy(); },
      integratePublished: async () => { throw busy(); }, stageCandidates: async () => { throw busy(); },
      openingWith: (_open: unknown, work: () => Promise<unknown>) => work() };
    const core = makeCoreActivities({ store, worlds: new WorldRegistry(), adapters: new Map(),
      profiles: new ProfileResolver(store, 'mock'), resources: resources as any });
    for (const run of [() => core.settleResourceReview('task'), () => core.refreshResourceForks('task'),
      () => core.integratePublishedResources('task'), () => core.stageResourceCandidates('task')]) {
      const failed = await run().then(() => undefined, (error: unknown) => error);
      expect(failed).toBeInstanceOf(ApplicationFailure);
      expect(failed).toMatchObject({ type: 'world-infra', nonRetryable: false });
      expect((failed as Error).message).toBe("This task's computer was busy with another operation (starting, saving or parking it) for 20 minutes");
    }
    await store.close();
  });
});
