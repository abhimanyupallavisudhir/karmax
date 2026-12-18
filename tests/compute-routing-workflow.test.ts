// Compute routing in a real workflow (wiki features/compute-routing): a task
// whose Computer says provider "Any" gets its world on the next candidate when
// the first is full, and waits for a machine only while every one is full.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { view } from './helpers/pipeline-harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { MemoryWorldProvider } from '../src/world/memory.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { providerFeatures } from '../src/domain/computer-limits.js';
import { Store } from '../src/store/db.js';

/** A cloud provider for the test: a local scratch world, unless told it is full. */
function provider(kind: string, state: { full?: string }) {
  const memory = new MemoryWorldProvider();
  const as = (world: any) => { world.handle.kind = kind; world.handle.provider = kind; return world; };
  return {
    kind, parkable: false, capabilities: { remote: true },
    async create(spec: any) {
      if (state.full) throw new ProviderCapacityFull(state.full);
      return as(await memory.create(spec));
    },
    async open(handle: any) { return as(await memory.open({ ...handle, kind: 'memory' })); },
  } as any;
}

describe('provider "Any" in a running task (real Temporal, mock agent)', () => {
  let h: Harness;
  const hetzner: { full?: string } = {};
  const aws: { full?: string } = {};
  const account = (kind: string, diskGb: number) => ({ provider: kind, enabled: true, credentialConfigured: true, status: 'ready', managed: true,
    limits: { cpu: 16, memoryMb: 65_536, diskGb }, features: providerFeatures(kind), config: {} });
  // The organization reaches managed Hetzner and AWS (WorldProviderConnectionService's view).
  const connections = {
    list: async () => [account('hetzner', 200), account('aws', 2048)],
    managedConnections: async () => [],
    available: async () => true,
    assertFits: async () => undefined,
  };

  beforeAll(async () => {
    h = await bootHarness('mock', undefined, { providerConnections: connections } as any);
    h.worlds.register(provider('hetzner', hetzner));
    h.worlds.register(provider('aws', aws));
  }, 60_000);
  afterAll(() => h?.stop());

  async function start(title: string) {
    const project = await h.store.createProject(title, { worldProvider: 'any' });
    const task = await h.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.27.0',
      params: { prompt: title } });
    const handle = await h.client.workflow.start('softwareDev', { taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title, prompt: '@review routed', base: 'main', target: 'main',
        project: { worldProvider: 'any', repos: [], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }] });
    const routed = async () => (await h.store.eventsSince(task.id, 0)).filter((event) => event.type === 'world.routed').map((event) => event.payload);
    return { taskId: task.id, handle, routed };
  }

  it('makes the world on the next provider when the first is full', async () => {
    hetzner.full = 'Hetzner refused a new server: the CPU limit is full';
    aws.full = undefined;
    const { taskId, handle, routed } = await start('Falls over');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    expect((await h.store.currentWorld(taskId))?.kind).toBe('aws');
    expect(await routed()).toEqual([expect.objectContaining({ provider: 'aws', funding: 'managed',
      reason: 'cheapest that fits; Hetzner was full',
      candidates: [expect.objectContaining({ provider: 'hetzner', outcome: 'full' }), expect.objectContaining({ provider: 'aws', outcome: 'chosen' })] })]);
    await handle.signal('cancel');
    await handle.result();
  }, 90_000);

  it('waits for a machine while every provider is full, and goes on once one has room', async () => {
    hetzner.full = 'Hetzner refused a new server: the CPU limit is full';
    aws.full = 'AWS refused an instance: VcpuLimitExceeded';
    const { taskId, handle, routed } = await start('Waits');
    await expect.poll(async () => (await view(handle)).waitingFor?.summary, { timeout: 30_000, interval: 200 }).toBe('Waiting for a machine');
    const waiting = await view(handle);
    expect(waiting).toMatchObject({ stage: 'setup', status: 'waiting', waitingFor: { kind: 'retry',
      detail: expect.stringMatching(/^Every computer this task can use is full \(.*VcpuLimitExceeded.*\)\. Waiting for one to free up\.$/) } });
    expect(waiting.waitingFor.detail).toContain('Hetzner refused a new server: the CPU limit is full');
    expect((await routed()).at(-1)).toMatchObject({ reason: waiting.waitingFor.detail });
    expect((await routed()).at(-1)?.provider).toBeUndefined();

    hetzner.full = undefined;
    await handle.signal('retry');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    expect((await view(handle)).error).toBeUndefined();
    // Both were full a moment ago, so price decides again: Hetzner, which has room now.
    expect((await h.store.currentWorld(taskId))?.kind).toBe('hetzner');
    expect((await routed()).at(-1)).toMatchObject({ provider: 'hetzner', reason: 'cheapest that fits' });
    await handle.signal('cancel');
    await handle.result();
  }, 120_000);
});

describe('a max price below every computer that fits (real Temporal, mock agent; pramana #230)', () => {
  let h: Harness;
  const account = (kind: string) => ({ provider: kind, enabled: true, credentialConfigured: true, status: 'ready', managed: true,
    limits: { cpu: 16, memoryMb: 65_536, diskGb: 2048 }, features: providerFeatures(kind), config: {} });
  const connections = { list: async () => [account('hetzner'), account('aws')], managedConnections: async () => [],
    available: async () => true, assertFits: async () => undefined };

  beforeAll(async () => {
    // Hosted, on a paid plan: tavya's computers are charged to a credit, so a ceiling has something to bound.
    const store = await Store.create(':memory:', { hosted: true });
    h = await bootHarness('mock', undefined, { providerConnections: connections, store } as any);
    await h.store.setOrganizationPlan('org_personal', 'team');
    h.worlds.register(provider('hetzner', {}));
    h.worlds.register(provider('aws', {}));
  }, 60_000);
  afterAll(() => h?.stop());

  it('stops for a person at once instead of waiting a day for a machine, and starts once the price is raised', async () => {
    const project = await h.store.createProject('Too cheap', { worldProvider: 'any' }, 'org_personal');
    const task = await h.store.createTask({ projectId: project.id, title: 'Too cheap', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x', computer: { maxPriceMicrosPerHour: 1000 },
        // Typed by a person: only a price someone set limits a task (pramana#231).
        _maxPriceBy: { by: 'user:u1', label: 'Ann', at: 1 } } as any });
    const handle = await h.client.workflow.start('softwareDev', { taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: 'Too cheap', prompt: '@review routed', base: 'main', target: 'main',
        project: { worldProvider: 'any', repos: [], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }] });
    await expect.poll(async () => (await view(handle)).status, { timeout: 30_000, interval: 200 }).toBe('blocked');
    const stopped = await view(handle);
    // Stopped like a computer that can't hold its data (computer-unfit): no "Waiting for a machine", Retry offered.
    expect(stopped).toMatchObject({ stage: 'escalated',
      error: expect.stringMatching(/This task's max price, \$0\.001\/h, is below every computer that can take it: the cheapest is Hetzner \(tavya's\) at \$[\d.]+\/h .*Run on Hetzner \(tavya's\) at \$[\d.]+\/h to start now\.$/) });
    expect(stopped.waitingFor?.kind).not.toBe('retry');
    expect(stopped.actions.find((action: any) => action.name === 'retry')?.enabled).toBe(true);
    // Never "Waiting for a machine": only Resolve's own quick attempts, then a person.
    const events = await h.store.eventsSince(task.id, 0);
    expect(events.some((event) => event.type === 'view.updated' && event.payload.waitingFor === 'retry')).toBe(false);
    expect(events.filter((event) => event.type === 'world.routed').length).toBeLessThanOrEqual(3);
    // The fix (POST …/computer-price): the ceiling at the price it names, then Retry.
    const price = Number(/Run on Hetzner \(tavya's\) at \$([\d.]+)\/h/.exec(stopped.error!)![1]) * 1e6;
    await h.store.patchTaskParams(task.id, { computer: { maxPriceMicrosPerHour: Math.round(price) } });
    await handle.signal('retry');
    await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
    expect((await h.store.currentWorld(task.id))?.kind).toBe('hetzner');
    await handle.signal('cancel');
    await handle.result();
  }, 120_000);
});
