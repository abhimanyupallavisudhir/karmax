// The computer quote (wiki features/compute-routing § Quote): a form shows
// where a task would run and what an hour of it takes from the compute credit,
// nothing is reserved, a start that would now cost more is refused with the new
// quote, and what it started at is a ceiling routing, restores and moves keep.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { MANAGED_COMPUTE, WorldProviderConnectionService } from '../src/world/connections.js';
import { waiters } from '../src/world/compute-queue.js';
import { chargeOf, ComputeAboveCeiling, ComputeCeilingTooLow, ComputeRouter, previewOf, rankComputeOptions, type ComputeOption } from '../src/world/compute-router.js';
import { listRate } from '../src/world/managed-compute.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { ANY_PROVIDER, hourlyPrice, parseHourlyPrice } from '../src/domain/computer.js';
import { ComputerUnfit, providerFeatures, providerRegion } from '../src/domain/computer-limits.js';
import { isComputerChoiceEscalation } from '../src/domain/escalation.js';
import { WorldRegistry } from '../src/world/registry.js';
import { RunnerPoolService } from '../src/world/runners.js';
import { WorldCheckpointService } from '../src/world/checkpoint.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver, seedProfiles } from '../src/agent/profiles.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { KarmaxApi } from '../src/platform/api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const probes = { check: async () => {}, limits: async () => ({}) };

const option = (provider: string, funding: 'own' | 'managed', extra: Partial<ComputeOption> = {}): ComputeOption => ({
  provider, funding, limits: { cpu: 16, memoryMb: 65_536, diskGb: 2048 }, features: providerFeatures(provider),
  region: providerRegion(provider), ...extra });
const pricing = { multiplier: 2, metered: true };
/** tavya's price for an hour of `provider` at `shape`: 2× the provider's, up to a tenth of a cent. */
const charge = (provider: string, shape = { cpu: 2, memoryMb: 2048, diskGb: 20 }) => {
  const rate = listRate(provider, shape);
  return Math.ceil(2 * (rate.activeMicrosPerHour + rate.diskMicrosPerHour) / 1000) * 1000;
};

async function fixture(options: { plan?: string } = { plan: 'team' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-compute-quote-'));
  const store = await Store.create(':memory:', { hosted: true });
  cleanups.push(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const connections = new WorldProviderConnectionService(store, new CredentialBroker(new Vault(path.join(dir, 'vault'))), probes);
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  if (options.plan) await store.setOrganizationPlan(organization.id, options.plan as any);
  const router = new ComputeRouter(store, connections);
  return { dir, store, connections, organization, router };
}

describe('what a candidate costs', () => {
  it('prices managed compute at tavya\'s price and an own account at nothing, for the machine it really gets', () => {
    const route = rankComputeOptions({}, [option('hetzner', 'managed'), option('e2b', 'own'), option('fly', 'managed'), option('agent37', 'managed')],
      undefined, pricing);
    const by = (provider: string) => route.candidates.find((candidate) => candidate.provider === provider)!;
    expect(by('e2b')).toMatchObject({ chargeMicrosPerHour: 0, costMicrosPerHour: expect.any(Number) });
    expect(by('hetzner').chargeMicrosPerHour).toBe(charge('hetzner'));
    // Whole tenths of a cent, so the price people read is the price held.
    expect(by('hetzner').chargeMicrosPerHour! % 1000).toBe(0);
    expect(parseHourlyPrice(hourlyPrice(by('hetzner').chargeMicrosPerHour!))).toBe(by('hetzner').chargeMicrosPerHour);
    // Fly runs performance CPUs with 2 GB each; Agent37 sells 2 CPU / 4 GB at the least.
    expect(by('fly').machine).toEqual({ cpu: 2, memoryMb: 4096, diskGb: 20 });
    expect(by('agent37').machine).toEqual({ cpu: 2, memoryMb: 4096, diskGb: 20 });
    // Nothing to charge where the credit is unmetered.
    expect(chargeOf({}, { provider: 'hetzner', funding: 'managed' }, { multiplier: 2, metered: false }).chargeMicrosPerHour).toBe(0);
  });

  it('passes over a candidate dearer than the task\'s ceiling, saying so', () => {
    const ceiling = charge('hetzner');
    const route = rankComputeOptions({}, [option('hetzner', 'managed'), option('aws', 'managed')], undefined, { ...pricing, ceiling });
    expect(route.candidates.map((candidate) => candidate.provider)).toEqual(['hetzner']);
    expect(route.rejected).toEqual([expect.objectContaining({ provider: 'aws', aboveCeiling: true, chargeMicrosPerHour: charge('aws'),
      reason: `${hourlyPrice(charge('aws'))}, above ${hourlyPrice(ceiling)}` })]);
    // A ceiling of nothing (an own account was shown) keeps to own accounts.
    expect(rankComputeOptions({}, [option('hetzner', 'managed'), option('e2b', 'own')], undefined, { ...pricing, ceiling: 0 })
      .candidates.map((candidate) => candidate.provider)).toEqual(['e2b']);
  });
});

describe('the preview', () => {
  it('says where a task would run, what it gets and costs, the next ones and the rejected, and changes nothing', async () => {
    const f = await fixture({ plan: 'free' });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'gcp', apiKey: JSON.stringify(fakeServiceAccount()), config: {} });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } } });
    // Out of credit on the free plan: a real start would ask auto top-up; a preview must not.
    const spent = await f.router.preview(f.organization.id, { worldProvider: 'any' });
    expect(spent).toMatchObject({ provider: 'any', reason: expect.stringMatching(/^Out of credits/) });
    expect(await f.store.kvGet(`compute-short:${f.organization.id}`)).toBeUndefined();

    await f.store.setOrganizationPlan(f.organization.id, 'team');
    const preview = await f.router.preview(f.organization.id, { worldProvider: 'any', resources: { cpu: 2, memoryMb: 4096 } });
    expect(preview).toMatchObject({ provider: 'hetzner', funding: 'managed', machine: { cpu: 2, memoryMb: 4096, diskGb: 20 },
      priceMicrosPerHour: charge('hetzner', { cpu: 2, memoryMb: 4096, diskGb: 20 }), reason: 'cheapest that fits',
      quote: { provider: 'hetzner', priceMicrosPerHour: charge('hetzner', { cpu: 2, memoryMb: 4096, diskGb: 20 }) },
      next: [expect.objectContaining({ provider: 'gcp', priceMicrosPerHour: expect.any(Number) })], rejected: [] });
    const big = await f.router.preview(f.organization.id, { worldProvider: 'any', resources: { cpu: 8 } });
    expect(big).toMatchObject({ provider: 'gcp', rejected: [{ provider: 'hetzner', funding: 'managed', reason: 'at most 4 CPU' }] });
    // A named provider: only its account is judged.
    expect(await f.router.preview(f.organization.id, { worldProvider: 'gcp' }))
      .toMatchObject({ provider: 'gcp', reason: 'the provider its Computer names', next: [] });
    // Nothing reserved, queued or remembered.
    expect(await waiters(f.store)).toEqual([]);
    expect(await f.store.kvGet(`compute-short:${f.organization.id}`)).toBeUndefined();
  });

  it('quotes a task that would wait at the dearest of the computers it waits for', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'gcp', apiKey: JSON.stringify(fakeServiceAccount()),
      config: { limits: { cpu: 8, memoryMb: 32_768, diskGb: 1024 } } });
    await f.store.setWorldProviderConnectionLimits(MANAGED_COMPUTE, 'gcp', { cpu: 8, pool: { cpu: 8 }, checkedAt: Date.now() });
    const project = await f.store.createProject('Busy', { worldProvider: 'any' }, f.organization.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Big', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } as any });
    await new RunnerPoolService(f.store, f.connections).acquire({ project, taskId: task.id, worldId: task.id, provider: 'gcp', resources: { cpu: 8, memoryMb: 4096 } });
    const preview = await f.router.preview(f.organization.id, { worldProvider: 'any' });
    expect(preview).toMatchObject({ provider: 'any', waits: true, reason: expect.stringMatching(/^Every computer this task can use is full/),
      quote: { provider: 'any', priceMicrosPerHour: charge('gcp') } });
    expect(await waiters(f.store)).toEqual([]);
  });
});

describe('a task\'s world wakes on the account it is on (tavya-error ac2cfcd1aee301cc)', () => {
  it('prefers the world\'s account, never another account of the same provider', () => {
    const accounts = [option('e2b', 'managed'), option('hetzner', 'managed'), option('e2b', 'own')];
    const own = rankComputeOptions({}, accounts, { provider: 'e2b', funding: 'own' }, pricing);
    expect(own.candidates[0]).toMatchObject({ provider: 'e2b', funding: 'own' });
    expect(previewOf(own)).toMatchObject({ provider: 'e2b', funding: 'own', reason: 'where it ran before', quote: { priceMicrosPerHour: 0 } });
    // The world's own account takes no new computers (Disconnecting): tavya's
    // E2B is not "where it ran before", and the cheapest that fits leads.
    const gone = rankComputeOptions({}, accounts.filter((account) => account.funding === 'managed'), { provider: 'e2b', funding: 'own' }, pricing);
    expect(previewOf(gone)).toMatchObject({ provider: 'hetzner', funding: 'managed', reason: 'cheapest that fits',
      quote: { provider: 'hetzner', priceMicrosPerHour: charge('hetzner') } });
    // A world on tavya's E2B stays there, past the organization's own.
    expect(previewOf(rankComputeOptions({}, accounts, { provider: 'e2b', funding: 'managed' }, pricing)))
      .toMatchObject({ provider: 'e2b', funding: 'managed', reason: 'where it ran before' });
  });

  it('quotes a task whose world is parked on a Disconnecting own E2B as a new computer would run, not at tavya\'s E2B', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'e2b', apiKey: 'e', config: {} });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: {} });
    await f.connections.save({ organizationId: f.organization.id, provider: 'e2b', apiKey: 'mine', config: {} });
    const project = await f.store.createProject('Own E2B', { worldProvider: 'any' }, f.organization.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Parked', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } as any });
    // Made on the organization's own E2B: no `meta.funding`.
    const world = await f.store.registerWorld({ id: task.id, kind: 'e2b', root: '/home/user', branch: 'b', base: 'main' } as any, project.id);
    await f.store.setWorldState(world, 'parked');
    const { computerRoute } = await import('../src/platform/computer-route.js');
    const deps = { store: f.store, providerConnections: f.connections, hosted: true };
    const config = { worldProvider: 'any', resources: { cpu: 2, memoryMb: 2048 } } as const;
    // While the own E2B takes computers, the world wakes there: nothing from the credit.
    expect(await computerRoute(deps, project, config, { taskId: task.id }))
      .toMatchObject({ provider: 'e2b', funding: 'own', reason: 'where it ran before', quote: { provider: 'e2b', priceMicrosPerHour: 0 } });
    // Disconnected with the world still on it: it drains.
    expect(await f.connections.disconnect(f.organization.id, 'e2b', 1)).toMatchObject({ disconnecting: true });
    const draining = await computerRoute(deps, project, config, { taskId: task.id });
    expect(draining).toMatchObject({ provider: 'hetzner', funding: 'managed', reason: 'cheapest that fits' });
    expect(draining.quote!.priceMicrosPerHour).toBeLessThan(charge('e2b'));
    // A world made on tavya's E2B wakes there, before a cheaper Hetzner.
    await f.store.updateWorldMeta(world, { funding: 'managed' });
    expect(await computerRoute(deps, project, config, { taskId: task.id }))
      .toMatchObject({ provider: 'e2b', funding: 'managed', reason: 'where it ran before', quote: { provider: 'e2b', priceMicrosPerHour: charge('e2b') } });
    // Hibernated, it has no machine to wake: its restore is routed afresh.
    await f.store.setWorldState(world, 'hibernated');
    expect(await computerRoute(deps, project, config, { taskId: task.id })).toMatchObject({ provider: 'hetzner', reason: 'cheapest that fits' });
  });
});

describe('the ceiling', () => {
  it('waits rather than fall over to a dearer computer, naming the way to start it now', async () => {
    const f = await fixture();
    const route = rankComputeOptions({}, [option('hetzner', 'managed'), option('aws', 'managed')], undefined, { ...pricing, ceiling: charge('hetzner') });
    const tried: string[] = [];
    const failure = await f.router.run(f.organization.id, route, async (next) => {
      tried.push(next.provider);
      throw new ProviderCapacityFull('Hetzner: the CPU limit is full');
    }, async () => {}).catch((error) => error);
    expect(tried).toEqual(['hetzner']);
    expect(failure).toBeInstanceOf(ComputeAboveCeiling);
    expect(failure).toBeInstanceOf(ProviderCapacityFull);
    expect(failure.message).toBe(`Every computer this task can use at up to ${hourlyPrice(charge('hetzner'))} is full `
      + `(Hetzner (tavya's): Hetzner: the CPU limit is full). Waiting for one to free up, or run on AWS (tavya's) at ${hourlyPrice(charge('aws'))}.`);
    expect(parseHourlyPrice(failure.message.slice(failure.message.indexOf('run on')))).toBe(charge('aws'));
    // None at or below it at all: no wait ever ends that (prices do not fall), so it stops for a person, with the way out.
    const none = rankComputeOptions({}, [option('aws', 'managed')], undefined, { ...pricing, ceiling: 0 });
    const nothing = await f.router.run(f.organization.id, none, async () => 'never', async () => {}).catch((error) => error);
    expect(nothing).toBeInstanceOf(ComputeCeilingTooLow);
    expect(nothing).toBeInstanceOf(ComputerUnfit);
    expect(nothing).not.toBeInstanceOf(ProviderCapacityFull);
    expect(nothing.message).toBe(`This task's max price, $0.00/h, is below every computer that can take it: the cheapest is AWS (tavya's) `
      + `at ${hourlyPrice(charge('aws'))} for 2 CPU · 2 GB · 20 GB disk. Run on AWS (tavya's) at ${hourlyPrice(charge('aws'))} to start now.`);
    expect(isComputerChoiceEscalation(nothing.message)).toBe(true);
  });

  /** pramana #230 (2026-12-07): 8 CPU · 8 GB · 70 GB asked, 206.8 GB of project data, so a 217 GB disk; its ceiling
   * ($0.332/h) was Hetzner's price at 70 GB. Hetzner fits at $0.352/h but has no room; Google Cloud, AWS and Fly fit
   * and have room, dearer; E2B, Daytona and Agent37 can't take it at all. */
  const pramana = { cpu: 8, memoryMb: 8192, diskGb: 70, fullInternet: true, holdsData: { bytes: 206_841_074_498, diskGb: 217 } };
  const at70 = () => charge('hetzner', { cpu: 8, memoryMb: 8192, diskGb: 70 });
  const at217 = (provider: string) => chargeOf(pramana, { provider, funding: 'managed' }, pricing).chargeMicrosPerHour;
  const pramanaOptions = (hetzner: Partial<ComputeOption> = { busy: '16 of its 20 CPUs in use' }) => [
    option('hetzner', 'managed', hetzner), option('gcp', 'managed'), option('aws', 'managed'), option('fly', 'managed'),
    option('e2b', 'managed', { limits: { cpu: 8, memoryMb: 8192, diskGb: 29 } }), option('daytona', 'managed', { limits: { cpu: 4, memoryMb: 8192, diskGb: 50 } })];

  it('stops a task whose max price is below every computer that fits, naming the cheapest, why, and both ways out (pramana #230)', async () => {
    const f = await fixture();
    const route = rankComputeOptions(pramana, pramanaOptions(), undefined, { ...pricing, ceiling: at70() });
    expect(route.candidates).toEqual([]);
    // Busy and above the ceiling: both said, not only the price.
    expect(route.rejected.find((option) => option.provider === 'hetzner')).toMatchObject({ busy: true, aboveCeiling: true,
      reason: `${hourlyPrice(at217('hetzner'))}, above ${hourlyPrice(at70())}; 16 of its 20 CPUs in use` });
    const recorded: any[] = [];
    const failure = await f.router.run(f.organization.id, { ...route, taskId: 'task_230' }, async () => 'never',
      async (decision) => { recorded.push(decision); }).catch((error) => error);
    expect(failure).toBeInstanceOf(ComputeCeilingTooLow);
    expect(failure.message).toBe(`This task's max price, ${hourlyPrice(at70())}, is below every computer that can take it: the cheapest is `
      + `Hetzner (tavya's) at ${hourlyPrice(at217('hetzner'))} for 8 CPU · 8 GB · 217 GB disk (the disk holds this project's data, 193 GB); `
      + `16 of its 20 CPUs in use. Run on Google Cloud (tavya's) at ${hourlyPrice(at217('gcp'))} to start now, `
      + `or allow ${hourlyPrice(at217('hetzner'))} to wait for Hetzner (tavya's).`);
    // Never "full": nothing within its price exists to wait for.
    expect(failure.message).not.toMatch(/full/);
    expect(recorded[0].reason).toBe(failure.message);
    // Its Parameters line: no quote to start with, and what it takes.
    const preview = previewOf(route);
    expect(preview).toMatchObject({ reason: failure.message, minimumMicrosPerHour: at217('hetzner'), ceilingMicrosPerHour: at70() });
    expect(preview.quote).toBeUndefined();
    expect(preview.waits).toBeUndefined();
    // The cheapest that fits has room: one way out.
    const roomy = rankComputeOptions(pramana, pramanaOptions({}), undefined, { ...pricing, ceiling: at70() });
    expect((await f.router.run(f.organization.id, roomy, async () => 'never', async () => {}).catch((error) => error)).message)
      .toMatch(new RegExp(`\\. Run on Hetzner \\(tavya's\\) at \\${hourlyPrice(at217('hetzner'))} to start now\\.$`));
    // None that fits has room: allowing the cheapest's price is the way, and then it waits for it.
    const crowded = rankComputeOptions(pramana, pramanaOptions().map((option) => ['gcp', 'aws', 'fly'].includes(option.provider)
      ? { ...option, busy: 'all 4 in use' } : option), undefined, { ...pricing, ceiling: at70() });
    const stopped = await f.router.run(f.organization.id, crowded, async () => 'never', async () => {}).catch((error) => error);
    expect(stopped).toBeInstanceOf(ComputeCeilingTooLow);
    expect(stopped.message).toMatch(new RegExp(`\\. Allow \\${hourlyPrice(at217('hetzner'))} to wait for Hetzner \\(tavya's\\)\\.$`));
  });

  it('still waits when a computer within its max price fits but is full, listing only those as full', async () => {
    const f = await fixture();
    // Hetzner at 217 GB is within the ceiling but has no room; Google Cloud is dearer and busy too; AWS is dearer with room.
    const route = rankComputeOptions(pramana, pramanaOptions().map((option) => option.provider === 'gcp' ? { ...option, busy: 'all 4 in use' } : option),
      undefined, { ...pricing, ceiling: at217('hetzner') });
    const failure = await f.router.run(f.organization.id, route, async () => 'never', async () => {}).catch((error) => error);
    expect(failure).toBeInstanceOf(ComputeAboveCeiling);
    expect(failure.message).toBe(`Every computer this task can use at up to ${hourlyPrice(at217('hetzner'))} is full (Hetzner (tavya's): `
      + `16 of its 20 CPUs in use). Waiting for one to free up, or run on AWS (tavya's) at ${hourlyPrice(at217('aws'))}.`);
  });

  it('never queues a task for an account that can\'t take it, nor for one above its max price', async () => {
    const f = await fixture();
    // Google Cloud: 8 CPUs, all held by another task. Hetzner: 4 CPUs at most, so an 8-CPU task never fits there.
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'gcp', apiKey: JSON.stringify(fakeServiceAccount()),
      config: { limits: { cpu: 8, memoryMb: 32_768, diskGb: 1024 } } });
    await f.store.setWorldProviderConnectionLimits(MANAGED_COMPUTE, 'gcp', { cpu: 8, pool: { cpu: 8 }, checkedAt: Date.now() });
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { limits: { cpu: 4, memoryMb: 8192, diskGb: 200, pool: { cpu: 4 } } } });
    const project = await f.store.createProject('Busy', { worldProvider: 'any' }, f.organization.id);
    const other = await f.store.createTask({ projectId: project.id, title: 'Holder', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } as any });
    await new RunnerPoolService(f.store, f.connections).acquire({ project, taskId: other.id, worldId: other.id, provider: 'gcp', resources: { cpu: 8, memoryMb: 4096 } });
    const hetznerFull = await f.store.createTask({ projectId: project.id, title: 'Hetzner holder', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'x' } as any });
    await new RunnerPoolService(f.store, f.connections).acquire({ project, taskId: hetznerFull.id, worldId: hetznerFull.id, provider: 'hetzner', resources: { cpu: 4, memoryMb: 4096 } });
    const big = { worldProvider: 'any', resources: { cpu: 8, memoryMb: 8192 } } as const;
    // Below Google Cloud's price: it stops, and waits in no queue.
    const capped = await f.router.route(f.organization.id, { ...big, maxPriceMicrosPerHour: 1000 }, undefined, { taskId: 'capped' });
    expect(capped.rejected.find((option) => option.provider === 'gcp')).toMatchObject({ busy: true, aboveCeiling: true });
    // Looked at, not waited for: no other task ever finds it ahead in Google Cloud's line.
    expect(await waiters(f.store)).toEqual([]);
    await expect(f.router.run(f.organization.id, capped, async () => 'never', async () => {})).rejects.toBeInstanceOf(ComputeCeilingTooLow);
    expect(await waiters(f.store)).toEqual([]);
    // Without a ceiling it waits for Google Cloud, and only Google Cloud: Hetzner can never give it 8 CPUs.
    const free = await f.router.route(f.organization.id, big, undefined, { taskId: 'free' });
    await expect(f.router.run(f.organization.id, free, async () => 'never', async () => {})).rejects.toBeInstanceOf(ProviderCapacityFull);
    expect((await waiters(f.store)).map((waiter) => [waiter.taskId, Object.keys(waiter.accounts)])).toEqual([['free', [`${MANAGED_COMPUTE}:gcp`]]]);
  });

  async function activities() {
    const f = await fixture();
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
    // A max price here is one a person typed (`_maxPriceBy`), unless `unset`: one only tavya worked out.
    const task = async (title: string, computer?: Record<string, unknown>, unset = false) => (await f.store.createTask({ projectId: project.id, title,
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title, ...(computer ? { computer } : {}),
        ...(computer?.maxPriceMicrosPerHour != null && !unset ? { _maxPriceBy: { by: 'user:owner', label: 'Owner', at: 1 } } : {}) } as any })).id;
    return { ...f, project, core, hetzner, aws, task };
  }

  it('keeps a new world at or below the task\'s ceiling, and a raised ceiling lets it start', async () => {
    const a = await activities();
    a.hetzner.full = 'Hetzner: the CPU limit is full';
    const taskId = await a.task('Capped', { maxPriceMicrosPerHour: charge('hetzner') });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'world-capacity' });
    expect(failure.message).toMatch(/run on AWS \(tavya's\) at \$[\d.]+\/h\.$/);
    expect(a.aws.made).toEqual([]);
    // The fix: the ceiling at AWS's price (what POST …/computer-price does).
    await a.store.patchTaskParams(taskId, { computer: { maxPriceMicrosPerHour: parseHourlyPrice(failure.message.slice(failure.message.indexOf('run on'))) },
      _maxPriceBy: { by: 'user:owner', label: 'Owner', at: 2 } });
    expect((await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    // Without a ceiling, today's behaviour: it falls over to AWS.
    const free = await a.task('Uncapped');
    expect((await a.core.createWorld({ taskId: free, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
  });

  // pramana #231 (2026-12-18): it waited for Hetzner under a max price after its owner removed it by hand.
  // The price is read when a machine is chosen, so removing it lets the next try run where there is room;
  // a price it started with, or one nobody set, holds nothing back.
  it('runs where there is room as soon as its max price is removed, and never under one nobody set (pramana #231)', async () => {
    const a = await activities();
    a.hetzner.full = 'Hetzner refused a 2-CPU, 4 GB server: tavya\'s Hetzner account has no 2 CPUs free.';
    const capped = await a.task('Capped', { maxPriceMicrosPerHour: charge('hetzner') });
    // It started with that price: the record of its start holds it too.
    await a.store.claimTaskStart(capped, { computer: { maxPriceMicrosPerHour: charge('hetzner') } }, 'run' as never);
    expect(await a.core.createWorld({ taskId: capped, base: 'main', kind: ANY_PROVIDER }).catch((error) => error)).toMatchObject({ type: 'world-capacity' });
    expect(a.aws.made).toEqual([]);
    // Its owner removes it in Parameters: the next try runs on AWS, the start record notwithstanding.
    await a.store.patchTaskParams(capped, { computer: null, _maxPriceBy: null });
    expect((await a.core.createWorld({ taskId: capped, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    // A price only tavya worked out (the form's quote, a re-price): no limit at all.
    const quoted = await a.task('Quoted', { maxPriceMicrosPerHour: charge('hetzner') }, true);
    expect((await a.core.createWorld({ taskId: quoted, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
    // A Task default is someone's too: it holds every task without its own, read as it is now.
    const { saveProjectComputer } = await import('../src/platform/computer-settings.js');
    await saveProjectComputer(a.store, (await a.store.getProject(a.project.id))!, { maxPriceMicrosPerHour: charge('hetzner') }, { hosted: true });
    const defaulted = await a.task('Defaulted');
    expect(await a.core.createWorld({ taskId: defaulted, base: 'main', kind: ANY_PROVIDER }).catch((error) => error)).toMatchObject({ type: 'world-capacity' });
    await saveProjectComputer(a.store, (await a.store.getProject(a.project.id))!, {}, { hosted: true });
    expect((await a.core.createWorld({ taskId: defaulted, base: 'main', kind: ANY_PROVIDER })).kind).toBe('aws');
  });

  it('stops a new world whose max price is below every computer that fits, for a person, instead of waiting a day', async () => {
    const a = await activities();
    const taskId = await a.task('Too cheap', { maxPriceMicrosPerHour: charge('hetzner') - 1000 });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: ANY_PROVIDER }).catch((error) => error);
    expect(failure).toMatchObject({ type: 'computer-unfit', nonRetryable: true });
    expect(failure.message).toMatch(/^This task's max price, \$[\d.]+\/h, is below every computer that can take it: the cheapest is Hetzner \(tavya's\)/);
    expect(failure.message).toMatch(new RegExp(`Run on Hetzner \\(tavya's\\) at \\${hourlyPrice(charge('hetzner'))} to start now\\.$`));
    expect(a.hetzner.made).toEqual([]);
    expect((await a.store.eventsOfType(taskId, 'world.routed')).at(-1)?.payload.reason).toBe(failure.message);
    expect(await waiters(a.store)).toEqual([]);
  });

  it('keeps a named provider to the ceiling too', async () => {
    const a = await activities();
    const taskId = await a.task('Pinned', { provider: 'aws', maxPriceMicrosPerHour: charge('aws') - 1000 });
    const failure = await a.core.createWorld({ taskId, base: 'main', kind: 'aws' }).catch((error) => error);
    // Its account's price never falls: a person's decision, at once.
    expect(failure).toMatchObject({ type: 'computer-unfit', nonRetryable: true,
      message: `This task's max price, ${hourlyPrice(charge('aws') - 1000)}, is below AWS (tavya's), the computer it names, at ${hourlyPrice(charge('aws'))}. `
        + `Run on AWS (tavya's) at ${hourlyPrice(charge('aws'))} to start it, or change its Computer.` });
    expect(isComputerChoiceEscalation(failure.message)).toBe(true);
    expect(a.aws.made).toEqual([]);
    await a.store.patchTaskParams(taskId, { computer: { provider: 'aws', maxPriceMicrosPerHour: charge('aws') }, _maxPriceBy: { by: 'user:owner', label: 'Owner', at: 2 } });
    expect((await a.core.createWorld({ taskId, base: 'main', kind: 'aws' })).kind).toBe('aws');
  });

  /** A task hibernated on its own E2B, reaching managed Hetzner too. */
  async function restoring(computer: Record<string, unknown>) {
    const f = await fixture();
    const project = await f.store.createProject('Any', { worldProvider: 'any' }, f.organization.id);
    const task = await f.store.createTask({ projectId: project.id, title: 'Restored', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x', computer,
        ...(computer.maxPriceMicrosPerHour != null ? { _maxPriceBy: { by: 'user:owner', label: 'Owner', at: 1 } } : {}) } as any });
    await f.store.saveWorldCheckpoint({ id: 'checkpoint-1', worldId: task.id, generation: 1, projectId: project.id,
      runnerPoolId: 'local', environmentDigest: 'test', repos: [], createdAt: Date.now() });
    const view = (provider: string, managed: boolean) => ({ provider, enabled: true, credentialConfigured: true, status: 'ready',
      ...(managed ? { managed: true } : {}), limits: { cpu: 16, memoryMb: 65_536, diskGb: 200 }, features: providerFeatures(provider), config: {} });
    const router = new ComputeRouter(f.store, { list: async () => [view('e2b', false), view('hetzner', true)], managedConnections: async () => [] });
    const service = new WorldCheckpointService(f.store, new WorldRegistry(), new LocalObjectStore(path.join(f.dir, 'objects')),
      new CredentialBroker(new Vault(f.dir)), undefined, undefined, undefined, router);
    const handle = { version: 2, kind: 'e2b', provider: 'e2b', id: task.id, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id } } as any;
    const restored: string[] = [];
    (service as any).addNotice = async () => {};
    (service as any).restore = async (_id: string, kind: string) => {
      restored.push(kind);
      if (kind === 'e2b') throw new ProviderCapacityFull('E2B: concurrency limit reached');
      return { ...handle, kind, provider: kind };
    };
    return { ...f, task, service, handle, restored };
  }

  it('restores and moves a world only within its ceiling', async () => {
    // Quoted on its own E2B (nothing from the credit): its own E2B full, it waits rather than move to tavya's Hetzner.
    const capped = await restoring({ maxPriceMicrosPerHour: 0 });
    const failure = await capped.service.restoreWhereTaskRuns('checkpoint-1', capped.handle).catch((error) => error);
    expect(failure).toBeInstanceOf(ComputeAboveCeiling);
    expect(capped.restored).toEqual(['e2b']);
    // Without one it moves.
    const free = await restoring({});
    expect((await free.service.restoreWhereTaskRuns('checkpoint-1', free.handle)).kind).toBe('hetzner');
    // A move to a provider dearer than its ceiling is refused: it stays where it was.
    const moving = await restoring({ provider: 'hetzner', maxPriceMicrosPerHour: 0 });
    (moving.service as any).restore = async (_id: string, kind: string) => { moving.restored.push(kind); return { ...moving.handle, kind, provider: kind }; };
    expect((await moving.service.restoreWhereTaskRuns('checkpoint-1', moving.handle)).kind).toBe('e2b');
    expect(moving.restored).toEqual(['e2b']);
    expect((await moving.store.eventsOfType(moving.task.id, 'world.move_failed')).at(-1)?.payload.error).toMatch(/This task's max price, \$0\.00\/h, is below Hetzner/);
  });
});

describe('the API', () => {
  let store: Store, gateway: Gateway, base: string, close: () => Promise<void>, token: string, dir: string, priorHome: string | undefined;
  let connections: WorldProviderConnectionService;
  let api: KarmaxApi;
  let tokens: TokenAuthority;
  const signals: unknown[][] = [];
  const json = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };

  beforeAll(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-quote-api-'));
    process.env.KARMAX_HOME = dir;
    // Hosted: tavya's computers are charged to a credit, so a quote has a price.
    store = await Store.create(':memory:', { hosted: true });
    await seedProfiles(store, 'mock');
    tokens = new TokenAuthority();
    const worlds = new WorldRegistry();
    const client = { workflow: { getHandle: (id: string) => ({ query: async () => [], signal: async (...args: unknown[]) => { signals.push([...args, id]); },
      executeUpdate: async () => ({ applied: [] }) }), start: async () => ({}) } } as any;
    connections = new WorldProviderConnectionService(store, new CredentialBroker(new Vault(path.join(dir, 'vault'))), probes);
    api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, providerConnections: connections });
    gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(), providerConnections: connections,
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'compute quote test' } });
    await connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h', config: { limits: { cpu: 4, memoryMb: 8192, diskGb: 200 } } });
    await connections.save({ organizationId: MANAGED_COMPUTE, provider: 'aws', apiKey: 'AKIA1234567890ABCDEF:secretvalue' });
    const running = await gateway.listen(await findFreePortFrom(48960));
    base = running.url;
    close = running.close;
    token = (await (await fetch(`${base}/api/session`)).json() as any).token;
  });
  afterAll(async () => {
    await close?.();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A project on "Any" of an organization on a paid plan, reaching tavya's Hetzner and AWS. */
  async function project() {
    const made = await store.createProject(`Quote ${Math.random()}`, { worldProvider: 'any' });
    await store.setOrganizationPlan(made.organizationId!, 'team');
    return made;
  }

  it('previews a Computer over the project\'s defaults, read-only', async () => {
    const p = await project();
    const route = await json('GET', `/api/projects/${p.id}/computer-route`);
    expect(route.status).toBe(200);
    expect(route.body).toMatchObject({ provider: 'hetzner', funding: 'managed', priceMicrosPerHour: charge('hetzner'),
      quote: { provider: 'hetzner', priceMicrosPerHour: charge('hetzner') }, next: [expect.objectContaining({ provider: 'aws', priceMicrosPerHour: charge('aws') })] });
    const big = await json('GET', `/api/projects/${p.id}/computer-route?cpu=8&memoryMb=16384&diskGb=50`);
    expect(big.body).toMatchObject({ provider: 'aws', machine: { cpu: 8, memoryMb: 16_384, diskGb: 50 },
      rejected: [expect.objectContaining({ provider: 'hetzner', reason: 'at most 4 CPU' })] });
    expect((await json('GET', `/api/projects/${p.id}/computer-route?cpu=999`)).status).toBe(400);
  });

  it('starts a task with the quote its person saw, never as its max price, and refuses one that now costs more', async () => {
    const p = await project();
    const quote = (await json('GET', `/api/projects/${p.id}/computer-route?cpu=8`)).body.quote;
    // The person saw less than it costs now: refused, with the new quote, and nothing made.
    const before = (await store.listTasks(p.id)).length;
    const dearer = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x', computer: { cpu: 8 } },
      computerQuote: { ...quote, priceMicrosPerHour: quote.priceMicrosPerHour - 1000 } });
    expect(dearer.status).toBe(409);
    expect(dearer.body.route).toMatchObject({ provider: 'aws', quote });
    expect((await store.listTasks(p.id)).length).toBe(before);
    // As shown: it starts, and the quote stays an estimate: no max price (owner, 2026-12-07).
    const started = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x', computer: { cpu: 8 } }, computerQuote: quote });
    expect(started.status).toBe(200);
    expect((await store.getTask(started.body.id))?.params.computer).toEqual({ cpu: 8 });
    expect((await store.getTask(started.body.id))?.params._maxPriceBy).toBeUndefined();
    // Nor when a draft is run with one.
    const draft = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x' }, draft: true, computerQuote: quote });
    expect((await store.getTask(draft.body.id))?.params.computer).toBeUndefined();
    const cheap = (await json('GET', `/api/projects/${p.id}/computer-route`)).body.quote;
    expect((await json('POST', `/api/tasks/${draft.body.id}/queue`, { computerQuote: cheap })).status).toBe(200);
    expect((await store.getTask(draft.body.id))?.params.computer).toBeUndefined();
    // One typed in is the task's, recorded with who set it.
    const typed = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do',
      params: { prompt: 'x', computer: { cpu: 8, maxPriceMicrosPerHour: 500_000 } }, computerQuote: quote });
    expect(typed.status).toBe(200);
    const record = await store.getTask(typed.body.id);
    expect(record?.params.computer).toEqual({ cpu: 8, maxPriceMicrosPerHour: 500_000 });
    expect(record?.params._maxPriceBy).toMatchObject({ by: expect.stringMatching(/^user:/), at: expect.any(Number) });
    // Without a quote: no ceiling, as before.
    const plain = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x' } });
    expect((await store.getTask(plain.body.id))?.params.computer).toBeUndefined();
  });

  it('records who set a draft\'s max price, keeping them while it is unchanged', async () => {
    const p = await project();
    const draft = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', draft: true,
      params: { prompt: 'x', computer: { maxPriceMicrosPerHour: 200_000 } } });
    const setBy = (await store.getTask(draft.body.id))?.params._maxPriceBy;
    expect(setBy).toMatchObject({ by: expect.stringMatching(/^user:/) });
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], p.id)).token;
    await api.updateArmedParams(editor, draft.body.id, { prompt: 'y', computer: { maxPriceMicrosPerHour: 200_000 } }, { replace: true });
    expect((await store.getTask(draft.body.id))?.params._maxPriceBy).toEqual(setBy);
    await api.updateArmedParams(editor, draft.body.id, { prompt: 'y', computer: { maxPriceMicrosPerHour: 250_000 } }, { replace: true });
    expect((await store.getTask(draft.body.id))?.params._maxPriceBy).toMatchObject({ by: 'user:editor' });
    await api.updateArmedParams(editor, draft.body.id, { prompt: 'y' }, { replace: true });
    expect((await store.getTask(draft.body.id))?.params._maxPriceBy).toBeUndefined();
    // Nobody writes it through the API.
    const forged = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', draft: true,
      params: { prompt: 'x', _maxPriceBy: { by: 'user:someone-else', at: 1 } } });
    expect((await store.getTask(forged.body.id))?.params._maxPriceBy).toBeUndefined();
  });

  it('refuses to run a draft whose computer now costs more than its person saw', async () => {
    const f = await fixture();
    await f.connections.save({ organizationId: MANAGED_COMPUTE, provider: 'hetzner', apiKey: 'h' });
    // A hosted organization's quote is in credit; the gateway above is self-hosted, so ask the module directly.
    const { assertQuote } = await import('../src/platform/computer-route.js');
    const p = await f.store.createProject('Hosted', { worldProvider: 'any' }, f.organization.id);
    const config = await f.store.effectiveProjectConfig(p);
    await expect(assertQuote({ store: f.store, providerConnections: f.connections }, p, config,
      { provider: 'hetzner', priceMicrosPerHour: charge('hetzner') - 1000 })).rejects.toMatchObject({ status: 409,
      route: { provider: 'hetzner', priceMicrosPerHour: charge('hetzner') } });
    await expect(assertQuote({ store: f.store, providerConnections: f.connections }, p, config,
      { provider: 'hetzner', priceMicrosPerHour: charge('hetzner') })).resolves.toBeUndefined();
    // A cheaper computer than shown starts silently.
    await expect(assertQuote({ store: f.store, providerConnections: f.connections }, p, config,
      { provider: 'aws', priceMicrosPerHour: charge('aws') })).resolves.toBeUndefined();
  });

  // pramana #231: its owner removed its max price in Parameters, and it went on waiting.
  it('tries a waiting task again at once when its max price is removed or raised in Parameters, not when lowered', async () => {
    const p = await project();
    const created = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x', computer: { cpu: 2, maxPriceMicrosPerHour: 50_000 } } });
    expect(created.status).toBe(200);
    const id = created.body.id;
    expect((await store.effectiveTaskConfig(p.id, id)).maxPriceMicrosPerHour).toBe(50_000);
    const waiting = () => store.saveView(id, { taskId: id, status: 'waiting', stage: 'setup', updatedAt: Date.now(),
      waitingFor: { kind: 'retry', summary: 'Waiting for a machine' } } as any);
    await waiting();
    // A person who may edit and retry it, as in Parameters.
    const editor = (await tokens.mintPrincipal('user:editor', ['*'], p.id)).token;
    signals.length = 0;
    await api.updateParams(editor, id, { computer: { cpu: 2, maxPriceMicrosPerHour: 40_000 } });
    expect(signals.some((args) => args[0] === 'retry')).toBe(false);
    await api.updateParams(editor, id, { computer: { cpu: 2, maxPriceMicrosPerHour: 90_000 } });
    expect(signals.filter((args) => args[0] === 'retry')).toHaveLength(1);
    signals.length = 0;
    await waiting();
    // Removed as Parameters removes it (a resize alone keeps it): null.
    await api.updateParams(editor, id, { computer: { cpu: 2, maxPriceMicrosPerHour: null } });
    expect((await store.effectiveTaskConfig(p.id, id)).maxPriceMicrosPerHour).toBeUndefined();
    expect(signals.filter((args) => args[0] === 'retry')).toHaveLength(1);
    // A task not waiting for a machine is left alone: its next machine reads the price then.
    await store.saveView(id, { taskId: id, status: 'running', stage: 'do', updatedAt: Date.now() } as any);
    signals.length = 0;
    await api.updateParams(editor, id, { computer: { cpu: 2, maxPriceMicrosPerHour: 90_000 } });
    await api.updateParams(editor, id, { computer: { cpu: 2, maxPriceMicrosPerHour: null } });
    expect(signals.some((args) => args[0] === 'retry')).toBe(false);
  });

  // A Task default read live is read at a waiting task's next try, which comes
  // up to 30 minutes later (CAPACITY_BACKOFF_MS): saving it tries the tasks it held at once.
  it('tries the waiting tasks a Task-default max price held again at once when it is removed or raised, not when lowered', async () => {
    const p = await project();
    const organizationId = p.organizationId!;
    const make = async (computer: object) => (await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x', computer } })).body.id as string;
    const held = await make({ cpu: 2 });
    const own = await make({ cpu: 2, maxPriceMicrosPerHour: 40_000 });
    const running = await make({ cpu: 2 });
    const stopped = await make({ cpu: 2 });
    const views = async () => {
      for (const id of [held, own]) await store.saveView(id, { taskId: id, status: 'waiting', stage: 'setup', updatedAt: Date.now(),
        waitingFor: { kind: 'retry', summary: 'Waiting for a machine' } } as any);
      await store.saveView(running, { taskId: running, status: 'running', stage: 'do', updatedAt: Date.now() } as any);
      // Stopped for its price, Retry offered: a raised default frees it too.
      await store.saveView(stopped, { taskId: stopped, status: 'blocked', stage: 'setup', updatedAt: Date.now(),
        actions: [{ name: 'retry', kind: 'signal', label: 'Retry', enabled: true }],
        error: "This task's max price, $0.05/h, is below every computer that can take it: the cheapest is AWS (tavya's) at $0.19/h. Run on AWS (tavya's) at $0.19/h to start now." } as any);
    };
    const retried = () => signals.filter((args) => args[0] === 'retry').map((args) => args.at(-1)).sort();
    const saveProject = (computer: object | null) => json('PATCH', `/api/settings/project/${p.id}/__common__`, { values: { computer } });
    expect((await saveProject({ provider: 'any', maxPriceMicrosPerHour: 50_000 })).status).toBe(200);
    expect((await store.effectiveTaskConfig(p.id, held)).maxPriceMicrosPerHour).toBe(50_000);
    await views();
    signals.length = 0;
    // Lowered: nothing it held can run now that could not before.
    await saveProject({ provider: 'any', maxPriceMicrosPerHour: 30_000 });
    expect(retried()).toEqual([]);
    // Raised, then removed: those it held try again at once; one with its own price, or not waiting, is left alone.
    await saveProject({ provider: 'any', maxPriceMicrosPerHour: 60_000 });
    expect(retried()).toEqual([held, stopped].sort());
    signals.length = 0;
    await saveProject({ provider: 'any' });
    expect((await store.effectiveTaskConfig(p.id, held)).maxPriceMicrosPerHour).toBeUndefined();
    expect(retried()).toEqual([held, stopped].sort());
    // The organization's default, through its settings and through the API (set_execution_policy).
    signals.length = 0;
    await json('PATCH', `/api/organizations/${organizationId}/settings/__common__`, { values: { computer: { maxPriceMicrosPerHour: 20_000 } } });
    expect((await store.effectiveTaskConfig(p.id, held)).maxPriceMicrosPerHour).toBe(20_000);
    expect(retried()).toEqual([]);
    await json('PATCH', `/api/organizations/${organizationId}/settings/__common__`, { values: { computer: {} } });
    expect(retried()).toEqual([held, stopped].sort());
    const admin = (await tokens.mintPrincipal('user:admin', ['*'], undefined, 60_000, organizationId)).token;
    await api.setExecutionPolicy(admin, { organizationId, policy: { maxPriceMicrosPerHour: 20_000 } });
    signals.length = 0;
    await api.setExecutionPolicy(admin, { organizationId, policy: { maxPriceMicrosPerHour: null as unknown as undefined } });
    expect(retried()).toEqual([held, stopped].sort());
  });

  it('raises a waiting task\'s ceiling and tries again at once; a resize keeps it as set', async () => {
    const p = await project();
    const created = await json('POST', `/api/projects/${p.id}/tasks`, { workflow: 'just-do', params: { prompt: 'x', computer: { maxPriceMicrosPerHour: 0 } } });
    expect(created.status).toBe(200);
    await store.saveView(created.body.id, { taskId: created.body.id, status: 'waiting', stage: 'setup', waitingFor: { kind: 'retry', summary: 'Waiting for a machine' } } as any);
    signals.length = 0;
    const raised = await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: 97_000 });
    expect(raised).toMatchObject({ status: 200, body: { maxPriceMicrosPerHour: 97_000 } });
    expect((await store.getTask(created.body.id))?.params.computer).toEqual({ maxPriceMicrosPerHour: 97_000 });
    expect(signals.some((args) => args[0] === 'retry')).toBe(true);
    expect((await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: -1 })).status).toBe(400);
    // Stopped because its price was below every computer that fits: raising it tries again at once too.
    await store.saveView(created.body.id, { taskId: created.body.id, status: 'blocked', stage: 'escalated', updatedAt: 2, actions: [{ name: 'retry', kind: 'signal', label: 'Retry', enabled: true }],
      error: "Activity task failed → This task's max price, $0.097/h, is below every computer that can take it: the cheapest is AWS (tavya's) at $0.19/h. Run on AWS (tavya's) at $0.19/h to start now." } as any);
    signals.length = 0;
    await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: 190_000 });
    expect(signals.some((args) => args[0] === 'retry')).toBe(true);
    // Stopped on "No machine for a day" in an earlier release's words (pramana #230: the price was
    // saved, nothing retried, and the console said "trying now"): tried again at once, and it says so.
    const noMachine = "No machine for a day: Every computer this task can use at up to $0.332/h is full (Hetzner (tavya's): $0.352/h, above $0.332/h). "
      + "Waiting for one to free up, or run on Google Cloud (tavya's) at $0.536/h.";
    await store.saveView(created.body.id, { taskId: created.body.id, status: 'blocked', stage: 'setup', updatedAt: 3,
      waitingFor: { kind: 'human', detail: noMachine }, actions: [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true },
        { name: 'retry', kind: 'signal', label: 'Retry', enabled: true }], error: noMachine } as any);
    signals.length = 0;
    const retried = await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: 536_000 });
    expect(retried.body).toMatchObject({ maxPriceMicrosPerHour: 536_000, retried: true, retryAvailable: true });
    expect(signals.filter((args) => args[0] === 'retry')).toHaveLength(1);
    expect((await store.getTask(created.body.id))?.params.computer).toEqual({ maxPriceMicrosPerHour: 536_000 });
    // The same stop without a Retry to press: saved, and it says nothing was tried.
    await store.saveView(created.body.id, { taskId: created.body.id, status: 'blocked', stage: 'setup', updatedAt: 4,
      actions: [{ name: 'retry', kind: 'signal', label: 'Retry', enabled: false }], error: noMachine } as any);
    signals.length = 0;
    expect((await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: 536_000 })).body)
      .toMatchObject({ retried: false, retryAvailable: false });
    expect(signals.some((args) => args[0] === 'retry')).toBe(false);
    // Any other stop is not retried by a price: saved, and Retry is the person's to press.
    await store.saveView(created.body.id, { taskId: created.body.id, status: 'blocked', stage: 'escalated', updatedAt: 5, actions: [{ name: 'retry', kind: 'signal', label: 'Retry', enabled: true }],
      error: 'Something else.' } as any);
    signals.length = 0;
    expect((await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: 97_000 })).body)
      .toMatchObject({ retried: false, retryAvailable: true });
    expect(signals.some((args) => args[0] === 'retry')).toBe(false);
    // A resize without a price keeps the one someone set: never re-priced (#1297 stops it if no computer fits it).
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], p.id)).token;
    const setBy = (await store.getTask(created.body.id))?.params._maxPriceBy;
    expect(setBy).toMatchObject({ by: expect.stringMatching(/^user:/) });
    expect((await api.updateParams(editor, created.body.id, { computer: { cpu: 8 } })).applied).toContain('computer');
    expect((await store.getTask(created.body.id))?.params.computer).toEqual({ cpu: 8, maxPriceMicrosPerHour: 97_000 });
    expect((await store.getTask(created.body.id))?.params._maxPriceBy).toEqual(setBy);
    // Another price is its editor's.
    await api.updateParams(editor, created.body.id, { computer: { cpu: 8, maxPriceMicrosPerHour: 120_000 } });
    expect((await store.getTask(created.body.id))?.params._maxPriceBy).toMatchObject({ by: 'user:editor' });
    // Only the sleep changes: the ceiling stays.
    await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: 50_000 });
    await api.updateParams(editor, created.body.id, { computer: { cpu: 8, hibernateAfterDays: 2 } });
    expect((await store.getTask(created.body.id))?.params.computer).toEqual({ cpu: 8, hibernateAfterDays: 2, maxPriceMicrosPerHour: 50_000 });
    // null: no ceiling, and no one set it.
    await json('POST', `/api/tasks/${created.body.id}/computer-price`, { maxPriceMicrosPerHour: null });
    expect((await store.getTask(created.body.id))?.params.computer).toEqual({ cpu: 8, hibernateAfterDays: 2 });
    expect((await store.getTask(created.body.id))?.params._maxPriceBy).toBeNull();
  });
});

function fakeProvider(kind: string, state: { full?: string; made: string[] }) {
  return {
    kind, parkable: false, capabilities: { remote: true },
    async create(spec: any) {
      if (state.full) throw new ProviderCapacityFull(state.full);
      state.made.push(spec.taskId);
      return { handle: { kind, id: spec.taskId, root: '/home/user/karmax', branch: `tavya/${spec.taskId}`, base: spec.base ?? 'main',
        meta: { funding: 'managed' } }, async exec() { return { code: 0, stdout: '', stderr: '' }; }, async destroy() {} } as any;
    },
    async open() { throw new Error('unused'); },
    async destroy() {},
  } as any;
}

function fakeServiceAccount() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { type: 'service_account', project_id: 'p', client_email: 'sa@p.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

describe('tavya task new', () => {
  it('previews with --dry-run, making nothing, and sets a ceiling with --max-price', async () => {
    const { computerFlags, quoteLine, task } = await import('../src/cli/commands/tasks.js');
    expect(computerFlags({ computer: 'any', cpu: '4', 'max-price': '$0.12/h' })).toEqual({ provider: 'any', cpu: 4, maxPriceMicrosPerHour: 120_000 });
    expect(() => computerFlags({ 'max-price': 'lots' })).toThrow(/dollars an hour/);
    const asked: string[] = [];
    const posted: string[] = [];
    const route = { provider: 'hetzner', funding: 'managed', machine: { cpu: 4, memoryMb: 8192, diskGb: 20 }, priceMicrosPerHour: 172_000, reason: 'cheapest that fits' };
    const api = { server: 'https://tavya.example', get: async (url: string) => {
      asked.push(url);
      return url.includes('/computer-route') ? route : [{ id: 'proj_1', name: 'P', organizationId: 'org_1' }];
    }, post: async (url: string) => { posted.push(url); return {}; } } as any;
    let printed = '';
    const out = { json: false, result: (_value: unknown, text: string) => { printed = text; } } as any;
    const workspace = { manifest: { project: { id: 'proj_1', name: 'P' } } } as any;
    expect(await task(api, ['new', 'Try'], out, { prompt: 'x', computer: 'any', cpu: '4', 'dry-run': true }, workspace)).toBe(0);
    expect(asked.at(-1)).toBe('/api/projects/proj_1/computer-route?provider=any&cpu=4');
    expect(posted).toEqual([]);
    expect(printed).toBe('Hetzner · 4 CPU · 8 GB · 20 GB disk · $0.172/h of credits — cheapest that fits');
    expect(quoteLine({ provider: 'e2b', funding: 'own', machine: { cpu: 2, memoryMb: 2048, diskGb: 22 }, priceMicrosPerHour: 0, reason: 'Always use first' }))
      .toBe('E2B · 2 CPU · 2 GB · 22 GB disk · your account — Always use first');
    expect(quoteLine({ provider: 'hetzner', funding: 'own', machine: { cpu: 8, memoryMb: 16_384, diskGb: 20 }, priceMicrosPerHour: 0, listMicrosPerHour: 161_000,
      reason: 'cheapest that fits' })).toBe('Hetzner · 8 CPU · 16 GB · 20 GB disk · your account, ~$0.161/h — cheapest that fits');
    expect(quoteLine({ provider: 'any', waits: true, priceMicrosPerHour: 90_000, reason: 'Every computer this task can use is full (…)' }))
      .toBe('Waits for a computer · up to $0.09/h of credits — Every computer this task can use is full (…)');
  });
});
