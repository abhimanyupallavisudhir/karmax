// An organization's own provider accounts (wiki features/compute-routing):
// "Always use first" (#1778) — on, provider "Any" tries the account before
// cheaper computers; off, it competes on price — and a Disconnect that never
// strands the computers still running on the account.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { MANAGED_COMPUTE, WorldProviderConnectionService } from '../src/world/connections.js';
import { ComputeRouter } from '../src/world/compute-router.js';
import { RunnerPoolService, WorldLifecycleManager } from '../src/world/runners.js';
import { WorldRegistry } from '../src/world/registry.js';
import { storeBackends } from './helpers/store-backends.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const probes = { check: async () => {}, limits: async () => ({}) };

describe.each(storeBackends)('own provider accounts ($name)', ({ open }) => {
  async function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-own-accounts-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await open({ hosted: true });
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const connections = new WorldProviderConnectionService(store, broker, probes);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    await store.setOrganizationPlan(organization.id, 'team');
    const project = await store.createProject('P', { worldProvider: 'any' }, organization.id);
    /** A current world of this organization on `provider` (its own account unless `managed`). */
    const world = async (provider: string, managed = false) => {
      const task = await store.createTask({ projectId: project.id, title: 'w', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'w' } });
      return store.registerWorld({ id: task.id, kind: provider, root: '/home/user', branch: 't', base: 'main',
        meta: managed ? { funding: 'managed' } : {} } as any, project.id);
    };
    const inUse = async (organizationId: string, provider: string) => (await store.worldsOnOwnConnection(organizationId, provider)).length;
    return { store, broker, connections, organization, world, inUse };
  }

  it('connects a new account competing on price, and keeps "Always use first" on for an account connected before', async () => {
    const f = await fixture();
    expect(await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'k' })).toMatchObject({ alwaysFirst: false });
    expect((await f.store.getWorldProviderConnection(f.organization.id, 'e2b'))!.config.alwaysFirst).toBe(false);
    // Made before 2026-12-27: nothing stored, so it keeps the rule it had.
    await f.store.upsertWorldProviderConnection({ organizationId: f.organization.id, provider: 'daytona', credentialHandle: 'world-provider:x:daytona:api-key',
      config: { target: 'eu' } });
    const listed = await f.connections.list(f.organization.id);
    expect(listed.find((value) => value.provider === 'daytona')).toMatchObject({ alwaysFirst: true });
    // Asked for at connection, on.
    expect(await f.connections.save({ organizationId: f.organization.id, provider: 'hetzner', apiKey: 'h', alwaysFirst: true }))
      .toMatchObject({ alwaysFirst: true });
    // A config sent back whole cannot set it; only its own field can.
    expect(await f.connections.save({ organizationId: f.organization.id, provider: 'hetzner', config: { alwaysFirst: false, region: 'fsn1' } }))
      .toMatchObject({ alwaysFirst: true, config: { region: 'fsn1', alwaysFirst: true } });
    // Managed compute has no such setting.
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'agent37', apiKey: 'a' });
    expect((await f.connections.list(f.organization.id)).find((value) => value.provider === 'agent37')).not.toHaveProperty('alwaysFirst');
    await expect(f.connections.update(MANAGED_COMPUTE, 'agent37', { alwaysFirst: true })).rejects.toThrow(/no such setting/);
  });

  it('switches it without touching the key or the tested state, and the router reads it at once', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'agent37', apiKey: 'a' });
    await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'k' });
    await f.connections.test(f.organization.id, 'e2b');
    const router = new ComputeRouter(f.store, f.connections);
    const config = { worldProvider: 'any', resources: { cpu: 2, memoryMb: 4096 } };
    expect(await router.preview(f.organization.id, config)).toMatchObject({ provider: 'agent37', reason: 'cheapest that fits' });
    const on = await f.connections.update(f.organization.id, 'e2b', { alwaysFirst: true });
    expect(on).toMatchObject({ alwaysFirst: true, status: 'ready', enabled: true, credentialConfigured: true });
    expect(await router.preview(f.organization.id, config)).toMatchObject({ provider: 'e2b', funding: 'own', reason: 'Always use first' });
    await f.connections.update(f.organization.id, 'e2b', { alwaysFirst: false });
    expect(await router.preview(f.organization.id, config)).toMatchObject({ provider: 'agent37' });
    await expect(f.connections.update(f.organization.id, 'fly', { alwaysFirst: true })).rejects.toMatchObject({ status: 404 });
  });

  it('disconnects at once with no computer on it, and otherwise stops new ones and finishes when the last is gone', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'agent37', apiKey: 'a' });
    await f.connections.save({ organizationId: f.organization.id, provider: 'daytona', apiKey: 'd' });
    expect(await f.connections.disconnect(f.organization.id, 'daytona', 0)).toEqual({ deleted: true });
    expect(await f.store.getWorldProviderConnection(f.organization.id, 'daytona')).toBeUndefined();

    await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'k', alwaysFirst: true });
    const running = await f.world('e2b');
    await f.world('e2b', true); // tavya's E2B never holds it
    expect(await f.inUse(f.organization.id, 'e2b')).toBe(1);
    expect(await f.connections.disconnect(f.organization.id, 'e2b', 1)).toEqual({ deleted: false, disconnecting: true, worlds: 1 });
    const left = await f.connections.get(f.organization.id, 'e2b');
    expect(left).toMatchObject({ enabled: false, disconnecting: true, credentialConfigured: true });
    // The computer on it still reaches its key; a new one goes elsewhere.
    expect((await f.connections.resolve(f.organization.id, 'e2b')).managed).toBeUndefined();
    expect(await f.connections.funding(f.organization.id, 'e2b')).toBeUndefined();
    expect(await new ComputeRouter(f.store, f.connections).preview(f.organization.id, { worldProvider: 'any' })).toMatchObject({ provider: 'agent37' });
    expect((await f.store.disconnectingWorldProviderConnections()).map((value) => value.provider)).toEqual(['e2b']);

    // The lifecycle sweep finishes it once nothing runs there.
    const lifecycle = new WorldLifecycleManager(f.store, new WorldRegistry(), {} as any);
    lifecycle.providerConnections = f.connections;
    expect(await f.connections.finishDisconnects(f.inUse)).toBe(0);
    await f.store.setWorldState(running, 'hibernated');
    await (lifecycle as any).sweepOnce(Date.now()).catch(() => undefined);
    expect(await f.store.getWorldProviderConnection(f.organization.id, 'e2b')).toBeUndefined();
    expect(await f.broker.hasHandle(left!.credentialHandle)).toBe(false);
    expect(await f.store.disconnectingWorldProviderConnections()).toEqual([]);
  });

  // A world on an own account turned off still runs on that account: its wake
  // is admitted there, never as tavya's (it was, and counted against the
  // organization's credit and tavya's machines).
  it('admits a world on an own account turned off to that account, and a new one to tavya\'s', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'e2b', apiKey: 'tavya' });
    await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'own' });
    const handle = await f.world('e2b');
    await f.connections.disconnect(f.organization.id, 'e2b', 1);
    const runners = new RunnerPoolService(f.store, f.connections);
    const project = (await f.store.getProject(String((await f.store.getTask(handle.id))!.projectId)))!;
    const wake = await runners.acquire({ project, taskId: handle.id, worldId: handle.id, provider: 'e2b', world: handle });
    expect(wake.runnerPoolId).toBe(`${f.organization.id}:managed-e2b`); // the organization's own (BYOK) pool, named so by older releases
    expect((await f.store.getRunnerPool(wake.runnerPoolId))!.mode).toBe('customer');
    await runners.release(wake.leaseId, 'e2b');
    const fresh = await f.world('e2b', true);
    const made = await runners.acquire({ project, taskId: fresh.id, worldId: fresh.id, provider: 'e2b' });
    expect(made.runnerPoolId).toBe(`${f.organization.id}:tavya-e2b`);
    await runners.release(made.leaseId, 'e2b');
  });

  it('keeps an account saved again while its Disconnect waited: it is wanted after all', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'k' });
    await f.world('e2b');
    await f.connections.disconnect(f.organization.id, 'e2b', 1);
    const saved = await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', config: { template: 'mine' } });
    expect(saved).toMatchObject({ enabled: true, alwaysFirst: false, config: { template: 'mine' } });
    expect(saved).not.toHaveProperty('disconnecting');
    expect(await f.connections.finishDisconnects(async () => 0)).toBe(0);
    expect(await f.store.getWorldProviderConnection(f.organization.id, 'e2b')).toBeDefined();
  });
});
