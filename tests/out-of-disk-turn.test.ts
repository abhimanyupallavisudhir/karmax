import { describe, expect, it } from 'vitest';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { RemoteAgentCliUnavailable } from '../src/agent/remote-process.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { projectUsage } from '../src/store/world-usage.js';
import { autoBumpKey, fillAutoSize, sizedTaskConfig } from '../src/world/auto-size.js';

const GB = 2 ** 20;
/** What the in-world disk guard prints (src/agent/disk-guard.sh). */
const usage = (usedGb: number, totalGb: number, ballast = 'present', beforeGb?: number) =>
  `KARMAX_USAGE disk_total_kb=${totalGb * GB} disk_used_kb=${usedGb * GB} disk_avail_kb=${(totalGb - usedGb) * GB} `
  + `disk_avail_before_kb=${(beforeGb ?? totalGb - usedGb) * GB} mem_total_kb=2097152 mem_avail_kb=1048576 ballast=${ballast} ballast_kb=524288\n`;

/** A cloud world whose disk reads `disk()`; turns fail or succeed as `run` says. */
async function harness(disk: () => string, run: (input: any) => unknown,
  options: { meta?: Record<string, unknown>; diagnose?: () => unknown; kind?: string; worldProvider?: string; maxDiskGb?: number;
    resize?: (handle: any, to: any) => Promise<any>; task?: Record<string, unknown> } = {}) {
  const store = await Store.create(':memory:');
  const kind = options.kind ?? 'e2b';
  // org_personal's E2B account allows 29 GB of disk.
  await store.upsertWorldProviderConnection({ organizationId: 'org_personal', provider: kind, credentialHandle: 'h', config: {} });
  await store.setWorldProviderConnectionLimits('org_personal', kind, { diskGb: options.maxDiskGb ?? 29, checkedAt: 1 });
  const project = await store.createProject('Disk', { worldProvider: options.worldProvider ?? kind });
  const taskId = options.task ? (await store.createTask({ projectId: project.id, title: 'Rebuild', workflow: 'software-dev',
    workflowVersion: '1', params: options.task as any })).id : 'disk-task';
  const commands: string[] = [];
  const world = {
    handle: { version: 2, kind, id: taskId, root: '/home/user/karmax', branch: `tavya/${taskId}`, base: 'main',
      meta: { computer: { cpu: 2, memoryMb: 2048 }, projectId: project.id, ...options.meta } },
    async exec(cmd: string, args: string[]) {
      if (cmd === 'sh' && args[1] === '') return { code: 0, stdout: '', stderr: '' };
      if (cmd === 'sh' && args[2] === 'disk-guard') {
        commands.push(args[3]!);
        return { code: 0, stdout: args[3] === 'check' ? disk() : 'P 8808038 /home/user/karmax/data/pramana.db.tmp\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    async writeFile() {}, async readFile() { return ''; }, async listFiles() { return []; }, async destroy() {},
    async diagnose() { return options.diagnose?.(); },
  };
  const worlds = new WorldRegistry();
  worlds.register({ kind, capabilities: { remote: true }, async create() { throw new Error('unused'); },
    async open() { return world; }, async destroy() {}, ...(options.resize ? { resize: options.resize } : {}) } as any);
  const adapters = new Map([['mock', { provider: 'mock', runTurn: run }]]) as any;
  const core = makeCoreActivities({ store, worlds, adapters, profiles: new ProfileResolver(store, 'mock') });
  const turn = (text = 'build the database') => core.runAgentTurn({
    taskId, role: 'do', worldHandle: world.handle,
    messages: [{ id: 'm0', role: 'user', text, ts: 0 }],
    task: { taskId, projectId: 'project', title: 'Rebuild', prompt: text, project: {}, workflow: 'software-dev' },
  } as any);
  return { store, turn, commands, project, taskId, world, close: async () => { await new Promise((resolve) => setTimeout(resolve, 100)); await store.close(); } };
}

describe('out of disk', () => {
  it('classifies a turn that failed writing to a full disk as disk-full, never a code bug, and says what it needs', async () => {
    // At the largest disk its named E2B account allows, nothing bigger is allowed: one ask, saying what and why.
    const { turn, store, close } = await harness(() => usage(29, 29, 'released', 0), async () => {
      throw new Error('Claude Code process exited with code 1: ENOSPC: no space left on device, write');
    });
    try {
      const error = await turn().then(() => undefined, (caught) => caught);
      expect(error).toMatchObject({ type: 'world-disk-full', nonRetryable: true });
      expect(error.message).toMatch(/^Out of disk: this task's computer filled its 29 GB disk, and it needs about 60 GB\. No computer this task may use has more than 29 GB\. Free space in its terminal, or give it another computer in Parameters/);
      expect(JSON.parse((await store.kvGet('world-usage:disk-task'))!)).toMatchObject({ disk: { usedMb: 29 * 1024, totalMb: 29 * 1024 } });
    } finally { await close(); }
  });

  // pramana#3, W7 and W2: with 0 bytes free the harness could not start (exit 127).
  it('recognizes a harness that could not start on a full disk, whatever it said', async () => {
    const { turn, close } = await harness(() => usage(29, 29, 'released', 0), async () => {
      throw new Error('Claude Code process exited with code 127');
    });
    try {
      expect(await turn().then(() => undefined, (caught) => caught)).toMatchObject({ type: 'world-disk-full' });
    } finally { await close(); }
  });

  // pramana#231: a full disk asked a person, twice. Now the task gets the disk it
  // needs by itself, measured from what filled it, and says so in its conversation.
  it('moves a task whose provider cannot grow a disk in place to the bigger disk it needs, with no person', async () => {
    const { turn, store, taskId, close } = await harness(() => usage(22, 22, 'released', 0), async () => {
      throw new Error('ENOSPC: no space left on device');
    }, { task: { prompt: 'x', computer: { provider: 'e2b', cpu: 2 } } });
    try {
      const error = await turn().then(() => undefined, (caught) => caught);
      // Twice the work that filled 22 GB is 44 GB; its named E2B account allows 29: the most there is.
      expect(error).toMatchObject({ type: 'world-disk-outgrown', nonRetryable: true,
        message: 'Moving to a bigger computer: needed ~50 GB (29 GB, the most there is), up from 22 GB' });
      expect((await store.getTask(taskId))!.params.computer).toEqual({ provider: 'e2b', cpu: 2, diskGb: 29 });
      const said = (await store.eventsOfType(taskId, 'conversation.message')).map((event: any) => event.payload.message.text);
      expect(said).toEqual([expect.stringMatching(/^\[tavya bigger disk\] The disk was full\. Moving to a bigger computer: needed ~50 GB/)]);
      expect(await store.eventsOfType(taskId, 'world.disk-outgrown')).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ from: { diskGb: 22 }, to: { diskGb: 29 }, neededGb: 50, inPlace: false }) })]);
      expect(await store.kvGet(`disk-full:${taskId}`)).toBeFalsy();
    } finally { await close(); }
  });

  it('grows a VM world\'s disk in place to what its data and work need, and retries the turn where it was', async () => {
    const resized: any[] = [];
    // pramana#231's numbers: 192.6 GB of data restored into 217 GB, filled at 213 GB.
    const { turn, store, taskId, world, close } = await harness(() => usage(213, 213, 'released', 0), async () => {
      throw new Error('mkdir: cannot create directory: No space left on device');
    }, { kind: 'hetzner', maxDiskGb: 1024, task: { prompt: 'x', computer: { diskGb: 70, maxPriceMicrosPerHour: 352000 } },
      meta: { computer: { cpu: 8, memoryMb: 8192, diskGb: 70 }, machine: { cpu: 8, memoryMb: 16384, diskGb: 217 } },
      resize: async (_handle, to) => { resized.push(to); return { disk: 'grown', restart: false, machine: { cpu: 8, memoryMb: 16384, diskGb: to.diskGb } }; } });
    try {
      // The project's data, as setupDataNeed reads it: 206,841,074,498 bytes in one resource.
      (store as any).listResourceAttachments = async () => [{ id: 'corpus', driver: 'volume@1', currentRevisionId: 'rev',
        source: { shape: 'directory' }, target: { kind: 'path', path: 'data' } }];
      (store as any).getResourceRevision = async () => ({ id: 'rev', bytes: 206_841_074_498 });
      // The world as production records it (the store's world row).
      await store.registerWorld({ ...world.handle, generation: 1 } as any, (world.handle.meta as any).projectId);
      const error = await turn().then(() => undefined, (caught) => caught);
      expect(error.message).toBe("Moved to a bigger disk: needed ~240 GB, up from 217 GB, grown in place.");
      expect(resized).toHaveLength(1);
      expect(resized[0]).toMatchObject({ cpu: 8, memoryMb: 8192 });
      const grownTo = resized[0].diskGb;
      expect((await store.currentWorld(taskId))!.meta).toMatchObject({ computer: { diskGb: grownTo }, machine: { diskGb: grownTo } });
      // Its own Computer keeps the size (and its price ceiling); the sweep sees nothing left to do.
      expect((await store.getTask(taskId))!.params.computer).toEqual({ diskGb: grownTo, maxPriceMicrosPerHour: 352000 });
      expect(await store.eventsOfType(taskId, 'world.resized')).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ to: { diskGb: grownTo }, inPlace: true, reason: 'out-of-disk' }) })]);
      expect(await store.kvGet(`disk-full:${taskId}`)).toBeFalsy();
    } finally { await close(); }
  });

  it('says why when a named provider refuses the bigger disk, and moves a task on Any instead', async () => {
    const refuse = async () => { throw new ProviderCapacityFull('Hetzner refused growing a disk to 40 GB: the volume limit is full'); };
    const named = await harness(() => usage(20, 20, 'released', 0), async () => { throw new Error('ENOSPC'); },
      { kind: 'hetzner', maxDiskGb: 1024, resize: refuse, task: { prompt: 'x', computer: { provider: 'hetzner' } } });
    try {
      const error = await named.turn().then(() => undefined, (caught) => caught);
      expect(error).toMatchObject({ type: 'world-disk-full' });
      expect(error.message).toContain('it needs about 40 GB. Its provider refused a bigger disk: Hetzner refused growing a disk to 40 GB: the volume limit is full.');
      expect((await named.store.getTask(named.taskId))!.params.computer).toEqual({ provider: 'hetzner' });
    } finally { await named.close(); }
    const any = await harness(() => usage(20, 20, 'released', 0), async () => { throw new Error('ENOSPC'); },
      { kind: 'hetzner', worldProvider: 'any', maxDiskGb: 1024, resize: refuse, task: { prompt: 'x' } });
    try {
      expect(await any.turn().then(() => undefined, (caught) => caught)).toMatchObject({ type: 'world-disk-outgrown',
        message: 'Moving to a bigger computer: needed ~40 GB, up from 20 GB' });
      expect((await any.store.getTask(any.taskId))!.params.computer).toEqual({ diskGb: 40 });
    } finally { await any.close(); }
  });

  it('leaves an ordinary failure alone when the disk has room', async () => {
    const { turn, close } = await harness(() => usage(10, 22), async () => { throw new Error('Claude Code process exited with code 1'); });
    try {
      expect(await turn().then(() => undefined, (caught) => caught)).toMatchObject({ type: 'agent-error' });
    } finally { await close(); }
  });

  // Task 701: a sandbox whose npm could not install a working CLI blocked the task
  // as the agent's own error. It is the sandbox's, and a retry installs again.
  it('retries a turn whose sandbox could not install a working CLI', async () => {
    const { turn, close } = await harness(() => usage(10, 22), async () => {
      throw new RemoteAgentCliUnavailable('@anthropic-ai/claude-code@2.1.332');
    });
    try {
      expect(await turn().then(() => undefined, (caught) => caught)).toMatchObject({ type: 'agent-infra', nonRetryable: false,
        message: expect.stringMatching(/^Could not start @anthropic-ai\/claude-code@2\.1\.332 in the sandbox/) });
    } finally { await close(); }
  });

  it('tells the agent, when it resumes, that the disk was full and where the space went', async () => {
    let fail = true;
    const prompts: string[] = [];
    const { turn, close } = await harness(() => (fail ? usage(29, 29, 'released', 0) : usage(27, 29, 'missing')), async (input) => {
      prompts.push(input.messages.at(-1).text);
      if (fail) throw new Error('database or disk is full');
      return { termination: { kind: 'success', status: 'end_turn' }, output: 'ok', session: 's1' };
    });
    try {
      await turn().catch(() => undefined);
      fail = false;
      await turn('carry on');
      const told = prompts.at(-1)!;
      expect(told).toMatch(/^carry on\n\n\[tavya disk\] Disk 27 of 29 GB used \(93%\)\. Your last turn stopped because the disk was full\./);
      expect(told).toContain('This is the largest disk this account allows');
      expect(told).toContain('8.4 GB /home/user/karmax/data/pramana.db.tmp');
    } finally { await close(); }
  });

  // Auto (wiki features/auto-computers): every check keeps the world's peaks;
  // a sandbox that ran out of memory marks the row and moves an Auto-sized task up.
  it('records the world\'s peaks, and moves an Auto-sized task up a size when its sandbox ran out of memory', async () => {
    const peaks = (line: string) => line.replace('\n', ' mem_peak_kb=1900000 load_peak_centi=310 guard_kills=0\n');
    const autoSize = { dimensions: ['cpu', 'memoryMb', 'diskGb'], reason: '2 GB, from the last 8 tasks', basis: 8 };
    const { turn, store, project, close } = await harness(() => peaks(usage(10, 22)),
      async () => { throw new Error('Claude Code process exited with code -1'); },
      { meta: { autoSize }, diagnose: () => ({ summary: 'sandbox used 2000 of 2048 MB memory', memoryExhausted: true }) });
    try {
      expect(await turn().then(() => undefined, (caught) => caught)).toMatchObject({ type: 'agent-infra' });
      const rows = await projectUsage(store.db, project.id, { since: 0, limit: 5 });
      expect(rows).toEqual([expect.objectContaining({ machine: { cpu: 2, memoryMb: 2048 }, peakMemoryMb: Math.round(1900000 / 1024),
        peakDiskMb: 10 * 1024, peakLoad: 3.1, outOfMemory: true })]);
      expect(JSON.parse((await store.kvGet(autoBumpKey('disk-task')))!)).toMatchObject({ memoryMb: 4096,
        reason: '4 GB, after running out of memory at 2 GB' });
      // Its next machine is the bigger one; the project's next task starts there too.
      const sized = await sizedTaskConfig(store, project, 'disk-task', { world: { meta: { computer: { cpu: 2, memoryMb: 2048 }, autoSize } } });
      expect(sized.config.resources).toMatchObject({ memoryMb: 4096 });
      expect((await fillAutoSize(store, { project, taskId: 'next-task', config: { worldProvider: 'e2b', resources: {} } })).config.resources)
        .toMatchObject({ memoryMb: 4096 });
    } finally { await close(); }
  });

  it('tells the agent once when its disk passes 90%, and when the reserve had to go', async () => {
    let reading = usage(20, 22);
    const prompts: string[] = [];
    const { turn, close } = await harness(() => reading, async (input) => {
      prompts.push(input.messages.at(-1).text);
      return { termination: { kind: 'success', status: 'end_turn' }, output: 'ok', session: 's1' };
    });
    try {
      await turn('first');
      expect(prompts[0]).toContain('[tavya disk] Disk 20 of 22 GB used (91%).');
      await turn('second');
      expect(prompts[1]).toBe('second');
      reading = usage(21.9, 22, 'released', 0.05);
      await turn('third');
      expect(prompts[2]).toMatch(/512 MB reserve kept for starting you was deleted/);
    } finally { await close(); }
  });
});
