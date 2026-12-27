import * as __asyncCollections from '../src/util/async-collections.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { RunnerPoolService, WorldLifecycleManager } from '../src/world/runners.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorldAccessService } from '../src/world/access.js';

describe('runner capacity and world lifecycle', () => {
  it('forgets stale provider probe timestamps during a lifecycle sweep', async () => {
    const store = await Store.create(':memory:');
    try {
      const lifecycle = new WorldLifecycleManager(store, new WorldRegistry(), {} as any);
      const probes = (lifecycle as any).probedAt as Map<string, number>;
      probes.set('old:1', 1);
      probes.set('recent:1', Date.now());
      await lifecycle.sweep(Date.now());
      expect(probes.has('old:1')).toBe(false);
      expect(probes.has('recent:1')).toBe(true);
    } finally { await store.close(); }
  });

  it('inherits one organization execution policy and keeps project overrides sparse', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Infrastructure', ownerUserId: 'owner' }));
    const project = (await store.createProject('Product', {}, organization.id));

    // No CPU or memory by default: Auto sizes a cloud computer (wiki features/auto-computers).
    expect((await store.effectiveProjectConfig(project))).toMatchObject({
      worldProvider: 'worktree', resources: { gpu: 0 },
      network: { unrestricted: true }, hibernateAfterMs: 7 * 24 * 60 * 60 * 1000,
    });
    (await store.createRunnerPool({ id: 'shared', organizationId: organization.id, name: 'Shared', provider: 'daytona',
      mode: 'managed', capacity: { activeWorlds: 10, cpu: 40, memoryMb: 81920, gpu: 0 }, enabled: true }));
    (await store.setOrganizationExecutionPolicy(organization.id, {
      worldProvider: 'daytona', runnerPoolId: 'shared', resources: { cpu: 4, memoryMb: 8192, gpu: 0 },
      network: { unrestricted: false, allowDomains: ['registry.npmjs.org'] },
      monthlyBudgetMicros: 25_000_000, hibernateAfterMs: 24 * 60 * 60 * 1000,
    }));
    expect((await store.effectiveProjectConfig(project))).toMatchObject({
      worldProvider: 'daytona', runnerPoolId: 'shared', resources: { cpu: 4, memoryMb: 8192 },
      network: { unrestricted: false, allowDomains: ['registry.npmjs.org'] },
    });

    const overridden = (await store.setProjectExecutionPolicy(project.id, {
      worldProvider: 'e2b', runnerPoolId: null, monthlyBudgetMicros: 5_000_000,
    }));
    expect(overridden.config).toEqual({ worldProvider: 'e2b', monthlyBudgetMicros: 5_000_000 });
    expect((await store.effectiveProjectConfig(overridden))).toMatchObject({
      worldProvider: 'e2b', resources: { cpu: 4, memoryMb: 8192 }, monthlyBudgetMicros: 5_000_000,
    });
    expect((await store.effectiveProjectConfig(overridden)).runnerPoolId).toBeUndefined();
    await expect((async () => (await store.setProjectExecutionPolicy(project.id, { monthlyBudgetMicros: 30_000_000 })))()).rejects.toThrow(/cannot exceed/);
    expect((await store.setProjectExecutionPolicy(project.id, { worldProvider: null, monthlyBudgetMicros: null })).config).toEqual({});
  });

  it('queues by durable capacity, activates on release, and attributes lease-priced provider cost', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Capacity', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'daytona', runnerPoolId: 'tiny', resources: { cpu: 2, memoryMb: 2048 } }, organization.id));
    (await store.createRunnerPool({ id: 'tiny', organizationId: organization.id, name: 'Tiny', provider: 'daytona', mode: 'managed',
      capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const one = (await createTask(store, project.id, 'One'));
    const two = (await createTask(store, project.id, 'Two'));
    const runners = new RunnerPoolService(store);
    const first = await runners.acquire({ project, taskId: one.id, worldId: one.id, provider: 'daytona', pollMs: 5 });
    const secondPromise = runners.acquire({ project, taskId: two.id, worldId: two.id, provider: 'daytona', priority: 10, pollMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect((await store.listWorldLeases('tiny')).map((lease) => lease.state)).toEqual(['active', 'queued']);
    (await runners.release(first.leaseId, 'daytona'));
    const second = await secondPromise;
    expect((await store.worldLease(second.leaseId)).state).toBe('active');
    (await runners.release(second.leaseId, 'daytona'));
    expect((await store.usageSummary(organization.id)).events).toBe(2);
  });

  it('never mistakes an E2B runner lease for continuously billed sandbox time', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Metering', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await createTask(store, project.id, 'Stale'));
    const runners = new RunnerPoolService(store);
    const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });

    // A real E2B sandbox auto-pauses while a stale karmax lease can remain active
    // for days. Releasing capacity must not turn that wall-clock interval into a
    // provider charge; lifecycle reconciliation records the actual executions.
    (await store.db.prepare('UPDATE world_leases SET acquiredAt=? WHERE id=?')
      .run(Date.now() - 10 * 24 * 60 * 60_000, lease.leaseId));
    (await runners.release(lease.leaseId, 'e2b'));

    expect((await store.usageSummary(organization.id))).toMatchObject({ costMicros: 0, events: 0 });
  });

  it('reclaims setup capacity from terminal tasks and admits the next waiter', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Recovery', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b', runnerPoolId: 'tiny' }, organization.id));
    (await store.createRunnerPool({ id: 'tiny', organizationId: organization.id, name: 'Tiny', provider: 'e2b', mode: 'managed',
      capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const cancelled = (await store.createTask({ projectId: project.id, title: 'Cancelled setup', workflow: 'software-dev',
      workflowVersion: '1.25.0', params: { prompt: 'x' } as any }));
    const next = (await store.createTask({ projectId: project.id, title: 'Next setup', workflow: 'software-dev',
      workflowVersion: '1.25.0', params: { prompt: 'x' } as any }));
    const first = (await store.requestWorldLease({ runnerPoolId: 'tiny', organizationId: organization.id,
      projectId: project.id, taskId: cancelled.id, worldId: cancelled.id }));
    const second = (await store.requestWorldLease({ runnerPoolId: 'tiny', organizationId: organization.id,
      projectId: project.id, taskId: next.id, worldId: next.id }));
    (await store.saveView(cancelled.id, {
      taskId: cancelled.id, title: cancelled.title, workflow: cancelled.workflow, stage: 'cancelled',
      status: 'cancelled', messages: [], actions: [], state: { cancelled: true }, updatedAt: Date.now(),
    }));
    const runners = new RunnerPoolService(store);

    await new WorldLifecycleManager(store, new WorldRegistry(), {} as any, 1_000, undefined, runners).sweep(Date.now());

    expect((await store.worldLease(first.id))?.state).toBe('released');
    expect((await store.worldLease(second.id))?.state).toBe('active');
  });

  it('releases a failed admission reservation when its Temporal heartbeat disappears', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Timed out admission', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b', runnerPoolId: 'tiny' }, organization.id));
    (await store.createRunnerPool({ id: 'tiny', organizationId: organization.id, name: 'Tiny', provider: 'e2b', mode: 'managed',
      capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const runners = new RunnerPoolService(store);
    const heldTask = (await createTask(store, project.id, 'Held'));
    const timedOutTask = (await createTask(store, project.id, 'Timed out'));
    const held = await runners.acquire({ project, taskId: heldTask.id, worldId: heldTask.id, provider: 'e2b' });

    await expect(runners.acquire({ project, taskId: timedOutTask.id, worldId: timedOutTask.id, provider: 'e2b', pollMs: 5,
      heartbeat: () => { throw new Error('NOT_FOUND'); } })).rejects.toThrow('NOT_FOUND');

    expect((await store.worldLeasesForTask(timedOutTask.id))).toEqual([]);
    (await runners.release(held.leaseId, 'e2b'));
  });

  it('reclaims old active capacity from a parked nonterminal world', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Parked recovery', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b', runnerPoolId: 'tiny' }, organization.id));
    (await store.createRunnerPool({ id: 'tiny', organizationId: organization.id, name: 'Tiny', provider: 'e2b', mode: 'managed',
      capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const task = (await store.createTask({ projectId: project.id, title: 'Still working', workflow: 'software-dev',
      workflowVersion: '1.25.0', params: { prompt: 'x' } as any }));
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id } }, project.id));
    (await store.setWorldState(handle, 'parked'));
    const stale = (await store.requestWorldLease({ runnerPoolId: 'tiny', organizationId: organization.id,
      projectId: project.id, taskId: task.id, worldId: task.id }));
    const now = Date.now();
    (await store.db.prepare('UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id=?')
      .run(now - 3 * 60_000, now - 3 * 60_000, stale.id));

    await new WorldLifecycleManager(store, new WorldRegistry(), {} as any, 1_000, undefined,
      new RunnerPoolService(store)).sweep(now);

    expect((await store.worldLease(stale.id))?.state).toBe('released');
  });

  it('reclaims a lease a dead setup attempt left on a ready world, which otherwise never parks (pramana#39)', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Dead setup attempt', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'hetzner' }, organization.id));
    const task = (await createTask(store, project.id, 'Setup retried after a deploy'));
    const runners = new RunnerPoolService(store);
    const now = Date.now();
    const at = async (leaseId: string, time: number) => (await store.db.prepare(
      'UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id=?').run(time, time, leaseId));
    // createWorld's first attempt took a lease, then died with the worker
    // before it could name the lease in a world or release it.
    const dead = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'hetzner' });
    await at(dead.leaseId, now - 15 * 60 * 60_000);
    // The retry took its own and made the world, naming that lease.
    const own = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'hetzner' });
    await at(own.leaseId, now - 10 * 60_000);
    const handle = (await store.registerWorld({ version: 2, kind: 'hetzner', provider: 'hetzner', id: task.id, generation: 1,
      root: '/home/user/karmax', workspaceRoot: '/home/user/karmax', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id, worldLeaseId: own.leaseId } }, project.id));
    (await store.db.prepare('UPDATE world_instances SET createdAt=? WHERE worldId=?').run(now - 8 * 60_000, task.id));
    // Taken once the world existed: an access to it (an artifact, a terminal) or
    // a setup of its next generation still in flight. Neither is dead.
    // Neither is dead while it holds the world (here, a terminal).
    const later = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'hetzner' });
    await at(later.leaseId, now - 5 * 60_000);
    (await store.createExecution({ id: 'terminal', organizationId: organization.id, projectId: project.id,
      taskId: task.id, worldId: task.id, generation: 1, kind: 'terminal', label: 'Terminal', server: false,
      openUrls: [], runnerLeaseId: later.leaseId, state: 'running', heartbeatAt: now, startedAt: now - 5 * 60_000 }));
    const worlds = new WorldRegistry();
    const sweep = () => new WorldLifecycleManager(store, worlds, {} as any, 1_000, undefined, runners).sweep(now);

    // While something works in the world, an unnamed lease may be its: an
    // access opened before a recovery made this generation looks just the same.
    const unpin = await worlds.holdAccess(task.id);
    await sweep();
    expect((await store.worldLease(dead.leaseId))?.state).toBe('active');
    unpin();

    await sweep();
    expect((await store.worldLease(dead.leaseId))?.state).toBe('released');
    expect((await store.worldLease(own.leaseId))?.state).toBe('active');
    expect((await store.worldLease(later.leaseId))?.state).toBe('active');
    // The waiting world's park check counts every other active lease as a user.
    expect((await store.activeWorldLeaseCount(handle.id))).toBe(2);
  });

  it('keeps an old lease a live preview borrows on a ready world', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Borrowed', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await createTask(store, project.id, 'Previewing'));
    const runners = new RunnerPoolService(store);
    const now = Date.now();
    const borrowed = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
    const own = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
    (await store.db.prepare('UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id IN (?,?)')
      .run(now - 60 * 60_000, now - 60 * 60_000, borrowed.leaseId, own.leaseId));
    (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id, worldLeaseId: own.leaseId } }, project.id));
    (await store.createPreviewLease({ id: 'preview-live', organizationId: organization.id, projectId: project.id,
      taskId: task.id, worldId: task.id, generation: 1, port: 3000, public: false, provider: 'e2b',
      runnerLeaseId: borrowed.leaseId, createdBy: 'owner', createdAt: now - 60 * 60_000, expiresAt: now + 60_000 }));

    await new WorldLifecycleManager(store, new WorldRegistry(), {} as any, 1_000, undefined, runners).sweep(now);

    expect((await store.worldLease(borrowed.leaseId))?.state).toBe('active');
    expect((await store.worldLease(own.leaseId))?.state).toBe('active');
  });

  it('keeps a newly admitted wake-up while it marks its parked world ready', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Wake-up grace', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await store.createTask({ projectId: project.id, title: 'Waking', workflow: 'software-dev',
      workflowVersion: '1.25.0', params: { prompt: 'x' } as any }));
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id } }, project.id));
    (await store.setWorldState(handle, 'parked'));
    const runners = new RunnerPoolService(store);
    const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });

    await new WorldLifecycleManager(store, new WorldRegistry(), {} as any, 1_000, undefined, runners).sweep(Date.now());

    expect((await store.worldLease(lease.leaseId))?.state).toBe('active');
    (await runners.release(lease.leaseId, 'e2b'));
  });

  it('preserves old capacity explicitly borrowed by a live preview', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Preview capacity', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await store.createTask({ projectId: project.id, title: 'Finished with preview', workflow: 'software-dev',
      workflowVersion: '1.25.0', params: { prompt: 'x' } as any }));
    (await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'done',
      status: 'done', messages: [], actions: [], state: {}, updatedAt: Date.now() }));
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id } }, project.id));
    const runners = new RunnerPoolService(store);
    const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
    const orphan = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
    const now = Date.now();
    (await store.db.prepare('UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id IN (?,?)')
      .run(now - 3 * 60_000, now - 3 * 60_000, lease.leaseId, orphan.leaseId));
    (await store.createPreviewLease({ id: 'preview-live', organizationId: organization.id, projectId: project.id,
      taskId: task.id, worldId: task.id, generation: 1, port: 3000, public: false, provider: 'e2b',
      runnerLeaseId: lease.leaseId, createdBy: 'owner', createdAt: now - 3 * 60_000, expiresAt: now + 60_000 }));

    const fullRead = vi.spyOn(store, 'getTask').mockImplementation(() => { throw Error('maintenance loaded history'); });
    await new WorldLifecycleManager(store, new WorldRegistry(), {} as any, 1_000, undefined, runners).sweep(now);
    expect(fullRead).not.toHaveBeenCalled();
    fullRead.mockRestore();

    expect((await store.worldLease(lease.leaseId))?.state).toBe('active');
    expect((await store.worldLease(orphan.leaseId))?.state).toBe('released');
    (await runners.release(lease.leaseId, 'e2b'));
    (await store.setWorldState(handle, 'released'));
  });

  it('reconciles provider executions idempotently with actual E2B resources and runtime', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Reconciled', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await store.createTask({ projectId: project.id, title: 'Run', workflow: 'just-do',
      workflowVersion: '1.0.0', params: { prompt: 'x' } as any }));
    (await store.upsertWorldProviderConnection({ organizationId: organization.id, provider: 'e2b',
      credentialHandle: 'test:e2b', enabled: true }));
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true,
      async listUsageEvents() {
        return { events: [{ id: 'execution-1', sandboxId: 'sandbox-1', taskId: task.id,
          startedAt: Date.UTC(2026, 6, 31, 10), endedAt: Date.UTC(2026, 6, 31, 10, 5),
          activeMs: 300_000, cpu: 2, memoryMb: 512 }] };
      } } as any);
    const usage = vi.spyOn(worlds.get('e2b'), 'listUsageEvents');
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);

    const record = vi.spyOn(store, 'recordUsage');
    const hydrate = vi.spyOn(store, 'getTask');
    await lifecycle.sweep(Date.UTC(2026, 6, 31, 10, 6));
    // A process restart still recognizes durable execution IDs without redoing
    // attribution, hydrating conversations, or issuing duplicate writes.
    await new WorldLifecycleManager(store, worlds, {} as any).sweep(Date.UTC(2026, 6, 31, 10, 7));
    expect(record).toHaveBeenCalledTimes(1);
    expect(usage).toHaveBeenLastCalledWith(organization.id, Date.UTC(2026, 6, 31, 9, 6), undefined);
    await lifecycle.sweep(Date.UTC(2026, 7, 1, 10, 7));
    expect(usage).toHaveBeenLastCalledWith(organization.id, undefined, undefined);
    expect(hydrate).not.toHaveBeenCalled();

    // 5 minutes × (2 × $0.000014/vCPU/s + 0.5 × $0.0000045/GiB/s)
    expect((await store.usageSummary(organization.id))).toEqual({
      costMicros: 9_075, events: 1, byKind: { 'world.active': 9_075 },
      incurredCostMicros: 9_075, estimatedCostMicros: 0, activeReservationsMicros: 0,
      byCostClassification: { incurred: 9_075 },
      byFundingSource: { byok: 9_075 }, byProvider: { e2b: 9_075 }, quantities: { second: 300 },
      requests: { total: 0, managed: 0, byok: 0, customer: 0 },
      active: { agentTurns: 0, worlds: 0, executions: 0 },
    });
    expect(JSON.parse((await store.kvGet(`usage-sync:${organization.id}:e2b`))!)).toMatchObject({
      status: 'ready', coverageFrom: Date.UTC(2026, 6, 24, 10, 6), retentionDays: 7,
    });
  });

  it('yields during usage catchup, coalesces sweeps, imports late events, and books another tenant\'s execution to it', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Metered', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', {}, organization.id));
    const task = (await createTask(store, project.id, 'Run'));
    const foreign = (await store.createProject('Foreign', {}, (await store.createOrganization({ name: 'Other', ownerUserId: 'other' })).id));
    const foreignTask = (await createTask(store, foreign.id, 'Other run'));
    (await store.upsertWorldProviderConnection({ organizationId: organization.id, provider: 'e2b', credentialHandle: 'test:e2b', enabled: true }));
    const events = Array.from({ length: 550 }, (_, index) => ({ id: `execution-${index}`, sandboxId: `sandbox-${index}`,
      taskId: index === 0 ? foreignTask.id : task.id, startedAt: 1000, endedAt: 2000, activeMs: 1000, cpu: 1, memoryMb: 512 }));
    const listUsageEvents = vi.fn(async () => ({ events }));
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true, listUsageEvents } as any);
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any);
    const attribution = vi.spyOn(store, 'taskAttribution');
    let recordsAtYield = -1;
    const record = vi.spyOn(store, 'recordUsage');
    const tick = new Promise<void>(resolve => setImmediate(() => { recordsAtYield = record.mock.calls.length; resolve(); }));
    await Promise.all([lifecycle.sweep(), lifecycle.sweep(), tick]);
    expect(listUsageEvents).toHaveBeenCalledTimes(1);
    expect(recordsAtYield).toBeGreaterThan(0);
    expect(recordsAtYield).toBeLessThan(events.length);
    expect(attribution).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0]![0]).toMatchObject({ taskId: foreignTask.id, projectId: foreign.id, organizationId: foreign.organizationId });
    expect(record.mock.calls[1]![0]).toMatchObject({ taskId: task.id, projectId: project.id, organizationId: organization.id });
    expect((await store.recordedUsageEvents(events.map(event => `usage:e2b:${event.id}`))).size).toBe(550);
    expect((await store.recordedUsageEvents([])).size).toBe(0);
    events.push({ ...events[1]!, id: 'late-execution', startedAt: 0, endedAt: 1000 });
    await lifecycle.sweep();
    expect(record).toHaveBeenCalledTimes(551);
    expect((await store.usageSummary(organization.id)).events).toBe(550);
    expect((await store.usageSummary(foreign.organizationId!)).events).toBe(1);
    (await store.close());
  });

  // One E2B account connected to several organizations reports every
  // organization's executions to each of them. Whichever organization's key
  // read the feed first used to claim them all as its own, "unattributed".
  it('books a shared provider account\'s executions to the organization that created each sandbox', async () => {
    const store = (await Store.create(':memory:'));
    const first = (await store.createOrganization({ name: 'First', ownerUserId: 'one' }));
    const second = (await store.createOrganization({ name: 'Second', ownerUserId: 'two' }));
    const firstProject = (await store.createProject('Mine', {}, first.id));
    const secondProject = (await store.createProject('Theirs', {}, second.id));
    const mine = (await createTask(store, firstProject.id, 'Mine'));
    const theirs = (await createTask(store, secondProject.id, 'Theirs'));
    for (const organization of [first, second])
      (await store.upsertWorldProviderConnection({ organizationId: organization.id, provider: 'e2b',
        credentialHandle: `test:e2b:${organization.id}`, enabled: true }));
    const event = (id: string, labels: { taskId?: string; organizationId?: string }) => ({ id, sandboxId: `sandbox-${id}`,
      ...labels, startedAt: 1000, endedAt: 2000, activeMs: 1000, cpu: 2, memoryMb: 2048 });
    const events = [
      event('mine', { taskId: mine.id, organizationId: first.id }),
      // Sandboxes created before the organization label: the task decides.
      event('theirs-legacy', { taskId: theirs.id }),
      // A labelled sandbox outlives its deleted task; its organization is still known.
      event('theirs-deleted', { taskId: 'task_deleted', organizationId: second.id }),
      // Unlabelled and its task is gone: no organization can be shown to own it.
      event('unknown', { taskId: 'task_gone' }),
      event('misbooked', { taskId: theirs.id }),
      event('no-such-organization', { taskId: 'task_other', organizationId: 'org_missing' }),
    ];
    // Booked to the wrong organization by the earlier first-come sync.
    (await store.recordUsage({ id: 'usage:e2b:misbooked', organizationId: first.id, provider: 'e2b', kind: 'world.active',
      quantity: 1, unit: 'second', costMicros: 37, startedAt: 1000, endedAt: 2000, fundingSource: 'byok',
      metadata: { source: 'provider-lifecycle', executionId: 'misbooked', sandboxId: 'sandbox-misbooked' } }));
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true, listUsageEvents: vi.fn(async () => ({ events })) } as any);
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any);

    await lifecycle.sweep(Date.UTC(2026, 9, 8, 12));
    await lifecycle.sweep(Date.UTC(2026, 9, 9, 13));

    const row = async (id: string) => (await store.db.prepare(
      'SELECT organizationId, projectId, taskId FROM usage_events WHERE id=?').get(`usage:e2b:${id}`)) as any;
    expect(await row('mine')).toEqual({ organizationId: first.id, projectId: firstProject.id, taskId: mine.id });
    expect(await row('theirs-legacy')).toEqual({ organizationId: second.id, projectId: secondProject.id, taskId: theirs.id });
    expect(await row('theirs-deleted')).toEqual({ organizationId: second.id, projectId: null, taskId: null });
    expect(await row('misbooked')).toEqual({ organizationId: second.id, projectId: secondProject.id, taskId: theirs.id });
    expect(await row('unknown')).toBeUndefined();
    expect(await row('no-such-organization')).toBeUndefined();
    expect((await store.usageSummary(first.id)).events).toBe(1);
    expect((await store.usageSummary(second.id)).events).toBe(3);
    (await store.close());
  });

  // LT-19: a feed too long for one sweep records what each sweep read and
  // resumes from the provider's offset, so usage always makes progress.
  it('records a long usage feed across sweeps, resuming where each one stopped', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Busy', ownerUserId: 'owner' }));
    (await store.upsertWorldProviderConnection({ organizationId: organization.id, provider: 'e2b', credentialHandle: 'test:e2b', enabled: true }));
    const event = (id: string) => ({ id, sandboxId: id, organizationId: organization.id,
      startedAt: 1000, endedAt: 2000, activeMs: 1000, cpu: 1, memoryMb: 512 });
    const listUsageEvents = vi.fn(async (_organizationId: string, _since?: number, resumeAt?: number) =>
      resumeAt === undefined ? { events: [event('newest')], resumeAt: 100 }
        : resumeAt === 100 ? { events: [event('middle')], resumeAt: 200 } : { events: [event('oldest')] });
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true, listUsageEvents } as any);
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any);
    const started = Date.UTC(2026, 6, 31, 10);
    const sync = async () => JSON.parse((await store.kvGet(`usage-sync:${organization.id}:e2b`))!);
    await lifecycle.sweep(started);
    expect((await store.usageSummary(organization.id)).events).toBe(1);
    expect(await sync()).toMatchObject({ status: 'catching-up', scan: { resumeAt: 100, startedAt: started } });
    await lifecycle.sweep(started + 60_000);
    expect(listUsageEvents).toHaveBeenLastCalledWith(organization.id, undefined, 100);
    await lifecycle.sweep(started + 120_000);
    expect(listUsageEvents).toHaveBeenLastCalledWith(organization.id, undefined, 200);
    expect((await store.usageSummary(organization.id)).events).toBe(3);
    // Coverage runs to when the scan began: later events are read next.
    const done = await sync();
    expect(done).toMatchObject({ status: 'ready', lastSuccessfulAt: started, lastFullScanAt: started });
    expect(done.scan).toBeUndefined();
    await lifecycle.sweep(started + 180_000);
    expect(listUsageEvents).toHaveBeenLastCalledWith(organization.id, started - 60 * 60_000, undefined);
    (await store.close());
  });

  it('fails impossible or provider-mismatched reservations instead of queueing forever', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Limits', ownerUserId: 'owner' }));
    (await store.createRunnerPool({ id: 'daytona-only', organizationId: organization.id, name: 'Daytona', provider: 'daytona',
      mode: 'managed', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
    const runners = new RunnerPoolService(store);
    const wrong = (await store.createProject('Wrong', { worldProvider: 'e2b', runnerPoolId: 'daytona-only' }, organization.id));
    await expect(runners.acquire({ project: wrong, taskId: 'one', worldId: 'one', provider: 'e2b' })).rejects.toThrow(/not e2b/);
    const oversized = (await store.createProject('Large', { worldProvider: 'daytona', runnerPoolId: 'daytona-only',
      resources: { cpu: 4, memoryMb: 2048 } }, organization.id));
    const oversizedTask = (await createTask(store, oversized.id, 'Large'));
    await expect(runners.acquire({ project: oversized, taskId: oversizedTask.id, worldId: oversizedTask.id, provider: 'daytona' })).rejects.toThrow(/exceeds/);
  });

  it('admits model usage idempotently with allowlists, rate limits, and tenant attribution', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Guarded', ownerUserId: 'owner' }));
    const project = (await store.createProject('Product', {}, organization.id));
    const first = (await createTask(store, project.id, 'First'));
    const second = (await createTask(store, project.id, 'Second'));
    (await store.setOrganizationUsagePolicy(organization.id, { allowedModelProviders: ['openai'], allowedModels: ['gpt-approved'],
      maxAgentStartsPerMinute: 2, maxActiveAgentTurns: 1 }));
    await expect((async () => (await store.admitAgentUsage({ id: 'wrong-model', organizationId: organization.id, projectId: project.id,
      taskId: first.id, provider: 'openai', model: 'gpt-other', fundingSource: 'byok', now: 1_000_000 })))()).rejects.toThrow(/not allowed/);
    // A managed turn runs on the compute credit, which bounds it (wiki features/model-gateways): no owner spend cap.
    expect((await store.admitAgentUsage({ id: 'turn-1', organizationId: organization.id, projectId: project.id,
      taskId: first.id, provider: 'openai', model: 'gpt-approved', fundingSource: 'managed', now: 1_000_000 })))
      .toEqual({ reused: false });
    expect((await store.admitAgentUsage({ id: 'turn-1', organizationId: organization.id, projectId: project.id,
      taskId: first.id, provider: 'openai', model: 'gpt-approved', fundingSource: 'managed', now: 1_000_001 })))
      .toEqual({ reused: true });
    await expect((async () => (await store.admitAgentUsage({ id: 'turn-2', organizationId: organization.id, projectId: project.id,
      taskId: second.id, provider: 'openai', model: 'gpt-approved', fundingSource: 'byok', now: 1_000_002 })))()).rejects.toThrow(/active model turn limit/);

    (await store.recordUsage({ id: 'usage:turn-1', organizationId: organization.id, projectId: project.id, taskId: first.id,
      provider: 'openai', kind: 'agent.cost', quantity: 0, unit: 'request', costMicros: 1_000_000,
      fundingSource: 'managed', costClassification: 'incurred', startedAt: 1_000_000, endedAt: 1_000_000 }));
    (await store.finishUsageAdmission('turn-1', true, 1_000_010));
    await expect((async () => (await store.admitAgentUsage({ id: 'turn-1', organizationId: organization.id, projectId: project.id,
      taskId: first.id, provider: 'openai', model: 'gpt-approved', fundingSource: 'managed', now: 1_000_011 })))()).rejects.toThrow(/already completed/);
    expect((await store.admitAgentUsage({ id: 'turn-2', organizationId: organization.id, projectId: project.id,
      taskId: second.id, provider: 'openai', model: 'gpt-approved', fundingSource: 'byok', now: 1_000_012 })))
      .toEqual({ reused: false });
    await expect((async () => (await store.admitAgentUsage({ id: 'turn-3', organizationId: organization.id, projectId: project.id,
      taskId: first.id, provider: 'openai', model: 'gpt-approved', fundingSource: 'byok', now: 1_000_013 })))()).rejects.toThrow(/rate limit/);

    expect((await store.usageSummary(organization.id, 0, 2_000_000))).toMatchObject({
      costMicros: 1_000_000, byFundingSource: { managed: 1_000_000 },
      incurredCostMicros: 1_000_000, estimatedCostMicros: 0,
      byProvider: { openai: 1_000_000 }, active: { agentTurns: 1 },
    });
  });

  it('releases failures, and makes retries and completion idempotent', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Retry safe', ownerUserId: 'owner' }));
    const project = (await store.createProject('Product', {}, organization.id));
    const task = (await createTask(store, project.id, 'Retry'));
    (await store.setOrganizationUsagePolicy(organization.id, { maxActiveAgentTurns: 1 }));
    const admission = { id: 'stable-turn', organizationId: organization.id, projectId: project.id,
      taskId: task.id, provider: 'openai', model: 'gpt-test', fundingSource: 'managed' as const, now: 1_000_000 };
    expect((await store.admitAgentUsage(admission))).toEqual({ reused: false });
    const concurrent = (await createTask(store, project.id, 'Concurrent'));
    await expect((async () => (await store.admitAgentUsage({ ...admission, id: 'concurrent-turn', taskId: concurrent.id,
      now: 1_000_001 })))()).rejects.toThrow(/active model turn limit/);
    (await store.finishUsageAdmission(admission.id, false, 1_000_001));
    expect((await store.usageSummary(organization.id, 0, 2_000_000))).toMatchObject({ active: { agentTurns: 0 } });
    expect((await store.admitAgentUsage({ ...admission, now: 1_000_002 }))).toEqual({ reused: true });
    expect((await store.admitAgentUsage({ ...admission, now: 1_000_003 }))).toEqual({ reused: true });
    (await store.finishUsageAdmission(admission.id, true, 1_000_004));
    await expect((async () => (await store.admitAgentUsage({ ...admission, now: 1_000_005 })))()).rejects.toThrow(/already completed/);
    expect((await store.usageSummary(organization.id, 0, 2_000_000))).toMatchObject({ activeReservationsMicros: 0, active: { agentTurns: 0 } });
  });

  it('keeps hosted remote execution BYOK by default and refuses centrally funded pools', async () => {
    const previous = process.env.KARMAX_DEPLOYMENT;
    delete process.env.KARMAX_DEPLOYMENT;
    try {
      const store = (await Store.create(':memory:', { hosted: true }));
      const organization = (await store.createOrganization({ name: 'BYOK', ownerUserId: 'owner' }));
      const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
      const task = (await createTask(store, project.id, 'Run'));
      const runners = new RunnerPoolService(store);
      (await store.createRunnerPool({ id: `${organization.id}:managed-e2b`, organizationId: organization.id,
        name: 'Legacy managed E2B', provider: 'e2b', mode: 'managed',
        capacity: { activeWorlds: 1, cpu: 40, memoryMb: 81920, gpu: 0 }, enabled: true }));
      const pool = (await runners.ensureDefaultPool(project, 'e2b'));
      expect(pool).toMatchObject({ mode: 'customer', provider: 'e2b', name: 'E2B · organization BYOK' });
      (await store.setOrganizationUsagePolicy(organization.id, { maxRemoteStartsPerMinute: 1, maxActiveAgentTurns: 1 }));
      const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
      const queuedTask = (await createTask(store, project.id, 'Queued'));
      const queued = (await store.requestWorldLease({ runnerPoolId: pool.id, organizationId: organization.id,
        projectId: project.id, taskId: queuedTask.id, worldId: queuedTask.id }));
      expect(queued.acquired).toBe(false);
      (await runners.release(lease.leaseId, 'e2b'));
      expect((await store.worldLease(queued.id)).state).toBe('queued');

      (await store.createRunnerPool({ id: 'resold-e2b', organizationId: organization.id, name: 'Resold', provider: 'e2b',
        mode: 'managed', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true }));
      const blocked = (await store.createProject('Blocked', { worldProvider: 'e2b', runnerPoolId: 'resold-e2b' }, organization.id));
      const blockedTask = (await createTask(store, blocked.id, 'Blocked'));
      await expect(runners.acquire({ project: blocked, taskId: blockedTask.id, worldId: blockedTask.id, provider: 'e2b' }))
        .rejects.toThrow(/centrally funded remote sandbox pools are not enabled/);
    } finally {
      if (previous === undefined) delete process.env.KARMAX_DEPLOYMENT;
      else process.env.KARMAX_DEPLOYMENT = previous;
    }
  });

  it('uses hosted plan concurrency as BYOK world capacity and admits queued setup on upgrade', async () => {
    const store = (await Store.create(':memory:', { hosted: true }));
    const organization = (await store.createOrganization({ name: 'Plan worlds', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    (await store.createRunnerPool({ id: 'customer-e2b', organizationId: organization.id, name: 'Customer E2B', provider: 'e2b',
      mode: 'customer', capacity: { activeWorlds: 20, cpu: 1, memoryMb: 128, gpu: 0 }, enabled: true }));
    const lease = async (title: string) => {
      const task = (await createTask(store, project.id, title));
      return (await store.requestWorldLease({ runnerPoolId: 'customer-e2b', organizationId: organization.id,
        projectId: project.id, taskId: task.id, worldId: task.id, cpu: 8, memoryMb: 16_384, gpu: 1 }));
    };

    const freeActive = (await __asyncCollections.from({ length: 5 }, async (_, index) => (await lease(`Free active ${index + 1}`))));
    const freeQueued = (await lease('Free queued'));
    expect(freeActive.every((candidate) => candidate.acquired)).toBe(true);
    expect(freeQueued.acquired).toBe(false);

    (await store.setOrganizationPlan(organization.id, 'individual'));
    expect((await store.getRunnerPool('customer-e2b'))?.capacity.activeWorlds).toBe(10);
    expect((await store.worldLease(freeQueued.id)).state).toBe('active');
    const individualActive = (await __asyncCollections.from({ length: 4 }, async (_, index) => (await lease(`Individual active ${index + 7}`))));
    const overflow = (await lease('Individual queued'));
    expect(individualActive.every((candidate) => candidate.acquired)).toBe(true);
    expect(overflow.acquired).toBe(false);

    // A downgrade does not destroy running customer sandboxes. The queued world
    // stays queued until enough existing work parks or finishes.
    (await store.setOrganizationPlan(organization.id, 'free'));
    expect((await store.getRunnerPool('customer-e2b'))?.capacity.activeWorlds).toBe(5);
    expect((await store.worldLease(overflow.id)).state).toBe('queued');
    for (const active of freeActive) (await store.releaseWorldLease(active.id));
    expect((await store.worldLease(overflow.id)).state).toBe('queued');
    (await store.releaseWorldLease(freeQueued.id));
    expect((await store.worldLease(overflow.id)).state).toBe('active');
  });

  it('adds five hosted Team world slots when an additional user joins', async () => {
    const store = (await Store.create(':memory:', { hosted: true }));
    const organization = (await store.createOrganization({ name: 'Growing Team', ownerUserId: 'owner' }));
    (await store.setOrganizationPlan(organization.id, 'team'));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    (await store.createRunnerPool({ id: 'team-e2b', organizationId: organization.id, name: 'Team E2B', provider: 'e2b',
      mode: 'customer', capacity: { activeWorlds: 20, cpu: 1, memoryMb: 128, gpu: 0 }, enabled: true }));
    const lease = async (index: number) => {
      const task = (await createTask(store, project.id, `World ${index}`));
      return (await store.requestWorldLease({ runnerPoolId: 'team-e2b', organizationId: organization.id,
        projectId: project.id, taskId: task.id, worldId: task.id }));
    };

    const initial = (await __asyncCollections.from({ length: 21 }, async (_, index) => (await lease(index))));
    expect(initial.slice(0, 20).every((candidate) => candidate.acquired)).toBe(true);
    expect(initial[20]!.acquired).toBe(false);

    (await store.setOrganizationMembership(organization.id, 'second', 'member'));
    expect((await store.organizationEntitlements(organization.id)).maxActiveAgentRuns).toBe(25);
    expect((await store.getRunnerPool('team-e2b'))?.capacity.activeWorlds).toBe(25);
    expect((await store.worldLease(initial[20]!.id)).state).toBe('active');
  });

  it('accounts non-workflow access and reparks a remote world when the last accessor leaves', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Access', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await store.createTask({ projectId: project.id, title: 'Inspect', workflow: 'just-do',
      workflowVersion: '1.0.0', params: { prompt: 'x' } as any }));
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id } }, project.id)) as any;
    let parked = 0;
    const world = { handle, listFiles: async () => [], readFile: async () => '', readFileBuffer: async () => Buffer.alloc(0),
      writeFile: async () => {}, exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      startProcess: async () => { throw new Error('unused'); }, openPty: async () => { throw new Error('unused'); },
      destroy: async () => {} } as any;
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', capabilities: { remote: true }, parkable: true, open: async () => world,
      park: async () => { parked++; return handle; }, status: async () => parked ? 'parked' : 'ready' } as any);
    const accessService = new WorldAccessService(store, worlds, new RunnerPoolService(store));
    const access = await accessService.open(task.id, handle);
    expect((await store.activeWorldLeaseCount(task.id))).toBe(1);
    const borrowed = await accessService.open(task.id, handle);
    expect(borrowed.runnerLeaseId).toBeUndefined();
    await access.release();
    expect((await store.activeWorldLeaseCount(task.id))).toBe(0);
    expect(parked).toBe(0);
    await borrowed.release();
    expect(parked).toBe(1);
    expect((await store.worldState(task.id))).toBe('parked');
  });

  it('hibernates parked worlds only after a portable checkpoint exists', async () => {
    const store = (await Store.create(':memory:'));
    const project = (await store.createProject('Lifecycle', { hibernateAfterMs: 0 }));
    const worlds = new WorldRegistry();
    const world = await worlds.create('memory', { taskId: 'world-1', base: 'main' });
    world.handle.meta = { projectId: project.id };
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    (await store.saveWorldCheckpoint({ id: 'checkpoint-1', worldId: world.handle.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() }));
    (await store.setWorldState(world.handle, 'parked'));
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(1);
    expect((await store.worldState(world.handle.id))).toBe('hibernated');
  });

  it('moves a parked world to a machine of its task\'s new size at once', async () => {
    const store = (await Store.create(':memory:'));
    // Hibernation is a week away: only the resize can explain an early one.
    const project = (await store.createProject('Resize', { resources: { cpu: 2, memoryMb: 2048 } }));
    const worlds = new WorldRegistry();
    const task = await store.createTask({ projectId: project.id, title: 'Out of disk', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x' } });
    const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
    world.handle.meta = { projectId: project.id, computer: { cpu: 2, memoryMb: 2048 } };
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    (await store.saveWorldCheckpoint({ id: 'checkpoint-r', worldId: world.handle.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() }));
    (await store.setWorldState(world.handle, 'parked'));
    const notices: string[] = [];
    const lifecycle = new WorldLifecycleManager(store, worlds, { addNotice: async (_id: string, text: string) => { notices.push(text); } } as any, 1_000);
    // Same size: nothing happens.
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(0);
    expect((await store.worldState(world.handle.id))).toBe('parked');
    await store.patchTaskParams(task.id, { computer: { diskGb: 50 } });
    expect(await lifecycle.sweep(Date.now() + 1)).toBe(1);
    expect((await store.worldState(world.handle.id))).toBe('hibernated');
    expect(notices).toEqual([expect.stringContaining('resized to 2 CPU · 2 GB · 50 GB disk')]);
    expect((await store.eventsOfType(task.id, 'world.hibernated')).at(-1)?.payload).toMatchObject({
      resize: { from: { cpu: 2, memoryMb: 2048 }, to: { cpu: 2, memoryMb: 2048, diskGb: 50 } } });
  });

  it('never hibernates a world holding proposed output that is not saved yet', async () => {
    const store = (await Store.create(':memory:'));
    const project = (await store.createProject('Unsaved', { hibernateAfterMs: 0 }));
    const worlds = new WorldRegistry();
    const task = await store.createTask({ projectId: project.id, title: 'Build data', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'build it' } });
    const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
    world.handle.meta = { projectId: project.id };
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    (await store.saveWorldCheckpoint({ id: 'checkpoint-u', worldId: world.handle.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() }));
    const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
      name: 'Raw data', driver: 'object-tree@1', target: { kind: 'path', path: 'raw_data' }, access: 'read', isolation: 'fork',
      source: { candidate: true }, credentialHandles: [], publish: 'discard', enabled: false });
    await store.createResourceCandidate({ organizationId: project.organizationId!, projectId: project.id, taskId: task.id,
      worldId: world.handle.id, worldGeneration: 1, attachmentId: attachment.id, sourceKind: 'path', sourcePath: 'raw_data' });
    (await store.setWorldState(world.handle, 'parked'));
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    await lifecycle.sweep(Date.now() + 1);
    // Hibernating would keep the checkpoint, which never holds ignored output like this.
    expect((await store.worldState(world.handle.id))).toBe('parked');
  });

  it('marks an active world degraded when the provider reports its sandbox missing', async () => {
    const store = (await Store.create(':memory:'));
    const project = (await store.createProject('Reconcile', {}));
    const worlds = new WorldRegistry();
    // Replace the built-in provider with one whose control plane lost the sandbox.
    worlds.register({ kind: 'e2b', parkable: true, async probe() { return 'missing'; } } as any);
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: 'task-reconcile', generation: 1,
      root: '/w', workspaceRoot: '/w', branch: 'tavya/task-reconcile', base: 'main', meta: {} }, project.id));
    expect(handle.generation).toBe(1);
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    await lifecycle.sweep(Date.now() + 60 * 60_000);
    expect((await store.worldState('task-reconcile'))).toBe('degraded');
  });

  it('leaves ready worlds alone when the provider has no probe or cannot say', async () => {
    const store = (await Store.create(':memory:'));
    const project = (await store.createProject('Local', {}));
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true, async probe() { return undefined; } } as any);
    (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: 'task-unknown', generation: 1,
      root: '/w', workspaceRoot: '/w', branch: 'tavya/task-unknown', base: 'main', meta: {} }, project.id));
    (await store.registerWorld({ version: 2, kind: 'memory', provider: 'memory', id: 'task-local', generation: 1,
      root: '/w', workspaceRoot: '/w', branch: 'tavya/task-local', base: 'main', meta: {} }, project.id));
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    await lifecycle.sweep(Date.now() + 60 * 60_000);
    expect((await store.worldState('task-unknown'))).toBe('ready');
    expect((await store.worldState('task-local'))).toBe('ready');
  });

  /**
   * Daytona is created with `autoDeleteInterval: -1`, which switches the
   * provider's own reaper OFF on the explicit promise that karmax reaps
   * instead. That promise had no implementation — `listSandboxes` was written
   * on both providers and never called — so a sandbox whose task was deleted
   * before `destroyWorld` ran billed forever with nothing collecting it.
   */
  it('reaps a remote sandbox whose task is gone, and never one it cannot attribute', async () => {
    const store = (await Store.create(':memory:'));
    const project = (await store.createProject('Orphans', {}));
    const live = (await store.createTask({ projectId: project.id, title: 'Live', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' } as any }));
    (await store.registerWorld({ version: 2, kind: 'daytona', provider: 'daytona', id: live.id, generation: 1,
      root: '/w', workspaceRoot: '/w', branch: `tavya/${live.id}`, base: 'main', sealedProviderRef: 'sb-live', meta: {} }, project.id));
    const destroyed: string[] = [];
    const ref = (sandboxId: string, taskId?: string) => ({
      sandboxId, ...(taskId ? { taskId } : {}),
      matches: (handle: any) => handle.sealedProviderRef === sandboxId,
      destroy: async () => { destroyed.push(sandboxId); },
    });
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'daytona', parkable: true,
      async listSandboxes() {
        return [
          ref('sb-orphan', 'task-deleted-long-ago'), // task row gone → reap
          ref('sb-live', live.id),                   // its task's registered world → keep
          ref('sb-unlabelled'),                      // unattributable → never touch
        ];
      } } as any);

    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    const fullRead = vi.spyOn(store, 'getTask').mockImplementation(() => { throw Error('reaper loaded history'); });
    await lifecycle.sweep(Date.now());
    expect(fullRead).not.toHaveBeenCalled();
    fullRead.mockRestore();

    expect(destroyed).toEqual(['sb-orphan']);
    expect((await store.auditSince(0)).some((e: { action: string }) => e.action === 'world.orphanReaped')).toBe(true);
  });

  it('reaps duplicate provider allocations after one sandbox is durably registered', async () => {
    const store = (await Store.create(':memory:'));
    const project = (await store.createProject('Duplicate recovery', {}));
    const task = (await store.createTask({ projectId: project.id, title: 'Live', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' } as any }));
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/w', workspaceRoot: '/w', branch: `tavya/${task.id}`, base: 'main', sealedProviderRef: 'sealed-current',
      meta: {} }, project.id));
    const destroyed: string[] = [];
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true,
      async listSandboxes() {
        return [
          { sandboxId: 'current', taskId: task.id,
            matches: (candidate: any) => candidate.sealedProviderRef === handle.sealedProviderRef,
            destroy: async () => { destroyed.push('current'); } },
          { sandboxId: 'duplicate', taskId: task.id, matches: () => false,
            destroy: async () => { destroyed.push('duplicate'); } },
        ];
      } } as any);

    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    await lifecycle.sweep(Date.now());

    expect(destroyed).toEqual(['duplicate']);
    expect((await store.auditSince(0)).find((event: any) => event.detail?.sandboxId === 'duplicate')?.detail)
      .toMatchObject({ reason: 'duplicate' });
  });

  it('keeps sweeping after one provider control plane fails', async () => {
    const store = (await Store.create(':memory:'));
    const destroyed: string[] = [];
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true, async listSandboxes() { throw new Error('control plane down'); } } as any);
    worlds.register({ kind: 'daytona', parkable: true,
      async listSandboxes() {
        return [{ sandboxId: 'sb-2', taskId: 'gone', destroy: async () => { destroyed.push('sb-2'); } }];
      } } as any);
    const lifecycle = new WorldLifecycleManager(store, worlds, {} as any, 1_000);
    await expect(lifecycle.sweep(Date.now())).resolves.toBeDefined();
    expect(destroyed).toEqual(['sb-2']);
  });

  it('enumerates every organization-scoped provider connection during orphan cleanup', async () => {
    const store = (await Store.create(':memory:'));
    const first = (await store.createOrganization({ name: 'First tenant', ownerUserId: 'owner-1' }));
    const second = (await store.createOrganization({ name: 'Second tenant', ownerUserId: 'owner-2' }));
    for (const organization of [first, second]) (await store.upsertWorldProviderConnection({
      organizationId: organization.id, provider: 'e2b', credentialHandle: `key:${organization.id}`, enabled: true,
    }));
    const scopes: Array<string | undefined> = [];
    const destroyed: string[] = [];
    const worlds = new WorldRegistry();
    worlds.register({ kind: 'e2b', parkable: true,
      async listSandboxes(organizationId?: string) {
        scopes.push(organizationId);
        return [{ sandboxId: `gone:${organizationId}`, taskId: `deleted:${organizationId}`,
          destroy: async () => { destroyed.push(`gone:${organizationId}`); } }];
      } } as any);

    await new WorldLifecycleManager(store, worlds, {} as any, 1_000).sweep(Date.now());

    expect(scopes).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(destroyed).toEqual(expect.arrayContaining([`gone:${first.id}`, `gone:${second.id}`]));
  });

  it('releases runner capacity held by an execution lost during failover', async () => {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Recovery', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b' }, organization.id));
    const task = (await createTask(store, project.id, 'Recover'));
    const runners = new RunnerPoolService(store);
    const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
    (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main', meta: {} }, project.id));
    (await store.createExecution({ id: 'execution-1', organizationId: organization.id, projectId: project.id,
      taskId: task.id, worldId: task.id, generation: 1, kind: 'terminal', label: 'Terminal',
      server: false, openUrls: [], runnerLeaseId: lease.leaseId, state: 'running', heartbeatAt: 1, startedAt: 1 }));
    const lifecycle = new WorldLifecycleManager(store, new WorldRegistry(), {} as any, 1_000, undefined, runners);
    await lifecycle.sweep(3 * 60_000);
    expect((await store.execution('execution-1'))?.state).toBe('lost');
    expect((await store.worldLease(lease.leaseId))?.state).toBe('released');
  });
});

// A world's extra leases (2026-11-04). Two leaks held E2B capacity for good
// because no rule applied: task #779's ready world had a second lease, admitted
// in the same millisecond as the one its handle names, which then kept the
// world from ever parking (3.5 days, released by hand); task #817's degraded
// world had 23 leases its nested restores took, newer than its snapshot. A lease
// nothing names is not necessarily dead, though: terminals, review actions,
// previews, desktops, dedicated access and a setup or restore in flight all hold
// one their world's handle never names. Each of those must survive.
describe('a world\'s extra leases', () => {
  const now = Date.now();
  const STALE = now - 5 * 60_000;

  async function world(state: 'ready' | 'degraded', options: { owner?: 'active' | 'released'; worlds?: WorldRegistry } = {}) {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Extra leases', ownerUserId: 'owner' }));
    // 2 GB each, chosen: 24 leases fit the pool (Auto would give 4 GB).
    const project = (await store.createProject('Cloud', { worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 2048 } }, organization.id));
    const task = (await createTask(store, project.id, 'Working'));
    (await store.createRunnerPool({ id: `${organization.id}:managed-e2b`, organizationId: organization.id, name: 'E2B', provider: 'e2b',
      mode: 'customer', capacity: { activeWorlds: 40, cpu: 80, memoryMb: 81_920, gpu: 0 }, enabled: true }));
    const runners = new RunnerPoolService(store);
    const age = async (leaseId: string, time = STALE) => (await store.db.prepare(
      'UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id=?').run(time, time, leaseId));
    const own = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
    await age(own.leaseId, now - 60 * 60_000);
    if (options.owner === 'released') (await store.releaseWorldLease(own.leaseId));
    const handle = (await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1,
      root: '/workspace', workspaceRoot: '/workspace', branch: `tavya/${task.id}`, base: 'main',
      meta: { projectId: project.id, worldLeaseId: own.leaseId } }, project.id)) as any;
    // Made before any extra lease, so the dead-setup rule never applies.
    (await store.db.prepare('UPDATE world_instances SET createdAt=?, updatedAt=? WHERE worldId=?').run(now - 50 * 60_000, now - 50 * 60_000, task.id));
    (await store.setWorldState(handle, state));
    const worlds = options.worlds ?? new WorldRegistry();
    const extra = async (time = STALE) => {
      const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'e2b' });
      await age(lease.leaseId, time);
      return lease.leaseId;
    };
    const sweep = () => new WorldLifecycleManager(store, worlds, {} as any, 1_000, undefined, runners).sweep(now);
    const state_ = async (leaseId: string) => (await store.worldLease(leaseId))?.state;
    return { store, organization, project, task, runners, handle, own: own.leaseId, worlds, extra, sweep, state: state_ };
  }

  it('releases a second lease on a ready world whose handle names another, live one (task #779)', async () => {
    const w = await world('ready');
    const leaked = await w.extra();
    await w.sweep();
    expect(await w.state(leaked)).toBe('released');
    expect(await w.state(w.own)).toBe('active');
    // Its park check now sees the world's own lease alone, so it parks again.
    expect(await w.store.activeWorldLeaseCount(w.task.id)).toBe(1);
  });

  it('releases the leases dead restores left on a degraded world, newer than its snapshot (task #817)', async () => {
    const w = await world('degraded', { owner: 'released' });
    const leaked = await __asyncCollections.map(Array.from({ length: 23 }), () => w.extra());
    await w.sweep();
    for (const lease of leaked) expect(await w.state(lease)).toBe('released');
    expect(await w.store.activeWorldLeaseCount(w.task.id)).toBe(0);
  });

  it('keeps an extra lease while nothing says whom it belongs to on a ready world without a live lease of its own', async () => {
    // A world is ready but its handle names no live lease: the unnamed lease
    // may be the only thing running it, so it is not "extra".
    const w = await world('ready', { owner: 'released' });
    const lease = await w.extra();
    await w.sweep();
    expect(await w.state(lease)).toBe('active');
  });

  it('keeps a lease admitted moments ago, before its opener could record what holds it', async () => {
    for (const state of ['ready', 'degraded'] as const) {
      const w = await world(state);
      const lease = await w.extra(now - 30_000);
      await w.sweep();
      expect(await w.state(lease)).toBe('active');
    }
  });

  for (const kind of ['terminal', 'review-action', 'command'] as const) {
    it(`keeps the lease of a running ${kind} execution (unpublished, as long-lived as its process)`, async () => {
      for (const state of ['ready', 'degraded'] as const) {
        const w = await world(state);
        const lease = await w.extra(now - 6 * 60 * 60_000);
        (await w.store.createExecution({ id: `execution-${kind}`, organizationId: w.organization.id, projectId: w.project.id,
          taskId: w.task.id, worldId: w.task.id, generation: 1, kind, label: kind, server: kind === 'review-action',
          openUrls: [], runnerLeaseId: lease, state: 'running', heartbeatAt: now, startedAt: now - 6 * 60 * 60_000 }));
        await w.sweep();
        expect(await w.state(lease)).toBe('active');
        expect(await w.state(w.own)).toBe('active');
      }
    });
  }

  for (const [label, port] of [['preview', 3000], ['desktop', 6080]] as const) {
    it(`keeps the lease of a live ${label} (unpublished, up to a day)`, async () => {
      for (const state of ['ready', 'degraded'] as const) {
        const w = await world(state);
        const lease = await w.extra(now - 60 * 60_000);
        (await w.store.createPreviewLease({ id: `${label}-live`, organizationId: w.organization.id, projectId: w.project.id,
          taskId: w.task.id, worldId: w.task.id, generation: 1, port, public: false, provider: 'e2b',
          runnerLeaseId: lease, createdBy: 'owner', createdAt: now - 60 * 60_000, expiresAt: now + 60_000 }));
        await w.sweep();
        expect(await w.state(lease)).toBe('active');
      }
    });
  }

  it('keeps the lease of dedicated access (a desktop, a local checkout\'s publish) for as long as it is open', async () => {
    const worlds = accessRegistry();
    const w = await world('ready', { worlds });
    const access = await new WorldAccessService(w.store, worlds, w.runners).open(w.task.id, w.handle, { dedicated: true });
    expect(access.runnerLeaseId).toBeDefined();
    (await w.store.db.prepare('UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id=?').run(STALE, STALE, access.runnerLeaseId));
    await w.sweep();
    expect(await w.state(access.runnerLeaseId!)).toBe('active');
    await access.release(false);
    expect(await w.state(access.runnerLeaseId!)).toBe('released');
    expect(await w.state(w.own)).toBe('active');
  });

  it('keeps the lease of any access pinned to the world (an artifact, an MCP read) while it is open', async () => {
    const w = await world('degraded', { owner: 'released' });
    const lease = await w.extra();
    const unpin = await w.worlds.holdAccess(w.task.id);
    await w.sweep();
    expect(await w.state(lease)).toBe('active');
    unpin();
    await w.sweep();
    expect(await w.state(lease)).toBe('released');
  });

  it('keeps the lease of a setup or restore in flight, however long it runs, and frees it once that died', async () => {
    const w = await world('degraded', { owner: 'released' });
    // A restore took its lease, then provisions and restores project data
    // (an hour for some projects) under the world's operation, naming the
    // lease only in the generation it registers at the end.
    const lease = await w.extra(now - 45 * 60_000);
    let finish!: () => void;
    const restoring = w.worlds.withOperation(w.task.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    await w.sweep();
    expect(await w.state(lease)).toBe('active');
    finish();
    await restoring;
    // It died without naming or releasing it (a worker restart, a deploy).
    await w.sweep();
    expect(await w.state(lease)).toBe('released');
  });

  it('sees a setup, restore or access another process of the host holds (shared world coordination)', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-coordination-'));
    try {
      const lifecycle = new WorldRegistry({ coordinationDirectory: directory });
      const worker = new WorldRegistry({ coordinationDirectory: directory });
      const w = await world('degraded', { owner: 'released', worlds: lifecycle });
      const restore = await w.extra(now - 45 * 60_000);
      let finish!: () => void;
      const restoring = worker.withOperation(w.task.id, () => new Promise<void>((resolve) => { finish = resolve; }));
      await vi.waitFor(async () => expect(await lifecycle.inUse(w.task.id)).toBe(true));
      await w.sweep();
      expect(await w.state(restore)).toBe('active');
      finish();
      await restoring;
      const unpin = await worker.holdAccess(w.task.id);
      await w.sweep();
      expect(await w.state(restore)).toBe('active');
      unpin();
      await w.sweep();
      expect(await w.state(restore)).toBe('released');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('never releases the lease the world\'s handle names', async () => {
    const w = await world('degraded');
    await w.sweep();
    expect(await w.state(w.own)).toBe('active');
  });
});

// A setup cut short (pramana #316, 2026-12-23). Its setup on managed Google
// Cloud was cut by a deploy before it registered a world: the reaper kept the
// machine because its task lived and had no world (which it took for a setup
// in flight), and no lease rule applied to a live task with no world, so the
// 16-CPU machine billed ~8 h while later setups ran on AWS, and its lease (and
// a later cut run's) stayed active. What is in flight is what holds the task's
// operation (createWorld makes and registers its machine under it, on any
// process of the host): that, not the absence of a world, spares a machine.
describe('a setup cut short', () => {
  const now = Date.now();

  async function cutSetup(options: { worlds?: WorldRegistry } = {}) {
    const store = (await Store.create(':memory:'));
    const organization = (await store.createOrganization({ name: 'Cut setups', ownerUserId: 'owner' }));
    const project = (await store.createProject('Cloud', { worldProvider: 'any' as any, resources: { cpu: 2, memoryMb: 2048 } }, organization.id));
    const task = (await createTask(store, project.id, 'Setup cut by a deploy'));
    (await store.createRunnerPool({ id: 'pool', organizationId: organization.id, name: 'Pool', provider: 'gcp',
      mode: 'customer', capacity: { activeWorlds: 40, cpu: 80, memoryMb: 81_920, gpu: 0 }, enabled: true }));
    const lease = async (age: number) => {
      const requested = await store.requestWorldLease({ runnerPoolId: 'pool', organizationId: organization.id,
        projectId: project.id, taskId: task.id, worldId: task.id });
      (await store.db.prepare('UPDATE world_leases SET createdAt=?, acquiredAt=? WHERE id=?').run(now - age, now - age, requested.id));
      return requested.id;
    };
    const destroyed: string[] = [];
    // A VM provider's listing: a machine matches only a handle of its own kind (vm/provider.ts).
    const machine = (kind: string, sandboxId: string) => ({ sandboxId, taskId: task.id,
      matches: (handle: any) => handle.kind === kind && handle.sealedProviderRef === sandboxId,
      destroy: async () => { destroyed.push(sandboxId); } });
    const listed: { gcp: Array<ReturnType<typeof machine>>; aws: Array<ReturnType<typeof machine>> } = { gcp: [], aws: [] };
    const worlds = options.worlds ?? new WorldRegistry();
    for (const kind of ['gcp', 'aws'] as const)
      worlds.register({ kind, parkable: true, capabilities: { remote: true }, async listSandboxes() { return listed[kind]; } } as any);
    const runners = new RunnerPoolService(store);
    const sweep = (at = now) => new WorldLifecycleManager(store, worlds, {} as any, 1_000, undefined, runners).sweep(at);
    const state = async (leaseId: string) => (await store.worldLease(leaseId))?.state;
    const audit = async () => (await store.auditSince(0)).filter((event: any) => event.action === 'world.orphanReaped');
    return { store, project, task, worlds, listed, machine, destroyed, lease, sweep, state, audit };
  }

  it('destroys the machine of a setup that died before registering a world, on whichever provider it ran', async () => {
    const s = await cutSetup();
    s.listed.gcp.push(s.machine('gcp', 'kx-gcp-cut'));
    await s.sweep();
    expect(s.destroyed).toEqual(['kx-gcp-cut']);
    expect((await s.audit())[0]?.detail).toMatchObject({ provider: 'gcp', sandboxId: 'kx-gcp-cut', taskId: s.task.id,
      reason: 'setup-interrupted' });
  });

  it('destroys it too once a later setup registered its world on another provider', async () => {
    const s = await cutSetup();
    s.listed.gcp.push(s.machine('gcp', 'kx-gcp-cut'));
    s.listed.aws.push(s.machine('aws', 'i-aws-live'));
    (await s.store.registerWorld({ version: 2, kind: 'aws', provider: 'aws', id: s.task.id, generation: 1,
      root: '/home/user', workspaceRoot: '/home/user', branch: `tavya/${s.task.id}`, base: 'main',
      sealedProviderRef: 'i-aws-live', meta: {} }, s.project.id));
    await s.sweep();
    expect(s.destroyed).toEqual(['kx-gcp-cut']);
  });

  it('never touches the machine of a setup in flight, nor waits for it, and reaps it once that setup died', async () => {
    const s = await cutSetup();
    s.listed.gcp.push(s.machine('gcp', 'kx-gcp-making'));
    // createWorld makes its machine and registers it under the task's operation.
    let die!: () => void;
    const setup = s.worlds.withOperation(s.task.id, () => new Promise<void>((resolve) => { die = resolve; }));
    const started = Date.now();
    await s.sweep();
    // It skipped the busy task instead of waiting out the operation (30 s a task).
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(s.destroyed).toEqual([]);
    die();
    await setup;
    await s.sweep();
    expect(s.destroyed).toEqual(['kx-gcp-making']);
  });

  it('never touches a machine the setup in flight registered meanwhile', async () => {
    const s = await cutSetup();
    s.listed.gcp.push(s.machine('gcp', 'kx-gcp-made'));
    (await s.store.registerWorld({ version: 2, kind: 'gcp', provider: 'gcp', id: s.task.id, generation: 1,
      root: '/home/user', workspaceRoot: '/home/user', branch: `tavya/${s.task.id}`, base: 'main',
      sealedProviderRef: 'kx-gcp-made', meta: {} }, s.project.id));
    await s.sweep();
    expect(s.destroyed).toEqual([]);
  });

  it('sees a setup another process of the host runs (shared world coordination)', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-coordination-'));
    try {
      const worker = new WorldRegistry({ coordinationDirectory: directory });
      const s = await cutSetup({ worlds: new WorldRegistry({ coordinationDirectory: directory }) });
      s.listed.gcp.push(s.machine('gcp', 'kx-gcp-making'));
      const leaseId = await s.lease(45 * 60_000);
      let die!: () => void;
      const setup = worker.withOperation(s.task.id, () => new Promise<void>((resolve) => { die = resolve; }));
      await vi.waitFor(async () => expect(await s.worlds.inUse(s.task.id)).toBe(true));
      await s.sweep();
      expect(s.destroyed).toEqual([]);
      expect(await s.state(leaseId)).toBe('active');
      die();
      await setup;
      await s.sweep();
      expect(s.destroyed).toEqual(['kx-gcp-making']);
      expect(await s.state(leaseId)).toBe('released');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('releases the leases of setups that died before registering a world, and keeps one admitted moments ago', async () => {
    const s = await cutSetup();
    // pramana #316's two: the 17:29 run's and the 22:54 run's, both cut by a deploy.
    const first = await s.lease(9 * 60 * 60_000);
    const second = await s.lease(3 * 60 * 60_000);
    // Admitted moments ago: its setup has yet to take the task's operation.
    const fresh = await s.lease(30_000);
    await s.sweep();
    expect(await s.state(first)).toBe('released');
    expect(await s.state(second)).toBe('released');
    expect(await s.state(fresh)).toBe('active');
  });

  it('keeps the lease of a setup in flight however long it runs', async () => {
    const s = await cutSetup();
    const leaseId = await s.lease(45 * 60_000);
    let die!: () => void;
    const setup = s.worlds.withOperation(s.task.id, () => new Promise<void>((resolve) => { die = resolve; }));
    await s.sweep();
    expect(await s.state(leaseId)).toBe('active');
    die();
    await setup;
    await s.sweep();
    expect(await s.state(leaseId)).toBe('released');
  });
});

/** A registry whose remote provider opens a stand-in sandbox. */
function accessRegistry(): WorldRegistry {
  const worlds = new WorldRegistry();
  worlds.register({ kind: 'e2b', capabilities: { remote: true }, parkable: true,
    open: async (handle: any) => ({ handle, listFiles: async () => [], readFile: async () => '', readFileBuffer: async () => Buffer.alloc(0),
      writeFile: async () => {}, exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      startProcess: async () => { throw new Error('unused'); }, openPty: async () => { throw new Error('unused'); },
      destroy: async () => {} }),
    park: async (handle: any) => handle, status: async () => 'ready' } as any);
  return worlds;
}

async function createTask(store: Store, projectId: string, title: string) {
  return (await store.createTask({ projectId, title, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: title } as any }));
}
