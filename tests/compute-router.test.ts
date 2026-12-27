// Compute routing (wiki features/compute-routing): a task whose Computer says
// provider "Any" runs on whichever reachable account fits and has room — its
// organization's own first, then managed compute by price — and a full one
// gives way to the next.
import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { MANAGED_COMPUTE, WorldProviderConnectionService } from '../src/world/connections.js';
import { waiters } from '../src/world/compute-queue.js';
import { ALWAYS_FIRST_REASON, ComputeRouter, FULL_MEMORY_MS, computeNeeds, customerCost, rankComputeOptions, routeReason, type ComputeOption } from '../src/world/compute-router.js';
import { ComputeCreditExhausted, ManagedComputeBusy } from '../src/world/managed-compute.js';
import { ProviderCapacityFull, ProviderOutage } from '../src/agent/limits.js';
import { ANY_PROVIDER, assertInFlightComputerEdit, normalizeComputer } from '../src/domain/computer.js';
import { BASIC_INTERNET_CANNOT_REACH, DISK_CANNOT_HOLD_DATA, listPriceMicrosPerHour, providerFeatures, providerRegion } from '../src/domain/computer-limits.js';
import { isComputerChoiceEscalation } from '../src/domain/escalation.js';
import { flyComputeDollarsPerSecond, flyGuest, flyVolumeDollarsPerSecond } from '../src/domain/fly-machines.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { taskProvider } from '../src/world/task-provider.js';
import { recordWorldUsage } from '../src/store/world-usage.js';
import { storeBackends } from './helpers/store-backends.js';
import { WorldRegistry } from '../src/world/registry.js';
import { RunnerPoolService } from '../src/world/runners.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const probes = { check: async () => {}, limits: async () => ({}) };

const option = (provider: string, funding: 'own' | 'managed', extra: Partial<ComputeOption> = {}): ComputeOption => ({
  provider, funding, limits: { cpu: 16, memoryMb: 65_536, diskGb: 2048 }, features: providerFeatures(provider),
  region: providerRegion(provider), ...extra });

describe('the rule', () => {
  it("passes over an account whose disks can't hold the project's data, and prices the disk that would", () => {
    const route = rankComputeOptions({ holdsData: { bytes: 31 * 2 ** 30, diskGb: 40 } },
      [option('e2b', 'managed', { limits: { diskGb: 22 } }), option('hetzner', 'managed')]);
    expect(route.rejected).toEqual([{ provider: 'e2b', funding: 'managed', reason: 'at most 22 GB disk, and its data needs 40' }]);
    expect(route.candidates[0]).toMatchObject({ provider: 'hetzner', priceMicrosPerHour: listPriceMicrosPerHour('hetzner', { diskGb: 40 }) });
  });

  it('prices a fixed-size provider at the size whose disk range holds the disk, and passes over it when none it may give does', () => {
    // tavya-error 0c739e7379819d38: a 2/4 Agent37 vm takes at most 60 GB, so 2 CPU / 4 GB / 70 GB is its 4/8.
    const route = rankComputeOptions({ cpu: 2, memoryMb: 4096, diskGb: 70 }, [option('agent37', 'managed')]);
    expect(route.candidates[0]).toMatchObject({ provider: 'agent37',
      priceMicrosPerHour: listPriceMicrosPerHour('agent37', { cpu: 4, memoryMb: 8192, diskGb: 70 }) });
    // The data's disk counts the same way.
    expect(rankComputeOptions({ cpu: 2, memoryMb: 4096, holdsData: { bytes: 50 * 2 ** 30, diskGb: 65 } }, [option('agent37', 'managed')])
      .candidates[0]!.priceMicrosPerHour).toBe(listPriceMicrosPerHour('agent37', { cpu: 4, memoryMb: 8192, diskGb: 65 }));
    // An account whose machines may have at most 2 CPUs has no machine for that disk.
    expect(rankComputeOptions({ cpu: 2, memoryMb: 4096, diskGb: 70 },
      [option('agent37', 'own', { limits: { cpu: 2, memoryMb: 4096, diskGb: 100 } })]).rejected)
      .toEqual([{ provider: 'agent37', funding: 'own', reason: 'at most 60 GB disk with 2 CPU' }]);
  });

  it('asks Any for the size, desktop, allowlist and region the Computer states', () => {
    expect(computeNeeds({ resources: { cpu: 4, memoryMb: 8192, diskGb: 100 }, environment: { flavor: 'desktop' },
      network: { unrestricted: false }, region: 'eu' })).toEqual({ cpu: 4, memoryMb: 8192, diskGb: 100, desktop: true, allowlist: true, region: 'eu' });
    // Full internet unless the Computer says basic is enough.
    expect(computeNeeds({ resources: { cpu: 2 }, network: { unrestricted: true } })).toEqual({ cpu: 2, fullInternet: true });
    expect(computeNeeds({ resources: { cpu: 2 } })).toEqual({ cpu: 2, fullInternet: true });
    expect(computeNeeds({ resources: { cpu: 2 }, network: { unrestricted: true, basic: true } })).toEqual({ cpu: 2 });
  });

  // Daytona's Tiers 1 and 2 reach only essential services (registries, Git
  // hosts, AI and cloud APIs): such an account takes only a task whose
  // Computer says basic internet is enough (owner, 2026-10-29).
  it('gives a basic-internet account only tasks for which basic internet is enough', () => {
    const basic = option('daytona', 'managed', { features: { ...providerFeatures('daytona'), internet: 'basic', allowlist: false } });
    const full = rankComputeOptions({ fullInternet: true }, [basic, option('e2b', 'managed')]);
    expect(full.candidates.map((candidate) => candidate.provider)).toEqual(['e2b']);
    expect(full.rejected).toEqual([{ provider: 'daytona', funding: 'managed', reason: 'basic internet only' }]);
    expect(rankComputeOptions({}, [basic, option('e2b', 'managed')]).candidates.map((candidate) => candidate.provider)).toEqual(['e2b', 'daytona']);
    expect(rankComputeOptions({ allowlist: true }, [basic]).rejected).toEqual([{ provider: 'daytona', funding: 'managed', reason: 'no outbound allowlist' }]);
  });

  // Basic internet never reaches tavya, so a world that needs the project's
  // data from it goes elsewhere even when basic internet is enough for the
  // task itself (tavya-error b2ed953c4946ea34).
  it('passes a basic-internet account over for a world that must reach tavya', () => {
    const basic = option('daytona', 'own', { features: { ...providerFeatures('daytona'), internet: 'basic', allowlist: false } });
    const route = rankComputeOptions({ reachesTavya: "this project's data" }, [basic, option('e2b', 'managed')]);
    expect(route.candidates.map((candidate) => candidate.provider)).toEqual(['e2b']);
    expect(route.rejected).toEqual([{ provider: 'daytona', funding: 'own', reason: "basic internet can't reach tavya" }]);
  });

  it('never passes an account over for a size Auto chose: it gives its most, and the candidate says so', () => {
    const e2b = option('e2b', 'own', { limits: { cpu: 8, memoryMb: 8192, diskGb: 22 } });
    const route = rankComputeOptions({ cpu: 2, memoryMb: 4096, diskGb: 50, auto: ['cpu', 'memoryMb', 'diskGb'] }, [e2b]);
    expect(route.rejected).toEqual([]);
    expect(route.candidates).toEqual([expect.objectContaining({ provider: 'e2b', size: { diskGb: 22 } })]);
    // A disk someone set is judged as asked.
    expect(rankComputeOptions({ diskGb: 50, auto: ['cpu', 'memoryMb'] }, [e2b]).rejected)
      .toEqual([{ provider: 'e2b', funding: 'own', reason: 'at most 22 GB disk' }]);
  });

  it('keeps only accounts that can give the machine, and says why the others cannot', () => {
    const route = rankComputeOptions({ cpu: 8, diskGb: 500, region: 'eu' }, [
      option('hetzner', 'managed', { limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } }),
      option('e2b', 'own', { limits: { cpu: 8, memoryMb: 8192, diskGb: 29 } }),
      option('gcp', 'managed', { limits: { cpu: 8, memoryMb: 32_768, diskGb: 1024 } }),
      option('aws', 'managed', { region: 'us' }),
    ]);
    expect(route.candidates.map((candidate) => candidate.provider)).toEqual(['gcp']);
    expect(route.rejected).toEqual([
      { provider: 'hetzner', funding: 'managed', reason: 'at most 4 CPU' },
      { provider: 'e2b', funding: 'own', reason: 'at most 29 GB disk' },
      { provider: 'aws', funding: 'managed', reason: 'not in the EU' },
    ]);
    // A desktop or an allowlist only where the provider has one.
    expect(rankComputeOptions({ desktop: true }, [option('aws', 'managed'), option('e2b', 'own')]).rejected)
      .toEqual([{ provider: 'aws', funding: 'managed', reason: 'no desktop' }]);
    expect(rankComputeOptions({ allowlist: true }, [option('hetzner', 'managed'), option('daytona', 'own')]).candidates
      .map((candidate) => candidate.provider)).toEqual(['daytona']);
  });

  it('tries an own account set to "Always use first" first, then managed compute by price for the size', () => {
    expect(listPriceMicrosPerHour('hetzner', {})).toBeLessThan(listPriceMicrosPerHour('gcp', {})!);
    expect(listPriceMicrosPerHour('gcp', {})).toBeLessThan(listPriceMicrosPerHour('aws', {})!);
    const route = rankComputeOptions({ cpu: 2, memoryMb: 4096 },
      [option('aws', 'managed'), option('gcp', 'managed'), option('e2b', 'own', { first: true }), option('hetzner', 'managed')]);
    expect(route.candidates.map((candidate) => `${candidate.provider}:${candidate.funding}`))
      .toEqual(['e2b:own', 'hetzner:managed', 'gcp:managed', 'aws:managed']);
    expect(route.candidates[0]!.first).toBe(true);
    expect(route.candidates[1]!.priceMicrosPerHour).toBe(listPriceMicrosPerHour('hetzner', { cpu: 2, memoryMb: 4096 }));
    // Agent37 is the cheapest managed machine up to 4 CPU / 32 GB (prices 2026-11-18,
    // Hetzner at the CPX types fsn1 actually sells); at 8 CPU it sells only 8/64,
    // which costs more than Hetzner's 8/16.
    const managed = [option('hetzner', 'managed'), option('fly', 'managed', { region: 'eu' }), option('agent37', 'managed'),
      option('gcp', 'managed'), option('aws', 'managed')];
    for (const size of [{}, { cpu: 2, memoryMb: 4096 }, { cpu: 4, memoryMb: 8192, diskGb: 50 }, { cpu: 4, memoryMb: 32_768 }])
      expect(rankComputeOptions(size, managed).candidates[0]!.provider).toBe('agent37');
    expect(rankComputeOptions({ cpu: 8, memoryMb: 16_384 }, managed).candidates.map((candidate) => candidate.provider).slice(0, 2))
      .toEqual(['hetzner', 'agent37']);
    // Two of the organization's own: the cheaper first.
    expect(rankComputeOptions({}, [option('e2b', 'own'), option('hetzner', 'own')]).candidates.map((candidate) => candidate.provider))
      .toEqual(['hetzner', 'e2b']);
  });

  // #1778 (owner, 2026-12-27): "make the compute router try the cheapest
  // computer first, counting an organization's own provider accounts at what
  // their provider really charges". 2 CPU / 4 GB: an own E2B bills ~$0.166/h,
  // tavya's Agent37 takes ~$0.036/h of credit; the old rule chose the E2B.
  describe('the cheapest for the organization', () => {
    const pricing = { multiplier: 2, metered: true };
    const order = (route: ReturnType<typeof rankComputeOptions>) => route.candidates.map((candidate) => `${candidate.provider}:${candidate.funding}`);

    it('prefers tavya\'s computer when its price is below what the organization\'s own account bills', () => {
      for (const size of [{ cpu: 2, memoryMb: 4096 }, { cpu: 4, memoryMb: 8192 }]) {
        const route = rankComputeOptions(size, [option('e2b', 'own'), option('agent37', 'managed'), option('aws', 'managed')], undefined, pricing);
        expect(order(route)).toEqual(['agent37:managed', 'e2b:own', 'aws:managed']);
        const [agent37, e2b] = route.candidates;
        // What each costs the organization: its own E2B's bill (nothing from credit) vs tavya's price from credit.
        expect(e2b!.chargeMicrosPerHour).toBe(0);
        expect(customerCost(agent37!, pricing)).toBe(2 * agent37!.priceMicrosPerHour!);
        expect(customerCost(e2b!, pricing)).toBe(e2b!.priceMicrosPerHour);
        expect(customerCost(agent37!, pricing)! * 4).toBeLessThan(customerCost(e2b!, pricing)!);
        expect(routeReason(route, agent37!, [])).toBe('cheapest that fits');
      }
      // Without pricing (no organization to ask), tavya's at its default multiplier: the same order.
      expect(order(rankComputeOptions({ cpu: 2, memoryMb: 4096 }, [option('e2b', 'own'), option('agent37', 'managed')])))
        .toEqual(['agent37:managed', 'e2b:own']);
    });

    it('prefers the organization\'s own account when it bills less than tavya\'s price', () => {
      // 8 CPU / 16 GB: its own Hetzner (~$0.16/h) under tavya's Google Cloud at 2× (~$0.58/h).
      const route = rankComputeOptions({ cpu: 8, memoryMb: 16_384 }, [option('gcp', 'managed'), option('hetzner', 'own')], undefined, pricing);
      expect(order(route)).toEqual(['hetzner:own', 'gcp:managed']);
      expect(routeReason(route, route.candidates[0]!, [])).toBe('cheapest that fits');
      // Where the credit is unmetered the installation pays the provider: tavya's at its list price.
      expect(customerCost({ funding: 'managed', priceMicrosPerHour: 290_000 }, { multiplier: 2, metered: false })).toBe(290_000);
      expect(customerCost({ funding: 'managed', priceMicrosPerHour: 290_000 }, { multiplier: 1.5, metered: true })).toBe(435_000);
      expect(customerCost({ funding: 'own', priceMicrosPerHour: 290_000 }, pricing)).toBe(290_000);
    });

    it('tries an own account set to "Always use first" before cheaper ones, and says so', () => {
      const route = rankComputeOptions({ cpu: 2, memoryMb: 4096 },
        [option('agent37', 'managed'), option('e2b', 'own', { first: true }), option('hetzner', 'own')], undefined, pricing);
      expect(order(route)).toEqual(['e2b:own', 'agent37:managed', 'hetzner:own']);
      expect(routeReason(route, route.candidates[0]!, [])).toBe(ALWAYS_FIRST_REASON);
      // Full, it gives way to the cheapest of the rest, which says so.
      expect(routeReason(route, route.candidates[1]!, [{ candidate: route.candidates[0]! }])).toBe('cheapest that fits; E2B was full');
      // Only an organization's own account can be: tavya's never is.
      expect(rankComputeOptions({}, [option('agent37', 'managed', { first: true })]).candidates[0]!.first).toBeUndefined();
      // Every other rule still holds over it: refused for room a few minutes ago, it goes last;
      // a world's own account in a quote goes first; one that cannot take the task is rejected.
      const doubted = rankComputeOptions({ cpu: 2, memoryMb: 4096 },
        [option('agent37', 'managed'), option('e2b', 'own', { first: true, doubt: 'full a few minutes ago' })], undefined, pricing);
      expect(order(doubted)).toEqual(['agent37:managed', 'e2b:own']);
      const quoted = rankComputeOptions({ cpu: 2, memoryMb: 4096 }, [option('agent37', 'managed'), option('e2b', 'own', { first: true })],
        { provider: 'agent37', funding: 'managed' }, pricing);
      expect(order(quoted)).toEqual(['agent37:managed', 'e2b:own']);
      expect(routeReason(quoted, quoted.candidates[0]!, [])).toBe('where it ran before');
      const desktop = rankComputeOptions({ desktop: true }, [option('e2b', 'managed'), option('fly', 'own', { first: true, region: 'eu' })], undefined, pricing);
      expect(order(desktop)).toEqual(['e2b:managed']);
      expect(desktop.rejected).toEqual([expect.objectContaining({ provider: 'fly', reason: 'no desktop' })]);
    });

    it('keeps a provider the task\'s Computer names, whatever is cheaper', async () => {
      const store = await Store.create(':memory:', { hosted: true });
      cleanups.push(() => store.close());
      const organization = await store.createOrganization({ name: 'Pinned', ownerUserId: 'owner' });
      await store.setOrganizationPlan(organization.id, 'team');
      const view = (provider: string, managed: boolean) => ({ provider, enabled: true, credentialConfigured: true, status: 'ready',
        ...(managed ? { managed: true } : { alwaysFirst: false }), limits: { cpu: 16, memoryMb: 65_536, diskGb: 200 }, features: providerFeatures(provider), config: {} });
      const router = new ComputeRouter(store, { list: async () => [view('e2b', false), view('agent37', true)], managedConnections: async () => [] });
      expect(await router.preview(organization.id, { worldProvider: 'any', resources: { cpu: 2, memoryMb: 4096 } }))
        .toMatchObject({ provider: 'agent37', funding: 'managed', reason: 'cheapest that fits', next: [expect.objectContaining({ provider: 'e2b', funding: 'own' })] });
      expect(await router.preview(organization.id, { worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 4096 } }))
        .toMatchObject({ provider: 'e2b', funding: 'own', reason: 'the provider its Computer names', next: [] });
    });
  });

  it('ranks Fly.io at the performance machine it really runs, not at shared CPUs', () => {
    // Task #1164: the ranking line priced Fly at shared CPUs ($0.0037 per vCPU-hour)
    // while every Fly machine runs on performance CPUs ($0.053 in fra), so "Any"
    // sent 8- and 16-CPU machines to Fly over Google Cloud and AWS: $460.96 in November.
    for (const shape of [{}, { cpu: 2, memoryMb: 4096 }, { cpu: 3, memoryMb: 4096, diskGb: 50 }, { cpu: 8, memoryMb: 16_384, diskGb: 500 },
      { cpu: 16, memoryMb: 32_768, diskGb: 136 }]) {
      const asked = { cpu: 2, memoryMb: 2048, diskGb: 20, ...shape };
      const hourly = (flyComputeDollarsPerSecond(flyGuest(asked), 'fra') + flyVolumeDollarsPerSecond(asked.diskGb) * 30 / 30.4167) * 3600;
      expect(listPriceMicrosPerHour('fly', shape)! / 1e6).toBeCloseTo(hourly, 4);
    }
    const managed = [option('fly', 'managed', { region: 'eu' }), option('gcp', 'managed'), option('aws', 'managed')];
    for (const size of [{}, { cpu: 8, memoryMb: 16_384, diskGb: 500 }, { cpu: 16, memoryMb: 32_768, diskGb: 136 }])
      expect(rankComputeOptions(size, managed).candidates.map((candidate) => candidate.provider)).toEqual(['gcp', 'aws', 'fly']);
    // Too big for any Fly machine (the limits reject it): priced, never a throw.
    expect(() => listPriceMicrosPerHour('fly', { cpu: 32, memoryMb: 65_536 })).not.toThrow();
  });

  it('tries a recently full or failing account last, and a restored world where it was first', () => {
    const options = [option('hetzner', 'managed', { doubt: 'full a few minutes ago' }), option('gcp', 'managed'), option('aws', 'managed')];
    expect(rankComputeOptions({}, options).candidates.map((candidate) => candidate.provider)).toEqual(['gcp', 'aws', 'hetzner']);
    expect(rankComputeOptions({}, options, { provider: 'aws', funding: 'managed' }).candidates.map((candidate) => candidate.provider)).toEqual(['aws', 'gcp', 'hetzner']);
  });

  it('turns away managed compute with no room or no credit, as busy rather than unfit', () => {
    const route = rankComputeOptions({}, [option('hetzner', 'managed', { busy: 'all 4 in use' }),
      option('aws', 'managed', { busy: 'out of compute this month', outOfCredit: 'Out of compute: …' })]);
    expect(route.candidates).toEqual([]);
    expect(route.rejected).toEqual([
      { provider: 'hetzner', funding: 'managed', reason: 'all 4 in use', busy: true },
      { provider: 'aws', funding: 'managed', reason: 'out of compute this month', busy: true, outOfCredit: 'Out of compute: …' },
    ]);
  });
});

describe('the Computer value', () => {
  it('accepts provider "any" and a region, and "any" never moves a running world', async () => {
    expect(normalizeComputer({ provider: 'any', cpu: 4, region: 'eu' })).toEqual({ provider: 'any', cpu: 4, region: 'eu' });
    expect(() => normalizeComputer({ region: 'mars' })).toThrow(/region must be eu or us/);
    expect(() => assertInFlightComputerEdit({ provider: 'worktree' }, { provider: ANY_PROVIDER })).not.toThrow();
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const project = await store.createProject('P', {});
    const task = await store.createTask({ projectId: project.id, title: 'T', workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: 'x', computer: { provider: 'any' } } as any });
    expect(await taskProvider(store, task.id)).toBeUndefined();
  });
});

async function fixture(options: { hosted?: boolean; plan?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-compute-router-'));
  const store = await Store.create(':memory:', { hosted: options.hosted ?? true });
  cleanups.push(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const connections = new WorldProviderConnectionService(store, broker, probes);
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  if (options.plan) await store.setOrganizationPlan(organization.id, options.plan as any);
  let now = Date.now();
  const router = new ComputeRouter(store, connections, () => now);
  return { dir, store, broker, connections, organization, router, advance: (ms: number) => { now += ms; } };
}

describe('the accounts Any can reach', () => {
  it('offers the organization\'s own accounts and the managed compute it may use, never both for one provider', async () => {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { region: 'fsn1',
      limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } } });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'aws', apiKey: 'AKIA1234567890ABCDEF:secretvalue', config: {} });
    await f.connections.save({ organizationId: f.organization.id, provider: 'aws', apiKey: 'AKIAOWNX4567890ABCD:ownsecret' });
    const options = await f.router.options(f.organization.id);
    expect(options.map((value) => `${value.provider}:${value.funding}:${value.region}`).sort()).toEqual(['aws:own:eu', 'hetzner:managed:eu']);
    expect(options.find((value) => value.provider === 'hetzner')?.limits).toMatchObject({ cpu: 4, memoryMb: 8192, diskGb: 200 });
    // "Any"'s ceiling is the largest any of them allows; a size none allows is refused up front.
    expect(await f.connections.limits(f.organization.id, 'any')).toMatchObject({ cpu: 64, diskGb: 16_384 });
    await expect(f.connections.assertFits(f.organization.id, 'any', { cpu: 32, diskGb: 100 })).resolves.toBeUndefined();
    await expect(f.connections.assertFits(f.organization.id, 'any', { cpu: 128 })).rejects.toThrow('CPU can be at most 64 on the computers this organization can use');
    expect(await f.connections.available(f.organization.id, 'any')).toBe(true);
  });

  it('learns which Daytona accounts reach basic internet only, and Any asks for a computer one of them can give', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-compute-basic-'));
    const store = await Store.create(':memory:', { hosted: true });
    cleanups.push(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const asked: string[] = [];
    const connections = new WorldProviderConnectionService(store, new CredentialBroker(new Vault(path.join(dir, 'vault'))),
      { check: async () => {}, limits: async (provider) => { asked.push(provider); return provider === 'daytona' ? { cpu: 4, network: 'basic' } : {}; } });
    const organization = await store.createOrganization({ name: 'Basic', ownerUserId: 'owner' });
    await connections.save({ organizationId: MANAGED_COMPUTE, provider: 'daytona', apiKey: 'dtn' });
    // A Daytona account read before its internet was is read again.
    await store.setWorldProviderConnectionLimits(MANAGED_COMPUTE, 'daytona', { cpu: 4, checkedAt: 1 });
    const options = await new ComputeRouter(store, connections).options(organization.id);
    expect(asked).toEqual(['daytona']);
    expect(options[0]?.features).toMatchObject({ internet: 'basic', allowlist: false });
    await expect(connections.assertFits(organization.id, 'any', { cpu: 2 }))
      .rejects.toThrow('None of the computers this organization can use has full internet; choose "Basic internet is enough"');
    await expect(connections.assertFits(organization.id, 'any', { cpu: 2, network: { unrestricted: true, basic: true } })).resolves.toBeUndefined();
    await expect(connections.assertFits(organization.id, 'any', { network: { unrestricted: false } }))
      .rejects.toThrow('None of the computers this organization can use has an outbound allowlist');
  });

  // #1678: the lifecycle sweep looks where each parked world would run every
  // minute; asking the credit once per managed account was ~250 reads of
  // every month's usage a minute on tavya.io.
  it('reads the organization\'s credit once, however many managed accounts it asks about', async () => {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: {} });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'aws', apiKey: 'AKIA1234567890ABCDEF:secretvalue', config: {} });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'gcp', apiKey: JSON.stringify(fakeServiceAccount()), config: {} });
    const reads = vi.spyOn(f.store, 'managedComputeCosts');
    const options = await f.router.options(f.organization.id, {}, { peek: true });
    expect(options.map((value) => value.provider).sort()).toEqual(['aws', 'gcp', 'hetzner']);
    expect(options.every((value) => !value.busy)).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    // Spent, every one of them says so.
    reads.mockResolvedValue([{ organizationId: f.organization.id, provider: 'aws', costMicros: 1e12, chargedMicros: 2e12, seconds: 1 }]);
    reads.mockClear();
    const spent = await f.router.options(f.organization.id, {}, { peek: true });
    expect(spent.map((value) => value.busy)).toEqual(['out of credits this month', 'out of credits this month', 'out of credits this month']);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('knows managed compute is full or out of credit, and remembers a provider\'s refusal for a while', async () => {
    const f = await fixture({ plan: 'free' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'gcp', apiKey: JSON.stringify(fakeServiceAccount()), config: {} });
    await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'own' });
    await f.store.setWorldProviderConnectionStatus(f.organization.id, 'e2b', 'error', 'bad key');
    let options = await f.router.options(f.organization.id);
    expect(options.find((value) => value.provider === 'gcp')).toMatchObject({ busy: 'out of credits this month',
      outOfCredit: expect.stringMatching(/^Out of credits: tavya's computers come with a paid plan or a \$10 pack\. Choose one/) });
    expect(options.find((value) => value.provider === 'e2b')).toMatchObject({ doubt: 'its key failed when last checked' });

    await f.store.setOrganizationPlan(f.organization.id, 'team');
    await f.router.noteFull(f.organization.id, { provider: 'gcp', funding: 'managed' }, 'quota');
    options = await f.router.options(f.organization.id);
    expect(options.find((value) => value.provider === 'gcp')).toMatchObject({ doubt: 'full a few minutes ago' });
    expect(options.find((value) => value.provider === 'gcp')?.busy).toBeUndefined();
    f.advance(FULL_MEMORY_MS + 1);
    expect((await f.router.options(f.organization.id)).find((value) => value.provider === 'gcp')?.doubt).toBeUndefined();
  });

  // tavya.io, 2026-12-15 11:49: Agent37's workspace refused an 8 CPU / 64 GB
  // machine for its memory, and for 10 minutes every task, 2 CPU / 4 GB ones
  // too, was sent past it — to Hetzner, Google Cloud or E2B at 2–8× its price,
  // although 48 GB were free. A refusal says only that a machine that big did
  // not fit: a smaller one is still tried at its price.
  it('remembers a refusal for the machine refused, not for every machine of that provider', async () => {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'agent37', apiKey: 'managed', config: { region: 'eu' } });
    const doubt = async (needs: Parameters<ComputeRouter['options']>[1]) =>
      (await f.router.options(f.organization.id, needs)).find((value) => value.provider === 'agent37')?.doubt;
    const big = { cpu: 8, memoryMb: 65_536, auto: ['cpu', 'memoryMb', 'diskGb'] as const } as const;
    const routed = rankComputeOptions({ cpu: 32, memoryMb: 32_768, auto: ['cpu', 'memoryMb', 'diskGb'] },
      await f.router.options(f.organization.id, { cpu: 32, memoryMb: 32_768, auto: ['cpu', 'memoryMb', 'diskGb'] }));
    await f.router.run(f.organization.id, routed, async (candidate) => {
      if (candidate.provider === 'agent37') throw new ProviderCapacityFull('Your workspace can run 200 GB of memory at once and has 152 GB running');
      return 'never';
    }, async () => {}).catch(() => undefined);
    // Auto's 32 / 32 is Agent37's 8 / 64: that size, or a larger disk of it, waits behind others for 10 minutes…
    expect(await doubt({ ...big, auto: [...big.auto] })).toBe('full a few minutes ago');
    expect(await doubt({ cpu: 8, memoryMb: 65_536, diskGb: 80 })).toBe('full a few minutes ago');
    // …but a 2 CPU / 4 GB or a 4 CPU / 16 GB machine is still tried first, at its price.
    expect(await doubt({ cpu: 2, memoryMb: 4096 })).toBeUndefined();
    expect(await doubt({ cpu: 4, memoryMb: 16_384 })).toBeUndefined();
    const small = rankComputeOptions({ cpu: 2, memoryMb: 4096 }, await f.router.options(f.organization.id, { cpu: 2, memoryMb: 4096 }));
    expect(small.candidates[0]!.provider).toBe('agent37');

    // A smaller machine refused too: from then on that size and larger wait.
    await f.router.noteFull(f.organization.id, { provider: 'agent37', funding: 'managed' }, 'full', { cpu: 4, memoryMb: 16_384, diskGb: 20 });
    expect(await doubt({ cpu: 4, memoryMb: 16_384 })).toBe('full a few minutes ago');
    expect(await doubt({ cpu: 8, memoryMb: 65_536 })).toBe('full a few minutes ago');
    expect(await doubt({ cpu: 2, memoryMb: 4096 })).toBeUndefined();
    // A machine made there shows every refusal of its size or smaller is over; a larger one's stands.
    await f.router.noteRoom(f.organization.id, { provider: 'agent37', funding: 'managed' }, { cpu: 4, memoryMb: 16_384, diskGb: 20 });
    expect(await doubt({ cpu: 4, memoryMb: 16_384 })).toBeUndefined();
    expect(await doubt({ cpu: 8, memoryMb: 65_536 })).toBe('full a few minutes ago');
    await f.router.noteRoom(f.organization.id, { provider: 'agent37', funding: 'managed' }, { cpu: 8, memoryMb: 65_536, diskGb: 20 });
    expect(await doubt({ cpu: 8, memoryMb: 65_536 })).toBeUndefined();
    expect(await f.store.kvGet(`compute-full:${MANAGED_COMPUTE}:agent37`)).toBeUndefined();

    // A refusal for the number of machines (or one that names no size) holds for every size, as before.
    await f.router.noteFull(f.organization.id, { provider: 'agent37', funding: 'managed' }, 'all instances in use');
    expect(await doubt({ cpu: 2, memoryMb: 4096 })).toBe('full a few minutes ago');
    await f.router.noteRoom(f.organization.id, { provider: 'agent37', funding: 'managed' }, { cpu: 2, memoryMb: 4096, diskGb: 20 });
    await f.router.run(f.organization.id, small, async (candidate) => {
      if (candidate.provider === 'agent37') throw new ProviderCapacityFull('instance limit', { limit: 'machines' });
      return 'made';
    }, async () => {}).catch(() => undefined);
    const refused = JSON.parse((await f.store.kvGet(`compute-full:${MANAGED_COMPUTE}:agent37`))!);
    expect(refused.refused).toEqual([{ at: expect.any(Number) }]);
    // (The learned machine ceiling also holds it back: account-room.ts noteCeiling.)
    expect((await f.router.options(f.organization.id, { cpu: 2, memoryMb: 4096 })).find((value) => value.provider === 'agent37'))
      .toMatchObject({ busy: expect.stringMatching(/in use/) });
    f.advance(FULL_MEMORY_MS + 1);
    expect(await doubt({ cpu: 8, memoryMb: 65_536 })).toBeUndefined();
  });

  it('reads a refusal remembered before sizes were (no machine) as one for every size', async () => {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'agent37', apiKey: 'managed', config: { region: 'eu' } });
    await f.store.kvSet(`compute-full:${MANAGED_COMPUTE}:agent37`, JSON.stringify({ at: Date.now(), reason: 'old' }));
    expect((await f.router.options(f.organization.id, { cpu: 2, memoryMb: 4096 })).find((value) => value.provider === 'agent37')?.doubt)
      .toBe('full a few minutes ago');
  });
});

describe('a CPU quota shared by an account\'s machines', () => {
  it('counts the CPUs already running on it, across organizations for managed compute', async () => {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'gcp', apiKey: JSON.stringify(fakeServiceAccount()),
      config: { limits: { cpu: 8, memoryMb: 32_768, diskGb: 1024 } } });
    // What the account said: the lowest of E2_CPUS 24, CPUS 200 and CPUS_ALL_REGIONS 100.
    await f.store.setWorldProviderConnectionLimits(MANAGED_COMPUTE, 'gcp', { cpu: 24, pool: { cpu: 24 }, checkedAt: Date.now() });
    const other = await f.store.createOrganization({ name: 'Other', ownerUserId: 'other' });
    await f.store.setOrganizationPlan(other.id, 'team');
    const project = await f.store.createProject('Theirs', { worldProvider: 'any' }, other.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Big', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } as any });
    const runners = new RunnerPoolService(f.store, f.connections);
    const lease = await runners.acquire({ project, taskId: task.id, worldId: task.id, provider: 'gcp', resources: { cpu: 22, memoryMb: 4096 } });
    expect(await f.store.runningWorldCpus('gcp', null)).toBe(22);
    expect(await f.store.runningWorldCpus('gcp', other.id)).toBe(0);

    const gcp = async (cpu: number) => (await f.router.options(f.organization.id, { cpu })).find((value) => value.provider === 'gcp');
    expect((await gcp(2))?.busy).toBeUndefined();
    expect(await gcp(4)).toMatchObject({ busy: '22 of its 24 CPUs in use' });
    expect((await f.router.route(f.organization.id, { worldProvider: 'any', resources: { cpu: 4 } })).rejected)
      .toEqual([expect.objectContaining({ provider: 'gcp', funding: 'managed', reason: '22 of its 24 CPUs in use', busy: true })]);
    await runners.release(lease.leaseId, 'gcp');
    expect((await gcp(4))?.busy).toBeUndefined();
  });
});

describe('falling over', () => {
  const route = () => rankComputeOptions({}, [option('hetzner', 'managed'), option('gcp', 'managed'), option('aws', 'managed')]);

  it('tries the next candidate when one is full, remembers it, and records the decision', async () => {
    const f = await fixture({ plan: 'team' });
    const tried: string[] = [];
    const decisions: any[] = [];
    const { value, candidate } = await f.router.run(f.organization.id, route(), async (next, reason) => {
      tried.push(next.provider);
      if (next.provider === 'hetzner') throw new ProviderCapacityFull('Hetzner refused a new server: the CPU limit is full');
      // A refusal wrapped by the activity still counts (ApplicationFailure keeps it as its cause).
      if (next.provider === 'gcp') throw Object.assign(new Error('world-capacity'), { cause: new ManagedComputeBusy('All 10 in use') });
      return `made on ${next.provider}: ${reason}`;
    }, async (decision) => { decisions.push(decision); });
    expect(tried).toEqual(['hetzner', 'gcp', 'aws']);
    expect(candidate.provider).toBe('aws');
    expect(value).toBe('made on aws: cheapest that fits; Hetzner and Google Cloud were full');
    expect(decisions).toEqual([expect.objectContaining({ provider: 'aws', funding: 'managed',
      reason: 'cheapest that fits; Hetzner and Google Cloud were full',
      candidates: [expect.objectContaining({ provider: 'hetzner', outcome: 'full', detail: 'Hetzner refused a new server: the CPU limit is full' }),
        expect.objectContaining({ provider: 'gcp', outcome: 'full', detail: 'All 10 in use' }),
        expect.objectContaining({ provider: 'aws', outcome: 'chosen' })] })]);
    // Only the provider's own refusal is remembered: Hetzner goes last next time, Google Cloud does not.
    const next = rankComputeOptions({}, await Promise.all(['hetzner', 'gcp', 'aws'].map(async (provider) =>
      option(provider, 'managed', (await f.store.kvGet(`compute-full:${MANAGED_COMPUTE}:${provider}`)) ? { doubt: 'full' } : {}))));
    expect(next.candidates.map((value) => value.provider)).toEqual(['gcp', 'aws', 'hetzner']);
  });

  it('waits only when every candidate is full, saying which and why', async () => {
    const f = await fixture({ plan: 'team' });
    const decisions: any[] = [];
    const failure = await f.router.run(f.organization.id, route(), async (next) => {
      throw new ProviderCapacityFull(`${next.provider} is full`);
    }, async (decision) => { decisions.push(decision); }).catch((error) => error);
    expect(failure).toBeInstanceOf(ProviderCapacityFull);
    expect(failure.message).toBe('Every computer this task can use is full (Hetzner (tavya\'s): hetzner is full; '
      + 'Google Cloud (tavya\'s): gcp is full; AWS (tavya\'s): aws is full). Waiting for one to free up.');
    expect(decisions).toEqual([expect.objectContaining({ reason: failure.message })]);
    expect(decisions[0].provider).toBeUndefined();
  });

  it('says Out of compute when only spent credit stands in the way, and asks people when nothing fits', async () => {
    const f = await fixture();
    const spent = rankComputeOptions({}, [option('aws', 'managed', { busy: 'out of compute this month', outOfCredit: 'Out of compute: renews soon.' })]);
    const out = await f.router.run(f.organization.id, spent, async () => 'never', async () => {}).catch((error) => error);
    expect(out).toBeInstanceOf(ComputeCreditExhausted);
    expect(out.message).toBe('Out of compute: renews soon.');
    const busy = rankComputeOptions({}, [option('hetzner', 'managed', { busy: 'all 4 in use' })]);
    expect(await f.router.run(f.organization.id, busy, async () => 'never', async () => {}).catch((error) => error)).toBeInstanceOf(ManagedComputeBusy);

    const unfit = rankComputeOptions({ cpu: 64 }, [option('hetzner', 'managed', { limits: { cpu: 4 } })]);
    const none = await f.router.run(f.organization.id, unfit, async () => 'never', async () => {}).catch((error) => error);
    expect(none).not.toBeInstanceOf(ProviderCapacityFull);
    expect(none.message).toBe('No computer this organization can use fits this task: Hetzner (tavya\'s): at most 4 CPU. '
      + 'Change its Computer, or connect another under Settings → Computers.');
    const nothing = await f.router.run(f.organization.id, rankComputeOptions({}, []), async () => 'never', async () => {}).catch((error) => error);
    expect(nothing.message).toBe('No computer is connected: connect one under Settings → Computers.');
  });

  it('makes a new world elsewhere when a provider is down, and retries an outage only when every one is', async () => {
    const f = await fixture({ plan: 'team' });
    const decisions: any[] = [];
    const { candidate, value } = await f.router.run(f.organization.id, route(), async (next, reason) => {
      if (next.provider === 'hetzner') throw Object.assign(new Error('world-infra'), { cause: new ProviderOutage('Hetzner: unknown_error') });
      if (next.provider === 'gcp') throw new ProviderCapacityFull('quota');
      return reason;
    }, async (decision) => { decisions.push(decision); });
    expect(candidate.provider).toBe('aws');
    expect(value).toBe('cheapest that fits; Google Cloud was full; Hetzner was down');
    expect(decisions[0].candidates.map((entry: any) => entry.outcome)).toEqual(['down', 'full', 'chosen']);
    // An outage is not remembered as a full provider.
    expect(await f.store.kvGet(`compute-full:${MANAGED_COMPUTE}:hetzner`)).toBeUndefined();

    const outage = new ProviderOutage('everything is down');
    const failure = await f.router.run(f.organization.id, route(), async () => { throw outage; }, async () => {}).catch((error) => error);
    expect(failure).toBe(outage);
  });

  it('stops at an error that is not about room', async () => {
    const f = await fixture();
    const tried: string[] = [];
    await expect(f.router.run(f.organization.id, route(), async (next) => { tried.push(next.provider); throw new Error('clone failed'); },
      async () => {})).rejects.toThrow('clone failed');
    expect(tried).toEqual(['hetzner']);
  });
});

/** A fake cloud provider: makes a scratch world unless told it is full. */
function fakeProvider(kind: string, state: { full?: string; made: string[]; specs?: any[] }) {
  return {
    kind, parkable: false, capabilities: { remote: true },
    async create(spec: any) {
      if (state.full) throw new ProviderCapacityFull(state.full);
      state.made.push(spec.taskId);
      state.specs?.push(spec);
      return { handle: { kind, id: spec.taskId, root: '/home/user/karmax', branch: `tavya/${spec.taskId}`, base: spec.base ?? 'main',
        meta: { funding: 'managed' } }, async exec() { return { code: 0, stdout: '', stderr: '' }; }, async destroy() {} } as any;
    },
    async open() { throw new Error('unused'); },
    async destroy() {},
  } as any;
}

describe('createWorld with provider "Any"', () => {
  async function activities(plan = 'team') {
    const f = await fixture({ plan });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } } });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'aws', apiKey: 'AKIA1234567890ABCDEF:secretvalue' });
    const project = await f.store.createProject('Cloud', { worldProvider: 'any' }, f.organization.id);
    const hetzner = { made: [] as string[], full: undefined as string | undefined };
    const aws = { made: [] as string[], full: undefined as string | undefined };
    const worlds = new WorldRegistry();
    worlds.register(fakeProvider('hetzner', hetzner));
    worlds.register(fakeProvider('aws', aws));
    const core = makeCoreActivities({ store: f.store, worlds, adapters: new Map(), profiles: new ProfileResolver(f.store, 'mock'),
      contentDir: path.join(f.dir, 'content'), providerConnections: f.connections, runners: new RunnerPoolService(f.store, f.connections) } as any);
    const task = async (title: string, computer?: Record<string, unknown>) => (await f.store.createTask({ projectId: project.id, title,
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title, ...(computer ? { computer } : {}) } as any })).id;
    const events = async (taskId: string, type: string) => (await f.store.eventsSince(taskId, 0)).filter((event) => event.type === type);
    return { ...f, project, core, hetzner, aws, task, events };
  }

  it('makes the world on the cheapest that fits, and on the next when that one is full', async () => {
    const a = await activities();
    const first = await a.task('First');
    const handle = await a.core.createWorld({ taskId: first, base: 'main', kind: ANY_PROVIDER });
    expect(handle.kind).toBe('hetzner');
    expect(handle.meta?.routed).toBe('cheapest that fits');
    expect((await a.events(first, 'world.routed'))[0]?.payload).toMatchObject({ provider: 'hetzner', funding: 'managed',
      candidates: [expect.objectContaining({ provider: 'hetzner', outcome: 'chosen' }), expect.objectContaining({ provider: 'aws', outcome: 'untried' })] });

    a.hetzner.full = 'Hetzner refused a new server: the CPU limit is full';
    const second = await a.task('Second');
    const moved = await a.core.createWorld({ taskId: second, base: 'main', kind: ANY_PROVIDER });
    expect(moved.kind).toBe('aws');
    expect(moved.meta?.routed).toBe('cheapest that fits; Hetzner was full');
    expect(a.aws.made).toEqual([second]);
    // The refusal is remembered: the next task goes to AWS without asking Hetzner first.
    a.hetzner.full = undefined;
    const third = await a.task('Third');
    expect((await a.core.createWorld({ taskId: third, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    expect(a.hetzner.made).toEqual([first]);
    // A size Hetzner's account cannot give goes where it fits.
    const big = await a.task('Big', { diskGb: 500 });
    expect((await a.core.createWorld({ taskId: big, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    expect((await a.events(big, 'world.routed'))[0]?.payload.rejected).toEqual([{ provider: 'hetzner', funding: 'managed', reason: 'at most 200 GB disk' }]);
  });

  it('waits as a full provider does when every candidate is full', async () => {
    const a = await activities();
    a.hetzner.full = 'Hetzner: the CPU limit is full';
    a.aws.full = 'AWS: VcpuLimitExceeded';
    const taskId = await a.task('Waits');
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'world-capacity', nonRetryable: true });
    expect(failure.message).toMatch(/^Every computer this task can use is full \(Hetzner \(tavya's\): Hetzner: the CPU limit is full; AWS \(tavya's\): AWS: VcpuLimitExceeded\)/);
    expect((await a.events(taskId, 'world.routed'))[0]?.payload).toMatchObject({ reason: failure.message });
    // Room again: the next attempt (the workflow's retry) gets a machine.
    a.aws.full = undefined;
    expect((await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
  });

  it('runs a named provider exactly, without routing', async () => {
    const a = await activities();
    const taskId = await a.task('Pinned', { provider: 'aws' });
    a.aws.full = 'AWS: VcpuLimitExceeded';
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: 'aws' }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'world-capacity', message: 'AWS: VcpuLimitExceeded' });
    expect(a.hetzner.made).toEqual([]);
    expect(await a.events(taskId, 'world.routed')).toEqual([]);
  });

  // The queue (wiki features/managed-compute § Queue): every account that had
  // no room for the task keeps its place; a machine takes it off.
  it('puts a task in line at each account that refused it, and takes it off once it has a machine', async () => {
    const a = await activities();
    a.hetzner.full = 'Hetzner: the CPU limit is full';
    a.aws.full = 'AWS: VcpuLimitExceeded';
    const routed = await a.task('Any');
    await a.core.createWorld({ taskId: routed, base: 'main', kind: ANY_PROVIDER }).catch(() => undefined);
    expect(Object.keys((await waiters(a.store)).find((value) => value.taskId === routed)?.accounts ?? {}).sort())
      .toEqual(['installation:aws', 'installation:hetzner']);
    const pinned = await a.task('Pinned', { provider: 'aws' });
    await a.core.createWorld({ taskId: pinned, base: 'main', kind: 'aws' }).catch(() => undefined);
    expect((await waiters(a.store)).find((value) => value.taskId === pinned)?.accounts).toHaveProperty(['installation:aws']);
    a.aws.full = undefined;
    // The routed one waited first: the pinned one does not pass it.
    expect((await a.core.createWorld({ taskId: routed, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    expect((await a.core.createWorld({ taskId: pinned, base: 'main', kind: 'aws' })).kind).toBe('aws');
    expect(await waiters(a.store)).toEqual([]);
  });

  // A workflow passes the provider its task had when it started. A task that
  // has no world yet runs where its Computer says now: the one that failed on
  // an E2B the organization never connected (tavya.io, 2026-10-29) did not
  // land on Hetzner when someone picked it, nor on Any once that was the default.
  it('makes a new world where the task\'s Computer says now, not where it said when the workflow started', async () => {
    const a = await activities();
    const pinned = await a.task('Changed to Hetzner', { provider: 'hetzner' });
    const handle = await a.core.createWorld({ taskId: pinned, base: 'main', kind: 'e2b' });
    expect(handle.kind).toBe('hetzner');
    expect(a.hetzner.made).toEqual([pinned]);
    expect((await a.events(pinned, 'world.provisioning'))[0]?.payload).toEqual({ provider: 'hetzner' });

    const unpinned = await a.task('Started when E2B was the default');
    expect((await a.core.createWorld({ taskId: unpinned, base: 'main', kind: 'e2b' })).kind).toBe('hetzner');
    expect((await a.events(unpinned, 'world.routed'))[0]?.payload).toMatchObject({ provider: 'hetzner', funding: 'managed' });
  });
});

// tavya-error b2ed953c4946ea34: a sub-task named a Daytona desktop (Tier 1:
// basic internet) for a project with data; setup failed nine times on
// `could not install restic in the world: curl: (35) Recv failure: Connection
// reset by peer`, since such a sandbox never reaches tavya, and was reported
// as tavya's own error.
describe('a world that must reach tavya for its project\'s data', () => {
  async function activities(withData: boolean, projectProvider = 'any') {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'daytona', apiKey: 'dtn' });
    await f.store.setWorldProviderConnectionLimits(MANAGED_COMPUTE, 'daytona', { cpu: 4, network: 'basic', checkedAt: Date.now() });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'aws', apiKey: 'AKIA1234567890ABCDEF:secretvalue' });
    const project = await f.store.createProject('Data', { worldProvider: projectProvider }, f.organization.id);
    if (withData) {
      const managed = await new StorageLocationService(f.store, new LocalObjectStore(path.join(f.dir, 'objects')), f.broker)
        .ensureManaged(f.organization.id);
      await f.store.createResourceAttachment({ organizationId: f.organization.id, projectId: project.id, name: 'raw', driver: 'volume@1',
        target: { kind: 'path', path: 'raw' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
        storageLocationId: managed.id, publish: 'review' });
    }
    const daytona = { made: [] as string[] };
    const aws = { made: [] as string[] };
    const worlds = new WorldRegistry();
    worlds.register(fakeProvider('daytona', daytona));
    worlds.register(fakeProvider('aws', aws));
    const core = makeCoreActivities({ store: f.store, worlds, adapters: new Map(), profiles: new ProfileResolver(f.store, 'mock'),
      contentDir: path.join(f.dir, 'content'), providerConnections: f.connections, runners: new RunnerPoolService(f.store, f.connections) } as any);
    const task = async (computer: Record<string, unknown>) => (await f.store.createTask({ projectId: project.id, title: 'T',
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'T', computer } as any })).id;
    return { ...f, core, daytona, aws, task };
  }

  it('refuses a named basic-internet account before making a machine, as a choice of computer rather than a defect', async () => {
    const a = await activities(true);
    const taskId = await a.task({ provider: 'daytona', flavor: 'desktop' });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: 'daytona' }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'computer-unfit', nonRetryable: true });
    expect(failure.message).toBe(`This Daytona account ${BASIC_INTERNET_CANNOT_REACH}, so a computer there can't load this project's data. `
      + 'Choose another computer, or a Daytona account on Tier 3 or above (full internet).');
    expect(a.daytona.made).toEqual([]);
    // Not reported as tavya's error: another computer is people's to choose.
    expect(isComputerChoiceEscalation(`Activity task failed → ${failure.message}`)).toBe(true);
  });

  it('lets an inherited basic-internet default give way to Any (tavya-error e47f1fedac093871)', async () => {
    const a = await activities(true, 'daytona');
    const taskId = await a.task({});
    const handle = await a.core.createWorld({ taskId, base: 'main', kind: 'daytona' });
    expect(handle.kind).toBe('aws');
    expect(a.daytona.made).toEqual([]);
    expect(handle.meta?.routed).toBe("Daytona, the default, can't reach tavya; cheapest that fits");
    const routed = (await a.store.eventsSince(taskId, 0)).find((event) => event.type === 'world.routed');
    expect(routed?.payload.gaveWay).toEqual({ provider: 'daytona', reason: expect.stringContaining(BASIC_INTERNET_CANNOT_REACH) });
  });

  it('routes Any past it even when basic internet is enough for the task', async () => {
    const a = await activities(true);
    const taskId = await a.task({ provider: 'any', network: { unrestricted: true, basic: true } });
    expect((await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    const routed = (await a.store.eventsSince(taskId, 0)).find((event) => event.type === 'world.routed');
    expect(routed?.payload.rejected).toEqual([{ provider: 'daytona', funding: 'managed', reason: "basic internet can't reach tavya" }]);
  });

  it('keeps a basic-internet account for a project with nothing to fetch from tavya', async () => {
    const a = await activities(false);
    const taskId = await a.task({ provider: 'daytona' });
    expect((await a.core.createWorld({ taskId, base: 'main', kind: 'daytona' })).kind).toBe('daytona');
    expect(a.daytona.made).toEqual([taskId]);
  });
});

// tavya-error 3b4ed193f5ec0941 (rw-data #8, 2026-11-20): the organization's
// Computer named E2B (22 GB of disk at most) for a project with 31.3 GB of
// data. Each of three setup attempts filled the disk within 15 s of starting
// to restore it; the restore job, unable to write how it ended, looked lost
// ("the sandbox was restarted"), and after 15 minutes a person was asked, as
// tavya's own error.
describe("a world that must hold its project's data", () => {
  const GB = 2 ** 30;
  async function activities(dataBytes: number, projectProvider = 'any') {
    const f = await fixture({ plan: 'team' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'e2b', apiKey: 'e2b' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } } });
    const project = await f.store.createProject('Data', projectProvider === 'organization' ? {} : { worldProvider: projectProvider }, f.organization.id);
    const managed = await new StorageLocationService(f.store, new LocalObjectStore(path.join(f.dir, 'objects')), f.broker)
      .ensureManaged(f.organization.id);
    const attach = async (name: string, bytes: number, extra: Record<string, unknown> = {}) => {
      const attachment = await f.store.createResourceAttachment({ organizationId: f.organization.id, projectId: project.id, name, driver: 'volume@1',
        target: { kind: 'path', path: name }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
        storageLocationId: managed.id, publish: 'review', ...extra });
      return f.store.saveAndPromoteResourceRevision({ attachmentId: attachment.id, engine: 'restic@1', sealedRef: '{}',
        rootDigest: 'd'.repeat(64), bytes, storageLocationId: managed.id }, undefined);
    };
    await attach('raw_data', dataBytes);
    const e2b = { made: [] as string[], specs: [] as any[] };
    const hetzner = { made: [] as string[], specs: [] as any[] };
    const worlds = new WorldRegistry();
    worlds.register(fakeProvider('e2b', e2b));
    worlds.register(fakeProvider('hetzner', hetzner));
    const core = makeCoreActivities({ store: f.store, worlds, adapters: new Map(), profiles: new ProfileResolver(f.store, 'mock'),
      contentDir: path.join(f.dir, 'content'), providerConnections: f.connections, runners: new RunnerPoolService(f.store, f.connections) } as any);
    const task = async (computer: Record<string, unknown>) => (await f.store.createTask({ projectId: project.id, title: 'T',
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'T', computer } as any })).id;
    return { ...f, project, core, e2b, hetzner, task, attach };
  }

  it('refuses a named computer whose disk cannot hold the data, before making a machine, as a choice of computer', async () => {
    const a = await activities(33_604_728_759);
    const taskId = await a.task({ provider: 'e2b' });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: 'e2b' }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'computer-unfit', nonRetryable: true });
    expect(failure.message).toBe(`This project's data takes 31.3 GB, so its computer needs 40 GB of disk, and one on this E2B account `
      + `has at most 22 GB: it ${DISK_CANNOT_HOLD_DATA}. Choose another computer (Any picks one that fits).`);
    expect(a.e2b.made).toEqual([]);
    // Not reported as tavya's error: another computer is people's to choose.
    expect(isComputerChoiceEscalation(`Activity task failed → ${failure.message}`)).toBe(true);
  });

  // tavya-error e47f1fedac093871 (rw-data #8 again, 2026-11-24): the task
  // was a "Repair GitHub workflow" run with no Computer of its own, so it
  // inherited the organization's E2B, stored before Any existed; the clean
  // refusal above stopped it on every Retry, and would stop every later run.
  it('lets an inherited default that cannot hold the data give way to Any, and records why', async () => {
    for (const where of ['project', 'organization'] as const) {
      const a = await activities(33_604_728_759, where === 'project' ? 'e2b' : 'organization');
      if (where === 'organization') await a.store.setOrganizationExecutionPolicy(a.organization.id, { worldProvider: 'e2b' });
      expect((await a.store.effectiveTaskConfig(a.project, await a.task({}))).worldProvider).toBe('e2b');
      for (const computer of [{}, { cpu: 4, memoryMb: 8192 }]) {
        const taskId = await a.task(computer);
        const handle = await a.core.createWorld({ taskId, base: 'main', kind: 'e2b' });
        expect(handle.kind).toBe('hetzner');
        expect(a.e2b.made).toEqual([]);
        const routed = (await a.store.eventsSince(taskId, 0)).find((event) => event.type === 'world.routed');
        expect(routed?.payload).toMatchObject({ provider: 'hetzner',
          rejected: [{ provider: 'e2b', funding: 'managed', reason: 'at most 22 GB disk, and its data needs 40' }],
          gaveWay: { provider: 'e2b', reason: expect.stringContaining(DISK_CANNOT_HOLD_DATA) } });
        expect(handle.meta?.routed).toBe(`E2B, the default, ${DISK_CANNOT_HOLD_DATA}; cheapest that fits`);
        expect(a.hetzner.specs.at(-1).resources).toMatchObject({ diskGb: 40 });
      }
    }
  });

  it('keeps an inherited default that holds the data', async () => {
    const a = await activities(2 * 2 ** 30, 'e2b');
    const taskId = await a.task({});
    expect((await a.core.createWorld({ taskId, base: 'main', kind: 'e2b' })).kind).toBe('e2b');
    expect((await a.store.eventsSince(taskId, 0)).some((event) => event.type === 'world.routed')).toBe(false);
  });

  it('routes Any to an account whose disks hold the data, and asks it for a disk that does', async () => {
    const a = await activities(33_604_728_759);
    const taskId = await a.task({ provider: 'any' });
    expect((await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER })).kind).toBe('hetzner');
    const routed = (await a.store.eventsSince(taskId, 0)).find((event) => event.type === 'world.routed');
    expect(routed?.payload.rejected).toEqual([{ provider: 'e2b', funding: 'managed', reason: 'at most 22 GB disk, and its data needs 40' }]);
    expect(a.hetzner.specs[0].resources).toMatchObject({ diskGb: 40 });
    // The Computer as asked is what the lifecycle sweep compares: no resize.
    expect((await a.store.currentWorld(taskId))?.meta?.computer).not.toHaveProperty('diskGb');
  });

  it('keeps a disk already large enough, and the provider default for data that fits it', async () => {
    const a = await activities(30 * GB);
    const big = await a.task({ provider: 'hetzner', diskGb: 100 });
    await a.core.createWorld({ taskId: big, base: 'main', kind: 'hetzner' });
    expect(a.hetzner.specs[0].resources).toMatchObject({ diskGb: 100 });
    const b = await activities(2 * GB);
    const small = await b.task({ provider: 'e2b' });
    expect((await b.core.createWorld({ taskId: small, base: 'main', kind: 'e2b' })).kind).toBe('e2b');
    expect(b.e2b.specs[0].resources?.diskGb).toBeUndefined();
  });

  it('counts only what setup restores: not on-demand data, which a world fetches part by part', async () => {
    const a = await activities(2 * GB);
    await a.attach('archive', 500 * GB, { onDemand: true });
    const taskId = await a.task({ provider: 'e2b' });
    expect((await a.core.createWorld({ taskId, base: 'main', kind: 'e2b' })).kind).toBe('e2b');
  });

  it('says so when no computer the organization can use holds the data', async () => {
    const a = await activities(300 * GB);
    const taskId = await a.task({ provider: 'any' });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'computer-unfit', nonRetryable: true });
    expect(failure.message).toContain(`No computer this organization can use ${DISK_CANNOT_HOLD_DATA} (300 GB, so 335 GB of disk)`);
    expect(isComputerChoiceEscalation(failure.message)).toBe(true);
    expect([...a.e2b.made, ...a.hetzner.made]).toEqual([]);
  });
});

function fakeServiceAccount() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { type: 'service_account', project_id: 'p', client_email: 'sa@p.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

// Rehearse upgrade run 47380394492 (#1202, #1210): the rehearsal's
// organization has one E2B account, whose stand-in sandboxes see the runner's
// whole disk, so its first task recorded tens of GB of disk; Auto gave the
// second more than E2B's 22 GB, and "Any" stopped it in Setup for a person:
// "No computer this organization can use fits this task: E2B: at most 22 GB
// disk". A size Auto chose — one nobody set — must never make a task unfit.
describe.each(storeBackends)('Auto sizes within the account a task runs on ($name)', ({ open }) => {
  async function activities(options: { hetzner?: boolean; load?: number } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-auto-route-'));
    const store = await open({ hosted: true });
    cleanups.push(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const connections = new WorldProviderConnectionService(store, new CredentialBroker(new Vault(path.join(dir, 'vault'))), probes);
    const organization = await store.createOrganization({ name: 'Rehearsal', ownerUserId: 'owner' });
    await store.setOrganizationPlan(organization.id, 'team');
    // Its own E2B account, as PUT /api/organizations/:id/world-providers/e2b makes it,
    // set to "Always use first" (as every connection made before 2026-12-27 is).
    await connections.save({ organizationId: organization.id, provider: 'e2b', apiKey: 'e2b_own', alwaysFirst: true });
    if (options.hetzner)
      await connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } } });
    const project = await store.createProject('Seed', { worldProvider: 'any' }, organization.id);
    // Six measured tasks, each with 40 GB on its disk: 50 GB with headroom.
    for (let i = 0; i < 6; i++)
      await recordWorldUsage(store.db, { taskId: `task_seed_${i}`, generation: 1, projectId: project.id, provider: 'e2b',
        machine: { cpu: 2, memoryMb: 4096 }, memoryMb: 1000, diskMb: 40 * 1024, ...(options.load ? { load: options.load } : {}),
        at: Date.now() - (i + 1) * 60_000 });
    const e2b = { made: [] as string[], specs: [] as any[], full: undefined as string | undefined };
    const hetzner = { made: [] as string[], specs: [] as any[], full: undefined as string | undefined };
    const worlds = new WorldRegistry();
    worlds.register(fakeProvider('e2b', e2b));
    worlds.register(fakeProvider('hetzner', hetzner));
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
      contentDir: path.join(dir, 'content'), providerConnections: connections, runners: new RunnerPoolService(store, connections) } as any);
    const task = async (computer: Record<string, unknown>) => (await store.createTask({ projectId: project.id, title: 'T',
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'T', computer } as any })).id;
    const events = async (taskId: string, type: string) => (await store.eventsSince(taskId, 0)).filter((event) => event.type === type);
    return { store, connections, organization, project, core, e2b, hetzner, task, events };
  }

  it('gives a disk history asks more of than the only account allows that account\'s most, on Any and on E2B named', async () => {
    const a = await activities();
    for (const provider of [ANY_PROVIDER, 'e2b']) {
      const taskId = await a.task({ provider });
      const handle = await a.core.createWorld({ taskId, base: 'main', kind: provider });
      expect(handle.kind).toBe('e2b');
      expect(a.e2b.specs.at(-1).resources).toMatchObject({ diskGb: 22 });
      const reason = '2 GB, from the last 6 tasks; 22 GB disk, the most this account allows';
      expect(handle.meta?.autoSize).toEqual({ dimensions: ['cpu', 'memoryMb', 'diskGb'], reason, basis: 6 });
      expect(handle.meta?.computer).toMatchObject({ diskGb: 22 });
      expect((await a.events(taskId, 'world.auto-sized'))[0]?.payload).toMatchObject({ reason, machine: { diskGb: 22 } });
    }
    expect(a.e2b.made).toHaveLength(2);
  });

  it('still refuses a disk a person set, with the message it always had', async () => {
    const a = await activities();
    const taskId = await a.task({ provider: ANY_PROVIDER, diskGb: 30 });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER }).catch((error) => error);
    expect(failure.message).toBe('No computer this organization can use fits this task: E2B: at most 22 GB disk. '
      + 'Change its Computer, or connect another under Settings → Computers.');
    expect(a.e2b.made).toEqual([]);
  });

  it('fits each size Auto chose to the account that takes it, when no one account allows them all', async () => {
    // "Any"'s ceiling is each size's most on some account: 8 CPU (E2B) and
    // 200 GB disk (Hetzner), which no single account gives.
    const a = await activities({ hetzner: true, load: 7 });
    const first = await a.task({ provider: ANY_PROVIDER });
    expect((await a.core.createWorld({ taskId: first, base: 'main', kind: ANY_PROVIDER })).kind).toBe('e2b');
    expect(a.e2b.specs[0].resources).toMatchObject({ cpu: 8, diskGb: 22 });
    expect((await a.events(first, 'world.routed'))[0]?.payload.rejected).toEqual([]);
    // E2B is full: Hetzner takes it at its own most CPUs, with the disk history asks for.
    a.e2b.full = 'E2B: the concurrent sandbox limit is reached';
    const second = await a.task({ provider: ANY_PROVIDER });
    const handle = await a.core.createWorld({ taskId: second, base: 'main', kind: ANY_PROVIDER });
    expect(handle.kind).toBe('hetzner');
    expect(a.hetzner.specs[0].resources).toMatchObject({ cpu: 4, diskGb: 50 });
    expect(handle.meta?.computer).toMatchObject({ cpu: 4, diskGb: 50 });
  });
});
