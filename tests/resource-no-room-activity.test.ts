import { describe, expect, it } from 'vitest';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { SyncNoRoomError } from '../src/world/resources.js';

// tavya-error 17ae45333697ebd9: publishing a task's data had no room on its
// computer's disk, and a person was asked to Retry, which could only fail
// again. Publication now gets the disk it needs, as a turn's full disk does
// (outgrewDisk): grown in place and published at once, else a move the
// workflow waits for, and a person only when nothing bigger is allowed.

const GB = 2 ** 20;
const GiB = 2 ** 30;
/** What the in-world disk guard prints (src/agent/disk-guard.sh). */
const usage = (usedGb: number, totalGb: number) =>
  `KARMAX_USAGE disk_total_kb=${totalGb * GB} disk_used_kb=${usedGb * GB} disk_avail_kb=${(totalGb - usedGb) * GB} `
  + `disk_avail_before_kb=${(totalGb - usedGb) * GB} mem_total_kb=2097152 mem_avail_kb=1048576 ballast=present ballast_kb=524288\n`;

/** pramana #345's numbers: 70 GB, 23 GB used, a 50 GB part to fetch. */
const noRoom = () => new SyncNoRoomError('data', 50 * GiB, 47 * GiB, 'fetching its top-level files (50 GB), which this computer never fetched, to save what was written there,');

async function harness(settle: (attempt: number) => Promise<void>, options: { kind?: string; maxDiskGb?: number;
  resize?: (handle: any, to: any) => Promise<any>; remote?: boolean; leftovers?: string[] } = {}) {
  const store = await Store.create(':memory:');
  const kind = options.kind ?? 'agent37';
  await store.upsertWorldProviderConnection({ organizationId: 'org_personal', provider: kind, credentialHandle: 'h', config: {} });
  await store.setWorldProviderConnectionLimits('org_personal', kind, { diskGb: options.maxDiskGb ?? 100, checkedAt: 1 });
  const project = await store.createProject('Pramana', { worldProvider: kind });
  const task = await store.createTask({ projectId: project.id, title: 'Vārttikas', workflow: 'software-dev', workflowVersion: '1',
    params: { prompt: 'x', computer: { cpu: 8, diskGb: 70 } } });
  let used = 23;
  const leftovers = [...options.leftovers ?? []];
  const world = {
    handle: { version: 2, kind, id: task.id, root: '/home/user/karmax', branch: `tavya/${task.id}`, base: 'master', generation: 1,
      meta: { computer: { cpu: 8, memoryMb: 8192, diskGb: 70 }, projectId: project.id } },
    async exec(cmd: string, args: string[]) {
      if (cmd === 'sh' && args[2] === 'disk-guard') return { code: 0, stdout: usage(used, 70), stderr: '' };
      // What earlier restores left: removed once.
      if (cmd === 'bash' && args[2] === 'clear-scratch') {
        const removed = leftovers.splice(0);
        return { code: 0, stdout: removed.map((name) => `${name}\n`).join(''), stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
  };
  await store.registerWorld(world.handle as any, project.id);
  const worlds = new WorldRegistry();
  worlds.register({ kind, capabilities: { remote: options.remote ?? true }, async create() { throw new Error('unused'); },
    async open() { return world; }, async destroy() {}, ...(options.resize ? { resize: options.resize } : {}) } as any);
  let attempts = 0;
  const resources = {
    openingWith: (_open: unknown, work: () => Promise<unknown>) => work(),
    settleReview: async () => settle(++attempts),
    prepare: async (opened: unknown) => opened,
  };
  const core = makeCoreActivities({ store, worlds, adapters: new Map() as any, profiles: new ProfileResolver(store, 'mock'), resources: resources as any });
  return { store, core, taskId: task.id, attempts: () => attempts, setUsed: (gb: number) => { used = gb; },
    close: async () => { await new Promise((resolve) => setTimeout(resolve, 100)); await store.close(); } };
}

describe('publishing data with no room on the disk', () => {
  it('gives a computer that grows only at its next start the disk it needs, and the workflow waits for it, with no person', async () => {
    const h = await harness(async () => { throw noRoom(); });
    try {
      const error = await h.core.settleResourceReview(h.taskId).then(() => undefined, (caught) => caught);
      // 23 GB used + 50 GB to fetch + 1 GB left free = 74 GB: the data once, twice the rest (24 GB), in tens.
      expect(error).toMatchObject({ type: 'world-disk-outgrown', nonRetryable: true });
      expect(error.message).toMatch(/^data: fetching its top-level files \(50 GB\).* needs more room than the 47 GB free on this computer's disk\. Nothing was written; give the task a bigger disk, or free space\. Moving to a bigger computer: needed ~100 GB, up from 70 GB\.$/);
      expect((await h.store.getTask(h.taskId))!.params.computer).toEqual({ cpu: 8, diskGb: 100 });
      expect(await h.store.eventsOfType(h.taskId, 'world.disk-outgrown')).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ from: { diskGb: 70 }, to: { diskGb: 100 }, reason: 'data-no-room', requiredGb: 74 }) })]);
      // Publication is not the agent's work: nothing is said to it.
      expect(await h.store.eventsOfType(h.taskId, 'conversation.message')).toEqual([]);
      expect(h.attempts()).toBe(1);
    } finally { await h.close(); }
  });

  it('grows a disk that grows in place, and publishes at once', async () => {
    const resized: any[] = [];
    const h = await harness(async (attempt) => { if (attempt === 1) throw noRoom(); }, { kind: 'hetzner', maxDiskGb: 1024,
      resize: async (_handle, to) => { resized.push(to); return { disk: 'grown', restart: false, machine: { cpu: 8, memoryMb: 8192, diskGb: to.diskGb } }; } });
    try {
      await h.core.settleResourceReview(h.taskId);
      expect(h.attempts()).toBe(2);
      expect(resized).toEqual([expect.objectContaining({ diskGb: 100 })]);
      expect(await h.store.eventsOfType(h.taskId, 'world.resized')).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ to: { diskGb: 100 }, inPlace: true, reason: 'data-no-room' }) })]);
    } finally { await h.close(); }
  });

  it('asks a person, saying what it needs, only when nothing the task may use is bigger', async () => {
    const h = await harness(async () => { throw noRoom(); }, { maxDiskGb: 70 });
    try {
      const error = await h.core.settleResourceReview(h.taskId).then(() => undefined, (caught) => caught);
      expect(error).toMatchObject({ type: 'world-disk-full', nonRetryable: true });
      expect(error.message).toMatch(/Nothing was written.* It needs about 100 GB of disk; no computer this task may use has more than 70 GB\. Bigger disk, or Parameters → Computer, gives it one\.$/);
      expect((await h.store.getTask(h.taskId))!.params.computer).toEqual({ cpu: 8, diskGb: 70 });
    } finally { await h.close(); }
  });

  it('stops, not retrying, when the disk is full on a computer of this machine', async () => {
    const h = await harness(async () => { throw noRoom(); }, { remote: false, kind: 'worktree' });
    try {
      expect(await h.core.settleResourceReview(h.taskId).then(() => undefined, (caught) => caught))
        .toMatchObject({ type: 'resource-no-room', nonRetryable: true });
    } finally { await h.close(); }
  });

  // #345: a fetch the disk could not hold left 44 GiB behind, and every later step found the disk full.
  it('first removes what earlier restores left, and publishes with the room that frees, not growing the disk', async () => {
    const h = await harness(async (attempt) => { if (attempt === 1) throw new Error('could not start job: mkdir: No space left on device'); },
      { leftovers: ['restore-da8f9f8b2d42'] });
    try {
      await h.core.settleResourceReview(h.taskId);
      expect(h.attempts()).toBe(2);
      expect((await h.store.getTask(h.taskId))!.params.computer).toEqual({ cpu: 8, diskGb: 70 });
      expect(await h.store.eventsOfType(h.taskId, 'resource.scratch-cleared')).toEqual([expect.objectContaining({
        payload: { removed: ['restore-da8f9f8b2d42'] } })]);
      expect(await h.store.eventsOfType(h.taskId, 'world.disk-outgrown')).toEqual([]);
    } finally { await h.close(); }
  });

  it('grows the disk when removing what restores left was not enough', async () => {
    const h = await harness(async () => { throw noRoom(); }, { leftovers: ['restore-da8f9f8b2d42'] });
    try {
      expect(await h.core.settleResourceReview(h.taskId).then(() => undefined, (caught) => caught))
        .toMatchObject({ type: 'world-disk-outgrown' });
      expect(h.attempts()).toBe(2);
    } finally { await h.close(); }
  });

  it('leaves any other failure as it was', async () => {
    const h = await harness(async () => { throw new Error('restic: repository is locked'); });
    try {
      const error = await h.core.settleResourceReview(h.taskId).then(() => undefined, (caught) => caught);
      expect(error.message).toBe('restic: repository is locked');
      expect(error.type).toBeUndefined();
    } finally { await h.close(); }
  });
});
