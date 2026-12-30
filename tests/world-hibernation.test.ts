import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorldLifecycleManager } from '../src/world/runners.js';
import { clearBranchUnpublished, markBranchUnpublished, markCheckpointStale } from '../src/world/checkpoint-staleness.js';
import type { WorldHandle } from '../src/world/types.js';

const stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const store of stores.splice(0)) await store.close(); });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
async function fixture() {
  const store = await Store.create(':memory:'); stores.push(store);
  const project = await store.createProject('Hibernate safely', { hibernateAfterMs: 0 });
  const task = await store.createTask({ projectId: project.id, title: 'Parked task', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  const handle = await store.registerWorld({ kind: 'memory', id: task.id, root: '/fixture',
    branch: 'main', base: 'main' }, project.id) as WorldHandle;
  await store.setWorldState(handle, 'parked');
  const checkpoint = { id: 'checkpoint-1', worldId: handle.id, generation: 1, projectId: project.id,
    runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() };
  await store.saveWorldCheckpoint(checkpoint);
  const worlds = new WorldRegistry();
  const destroy = vi.fn(async () => {});
  const open = vi.fn(async () => ({ handle, destroy }));
  const probe = vi.fn(async (): Promise<string | undefined> => undefined);
  worlds.register({ kind: 'memory', open, probe } as any);
  const checkpointWorld = vi.fn(async (_handle: WorldHandle) => checkpoint);
  const lifecycle = new WorldLifecycleManager(store, worlds, { checkpoint: checkpointWorld } as any);
  return { store, project, handle, worlds, destroy, open, probe, checkpointWorld, lifecycle };
}

it('leaves an accessed parked world intact', async () => {
  const f = await fixture();
  const release = await f.worlds.holdAccess(f.handle.id);
  try { expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(0); }
  finally { release(); }
  expect(f.destroy).not.toHaveBeenCalled();
  expect(await f.store.worldState(f.handle.id)).toBe('parked');
});

it('rechecks access acquired while fetching the checkpoint', async () => {
  const f = await fixture(), entered = deferred(), finish = deferred();
  const lookup = f.store.latestWorldCheckpoint.bind(f.store);
  vi.spyOn(f.store, 'latestWorldCheckpoint').mockImplementation(async id => {
    entered.resolve(); await finish.promise; return lookup(id);
  });
  const sweep = f.lifecycle.sweep(Date.now() + 1);
  await entered.promise;
  const release = await f.worlds.holdAccess(f.handle.id);
  try { finish.resolve(); expect(await sweep).toBe(0); }
  finally { release(); }
  expect(f.destroy).not.toHaveBeenCalled();
});

it('does not destroy a generation restored while opening a parked candidate', async () => {
  const f = await fixture();
  f.open.mockImplementation(async () => {
    const handle = await f.store.registerWorld({ ...f.handle, generation: 2 }, f.project.id) as WorldHandle;
    return { handle, destroy: f.destroy };
  });
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(0);
  expect(f.destroy).not.toHaveBeenCalled();
  expect(await f.store.worldState(f.handle.id)).toBe('ready');
});

it('rejects a selection whose world was touched before transition ownership', async () => {
  const f = await fixture();
  const list = f.store.listWorldInstances.bind(f.store);
  vi.spyOn(f.store, 'listWorldInstances').mockImplementation(async (state, before) => {
    const candidates = await list(state, before);
    if (state === 'parked') {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100);
      try { await f.store.setWorldState(f.handle, 'parked'); }
      finally { clock.mockRestore(); }
    }
    return candidates;
  });
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(0);
  expect(f.destroy).not.toHaveBeenCalled();
});

it.each(['missing', 'ready', undefined])('only treats confirmed provider loss as eviction: %s', async state => {
  const f = await fixture();
  f.open.mockRejectedValue(new Error('provider temporarily unavailable'));
  f.probe.mockResolvedValue(state);
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(state === 'missing' ? 1 : 0);
  expect(await f.store.worldState(f.handle.id)).toBe(state === 'missing' ? 'hibernated' : 'parked');
  expect((await f.store.eventsOfType(f.handle.id, state === 'missing' ? 'world.hibernated' : 'world.hibernate_failed')))
    .toHaveLength(1);
});

it('requires a checkpoint for the generation being destroyed', async () => {
  const f = await fixture();
  const newer = await f.store.registerWorld({ ...f.handle, generation: 2 }, f.project.id) as WorldHandle;
  await f.store.setWorldState(newer, 'parked');
  f.open.mockResolvedValue({ handle: newer, destroy: f.destroy });
  f.checkpointWorld.mockResolvedValue({ id: 'checkpoint-2', worldId: newer.id, generation: 2,
    projectId: f.project.id, runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() });
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(1);
  expect(f.checkpointWorld).toHaveBeenCalledWith(expect.objectContaining({ generation: 2 }));
  expect(f.destroy).toHaveBeenCalledOnce();
});

it.each(['replacement', 'released', 'touched'])('ignores a missing probe after the selected world is %s', async change => {
  const f = await fixture();
  await f.store.setWorldState(f.handle, 'ready');
  f.probe.mockImplementation(async () => {
    if (change === 'replacement') await f.store.registerWorld({ ...f.handle, generation: 2 }, f.project.id);
    else if (change === 'released') await f.store.setWorldState(f.handle, 'released');
    else {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100);
      try { await f.store.setWorldState(f.handle, 'ready'); } finally { clock.mockRestore(); }
    }
    return 'missing';
  });
  await f.lifecycle.sweep(Date.now() + 20 * 60_000);
  expect(f.probe).toHaveBeenCalledOnce();
  expect(await f.store.worldState(f.handle.id)).toBe(change === 'released' ? 'released' : 'ready');
  expect(await f.store.eventsOfType(f.handle.id, 'world.providerLost')).toHaveLength(0);
});

it('records a missing probe for an unchanged ready world', async () => {
  const f = await fixture();
  await f.store.setWorldState(f.handle, 'ready');
  f.probe.mockResolvedValue('missing');
  await f.lifecycle.sweep(Date.now() + 20 * 60_000);
  expect(await f.store.worldState(f.handle.id)).toBe('degraded');
  expect(await f.store.eventsOfType(f.handle.id, 'world.providerLost')).toHaveLength(1);
});

it('does not reap an undecidable provider reference (WD-1)', async () => {
  const f = await fixture();
  await f.store.setWorldState(f.handle, 'ready');
  const destroy = vi.fn(async () => {});
  f.worlds.register({ kind: 'memory', open: f.open, listSandboxes: async () => [{
    sandboxId: 'unreadable', taskId: f.handle.id, matches: () => undefined, destroy,
  }] } as any);
  await f.lifecycle.sweep();
  expect(destroy).not.toHaveBeenCalled();
});

it('continues after one checkpoint fails (WD-2)', async () => {
  const f = await fixture();
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Second parked task',
    workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  const second = await f.store.registerWorld({ ...f.handle, id: task.id }, f.project.id);
  await f.store.setWorldState(second, 'parked');
  vi.spyOn(f.store, 'latestWorldCheckpoint').mockResolvedValue(undefined);
  f.checkpointWorld.mockImplementation(async handle => {
    if (handle.id === f.handle.id) throw new Error('checkpoint unavailable');
    return { id: 'second-checkpoint', worldId: task.id, generation: 1, projectId: f.project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() };
  });
  expect(await f.lifecycle.sweep(Date.now() + 100)).toBe(1);
  expect(await f.store.worldState(f.handle.id)).toBe('parked');
  expect(await f.store.worldState(second.id)).toBe('hibernated');
});

it('never invokes recovery to destroy an old sandbox (WD-7)', async () => {
  const f = await fixture();
  f.open.mockRejectedValue(new Error('sandbox vanished'));
  const recover = vi.fn(async () => undefined);
  f.worlds.setRecoveryHandler(recover);
  await f.lifecycle.sweep(Date.now() + 1);
  expect(recover).not.toHaveBeenCalled();
});

it('retries explicitly pending teardown for terminal tasks (WD-14)', async () => {
  const f = await fixture();
  await f.store.saveView(f.handle.id, { taskId: f.handle.id, title: 'Done', workflow: 'software-dev',
    stage: 'done', status: 'done', messages: [], actions: [], state: {}, updatedAt: Date.now() } as any);
  const pending = await f.store.updateWorldMeta(f.handle, { teardownPending: true });
  await f.store.setWorldState(pending, 'degraded');
  await f.lifecycle.sweep();
  expect(f.destroy).toHaveBeenCalledOnce();
  expect(await f.store.worldState(f.handle.id)).toBe('released');
});

it('backs off a parked world whose checkpoint keeps failing (WD-2)', async () => {
  const f = await fixture();
  vi.spyOn(f.store, 'latestWorldCheckpoint').mockResolvedValue(undefined);
  f.checkpointWorld.mockRejectedValue(new Error('checkpoint file limit exceeded'));
  const start = Date.now() + 1;
  const minute = 60_000;
  // Every attempt opens (and so resumes and bills) the provider sandbox. A
  // 60 s sweep must not repeat it every tick: attempts are spaced 5, 10, 20 min.
  for (let at = start; at <= start + 40 * minute; at += minute) await f.lifecycle.sweep(at);
  expect(f.checkpointWorld).toHaveBeenCalledTimes(4);
  const failures = await f.store.eventsOfType(f.handle.id, 'world.hibernate_failed');
  expect(failures).toHaveLength(4);
  expect((failures.at(-1) as any).payload).toMatchObject({ attempts: 4, retryAt: start + 75 * minute });

  // Using the world is new evidence: the next idle period starts afresh.
  await f.store.setWorldState(f.handle, 'parked');
  f.checkpointWorld.mockClear();
  f.checkpointWorld.mockResolvedValue({ id: 'checkpoint-2', worldId: f.handle.id, generation: 1,
    projectId: f.project.id, runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() });
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(1);
  expect(f.checkpointWorld).toHaveBeenCalledOnce();
});

it('backs off provider teardown failures the same way (WD-2)', async () => {
  const f = await fixture();
  f.destroy.mockRejectedValue(new Error('provider timeout'));
  const start = Date.now() + 1;
  await f.lifecycle.sweep(start);
  await f.lifecycle.sweep(start + 60_000);
  expect(f.destroy).toHaveBeenCalledOnce();
  await f.lifecycle.sweep(start + 5 * 60_000);
  expect(f.destroy).toHaveBeenCalledTimes(2);
});

// Audit R-6: a park checkpoint that hit a size cap only logged a warning, and
// hibernation then destroyed the sandbox against the older checkpoint, losing
// whatever changed since. A recorded failure makes hibernation re-checkpoint first.
it('re-checkpoints a world whose last park checkpoint failed before destroying it', async () => {
  const f = await fixture();
  await markCheckpointStale(f.store, f.handle, 'checkpoint total size limit exceeded');
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(1);
  expect(f.checkpointWorld).toHaveBeenCalledTimes(1);
  expect(f.destroy).toHaveBeenCalledTimes(1);
});

it('keeps a world whose newest state cannot be checkpointed', async () => {
  const f = await fixture();
  await markCheckpointStale(f.store, f.handle, 'checkpoint total size limit exceeded');
  f.checkpointWorld.mockRejectedValue(new Error('checkpoint total size limit exceeded'));
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(0);
  expect(f.destroy).not.toHaveBeenCalled();
  expect(await f.store.worldState(f.handle.id)).toBe('parked');
});

// Task #817 (2026-11-04): GitHub refused its park push, and the sweep then
// hibernated it for a resize, deleting the only copy of a commit. Its checkpoint
// named that commit, which no restore could fetch, so it never came back.
it('keeps a world whose commits its remote refused, until a push succeeds', async () => {
  const f = await fixture();
  await markBranchUnpublished(f.store, f.handle, 'could not persist branch for wiki: GitHub refused the push');
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(0);
  expect(f.destroy).not.toHaveBeenCalled();
  expect(await f.store.worldState(f.handle.id)).toBe('parked');
  expect((await f.store.eventsOfType(f.handle.id, 'world.hibernate_failed'))[0]?.payload)
    .toMatchObject({ error: expect.stringMatching(/not on their remote/) });
  // A re-checkpoint cannot stand in for the commits; only a successful push can.
  await f.checkpointWorld(f.handle);
  await clearBranchUnpublished(f.store, f.handle.id);
  expect(await f.lifecycle.sweep(Date.now() + 10 * 60 * 60_000)).toBe(1);
  expect(f.destroy).toHaveBeenCalledTimes(1);
});

it('lets an earlier generation\'s refused push go with it', async () => {
  const f = await fixture();
  await markBranchUnpublished(f.store, { ...f.handle, generation: 7 }, 'an earlier generation');
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(1);
  expect(f.destroy).toHaveBeenCalledTimes(1);
});

it('trusts the latest checkpoint when no failure was recorded for this generation', async () => {
  const f = await fixture();
  await markCheckpointStale(f.store, { ...f.handle, generation: 7 }, 'an earlier generation');
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(1);
  expect(f.checkpointWorld).not.toHaveBeenCalled();
  expect(f.destroy).toHaveBeenCalledTimes(1);
});

// pramana#3 (2026-10-09): a finished task's world (#552) was held by a stuck
// operation in the worker. Every sweep reached that task's sandbox in the
// orphan reaper, waited 30 s for its operation lock, threw "file lock admission
// timed out", and stopped there, silently: no parked world was hibernated or
// resized for anyone, and a 50 GB resize waited for hours.
it('hibernates parked worlds although another world is busy in every earlier step', async () => {
  const f = await fixture();
  const busy = 'task_busy';
  const operate = f.worlds.withOperation.bind(f.worlds);
  vi.spyOn(f.worlds, 'withOperation').mockImplementation(((id: string, work: () => Promise<unknown>) =>
    id === busy ? Promise.reject(new Error('file lock admission timed out')) : operate(id, work)) as any);
  f.worlds.register({ kind: 'memory', open: f.open, probe: f.probe, listSandboxes: async () => [{
    sandboxId: 'held', taskId: busy, matches: () => false, destroy: vi.fn(async () => {}),
  }] } as any);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await f.lifecycle.sweep(Date.now() + 1)).toBe(1);
  expect(await f.store.worldState(f.handle.id)).toBe('hibernated');
  // Said, not swallowed — once while it keeps failing the same way.
  await f.store.setWorldState(f.handle, 'parked');
  await f.lifecycle.sweep(Date.now() + 2);
  expect(warn.mock.calls.filter(([text]) => String(text).includes('file lock admission timed out'))).toHaveLength(1);
});

// Task #552 (2026-10-09): released when it finished, then revived by another
// task's open and left degraded, holding a runner lease. Nothing tore it down
// again: only worlds marked teardownPending were retried.
it('tears down a degraded world whose task has finished, marked or not', async () => {
  const f = await fixture();
  await f.store.saveView(f.handle.id, { taskId: f.handle.id, title: 'Done', workflow: 'software-dev',
    stage: 'done', status: 'done', messages: [], actions: [], state: {}, updatedAt: Date.now() } as any);
  await f.store.setWorldState(f.handle, 'degraded');
  await f.lifecycle.sweep();
  expect(await f.store.worldState(f.handle.id)).toBe('released');
  // A running task's degraded world is left to its own recovery.
  const f2 = await fixture();
  await f2.store.setWorldState(f2.handle, 'degraded');
  await f2.lifecycle.sweep();
  expect(await f2.store.worldState(f2.handle.id)).toBe('degraded');
});

// pramana#60, #61, #75 (2026-10-16): cancelled, their Hetzner worlds failed to
// wake and stayed marked ready with no server, so they were never hibernated
// and kept 310 GB of the project's volume quota.
it.each(['stuck', 'not a VM', 'leased', 'accessed'])('records a ready VM world its provider has parked as parked: %s', async (variant) => {
  const f = await fixture();
  await f.store.setWorldState(f.handle, 'ready');
  (f.worlds.get('memory') as any).parkStopsProcesses = variant !== 'not a VM';
  f.probe.mockResolvedValue('parked');
  if (variant === 'leased') {
    await f.store.createRunnerPool({ id: 'test', organizationId: f.project.organizationId!, name: 'Test', provider: 'memory',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    const lease = await f.store.requestWorldLease({ runnerPoolId: 'test', organizationId: f.project.organizationId!,
      projectId: f.project.id, taskId: f.handle.id, worldId: f.handle.id });
    await f.store.updateWorldMeta(f.handle, { worldLeaseId: lease.id });
  }
  const release = variant === 'accessed' ? await f.worlds.holdAccess(f.handle.id) : undefined;
  try { await f.lifecycle.sweep(Date.now() + 20 * 60_000); }
  finally { release?.(); }
  const healed = variant === 'stuck';
  expect(await f.store.eventsOfType(f.handle.id, 'world.parked')).toHaveLength(healed ? 1 : 0);
  // Parked, it hibernates like any parked world (this project after 0 ms).
  expect(await f.store.worldState(f.handle.id)).toBe(healed ? 'hibernated' : 'ready');
});

// Finished and cancelled tasks kept their servers and disks: a cancelled
// task's parked world for 7 days (hibernateAfterDays), and a world still
// running when its task was marked Done by hand for good, since the sweep only
// freed parked worlds. On Hetzner both count against the project's limits.
async function endedFixture(status: 'done' | 'cancelled' | 'failed' | 'waiting', state: 'parked' | 'ready', manual = false) {
  const store = await Store.create(':memory:'); stores.push(store);
  const project = await store.createProject('Ended', { hibernateAfterMs: 7 * 24 * 60 * 60 * 1000 });
  const task = await store.createTask({ projectId: project.id, title: 'Ended task', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  await store.saveView(task.id, { taskId: task.id, title: 'Ended task', workflow: 'software-dev', stage: status === 'waiting' ? 'do' : status,
    status, messages: [], actions: [], ...(manual ? { state: { manuallyDoneFrom: 'do' } } : {}) } as any);
  const handle = await store.registerWorld({ kind: 'memory', id: task.id, root: '/fixture', branch: 'main', base: 'main' }, project.id) as WorldHandle;
  await store.setWorldState(handle, state);
  const worlds = new WorldRegistry();
  const destroy = vi.fn(async () => {});
  worlds.register({ kind: 'memory', open: vi.fn(async () => ({ handle, destroy })), probe: vi.fn(async () => undefined) } as any);
  const checkpointWorld = vi.fn(async () => ({ id: 'checkpoint-1', worldId: handle.id, generation: 1, projectId: project.id,
    runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() }));
  const lifecycle = new WorldLifecycleManager(store, worlds, { checkpoint: checkpointWorld } as any);
  return { store, task, handle, destroy, checkpointWorld, lifecycle };
}

it.each([['cancelled', 'parked', false], ['failed', 'parked', false], ['done', 'ready', true], ['cancelled', 'ready', false]] as const)(
  'frees the world of a %s task (%s) half an hour after it was last used, keeping a checkpoint', async (status, state, manual) => {
    const f = await endedFixture(status, state, manual);
    expect(await f.lifecycle.sweep(Date.now() + 20 * 60_000)).toBe(0);
    expect(await f.lifecycle.sweep(Date.now() + 31 * 60_000)).toBe(1);
    expect(f.checkpointWorld).toHaveBeenCalledOnce();
    expect(f.destroy).toHaveBeenCalledOnce();
    expect(await f.store.worldState(f.task.id)).toBe('hibernated');
    expect((await f.store.eventsOfType(f.task.id, 'world.hibernated'))[0]?.payload).toMatchObject({ reason: 'task-ended' });
  });

it('deletes the leftover world of a task that finished normally without checkpointing it', async () => {
  const f = await endedFixture('done', 'ready');
  expect(await f.lifecycle.sweep(Date.now() + 31 * 60_000)).toBe(1);
  expect(f.checkpointWorld).not.toHaveBeenCalled();
  expect(f.destroy).toHaveBeenCalledOnce();
  expect(await f.store.worldState(f.task.id)).toBe('released');
});

it('keeps the parked world of a task that is only waiting for its usual idle period', async () => {
  const f = await endedFixture('waiting', 'parked');
  expect(await f.lifecycle.sweep(Date.now() + 2 * 60 * 60_000)).toBe(0);
  expect(await f.store.worldState(f.task.id)).toBe('parked');
});

it('frees a task\'s computer on request, unless the task is working', async () => {
  const waiting = await endedFixture('waiting', 'parked');
  expect(await waiting.lifecycle.release(waiting.task.id)).toEqual({ state: 'hibernated' });
  expect(waiting.destroy).toHaveBeenCalledOnce();
  expect((await waiting.store.eventsOfType(waiting.task.id, 'world.hibernated'))[0]?.payload).toMatchObject({ reason: 'released' });
  await expect(waiting.lifecycle.release(waiting.task.id)).rejects.toThrow(/holds no computer/);

  const done = await endedFixture('done', 'ready');
  expect(await done.lifecycle.release(done.task.id)).toEqual({ state: 'released' });

  const active = await endedFixture('waiting', 'ready');
  await active.store.saveView(active.task.id, { taskId: active.task.id, title: 't', workflow: 'software-dev', stage: 'do',
    status: 'active', messages: [], actions: [] } as any);
  await expect(active.lifecycle.release(active.task.id)).rejects.toThrow(/working/);
  const held = await endedFixture('waiting', 'parked');
  const release = await (held.lifecycle as any).worlds.holdAccess(held.task.id);
  try { await expect(held.lifecycle.release(held.task.id)).rejects.toThrow(/something is using this computer/); }
  finally { release(); }
});

// tavya-error fdf6bf34930fa682 (2026-12-24): Free computer of a waiting task's
// world stopped after its save failed. Its only save was its previous
// generation's, so it was released — the state of a world whose task ended,
// which no opener reopens — and the task's next turn failed for good.
it('frees a live task\'s computer whose save failed back to its latest save, of whatever generation', async () => {
  const f = await endedFixture('waiting', 'parked');
  await f.store.saveWorldCheckpoint({ id: 'checkpoint-gen1', worldId: f.task.id, generation: 1, projectId: f.handle.meta?.projectId ?? '',
    runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() - 60_000 } as any);
  const second = await f.store.registerWorld({ ...(await f.store.currentWorld(f.task.id))!, generation: 2 }, (await f.store.getTask(f.task.id))!.projectId);
  await f.store.setWorldState(second, 'parked');
  await f.store.kvSet(`world-save-failed:${f.task.id}`, JSON.stringify({ generation: 2, error: 'object store PUT failed (503)', at: Date.now() }));
  const notices: string[] = [];
  (f.lifecycle as any).checkpoints.addNotice = async (_task: string, text: string) => { notices.push(text); };
  expect(await f.lifecycle.release(f.task.id)).toEqual({ state: 'hibernated' });
  expect(f.destroy).toHaveBeenCalledOnce();
  expect(await f.store.worldState(f.task.id)).toBe('hibernated');
  expect((await f.store.currentWorld(f.task.id))?.checkpointId).toBe('checkpoint-gen1');
  expect((await f.store.eventsOfType(f.task.id, 'world.hibernated')).at(-1)?.payload)
    .toMatchObject({ reason: 'released', unsaved: expect.stringMatching(/503/), checkpointId: 'checkpoint-gen1' });
  expect(notices).toEqual([expect.stringMatching(/freed before its latest files could be saved/)]);
});

it('refuses to free a live task\'s computer of which nothing was ever saved', async () => {
  const failed = await endedFixture('waiting', 'parked');
  await failed.store.kvSet(`world-save-failed:${failed.task.id}`, JSON.stringify({ generation: 1, error: 'disk full', at: Date.now() }));
  await expect(failed.lifecycle.release(failed.task.id)).rejects.toThrow(/none of its files were ever saved/);
  expect(failed.destroy).not.toHaveBeenCalled();
  expect(await failed.store.worldState(failed.task.id)).toBe('parked');

  const lost = await endedFixture('waiting', 'parked');
  await lost.store.setWorldState((await lost.store.currentWorld(lost.task.id))!, 'degraded');
  await expect(lost.lifecycle.release(lost.task.id)).rejects.toThrow(/none of its files were ever saved/);
  expect(await lost.store.worldState(lost.task.id)).toBe('degraded');
});

it('frees a live task\'s lost computer back to its save, and an ended task\'s for good', async () => {
  const live = await endedFixture('waiting', 'parked');
  await live.store.saveWorldCheckpoint({ id: 'checkpoint-1', worldId: live.task.id, generation: 1, projectId: (await live.store.getTask(live.task.id))!.projectId,
    runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() } as any);
  await live.store.setWorldState((await live.store.currentWorld(live.task.id))!, 'degraded');
  expect(await live.lifecycle.release(live.task.id)).toEqual({ state: 'hibernated' });
  expect((await live.store.currentWorld(live.task.id))?.checkpointId).toBe('checkpoint-1');

  const ended = await endedFixture('failed', 'parked');
  await ended.store.setWorldState((await ended.store.currentWorld(ended.task.id))!, 'degraded');
  expect(await ended.lifecycle.release(ended.task.id)).toEqual({ state: 'released' });
});

// tavya-error 9b2585d1a9b1b931 (2026-12-23): Free computer of a running
// Agent37 world that took 88 minutes to save was done inside the request: it
// was refused as busy while the task's own park held the world, and timed out
// at the gateway otherwise, so the machine was never freed. It is a standing
// request now, carried out in the background until the computer is freed.
it('frees a computer whose save outlasts the request, in the background', async () => {
  const f = await endedFixture('waiting', 'ready');
  let saved!: () => void;
  f.checkpointWorld.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { saved = resolve; });
    return { id: 'checkpoint-1', worldId: f.handle.id, generation: 1, projectId: f.handle.meta?.projectId ?? '',
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() } as any;
  });
  expect(await f.lifecycle.requestRelease(f.task.id, { answerWithinMs: 20 })).toEqual({ state: 'freeing' });
  expect(await f.store.kvGet('world-release:' + f.task.id)).toBeTruthy();
  expect(await f.store.eventsOfType(f.task.id, 'world.release-requested')).toHaveLength(1);
  // Asked again while it saves: the same request, no second save.
  expect(await f.lifecycle.requestRelease(f.task.id, { answerWithinMs: 20 })).toEqual({ state: 'freeing' });
  expect(f.checkpointWorld).toHaveBeenCalledOnce();
  saved();
  await f.lifecycle.releasesSettled();
  expect(f.destroy).toHaveBeenCalledOnce();
  expect(await f.store.worldState(f.task.id)).toBe('hibernated');
  expect(await f.store.kvGet('world-release:' + f.task.id)).toBeFalsy();
});

it('frees a computer another operation held, once it lets go', async () => {
  const f = await endedFixture('waiting', 'parked');
  const { WorldBusy } = await import('../src/world/shared-coordination.js');
  // The task's own park saving it (another process) holds the world for the whole wait.
  const operation = vi.spyOn((f.lifecycle as any).worlds, 'withOperation').mockRejectedValueOnce(new WorldBusy(30_000));
  expect(await f.lifecycle.requestRelease(f.task.id)).toEqual({ state: 'freeing' });
  expect(f.destroy).not.toHaveBeenCalled();
  operation.mockRestore();
  await f.lifecycle.sweep(Date.now());
  await f.lifecycle.releasesSettled();
  expect(f.destroy).toHaveBeenCalledOnce();
  expect(await f.store.worldState(f.task.id)).toBe('hibernated');
  expect(await f.store.kvGet('world-release:' + f.task.id)).toBeFalsy();
});

it('frees a computer something used, once that ends', async () => {
  const f = await endedFixture('waiting', 'parked');
  const done = await (f.lifecycle as any).worlds.holdAccess(f.task.id);
  expect(await f.lifecycle.requestRelease(f.task.id)).toEqual({ state: 'freeing' });
  await f.lifecycle.sweep(Date.now());
  await f.lifecycle.releasesSettled();
  expect(f.destroy).not.toHaveBeenCalled();
  done();
  await f.lifecycle.sweep(Date.now());
  await f.lifecycle.releasesSettled();
  expect(f.destroy).toHaveBeenCalledOnce();
});

it('lets a standing Free computer lapse when its task works again, and refuses one that fails for good', async () => {
  const f = await endedFixture('waiting', 'parked');
  const done = await (f.lifecycle as any).worlds.holdAccess(f.task.id);
  expect(await f.lifecycle.requestRelease(f.task.id)).toEqual({ state: 'freeing' });
  done();
  await f.store.saveView(f.task.id, { taskId: f.task.id, title: 't', workflow: 'software-dev', stage: 'do',
    status: 'active', messages: [], actions: [] } as any);
  await f.lifecycle.sweep(Date.now());
  await f.lifecycle.releasesSettled();
  expect(f.destroy).not.toHaveBeenCalled();
  expect(await f.store.kvGet('world-release:' + f.task.id)).toBeFalsy();
  expect((await f.store.eventsOfType(f.task.id, 'world.release-lapsed'))[0]?.payload).toMatchObject({ why: expect.stringMatching(/working/) });

  const failing = await endedFixture('waiting', 'ready');
  failing.checkpointWorld.mockRejectedValueOnce(new Error('the files changed under every read'));
  await expect(failing.lifecycle.requestRelease(failing.task.id)).rejects.toThrow(/could not free it: the files changed/);
  expect(await failing.store.kvGet('world-release:' + failing.task.id)).toBeFalsy();
  expect(await failing.store.eventsOfType(failing.task.id, 'world.release-failed')).toHaveLength(1);
});

// Production, 2026-10-31: a managed AWS world's machine was started an hour
// after its task parked it, and ran ten hours more with the world recorded as
// parked: no lease, no turn, no compute hold, nothing to stop it again.
it.each(['stray', 'leased', 'accessed', 'not a VM', 'stops by itself'])('stops a parked VM world whose machine runs: %s', async (variant) => {
  const store = await Store.create(':memory:'); stores.push(store);
  const project = await store.createProject('Stray', { hibernateAfterMs: 7 * 24 * 60 * 60 * 1000 });
  const task = await store.createTask({ projectId: project.id, title: 'Parked', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  const handle = await store.registerWorld({ kind: 'memory', id: task.id, root: '/fixture', branch: 'main', base: 'main' }, project.id) as WorldHandle;
  await store.setWorldState(handle, 'parked');
  const worlds = new WorldRegistry();
  const probe = vi.fn(async () => 'ready');
  const stopStray = vi.fn(async () => {});
  worlds.register({ kind: 'memory', parkStopsProcesses: true, open: vi.fn(), probe,
    ...(variant === 'not a VM' ? {} : { stopStray }) } as any);
  if (variant === 'leased') {
    await store.createRunnerPool({ id: 'test', organizationId: project.organizationId!, name: 'Test', provider: 'memory',
      mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    await store.requestWorldLease({ runnerPoolId: 'test', organizationId: project.organizationId!, projectId: project.id,
      taskId: task.id, worldId: task.id });
  }
  const release = variant === 'accessed' ? await worlds.holdAccess(task.id) : undefined;
  const lifecycle = new WorldLifecycleManager(store, worlds, { checkpoint: vi.fn() } as any);
  try {
    // Seen running once: it may be a wake still on its way to `ready`.
    await lifecycle.sweep(Date.now() + 20 * 60_000);
    expect(stopStray).not.toHaveBeenCalled();
    if (variant === 'stops by itself') probe.mockResolvedValue('parked');
    await lifecycle.sweep(Date.now() + 25 * 60_000);
    expect(stopStray).not.toHaveBeenCalled(); // probed once per reconcile period
    await lifecycle.sweep(Date.now() + 31 * 60_000);
  } finally { release?.(); }
  const stopped = variant === 'stray';
  expect(stopStray).toHaveBeenCalledTimes(stopped ? 1 : 0);
  expect(probe).toHaveBeenCalledTimes(['not a VM', 'leased', 'accessed'].includes(variant) ? 0 : 2);
  expect((await store.eventsOfType(task.id, 'world.parked')).map((event) => event.payload))
    .toEqual(stopped ? [expect.objectContaining({ reason: 'stray-wake' })] : []);
  expect(await store.worldState(task.id)).toBe('parked');
});
