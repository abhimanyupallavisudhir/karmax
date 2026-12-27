import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorldLifecycleManager } from '../src/world/runners.js';
import { WorldCheckpointService } from '../src/world/checkpoint.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { assertInFlightComputerEdit } from '../src/domain/computer.js';
import { listPriceMicrosPerHour, providerFeatures } from '../src/domain/computer-limits.js';
import { ComputeRouter } from '../src/world/compute-router.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';

/**
 * Moving a running task to another cloud provider (pramana#22: from a 29 GB
 * E2B sandbox to a Hetzner volume). It is a resize across providers: at the
 * task's next idle park the world hibernates to its portable checkpoint, and
 * the wake restores that checkpoint where the task's own Computer now says.
 */
describe('moving a running task to another provider', () => {
  it('lets a running task change provider between cloud providers, keeping what it relies on', () => {
    expect(() => assertInFlightComputerEdit({ provider: 'e2b' }, { provider: 'hetzner', diskGb: 100 })).not.toThrow();
    expect(() => assertInFlightComputerEdit({ provider: 'e2b', flavor: 'desktop' }, { provider: 'hetzner' }))
      .toThrow(/Hetzner has no desktop/);
    expect(() => assertInFlightComputerEdit({ provider: 'e2b', network: { unrestricted: false, allowDomains: ['pypi.org'] } },
      { provider: 'fly' })).toThrow(/Fly\.io has no outbound allowlist/);
    expect(() => assertInFlightComputerEdit({ provider: 'e2b' }, { provider: 'worktree' })).toThrow(/between cloud providers/);
    // Experience and network still never change in flight.
    expect(() => assertInFlightComputerEdit({ provider: 'e2b' }, { flavor: 'desktop' })).toThrow(/experience/);
  });

  it('hibernates a parked world at once when its task asks for another provider', async () => {
    const store = await Store.create(':memory:');
    const project = await store.createProject('Move', { resources: { cpu: 2, memoryMb: 2048 } });
    const worlds = new WorldRegistry();
    const task = await store.createTask({ projectId: project.id, title: 'Big data', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x' } });
    const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
    world.handle.meta = { projectId: project.id, computer: { cpu: 2, memoryMb: 2048 } };
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    await store.saveWorldCheckpoint({ id: 'checkpoint-m', worldId: world.handle.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() });
    await store.setWorldState(world.handle, 'parked');
    const lifecycle = new WorldLifecycleManager(store, worlds, { addNotice: async () => undefined } as any, 1_000);
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(0);
    // Only the task's own choice moves it: an organization default never does.
    await store.patchTaskParams(task.id, { computer: { provider: 'hetzner' } });
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(1);
    expect(await store.worldState(world.handle.id)).toBe('hibernated');
    expect((await store.eventsOfType(task.id, 'world.hibernated')).at(-1)?.payload).toMatchObject({ move: { from: 'memory', to: 'hetzner' } });
  });

  async function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-move-'));
    const store = await Store.create(':memory:');
    const project = await store.createProject('Move');
    const task = await store.createTask({ projectId: project.id, title: 'Big data', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x', computer: { provider: 'hetzner', diskGb: 100 } } });
    const service = new WorldCheckpointService(store, new WorldRegistry(), new LocalObjectStore(path.join(dir, 'objects')),
      new CredentialBroker(new Vault(dir)));
    const handle = { version: 2, kind: 'e2b', provider: 'e2b', id: task.id, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id } } as any;
    const restored: string[] = [];
    const notices: string[] = [];
    (service as any).addNotice = async (_id: string, text: string) => { notices.push(text); };
    return { store, task, service, handle, restored, notices };
  }

  it('restores a hibernated world where its task now runs, and says so', async () => {
    const { store, task, service, handle, restored, notices } = await fixture();
    (service as any).restore = async (_id: string, kind: string) => { restored.push(kind); return { ...handle, kind, provider: kind }; };
    const result = await service.restoreWhereTaskRuns('checkpoint-1', handle);
    expect(result.kind).toBe('hetzner');
    expect(restored).toEqual(['hetzner']);
    expect((await store.eventsOfType(task.id, 'world.moved')).at(-1)?.payload).toMatchObject({ from: 'e2b', to: 'hetzner' });
    expect(notices).toEqual([expect.stringMatching(/moved to Hetzner/)]);
  });

  it('stays on its old provider when the new one cannot take it, and the task goes back to it', async () => {
    const { store, task, service, handle, restored, notices } = await fixture();
    (service as any).restore = async (_id: string, kind: string) => {
      restored.push(kind);
      if (kind === 'hetzner') throw new Error('server limit reached\n');
      return { ...handle, kind, provider: kind };
    };
    const result = await service.restoreWhereTaskRuns('checkpoint-1', handle);
    expect(result.kind).toBe('e2b');
    expect(restored).toEqual(['hetzner', 'e2b']);
    // No loop: the next park does not try again until someone asks again.
    expect((await store.getTask(task.id))!.params.computer).toEqual({ provider: 'e2b', diskGb: 100 });
    expect((await store.eventsOfType(task.id, 'world.move_failed')).at(-1)?.payload)
      .toMatchObject({ from: 'e2b', to: 'hetzner', error: 'server limit reached' });
    expect(notices).toEqual([expect.stringMatching(/could not move to Hetzner \(server limit reached\), so it stays on E2B/)]);
  });

  it('restores on the same provider when the task asks for no other', async () => {
    const { store, task, service, handle, restored } = await fixture();
    await store.patchTaskParams(task.id, { computer: { diskGb: 100 } });
    (service as any).restore = async (_id: string, kind: string) => { restored.push(kind); return { ...handle, kind }; };
    await service.restoreWhereTaskRuns('checkpoint-1', handle);
    expect(restored).toEqual(['e2b']);
  });

  /** A task whose Computer says "Any", hibernated on E2B; the organization
   * reaches its own E2B and managed Hetzner and AWS. */
  /** What an hour of a 2 CPU / 2 GB machine on `provider` costs at list price (its default disk). */
  const listPriceOf = (provider: string) => listPriceMicrosPerHour(provider, { cpu: 2, memoryMb: 2048, diskGb: provider === 'e2b' ? 20 : undefined });
  /** `ownFirst`: its own E2B is set to "Always use first" (else it competes on price). */
  async function anyFixture(computer: Record<string, unknown> = {}, projectProvider = 'any', dataBytes = 0, ownFirst = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-any-'));
    const store = await Store.create(':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Any', { worldProvider: projectProvider }, organization.id);
    if (dataBytes) {
      const managed = await new StorageLocationService(store, new LocalObjectStore(path.join(dir, 'data')), new CredentialBroker(new Vault(dir)))
        .ensureManaged(organization.id);
      const attachment = await store.createResourceAttachment({ organizationId: organization.id, projectId: project.id, name: 'raw', driver: 'volume@1',
        target: { kind: 'path', path: 'raw' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
        storageLocationId: managed.id, publish: 'review' });
      await store.saveAndPromoteResourceRevision({ attachmentId: attachment.id, engine: 'restic@1', sealedRef: '{}',
        rootDigest: 'd'.repeat(64), bytes: dataBytes, storageLocationId: managed.id }, undefined);
    }
    const task = await store.createTask({ projectId: project.id, title: 'Routed', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x', computer } as any });
    await store.saveWorldCheckpoint({ id: 'checkpoint-1', worldId: task.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() });
    const view = (provider: string, managed: boolean, diskGb: number) => ({ provider, enabled: true, credentialConfigured: true, status: 'ready',
      ...(managed ? { managed: true } : { alwaysFirst: ownFirst }), limits: { cpu: 16, memoryMb: 65_536, diskGb }, features: providerFeatures(provider), config: {} });
    const router = new ComputeRouter(store, { list: async () => [view('e2b', false, 29), view('hetzner', true, 200), view('aws', true, 2048)],
      managedConnections: async () => [] });
    const service = new WorldCheckpointService(store, new WorldRegistry(), new LocalObjectStore(path.join(dir, 'objects')),
      new CredentialBroker(new Vault(dir)), undefined, undefined, undefined, router);
    const handle = { version: 2, kind: 'e2b', provider: 'e2b', id: task.id, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id } } as any;
    const restored: Array<{ kind: string; routed?: string }> = [];
    const notices: string[] = [];
    (service as any).addNotice = async (_id: string, text: string) => { notices.push(text); };
    return { store, task, service, handle, restored, notices };
  }

  // tavya-error e47f1fedac093871: a provider the task only inherits (its
  // project's or organization's default) gives way to "Any" once it can never
  // hold the project's data; one the task's own Computer names never does.
  it('brings a world back elsewhere when its inherited provider can no longer hold the project\'s data', async () => {
    const GB = 2 ** 30;
    const grown = await anyFixture({}, 'e2b', 33 * GB);
    (grown.service as any).restore = async (_id: string, kind: string, options: any) => {
      grown.restored.push({ kind, routed: options?.routed });
      return { ...grown.handle, kind, provider: kind };
    };
    expect((await grown.service.restoreWhereTaskRuns('checkpoint-1', grown.handle)).kind).toBe('hetzner');
    expect(grown.restored.map((entry) => entry.kind)).toEqual(['hetzner']);
    expect((await grown.store.eventsOfType(grown.task.id, 'world.routed')).at(-1)?.payload)
      .toMatchObject({ provider: 'hetzner', gaveWay: { provider: 'e2b', reason: 'at most 29 GB disk, and its data needs 42' } });
    expect(grown.notices).toEqual([expect.stringMatching(/^This task now runs on Hetzner \(E2B, its default computer, can't serve it: at most 29 GB disk/)]);

    // Data it still holds: it comes back where it ran, unrouted.
    const small = await anyFixture({}, 'e2b', 2 * GB);
    (small.service as any).restore = async (_id: string, kind: string) => { small.restored.push({ kind }); return { ...small.handle, kind, provider: kind }; };
    expect((await small.service.restoreWhereTaskRuns('checkpoint-1', small.handle)).kind).toBe('e2b');
    expect(await small.store.eventsOfType(small.task.id, 'world.routed')).toEqual([]);

    // Its own Computer names E2B: it stays (the restore itself says it can't hold the data).
    const pinned = await anyFixture({ provider: 'e2b' }, 'e2b', 33 * GB);
    (pinned.service as any).restore = async (_id: string, kind: string) => { pinned.restored.push({ kind }); return { ...pinned.handle, kind, provider: kind }; };
    expect((await pinned.service.restoreWhereTaskRuns('checkpoint-1', pinned.handle)).kind).toBe('e2b');
    expect(await pinned.store.eventsOfType(pinned.task.id, 'world.routed')).toEqual([]);
  });

  // pramana#231: restored at the 1024 GB Bigger disk had set, no computer
  // took it, and each Retry waited for a machine that would never come. The
  // disk comes down to what the task measurably needs, once, and the restore
  // goes ahead; people see the restore, not "Starting agent".
  it('restores at the measured need when no computer gives the disk the task asks for', async () => {
    const f = await anyFixture({ diskGb: 1024, cpu: 8 }, 'any', 206_841_074_498);
    await f.store.kvSet(`disk-full:${f.task.id}`, String(Date.now()));
    await f.store.kvSet(`world-usage:${f.task.id}`, JSON.stringify({ at: Date.now(), disk: { usedMb: 206_510, totalMb: 217_637 } }));
    const restoring: unknown[] = [];
    (f.service as any).restore = async (_id: string, kind: string) => {
      const asked = Number(((await f.store.getTask(f.task.id))!.params.computer as { diskGb?: number }).diskGb);
      restoring.push(await f.store.kvGet(`world-restoring:${f.task.id}`));
      f.restored.push({ kind, routed: String(asked) });
      if (asked > 600) throw new ProviderCapacityFull(`${kind} refused a ${asked} GB disk: the volume limit is full`);
      return { ...f.handle, kind, provider: kind, generation: 2 };
    };
    const result = await f.service.restoreWhereTaskRuns('checkpoint-1', f.handle);
    expect(result.kind).toBe('aws');
    expect(f.restored).toEqual([{ kind: 'aws', routed: '1024' }, { kind: 'aws', routed: '240' }]);
    expect((await f.store.getTask(f.task.id))!.params.computer).toEqual({ diskGb: 240, cpu: 8 });
    expect(f.notices[0]).toMatch(/^Disk set to 240 GB, what this task needs \(~240 GB\): 1024 GB was not available \(Every computer this task can use is full \(AWS/);
    // Marked while it ran, cleared after, and pages told both times.
    expect(restoring.every((marker) => typeof marker === 'string' && JSON.parse(marker as string).dataBytes === 206_841_074_498)).toBe(true);
    expect(await f.store.kvGet(`world-restoring:${f.task.id}`)).toBeFalsy();
    expect((await f.store.eventsSince(f.task.id, 0)).map((event: any) => event.type).filter((type: string) => /restor|settled/.test(type)))
      .toEqual(['world.restoring', 'world.disk-settled', 'world.restore-ended']);

    // A size a person chose on a disk that never filled stays theirs: the refusal is what they see.
    const chosen = await anyFixture({ diskGb: 1024 }, 'any', 206_841_074_498);
    (chosen.service as any).restore = async (_id: string, kind: string) => { throw new ProviderCapacityFull(`${kind}: the volume limit is full`); };
    await expect(chosen.service.restoreWhereTaskRuns('checkpoint-1', chosen.handle)).rejects.toThrow(/Every computer this task can use is full/);
    expect((await chosen.store.getTask(chosen.task.id))!.params.computer).toEqual({ diskGb: 1024 });
  });

  it('brings an "Any" world back on the cheapest computer that fits and has room, which may be where it ran', async () => {
    // Its own E2B set to "Always use first": back there, saying why.
    const { store, task, service, handle, restored, notices } = await anyFixture({}, 'any', 0, true);
    (service as any).restore = async (_id: string, kind: string, options: any) => {
      restored.push({ kind, routed: options?.routed });
      return { ...handle, kind, provider: kind, meta: { ...handle.meta, routed: options?.routed } };
    };
    const result = await service.restoreWhereTaskRuns('checkpoint-1', handle);
    expect(result.kind).toBe('e2b');
    expect(restored).toEqual([{ kind: 'e2b', routed: 'Always use first' }]);
    expect((await store.eventsOfType(task.id, 'world.routed')).at(-1)?.payload).toMatchObject({ provider: 'e2b', restore: true, from: 'e2b' });
    expect(await store.eventsOfType(task.id, 'world.moved')).toEqual([]);
    expect(notices).toEqual([]);

    // Competing on price (#1778): tavya's Hetzner costs this organization less an hour than its own E2B bills.
    const priced = await anyFixture();
    (priced.service as any).restore = async (_id: string, kind: string, options: any) => {
      priced.restored.push({ kind, routed: options?.routed });
      return { ...priced.handle, kind, provider: kind };
    };
    expect((await priced.service.restoreWhereTaskRuns('checkpoint-1', priced.handle)).kind).toBe('hetzner');
    expect(priced.restored).toEqual([{ kind: 'hetzner', routed: 'cheapest that fits' }]);
    expect(priced.notices).toEqual([expect.stringMatching(/^This task now runs on Hetzner \(its Computer lets tavya choose, and E2B costs more\)/)]);
  });

  // CEO #11 of DharmaArtha (2026-12-12): restored while Agent37 was full, it
  // went to Google Cloud, and every later restore preferred Google Cloud
  // because it ran there. A restore builds a new machine wherever it lands,
  // so where it ran buys nothing: the cheapest with room takes it.
  it('does not keep a restored world on the dearer provider it fell over to', async () => {
    const f = await anyFixture({ diskGb: 50 });
    const onAws = { ...f.handle, kind: 'aws', provider: 'aws', meta: { ...f.handle.meta, funding: 'managed' } };
    (f.service as any).restore = async (_id: string, kind: string, options: any) => {
      f.restored.push({ kind, routed: options?.routed });
      return { ...onAws, kind, provider: kind };
    };
    expect((await f.service.restoreWhereTaskRuns('checkpoint-1', onAws)).kind).toBe('hetzner');
    expect(f.restored).toEqual([{ kind: 'hetzner', routed: 'cheapest that fits' }]);
    expect((await f.store.eventsOfType(f.task.id, 'world.moved')).at(-1)?.payload).toMatchObject({ from: 'aws', to: 'hetzner', routed: true });
    expect(f.notices).toEqual([expect.stringMatching(/^This task now runs on Hetzner \(its Computer lets tavya choose, and AWS costs more\)/)]);
  });

  it('tells where a parked "Any" world would run for at most half its price now, without joining any queue', async () => {
    const managed = (f: Awaited<ReturnType<typeof anyFixture>>, kind: string, machine: Record<string, number>) =>
      ({ ...f.handle, kind, provider: kind, meta: { ...f.handle.meta, funding: 'managed', machine } });
    // Its Computer's own size (Auto would size it 2/4, where Hetzner is a little over half).
    // On AWS at 2 CPU / 2 GB / 50 GB: Hetzner is under half (E2B, its own, can't give 50 GB).
    const fell = await anyFixture({ cpu: 2, memoryMb: 2048, diskGb: 50 });
    expect(await fell.service.cheaperElsewhere(managed(fell, 'aws', { cpu: 2, memoryMb: 2048, diskGb: 50 })))
      .toEqual({ provider: 'hetzner', priceMicrosPerHour: expect.any(Number), currentMicrosPerHour: expect.any(Number) });
    expect(await fell.store.kvGet('compute-queue')).toBeUndefined();
    // Already the cheapest.
    expect(await fell.service.cheaperElsewhere(managed(fell, 'hetzner', { cpu: 2, memoryMb: 2048, diskGb: 50 }))).toBeUndefined();
    // At 100 GB Hetzner is a little over half AWS's price: not worth a move.
    const close = await anyFixture({ cpu: 2, memoryMb: 2048, diskGb: 100 });
    expect(await close.service.cheaperElsewhere(managed(close, 'aws', { cpu: 2, memoryMb: 2048, diskGb: 100 }))).toBeUndefined();
    // Judged by what an hour costs the organization: its own E2B, set to
    // "Always use first", ranks first but bills more an hour than tavya's AWS.
    const small = await anyFixture({ cpu: 2, memoryMb: 2048 }, 'any', 0, true);
    expect(await small.service.cheaperElsewhere(managed(small, 'aws', { cpu: 2, memoryMb: 2048, diskGb: 20 }))).toBeUndefined();
    // A world on its own account set to "Always use first" never leaves it, however cheap the others.
    const ownE2b = (f: Awaited<ReturnType<typeof anyFixture>>) => ({ ...f.handle, meta: { ...f.handle.meta, machine: { cpu: 2, memoryMb: 2048, diskGb: 20 } } });
    expect(await small.service.cheaperElsewhere(ownE2b(small))).toBeUndefined();
    // Competing on price (#1778), it leaves for one at most half what its own bills: tavya's Hetzner.
    const priced = await anyFixture({ cpu: 2, memoryMb: 2048 });
    expect(await priced.service.cheaperElsewhere(ownE2b(priced))).toEqual({ provider: 'hetzner',
      priceMicrosPerHour: listPriceOf('hetzner'), currentMicrosPerHour: listPriceOf('e2b') });
    // As does one on an own account turned off (a Disconnect waiting for its computers).
    const ownOnAws = { ...small.handle, kind: 'aws', provider: 'aws', meta: { ...small.handle.meta, machine: { cpu: 2, memoryMb: 2048, diskGb: 50 } } };
    const big = await anyFixture({ cpu: 2, memoryMb: 2048, diskGb: 50 });
    expect(await big.service.cheaperElsewhere({ ...ownOnAws, id: big.task.id })).toMatchObject({ provider: 'hetzner' });
    // A cheaper one refused for room a few minutes ago is not moved to.
    await fell.store.kvSet('compute-full:installation:hetzner', JSON.stringify({ at: Date.now(), reason: 'full' }));
    expect(await fell.service.cheaperElsewhere(managed(fell, 'aws', { cpu: 2, memoryMb: 2048, diskGb: 50 }))).toBeUndefined();
    // A task that names its provider never moves.
    const named = await anyFixture({ provider: 'aws', cpu: 2, memoryMb: 2048, diskGb: 50 });
    expect(await named.service.cheaperElsewhere(managed(named, 'aws', { cpu: 2, memoryMb: 2048, diskGb: 50 }))).toBeUndefined();
  });

  // relocateStuckWakes moves a cheap stuck world at once only when this says
  // another account would take it (pramana#137).
  it('tells whether another account fits an "Any" task and has room, without joining any queue', async () => {
    const any = await anyFixture();
    expect(await any.service.roomElsewhere(any.handle)).toBe(true);
    expect(await any.store.kvGet('compute-queue')).toBeUndefined();
    // A disk no account gives.
    const none = await anyFixture({ diskGb: 3000 });
    expect(await none.service.roomElsewhere(none.handle)).toBe(false);
    // On AWS, where a 1 TB disk fits only AWS: nowhere else.
    const onlyHere = await anyFixture({ diskGb: 1000 });
    expect(await onlyHere.service.roomElsewhere({ ...onlyHere.handle, kind: 'aws', provider: 'aws' })).toBe(false);
    // A task that names its provider never moves for room.
    const named = await anyFixture({ provider: 'e2b' });
    expect(await named.service.roomElsewhere(named.handle)).toBe(false);
  });

  it('brings it back on the next candidate when its provider is full or no longer fits, and says so', async () => {
    const full = await anyFixture({}, 'any', 0, true);
    (full.service as any).restore = async (_id: string, kind: string) => {
      full.restored.push({ kind });
      if (kind === 'e2b') throw new ProviderCapacityFull('E2B: concurrency limit reached');
      return { ...full.handle, kind, provider: kind };
    };
    expect((await full.service.restoreWhereTaskRuns('checkpoint-1', full.handle)).kind).toBe('hetzner');
    expect(full.restored.map((entry) => entry.kind)).toEqual(['e2b', 'hetzner']);
    expect((await full.store.eventsOfType(full.task.id, 'world.moved')).at(-1)?.payload).toMatchObject({ from: 'e2b', to: 'hetzner', routed: true });
    expect(full.notices).toEqual([expect.stringMatching(/^This task now runs on Hetzner \(its Computer lets tavya choose, and E2B had no room\)/)]);

    // A disk E2B's account cannot give: straight to the cheapest that can.
    const big = await anyFixture({ diskGb: 500 });
    (big.service as any).restore = async (_id: string, kind: string) => { big.restored.push({ kind }); return { ...big.handle, kind, provider: kind }; };
    expect((await big.service.restoreWhereTaskRuns('checkpoint-1', big.handle)).kind).toBe('aws');
    expect(big.restored.map((entry) => entry.kind)).toEqual(['aws']);
    expect(big.notices).toEqual([expect.stringMatching(/E2B no longer fits it/)]);
  });

  it('moves a parked "Any" world only when its new size is more than its account allows', async () => {
    const store = await Store.create(':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    await store.upsertWorldProviderConnection({ organizationId: organization.id, provider: 'e2b', name: 'E2B', credentialHandle: 'h',
      config: { limits: { diskGb: 29 } }, enabled: true });
    const project = await store.createProject('Any', { worldProvider: 'any', resources: { cpu: 2, memoryMb: 2048 } }, organization.id);
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', capabilities: { remote: true }, create: async (spec: any) => ({ handle: { kind: 'e2b', id: spec.taskId,
      root: '/home/user/karmax', branch: `tavya/${spec.taskId}`, base: 'main' } }), open: async () => { throw new Error('unused'); },
      destroy: async () => undefined } as any);
    const task = await store.createTask({ projectId: project.id, title: 'Grows', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x', computer: { diskGb: 25 } } as any });
    const world = await worlds.create('e2b', { taskId: task.id, base: 'main' });
    world.handle.meta = { projectId: project.id, computer: { cpu: 2, memoryMb: 2048, diskGb: 22 } };
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    await store.saveWorldCheckpoint({ id: 'checkpoint-a', worldId: world.handle.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() });
    await store.setWorldState(world.handle, 'parked');
    const lifecycle = new WorldLifecycleManager(store, worlds, { addNotice: async () => undefined } as any, 1_000);
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(1);
    expect((await store.eventsOfType(task.id, 'world.hibernated')).at(-1)?.payload).not.toHaveProperty('move');

    await store.setWorldState(world.handle, 'parked');
    await store.patchTaskParams(task.id, { computer: { diskGb: 100 } });
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(1);
    expect((await store.eventsOfType(task.id, 'world.hibernated')).at(-1)?.payload).toMatchObject({ move: { from: 'e2b', to: 'any' } });
  });
});
