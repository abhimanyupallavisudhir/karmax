import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { newId } from '../src/util/id.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import type { WorldHandle, WorldSpec } from '../src/world/types.js';

/**
 * just-do waits for a computer as software-dev does (#1208's avatar-chain
 * scenario on staging): an authorized agent's decide task found E2B full ("Every computer
 * this task can use is full"), and its just-do workflow failed in Setup five
 * seconds later, leaving the request it was called for pending for good.
 * Real Temporal and activities; a world provider whose account is full for its
 * first N machines, and the mock agent's @capacityfull for a turn's.
 */
describe('just-do waits for room in a full provider limit, then asks (real Temporal)', () => {
  let h: Harness;
  /** Machines the "full" provider still refuses. */
  let refusals = 0;
  beforeAll(async () => {
    h = await bootHarness('mock', undefined, { checkpoints: true });
    const local = new WorktreeProvider(h.worldsHome);
    h.worlds.register({
      kind: 'full-test', parkable: false,
      capabilities: { remote: true, pty: false, snapshots: false, ports: false, networkPolicy: false },
      async create(spec: WorldSpec) {
        if (refusals > 0) { refusals--; throw new ProviderCapacityFull('Every computer this task can use is full (E2B: 1 waiting ahead).'); }
        const world = await local.create(spec);
        world.handle.kind = 'full-test';
        return world;
      },
      async open(handle: WorldHandle) { return local.open(handle); },
    } as any);
  }, 60_000);
  afterAll(async () => { await h?.stop(); });

  const view = (handle: { query: (name: string) => Promise<unknown> }) => handle.query('view') as Promise<any>;

  async function start(prompt: string, extra: Record<string, unknown> = {}) {
    // No repositories: a cloud world clones none, so no GitHub is needed here.
    const project = await h.store.createProject(newId('Full'), { repos: [], worldProvider: 'full-test', defaultBase: 'main' });
    const task = await h.store.createTask({ projectId: project.id, title: 'Decide', workflow: 'just-do', workflowVersion: '1.7.0', params: { prompt } });
    const handle = await h.client.workflow.start('justDo@1.7.0', {
      taskQueue: TASK_QUEUE, workflowId: task.id,
      args: [{ taskId: task.id, projectId: project.id, title: task.title, prompt, base: 'main', project: project.config, confirm: { layers: [] }, ...extra }],
    });
    return handle;
  }

  it('waits for a machine at Setup instead of failing, and runs once there is room', async () => {
    refusals = 3;
    const handle = await start('Decide the request.');
    for (let round = 0; round < 3; round++) {
      await expect.poll(async () => (await view(handle)).waitingFor?.summary, { timeout: 30_000, interval: 200 }).toBe('Waiting for a machine');
      const waiting = await view(handle);
      expect(waiting).toMatchObject({ stage: 'setup', status: 'waiting',
        waitingFor: { kind: 'retry', detail: expect.stringContaining('Every computer this task can use is full') } });
      expect(waiting.actions.map((action: { name: string }) => action.name)).toContain('retry');
      // The first round is 30 s, the next a minute, then two: never an immediate failure.
      expect(waiting.waitingFor.until - Date.now()).toBeGreaterThan([30_000, 60_000, 120_000][round]! - 15_000);
      // The compute queue's waker (or a person) asks it to try again now.
      await handle.signal('retry');
      await expect.poll(async () => (await view(handle)).waitingFor?.until, { timeout: 15_000, interval: 200 }).not.toBe(waiting.waitingFor.until);
    }
    // No Review layers: done once the agent has worked.
    expect(await handle.result()).toEqual({ stage: 'done' });
  }, 120_000);

  it('asks its person once a day of waiting is spent, and tries again when they answer', async () => {
    refusals = 2;
    const handle = await start('Decide the request.', { capacityWaitLimitMs: 1 });
    await expect.poll(async () => (await view(handle)).waitingFor?.summary, { timeout: 30_000, interval: 200 }).toBe('Waiting for a machine');
    await handle.signal('retry');
    await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000, interval: 200 }).toBe('human');
    const asked = await view(handle);
    expect(asked).toMatchObject({ stage: 'setup', status: 'waiting', waitingFor: { audience: ['@creator'] } });
    expect(asked.waitingFor.detail).toMatch(/^No machine for a day: Every computer this task can use is full/);
    // It waits for the answer: no timer ends it.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await view(handle)).waitingFor?.kind).toBe('human');
    await handle.signal('retry');
    expect(await handle.result()).toEqual({ stage: 'done' });
  }, 120_000);

  it('waits for room when an agent turn finds its limit full, and resumes the turn', async () => {
    refusals = 0;
    const handle = await start('@capacityfull 2 Every cloud computer this organization can use is full (e2b).\nDecide the request.');
    for (let round = 0; round < 2; round++) {
      await expect.poll(async () => (await view(handle)).waitingFor?.summary, { timeout: 30_000, interval: 200 }).toBe('Waiting for a machine');
      const waiting = await view(handle);
      expect(waiting).toMatchObject({ stage: 'do', status: 'waiting', waitingFor: { detail: expect.stringContaining('is full (e2b)') } });
      await handle.signal('retry');
      await expect.poll(async () => (await view(handle)).waitingFor?.until, { timeout: 15_000, interval: 200 }).not.toBe(waiting.waitingFor.until);
    }
    expect(await handle.result()).toEqual({ stage: 'done' });
  }, 120_000);

  it('stops waiting when cancelled', async () => {
    refusals = 99;
    const handle = await start('Decide the request.');
    await expect.poll(async () => (await view(handle)).waitingFor?.summary, { timeout: 30_000, interval: 200 }).toBe('Waiting for a machine');
    await handle.signal('cancel');
    expect(await handle.result()).toEqual({ stage: 'cancelled' });
    refusals = 0;
  }, 60_000);
});
