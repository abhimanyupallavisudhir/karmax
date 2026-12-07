import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { RunnerPoolService, WorldLifecycleManager } from '../src/world/runners.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import type { WorldHandle } from '../src/world/types.js';

/**
 * The lifecycle sweep with a VM provider (Fly.io, Hetzner): a resized world
 * keeps its disk instead of hibernating, the provider's own prices and disk
 * hours become usage rows, and its upkeep runs once per connected organization.
 */
const stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const store of stores.splice(0)) await store.close(); });

async function fixture(worldProvider = 'fly') {
  const store = await Store.create(':memory:'); stores.push(store);
  const organization = await store.createOrganization({ name: 'VM', ownerUserId: 'owner' });
  const project = await store.createProject('Big data', { worldProvider }, organization.id);
  const task = await store.createTask({ projectId: project.id, title: 'Rebuild the database', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'x' } as any });
  await store.upsertWorldProviderConnection({ organizationId: organization.id, provider: 'fly', credentialHandle: 'test:fly', enabled: true });
  const handle = await store.registerWorld({ kind: 'fly', id: task.id, root: '/home/user/karmax', branch: 'b', base: 'main',
    meta: { computer: { diskGb: 100 }, machine: { cpu: 2, memoryMb: 2048, diskGb: 100 } } } as any, project.id) as WorldHandle;
  await store.setWorldState(handle, 'parked');
  const provider = {
    kind: 'fly', parkable: true, capabilities: { remote: true, pty: true, snapshots: true, ports: true, networkPolicy: false },
    resize: vi.fn(async (_handle: WorldHandle, to: { diskGb?: number }) => ({ disk: 'grown' as const, restart: false,
      machine: { cpu: 2, memoryMb: 2048, diskGb: to.diskGb! } })),
    destroy: vi.fn(async () => {}),
    housekeep: vi.fn(async () => {}),
    listUsageEvents: vi.fn(async () => ({ events: [
      { id: 'm1:1000', sandboxId: 'app', taskId: task.id, organizationId: organization.id, startedAt: 1_000, endedAt: 601_000,
        activeMs: 600_000, cpu: 2, memoryMb: 2048, costMicros: 3_100 },
      { id: 'vol1:0', sandboxId: 'app', taskId: task.id, organizationId: organization.id, kind: 'disk' as const, startedAt: 0,
        endedAt: 3_600_000, activeMs: 3_600_000, cpu: 0, memoryMb: 0, diskGb: 100, costMicros: 20_833 },
    ] })),
  };
  const worlds = new WorldRegistry();
  worlds.register(provider as any);
  const checkpoint = vi.fn(async () => { throw new Error('a VM world never needs a checkpoint to change size'); });
  const notices: string[] = [];
  const lifecycle = new WorldLifecycleManager(store, worlds, { checkpoint, addNotice: async (_id: string, notice: string) => { notices.push(notice); } } as any);
  return { store, organization, project, task, handle, provider, lifecycle, notices, checkpoint };
}

it('grows a parked VM world’s disk in place instead of hibernating it for a new size', async () => {
  const f = await fixture();
  await f.store.patchTaskParams(f.task.id, { computer: { diskGb: 150 } });
  await f.lifecycle.sweep(Date.now());
  expect(f.provider.resize).toHaveBeenCalledWith(expect.objectContaining({ id: f.task.id }), expect.objectContaining({ diskGb: 150 }));
  expect(f.provider.destroy).not.toHaveBeenCalled();
  expect(f.checkpoint).not.toHaveBeenCalled();
  expect(await f.store.worldState(f.task.id)).toBe('parked');
  expect((await f.store.currentWorld(f.task.id))?.meta).toMatchObject({ computer: { diskGb: 150 }, machine: { diskGb: 150 } });
  expect(f.notices).toEqual([expect.stringMatching(/resized to .*150 GB disk, in place: every file is where you left it/)]);
  const events = await f.store.eventsSince(f.task.id, 0);
  expect(events.map((event) => event.type)).toContain('world.resized');
  // Recorded: the next sweep has nothing left to do.
  await f.lifecycle.sweep(Date.now());
  expect(f.provider.resize).toHaveBeenCalledTimes(1);
});

// pramana#231: a parked world whose account had no room for its bigger disk
// was retried in place for ever ("tavya waits until there is room"). On Any it
// moves to an account with room (through its checkpoint, as any move does);
// a provider the task named keeps its disk, and the refusal is said once.
it('moves a task on Any whose account has no room to grow its disk in place, and says a named provider\'s refusal once', async () => {
  const refusal = 'Hetzner refused growing a disk to 150 GB: the volume limit is full';
  for (const worldProvider of ['any', 'fly']) {
    const f = await fixture(worldProvider);
    f.provider.resize.mockRejectedValue(new ProviderCapacityFull(refusal));
    await f.store.patchTaskParams(f.task.id, { computer: { diskGb: 150 } });
    await f.lifecycle.sweep(Date.now());
    const failed = (await f.store.eventsOfType(f.task.id, 'world.hibernate_failed')).map((event: any) => event.payload.error);
    if (worldProvider === 'any') {
      expect(f.checkpoint).toHaveBeenCalledTimes(1);
      expect(failed).toEqual(['a VM world never needs a checkpoint to change size']);
    } else {
      expect(f.checkpoint).not.toHaveBeenCalled();
      expect(failed).toEqual([]);
      expect((await f.store.eventsOfType(f.task.id, 'world.resize-refused')).map((event: any) => event.payload.error)).toEqual([refusal]);
    }
  }
});

/** pramana#231 as production had it when #1264 deployed: a parked world whose
 * 217 GB disk filled (data 192.6 GiB), its task stopped Out of disk, its Disk
 * set to 1024 GB by two Bigger disk presses, which its account refuses. */
async function filled231(worldProvider: string, accountGives: (diskGb: number) => boolean) {
  const f = await fixture(worldProvider);
  // Like tavya's Hetzner account: up to 1024 GB a disk, by its limits.
  await f.store.setWorldProviderConnectionLimits(f.organization.id, 'fly', { diskGb: 1024, checkedAt: 1 });
  await f.store.updateWorldMeta((await f.store.currentWorld(f.task.id))!, { computer: { cpu: 8, memoryMb: 8192, diskGb: 70 },
    machine: { cpu: 8, memoryMb: 16384, diskGb: 217 } });
  await f.store.patchTaskParams(f.task.id, { computer: { cpu: 8, memoryMb: 8192, diskGb: 1024, maxPriceMicrosPerHour: 352_000 } });
  await f.store.kvSet(`disk-full:${f.task.id}`, String(Date.now()));
  await f.store.kvSet(`world-usage:${f.task.id}`, JSON.stringify({ at: Date.now(), disk: { usedMb: 206_510, totalMb: 217_637 } }));
  (f.store as any).listResourceAttachments = async () => [{ id: 'corpus', driver: 'volume@1', currentRevisionId: 'rev',
    source: { shape: 'directory' }, target: { kind: 'path', path: 'data' } }];
  (f.store as any).getResourceRevision = async () => ({ id: 'rev', bytes: 206_841_074_498 });
  await f.store.saveView(f.task.id, { taskId: f.task.id, title: f.task.title, workflow: 'software-dev', stage: 'do', status: 'blocked',
    outOfDisk: true, error: "Out of disk: this task's computer filled its 213 GB disk, so its agent stopped.",
    waitingFor: { kind: 'human', reason: 'error' }, messages: [], actions: [], state: {} } as any);
  f.provider.resize.mockImplementation(async (_handle: WorldHandle, to: { diskGb?: number }) => {
    if (!accountGives(to.diskGb!)) throw new ProviderCapacityFull(`Hetzner refused growing a disk to ${to.diskGb} GB: this project holds 640 GB in 5 volumes`);
    return { disk: 'grown' as const, restart: false, machine: { cpu: 8, memoryMb: 16384, diskGb: to.diskGb! } };
  });
  const resumed: Array<{ taskId: string; text: string }> = [];
  f.lifecycle.resumeOutOfDisk = async (taskId, text) => { resumed.push({ taskId, text }); return true; };
  return { ...f, resumed };
}

// pramana#231: the sweep asked Hetzner for 1024 GB every few minutes for five
// hours while the task sat stopped, and a Retry woke the full disk. The size
// it needs (~240 GB) fits: it gets that, in place, and the task goes on.
it('settles a refused disk setting to the measured need, grows it in place and resumes the task stopped Out of disk', async () => {
  for (const worldProvider of ['any', 'fly']) {
    const f = await filled231(worldProvider, (diskGb) => diskGb <= 600);
    await f.lifecycle.sweep(Date.now());
    expect(f.provider.resize.mock.calls.map((call: any[]) => call[1].diskGb)).toEqual([1024, 240]);
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect((await f.store.getTask(f.task.id))!.params.computer).toEqual({ cpu: 8, memoryMb: 8192, diskGb: 240, maxPriceMicrosPerHour: 352_000 });
    expect((await f.store.currentWorld(f.task.id))?.meta).toMatchObject({ computer: { diskGb: 240 }, machine: { diskGb: 240 } });
    expect(await f.store.eventsOfType(f.task.id, 'world.hibernate_failed')).toEqual([]);
    expect(f.resumed).toEqual([{ taskId: f.task.id, text: expect.stringMatching(/^\[tavya bigger disk\] Disk set to 240 GB, what this task needs \(~240 GB\): 1024 GB was not available \(Hetzner refused growing a disk to 1024 GB: this project holds 640 GB in 5 volumes\); grown in place: every file is where it was, so the task carries on\.$/) }]);
    // Nothing left to do at the next sweep.
    await f.lifecycle.sweep(Date.now());
    expect(f.provider.resize).toHaveBeenCalledTimes(2);
  }
});

it('moves a task on Any at its measured need when its account refuses even that', async () => {
  const f = await filled231('any', () => false);
  await f.lifecycle.sweep(Date.now());
  expect(f.provider.resize.mock.calls.map((call: any[]) => call[1].diskGb)).toEqual([1024, 240]);
  // The move goes through its checkpoint, at the size it needs, not 1024 GB.
  expect(f.checkpoint).toHaveBeenCalledTimes(1);
  expect((await f.store.getTask(f.task.id))!.params.computer).toMatchObject({ diskGb: 240 });
});

it('says once that a named provider refused a disk the task never measured a need for, and stops asking', async () => {
  const f = await filled231('fly', () => false);
  await f.store.kvDelete(`disk-full:${f.task.id}`);
  await f.lifecycle.sweep(Date.now());
  await f.lifecycle.sweep(Date.now() + 7 * 60 * 60_000);
  expect(f.provider.resize).toHaveBeenCalledTimes(1);
  expect(f.checkpoint).not.toHaveBeenCalled();
  expect(await f.store.eventsOfType(f.task.id, 'world.hibernate_failed')).toEqual([]);
  expect((await f.store.eventsOfType(f.task.id, 'world.resize-refused')).map((event: any) => event.payload.to.diskGb)).toEqual([1024]);
  expect(f.notices).toEqual([expect.stringMatching(/^This task's disk could not grow to 1024 GB: Hetzner refused .*It keeps its 217 GB disk/)]);
  expect((await f.store.getTask(f.task.id))!.params.computer).toMatchObject({ diskGb: 1024 });
  // A new setting is tried again.
  await f.store.patchTaskParams(f.task.id, { computer: { cpu: 8, memoryMb: 8192, diskGb: 300 } });
  await f.lifecycle.sweep(Date.now());
  expect(f.provider.resize).toHaveBeenCalledTimes(2);
});

it('books a VM provider’s own prices, with its volume hours as disk usage', async () => {
  const f = await fixture();
  await f.lifecycle.sweep(Date.now());
  const summary = await f.store.usageSummary(f.organization.id);
  expect(summary.byKind).toEqual({ 'world.active': 3_100, 'world.disk': 20_833 });
  expect(summary.byProvider).toEqual({ fly: 23_933 });
});

it('runs each VM provider’s upkeep for every organization connected to it', async () => {
  const f = await fixture();
  await f.lifecycle.sweep(Date.now());
  expect(f.provider.housekeep).toHaveBeenCalledWith(f.organization.id);
});

it('never bills a VM world’s runner lease: its provider reports the billable time', async () => {
  const f = await fixture();
  const runners = new RunnerPoolService(f.store);
  const lease = await runners.acquire({ project: f.project, taskId: f.task.id, worldId: f.task.id, provider: 'fly' });
  await runners.release(lease.leaseId, 'fly');
  expect((await f.store.usageSummary(f.organization.id)).events).toBe(0);
});

it('deletes a parked VM world through its control plane, never waking it first', async () => {
  // Done on a parked world: a wake would boot the machine (on Hetzner a new,
  // billed server that replays the project's setup) only to delete it.
  const f = await fixture();
  const open = vi.fn(async () => { throw new Error('a parked world must not be woken to be deleted'); });
  Object.assign(f.provider, { open });
  const worlds = new WorldRegistry();
  worlds.register(f.provider as any);
  const { makeCoreActivities } = await import('../src/activities/core.js');
  const { ProfileResolver } = await import('../src/agent/profiles.js');
  const core = makeCoreActivities({ store: f.store, worlds, adapters: new Map(), profiles: new ProfileResolver(f.store, 'mock') });
  await core.destroyWorld(f.handle);
  expect(open).not.toHaveBeenCalled();
  expect(f.provider.destroy).toHaveBeenCalledWith(expect.objectContaining({ id: f.task.id, kind: 'fly' }));
  expect(await f.store.worldState(f.task.id)).toBe('released');
  expect((await f.store.eventsOfType(f.task.id, 'world.destroyed'))).toHaveLength(1);
});

// pramana #204 and #227 (2026-12-07, task #1297): saving a world wakes its VM;
// a save that failed (a full disk) left the machine running with no lease, the
// sweep retrying it every few hours. It is stopped again, its disk kept; a full
// disk is grown once first; Free computer then lets the unsaved changes go.
it('stops a VM the sweep woke to save when the save fails, keeping its disk, after growing a full disk once', async () => {
  const f = await fixture();
  let running = false;
  const park = vi.fn(async (handle: WorldHandle) => { running = false; return handle; });
  Object.assign(f.provider, { park, status: async () => (running ? 'ready' : 'parked') });
  f.checkpoint.mockImplementation(async () => { running = true; throw new Error('Fatal: unable to save snapshot: write /tmp/restic-temp-pack-1: no space left on device'); });
  await f.store.saveView(f.task.id, { taskId: f.task.id, status: 'cancelled', stage: 'cancelled' } as any);
  // An ended task's running world (a cancel whose save failed before this fix), half an hour on.
  await f.store.setWorldState(f.handle, 'ready');
  await f.lifecycle.sweep(Date.now() + 60 * 60_000);
  expect(f.provider.resize).toHaveBeenCalledTimes(1);
  expect(f.checkpoint).toHaveBeenCalledTimes(2);
  expect(f.provider.destroy).not.toHaveBeenCalled();
  expect(park).toHaveBeenCalled();
  expect(running).toBe(false);
  expect(await f.store.worldState(f.task.id)).toBe('parked');
  expect((await f.store.eventsOfType(f.task.id, 'world.parked')).at(-1)?.payload).toMatchObject({ reason: 'save-failed' });
  expect((await f.store.eventsOfType(f.task.id, 'world.hibernate_failed')).length).toBe(1);

  // Free computer: the person lets what was not saved go; nothing is saved again.
  f.checkpoint.mockClear();
  expect(await f.lifecycle.release(f.task.id)).toEqual({ state: 'released' });
  expect(f.checkpoint).not.toHaveBeenCalled();
  expect(f.provider.destroy).toHaveBeenCalledTimes(1);
  expect((await f.store.eventsOfType(f.task.id, 'world.destroyed')).at(-1)?.payload).toMatchObject({ reason: 'released', unsaved: expect.stringMatching(/no space/) });
  const { saveFailure } = await import('../src/world/save-failure.js');
  expect(await saveFailure(f.store, f.handle)).toBeUndefined();
});
