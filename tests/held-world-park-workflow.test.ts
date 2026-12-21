import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { TASK_QUEUE } from '../src/temporal/config.js';
import { PARK_IN_USE_WAIT } from '../src/activities/core.js';
import { MISSED_PARK, WorldLifecycleManager } from '../src/world/runners.js';
import { sweptParkStarter } from '../src/temporal/swept-park.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import type { WorldHandle, WorldLifecycleState } from '../src/world/types.js';

/**
 * tavya#1599, real Temporal: the task's workflow awaits its waiting world's
 * park before a timed pause's timer runs on (publishTaskView). A park that
 * waited out an access for 20 minutes (aa63a4bb2) held a 20-second pause for
 * 20 minutes. The park now gives up within the wait and says what held the
 * world; the lifecycle sweep parks it, through the same park in a workflow
 * of its own, once nothing holds it.
 */

/** A worktree world that parks, as a cloud sandbox does. */
class ParkableWorktree extends WorktreeProvider {
  override readonly parkable = true as unknown as false;
  readonly parked = new Set<string>();
  async park(handle: WorldHandle): Promise<WorldHandle> { this.parked.add(handle.id); return handle; }
  async status(handle: WorldHandle): Promise<WorldLifecycleState> { return this.parked.has(handle.id) ? 'parked' : 'ready'; }
  override async open(handle: WorldHandle) { this.parked.delete(handle.id); return super.open(handle); }
}

const view = (handle: any) => handle.query('view') as Promise<any>;

describe('a waiting world something holds (real Temporal)', () => {
  let h: Harness;
  let worlds: ParkableWorktree;
  beforeAll(async () => {
    h = await bootHarness('mock');
    worlds = new ParkableWorktree(h.worldsHome);
    h.worlds.register(worlds);
  }, 120_000);
  afterAll(async () => { await h?.stop(); });

  it('resumes a timed pause on time while the world is held, and the sweep parks the world once it is let go', async () => {
    const project = await h.store.createProject('Held world');
    const taskId = (await h.store.createTask({ projectId: project.id, title: 'pause', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: '@pause 1' } })).id;
    // Held from before the task starts, as an open terminal or preview holds it.
    let release: (() => void) | undefined = await h.worlds.holdAccess(taskId, 'GET /api/tasks/:id/terminal');
    const saved = { ...PARK_IN_USE_WAIT };
    const savedIdle = MISSED_PARK.idleMs;
    try {
      const minuteMs = 20_000;
      const handle = await h.client.workflow.start('softwareDev', { taskQueue: TASK_QUEUE, workflowId: taskId,
        args: [{ taskId, projectId: project.id, title: 'pause', prompt: '@pause 1', base: 'main', target: 'main', waitMinuteMs: minuteMs,
          project: { repos: [await h.makeRepo('held')], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } }] });
      await expect.poll(async () => (await view(handle)).waitingFor?.kind, { timeout: 30_000 }).toBe('timer');
      const until = Number((await view(handle)).waitingFor.until);
      const events = async (type: string) => (await h.store.eventsSince(taskId, 0)).filter(event => event.type === type);

      // The park gives up by the end of the pause, naming what held the world…
      await expect.poll(async () => (await events('world.park-deferred')).length, { timeout: minuteMs + 10_000 }).toBe(1);
      expect((await events('world.park-deferred'))[0]!.payload).toMatchObject({ reason: 'in-use',
        heldBy: [expect.stringContaining('GET /api/tasks/:id/terminal')] });
      // …so the agent resumes on time: its next turn ends the task's work (Review).
      Object.assign(PARK_IN_USE_WAIT, { ms: 1_000 }); // Review's own park gives up quickly too.
      await expect.poll(async () => (await view(handle)).stage, { timeout: 30_000 }).toBe('review');
      // On time: Review came within seconds of the pause's end (a park held 20 minutes before).
      expect(Date.now()).toBeLessThan(until + 15_000);
      expect(worlds.parked.has(taskId)).toBe(false);

      // Waiting in Review, still held: its park gives up too and leaves it running.
      await expect.poll(async () => (await events('world.park-deferred')).length, { timeout: 30_000 }).toBe(2);
      expect(worlds.parked.has(taskId)).toBe(false);

      // Let go: the sweep hands the world to the same park, outside the task's workflow.
      release(); release = undefined;
      const lifecycle = new WorldLifecycleManager(h.store, h.worlds, {} as any, 60_000);
      lifecycle.parkWaiting = sweptParkStarter(h.client, TASK_QUEUE);
      // Review was published seconds ago: still the task's own park's, though the world woke long before.
      expect(await lifecycle.parkMissedWaits()).toBe(0);
      MISSED_PARK.idleMs = 2_000; // (5 minutes on tavya.io): swept once that has passed since Review was published.
      await expect.poll(() => lifecycle.parkMissedWaits(), { timeout: 15_000, interval: 500 }).toBe(1);
      await expect.poll(async () => (await events('world.park-swept')).length, { timeout: 30_000 }).toBe(1);
      expect(worlds.parked.has(taskId)).toBe(true);
      expect(await h.store.worldState(taskId)).toBe('parked');
      expect((await events('world.park-swept'))[0]!.payload).toMatchObject({ task: taskId, waitingFor: 'human' });
      expect(await events('world.parked')).toHaveLength(1);
      // The task never waited on it: it is still in Review, unchanged.
      expect((await view(handle)).stage).toBe('review');
      await handle.signal('cancel');
    } finally {
      release?.();
      Object.assign(PARK_IN_USE_WAIT, saved);
      MISSED_PARK.idleMs = savedIdle;
    }
  }, 180_000);
});
