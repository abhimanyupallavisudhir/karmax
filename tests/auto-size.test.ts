import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AUTO_SIZE, autoDimensions, autoSizeLabel, estimateComputer, fitAuto, sizeUp, type UsageRecord } from '../src/domain/auto-size.js';
import { autoBumpKey, autoBumpNotice, bumpAutoSize, fillAutoSize } from '../src/world/auto-size.js';
import { projectUsage, recordWorldUsage, worldUsageRow } from '../src/store/world-usage.js';
import { diskCheckCommand, parseDiskCheck } from '../src/world/disk.js';
import { storeBackends } from './helpers/store-backends.js';

// Auto computer size (wiki features/auto-computers): a size nobody chose comes
// from what the project's recent tasks used, plus headroom; a task that still
// runs out of memory moves up a size, and the project learns from it.

const NOW = Date.UTC(2026, 11, 4);
const MIN = 60_000;
const used = (peakMemoryMb: number, extra: Partial<UsageRecord> = {}, ago = 60 * MIN): UsageRecord =>
  ({ at: NOW - ago, machine: { cpu: 2, memoryMb: 4096 }, peakMemoryMb, ...extra });

describe('Auto estimate', () => {
  it('gives a project with no history the 4 GB floor, and says so', () => {
    const choice = estimateComputer([], { now: NOW });
    expect(choice.shape).toEqual({ cpu: 2, memoryMb: 4096 });
    expect(choice.basis).toBe(0);
    expect(autoSizeLabel({ dimensions: ['cpu', 'memoryMb', 'diskGb'], reason: choice.reason, basis: 0 })).toBe('Auto: 4 GB, no history yet');
  });

  it('keeps the floor until enough tasks are measured', () => {
    const choice = estimateComputer([used(600), used(700)], { now: NOW });
    expect(choice.shape.memoryMb).toBe(4096);
    expect(choice.reason).toBe(`4 GB, at least 4 GB until ${AUTO_SIZE.trusted} tasks are measured`);
  });

  it('sizes from the hungriest recent task with headroom, in whole steps', () => {
    // 20 light tasks and one that peaked at 3.5 GB: 3.5 × 1.25 = 4.4 GB → 8 GB.
    const records = [...Array.from({ length: 19 }, (_, i) => used(700, {}, (i + 2) * MIN)), used(3584, {}, MIN)];
    const choice = estimateComputer(records, { now: NOW });
    expect(choice.shape).toEqual({ cpu: 2, memoryMb: 8192 });
    expect(choice.reason).toBe('8 GB, from the last 20 tasks');
    // Light history alone drops below the floor to the minimum (2 GB).
    expect(estimateComputer(Array.from({ length: 8 }, () => used(900)), { now: NOW }).shape).toEqual({ cpu: 2, memoryMb: 2048 });
    expect(estimateComputer(Array.from({ length: 8 }, () => used(1700)), { now: NOW }).shape.memoryMb).toBe(4096);
  });

  it('reads only the newest 20 records of the last 30 days', () => {
    const old = used(14_000, {}, 31 * 86_400_000);
    const buried = used(14_000, {}, 10 * 86_400_000);
    const recent = Array.from({ length: 20 }, (_, i) => used(800, {}, (i + 1) * MIN));
    expect(estimateComputer([old, buried, ...recent], { now: NOW }).shape.memoryMb).toBe(2048);
  });

  it('treats a task that ran out of memory as needing the next size up from its machine', () => {
    const records = [...Array.from({ length: 6 }, () => used(800)),
      { at: NOW - MIN, machine: { cpu: 2, memoryMb: 2048 }, outOfMemory: true }];
    expect(estimateComputer(records, { now: NOW }).shape.memoryMb).toBe(4096);
    const at4 = [...records, { at: NOW - MIN, machine: { cpu: 2, memoryMb: 4096 }, peakMemoryMb: 3900, outOfMemory: true }];
    expect(estimateComputer(at4, { now: NOW }).shape).toEqual({ cpu: 2, memoryMb: 8192 });
  });

  it('gives CPUs for the busiest load, and one per 4 GB', () => {
    const busy = Array.from({ length: 6 }, () => used(800, { peakLoad: 3.2 }));
    expect(estimateComputer(busy, { now: NOW }).shape.cpu).toBe(4);
    const big = Array.from({ length: 6 }, () => used(12_000));
    expect(estimateComputer(big, { now: NOW }).shape).toEqual({ cpu: 4, memoryMb: 16_384 });
  });

  it('asks for a bigger disk only above the provider default', () => {
    expect(estimateComputer(Array.from({ length: 6 }, () => used(800, { peakDiskMb: 10_000 })), { now: NOW }).shape.diskGb).toBeUndefined();
    // 40 GB of data × 1.25 = 50 GB.
    expect(estimateComputer(Array.from({ length: 6 }, () => used(800, { peakDiskMb: 40 * 1024 })), { now: NOW }).shape.diskGb).toBe(50);
    const full = { at: NOW - MIN, machine: { cpu: 2, memoryMb: 4096, diskGb: 30 }, peakMemoryMb: 800, outOfDisk: true };
    expect(estimateComputer([full], { now: NOW }).shape.diskGb).toBe(60);
  });

  it('stays within the account it runs on, and says it is the most allowed', () => {
    const big = Array.from({ length: 6 }, () => used(12_000, { peakDiskMb: 200 * 1024 }));
    const choice = estimateComputer(big, { now: NOW, limits: { cpu: 8, memoryMb: 8192, diskGb: 29 } });
    expect(choice.shape).toEqual({ cpu: 2, memoryMb: 8192, diskGb: 29 });
    expect(choice.reason).toBe('8 GB, the most this account allows; 29 GB disk, the most this account allows');
    // A disk cut alone says so, without claiming the memory is the account's most.
    const disky = estimateComputer(Array.from({ length: 6 }, () => used(800, { peakDiskMb: 40 * 1024 })), { now: NOW, limits: { diskGb: 22 } });
    expect(disky.shape).toEqual({ cpu: 2, memoryMb: 2048, diskGb: 22 });
    expect(disky.reason).toBe('2 GB, from the last 6 tasks; 22 GB disk, the most this account allows');
  });

  // "Any"'s ceiling is each size's most on some account; the account a world
  // is made on may allow less of one, and then gives its most (#1202).
  it('fits the sizes it chose to one account, never the ones someone set, and says what the account cut', () => {
    const all = ['cpu', 'memoryMb', 'diskGb'] as const;
    const e2b = { cpu: 8, memoryMb: 8192, diskGb: 22 };
    expect(fitAuto({ cpu: 8, memoryMb: 4096, diskGb: 50 }, [...all], e2b, '4 GB, from the last 6 tasks'))
      .toEqual({ shape: { cpu: 8, memoryMb: 4096, diskGb: 22 }, capped: ['diskGb'], reason: '4 GB, from the last 6 tasks; 22 GB disk, the most this account allows' });
    // A disk someone set stays as asked: the account may still refuse it.
    expect(fitAuto({ cpu: 8, memoryMb: 4096, diskGb: 50 }, ['cpu', 'memoryMb'], e2b).shape.diskGb).toBe(50);
    // Memory cut too, after a disk cut on a larger account ("Any"'s ceiling).
    expect(fitAuto({ cpu: 4, memoryMb: 16_384, diskGb: 100 }, [...all], e2b, '16 GB, from the last 6 tasks; 100 GB disk, the most this account allows').reason)
      .toBe('8 GB, the most this account allows; 22 GB disk, the most this account allows');
    // Within the account: nothing changes.
    expect(fitAuto({ cpu: 2, memoryMb: 4096 }, [...all], e2b, 'x')).toEqual({ shape: { cpu: 2, memoryMb: 4096 }, capped: [], reason: 'x' });
  });

  it('moves a size up, never past the account', () => {
    expect(sizeUp({ cpu: 2, memoryMb: 2048 })).toEqual({ cpu: 2, memoryMb: 4096 });
    expect(sizeUp({ cpu: 2, memoryMb: 4096 })).toEqual({ cpu: 2, memoryMb: 8192 });
    expect(sizeUp({ cpu: 2, memoryMb: 8192 })).toEqual({ cpu: 4, memoryMb: 16_384 });
    expect(sizeUp({ cpu: 8, memoryMb: 8192 }, { memoryMb: 8192 })).toBeUndefined();
    expect(sizeUp({ cpu: 2, memoryMb: 6144 }, { memoryMb: 8192 })).toEqual({ cpu: 2, memoryMb: 8192 });
  });

  it('chooses only the sizes nobody set', () => {
    expect(autoDimensions(undefined)).toEqual(['cpu', 'memoryMb', 'diskGb']);
    expect(autoDimensions({ memoryMb: 8192 })).toEqual(['cpu', 'diskGb']);
    expect(autoDimensions({ cpu: 4, memoryMb: 8192, diskGb: 50 })).toEqual([]);
  });
});

describe.each(storeBackends)('world usage records ($name)', ({ open }) => {
  it('keeps each world\'s peaks, never lowers them, and never forgets running out', async () => {
    const store = await open();
    const db = store.db;
    const base = { taskId: 'task_a', generation: 1, projectId: 'proj_1', provider: 'e2b', machine: { cpu: 2, memoryMb: 2048 } };
    await recordWorldUsage(db, { ...base, memoryMb: 900, diskMb: 4000, load: 1.5, at: NOW - 3 * MIN });
    await recordWorldUsage(db, { ...base, memoryMb: 600, diskMb: 5000, load: 0.5, memoryKills: 1, at: NOW - 2 * MIN });
    await recordWorldUsage(db, { ...base, memoryMb: 1900, at: NOW - MIN });
    expect(await worldUsageRow(db, 'task_a', 1)).toEqual({ at: NOW - MIN, machine: { cpu: 2, memoryMb: 2048 },
      peakMemoryMb: 1900, peakDiskMb: 5000, peakLoad: 1.5, outOfMemory: true });
    // The bigger machine it moved to is a row of its own; another task and project too.
    await recordWorldUsage(db, { ...base, generation: 2, machine: { cpu: 2, memoryMb: 4096 }, memoryMb: 2500, at: NOW });
    await recordWorldUsage(db, { ...base, taskId: 'task_b', memoryMb: 700, at: NOW - 30 * MIN });
    await recordWorldUsage(db, { ...base, taskId: 'task_c', projectId: 'proj_2', memoryMb: 7000, at: NOW });
    const rows = await projectUsage(db, 'proj_1', { since: NOW - 86_400_000, limit: 20 });
    expect(rows.map((row) => [row.machine.memoryMb, row.peakMemoryMb, row.outOfMemory ?? false]))
      .toEqual([[4096, 2500, false], [2048, 1900, true], [2048, 700, false]]);
    // A task's own rows never size it (a retry keeps its world's size).
    expect(await projectUsage(db, 'proj_1', { since: 0, limit: 20, excludeTaskId: 'task_a' })).toHaveLength(1);
    expect(await projectUsage(db, 'proj_1', { since: NOW - 10 * MIN, limit: 20 })).toHaveLength(2);
    // Deleting a task deletes its rows.
    await store.setOrganizationMembership('org_personal', 'u_1', 'owner');
    const project = await store.createProject('Usage', {}, 'org_personal');
    const task = await store.createTask({ projectId: project.id, title: 'x', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'u_1' } });
    await recordWorldUsage(db, { ...base, taskId: task.id, projectId: project.id, memoryMb: 1 });
    await store.deleteTask(task.id);
    expect(await worldUsageRow(db, task.id, 1)).toBeUndefined();
    await store.close();
  });

  it('turns the old 2 CPU / 2 GB organization default into Auto, and leaves a real choice alone', async () => {
    const store = await open();
    await store.kvSet('organization-execution:org_old', JSON.stringify({ worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 2048, gpu: 0 } }));
    await store.kvSet('organization-execution:org_big', JSON.stringify({ worldProvider: 'e2b', resources: { cpu: 4, memoryMb: 8192 } }));
    await (store as unknown as { autoSizeStoredDefaults(): Promise<void> }).autoSizeStoredDefaults();
    expect(JSON.parse((await store.kvGet('organization-execution:org_old'))!)).toEqual({ worldProvider: 'e2b', resources: { gpu: 0 } });
    expect(JSON.parse((await store.kvGet('organization-execution:org_big'))!).resources).toEqual({ cpu: 4, memoryMb: 8192 });
    await store.close();
  });

  it('never sizes past a self-hosted runner pool that holds less', async () => {
    const store = await open();
    const project = await store.createProject('Pool', { worldProvider: 'e2b' }, 'org_personal');
    await store.createRunnerPool({ id: 'tiny', organizationId: 'org_personal', name: 'Tiny', provider: 'e2b', mode: 'managed',
      capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
    const sized = await fillAutoSize(store, { project, taskId: 't', config: { worldProvider: 'e2b', runnerPoolId: 'tiny', resources: {} } });
    expect(sized.config.resources).toEqual({ cpu: 2, memoryMb: 2048 });
    expect(sized.auto?.reason).toBe('2 GB, the most its runner pool holds');
    await store.close();
  });

  it('fills the sizes nobody chose, keeps a world\'s own, and moves it up when it runs out', async () => {
    const store = await open();
    const project = { id: 'proj_auto' };
    for (let i = 0; i < 6; i++)
      await recordWorldUsage(store.db, { taskId: `task_${i}`, generation: 1, projectId: project.id, provider: 'e2b',
        machine: { cpu: 2, memoryMb: 4096 }, memoryMb: 3500, at: Date.now() - i * MIN });
    // A new task: 3.5 GB × 1.25 → 8 GB.
    const fresh = await fillAutoSize(store, { project, taskId: 'task_new', config: { worldProvider: 'e2b', resources: {} } });
    expect(fresh.config.resources).toEqual({ cpu: 2, memoryMb: 8192 });
    expect(fresh.auto).toEqual({ dimensions: ['cpu', 'memoryMb', 'diskGb'], reason: '8 GB, from the last 6 tasks', basis: 6 });
    // An explicit size always wins; only the rest is Auto's.
    const chosen = await fillAutoSize(store, { project, taskId: 'task_new', config: { worldProvider: 'e2b', resources: { memoryMb: 2048 } } });
    expect(chosen.config.resources).toEqual({ memoryMb: 2048, cpu: 2 });
    expect(chosen.auto?.dimensions).toEqual(['cpu', 'diskGb']);
    expect((await fillAutoSize(store, { project, taskId: 't', config: { worldProvider: 'e2b', resources: { cpu: 4, memoryMb: 4096, diskGb: 30 } } })).auto).toBeUndefined();
    // This machine, or no computer: nothing to size.
    expect((await fillAutoSize(store, { project, taskId: 't', config: { worldProvider: 'worktree', resources: {} } })).auto).toBeUndefined();
    // Within the account's limits (a function, read only when needed).
    const limited = await fillAutoSize(store, { project, taskId: 'task_new', config: { worldProvider: 'e2b', resources: {} },
      limits: async () => ({ memoryMb: 4096 }) });
    expect(limited.config.resources).toEqual({ cpu: 2, memoryMb: 4096 });
    // A world that exists keeps the size it was given, whatever history says now.
    const world = { generation: 1, meta: { computer: { cpu: 2, memoryMb: 4096 }, autoSize: { dimensions: ['cpu', 'memoryMb', 'diskGb'], reason: '4 GB, no history yet', basis: 0 } } };
    const kept = await fillAutoSize(store, { project, taskId: 'task_run', config: { worldProvider: 'e2b', resources: {} }, world });
    expect(kept.config.resources).toEqual({ cpu: 2, memoryMb: 4096 });
    expect(kept.auto?.reason).toBe('4 GB, no history yet');
    // It runs out of memory: one bump per world, to the next size, which its next machine gets.
    const change = await bumpAutoSize(store, 'task_run', world, { memoryMb: 8192, cpu: 8 });
    expect(change).toEqual({ from: { cpu: 2, memoryMb: 4096 }, to: { cpu: 2, memoryMb: 8192 }, reason: '8 GB, after running out of memory at 4 GB' });
    expect(await bumpAutoSize(store, 'task_run', world, { memoryMb: 8192 })).toBeUndefined();
    const bumped = await fillAutoSize(store, { project, taskId: 'task_run', config: { worldProvider: 'e2b', resources: {} }, world });
    expect(bumped.config.resources).toEqual({ cpu: 2, memoryMb: 8192 });
    expect(autoSizeLabel(bumped.auto)).toBe('Auto: 8 GB, after running out of memory at 4 GB');
    // On the bigger world it may move up once more, but not past the account.
    const next = { generation: 2, meta: { computer: { cpu: 2, memoryMb: 8192 }, autoSize: bumped.auto! } };
    expect(await bumpAutoSize(store, 'task_run', next, { memoryMb: 8192 })).toBeUndefined();
    // A VM grows in place (same world, its disk keeps the guard's log): the
    // kills it had counted at the ask are no news; only more are.
    const vmTask = 'task_vm';
    const vm = (memoryMb: number) => ({ generation: 1, meta: { computer: { cpu: 2, memoryMb }, autoSize: kept.auto! } });
    expect(await bumpAutoSize(store, vmTask, vm(4096), {}, { kills: 2 })).toMatchObject({ to: { memoryMb: 8192 } });
    expect(await bumpAutoSize(store, vmTask, vm(4096), {}, { kills: 3 })).toBeUndefined(); // the move is pending
    expect(await bumpAutoSize(store, vmTask, vm(8192), {}, { kills: 2 })).toBeUndefined(); // moved; nothing new
    expect(await bumpAutoSize(store, vmTask, vm(8192), {}, { kills: 3 })).toMatchObject({ to: { cpu: 4, memoryMb: 16_384 } });
    // A new world (E2B restored from its checkpoint) counts from zero again.
    const e2bTask = 'task_e2b';
    expect(await bumpAutoSize(store, e2bTask, { ...vm(2048), generation: 1 }, {}, { kills: 5 })).toMatchObject({ to: { memoryMb: 4096 } });
    expect(await bumpAutoSize(store, e2bTask, { ...vm(4096), generation: 2 }, {}, { kills: 1 })).toMatchObject({ to: { memoryMb: 8192 } });
    // Memory someone chose is never changed by Auto.
    const pinned = { generation: 1, meta: { computer: { cpu: 2, memoryMb: 2048 }, autoSize: { dimensions: ['cpu' as const], reason: 'x', basis: 0 } } };
    expect(await bumpAutoSize(store, 'task_pinned', pinned)).toBeUndefined();
    expect(await store.kvGet(autoBumpKey('task_pinned'))).toBeUndefined();
    expect(autoBumpNotice(change!, 'tavya')).toContain('ran out of memory on 2 CPU · 4 GB, so Auto gives it 2 CPU · 8 GB');
    await store.close();
  });
});

describe('Auto measurements in the sandbox', () => {
  let roots: string[] = [];
  afterEach(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); roots = []; });
  const tmp = (prefix: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); roots.push(dir); return dir; };
  const guard = fileURLToPath(new URL('../src/agent/memory-guard.sh', import.meta.url));
  const noCgroup = path.join(os.tmpdir(), 'karmax-auto-no-cgroup');

  it('the memory guard keeps the most memory and load it saw, and the disk check reports them with its kills', async () => {
    const proc = tmp('karmax-auto-proc-');
    const meminfo = (availMb: number) => fs.writeFileSync(path.join(proc, 'meminfo'), `MemTotal: ${4096 * 1024} kB\nMemAvailable: ${availMb * 1024} kB\n`);
    meminfo(3000);
    fs.writeFileSync(path.join(proc, 'loadavg'), '2.37 1.00 0.50 1/100 42\n');
    const root = tmp('karmax-auto-root-');
    const dir = path.join(root, '.karmax-injection', 'agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(guard, path.join(dir, 'memory-guard.sh'));
    const env = { ...process.env, KARMAX_GUARD_PROC: proc, KARMAX_GUARD_CGROUP: noCgroup, KARMAX_GUARD_INTERVAL: '0.02' };
    const started = spawn('sh', [path.join(dir, 'memory-guard.sh'), 'start'], { env, stdio: 'ignore' });
    await new Promise((resolve) => started.once('exit', resolve));
    const peakFile = path.join(dir, 'memory-peak');
    const waitFor = async (want: RegExp) => {
      for (let i = 0; i < 200 && !(fs.existsSync(peakFile) && want.test(fs.readFileSync(peakFile, 'utf8'))); i++) await new Promise((r) => setTimeout(r, 20));
      return fs.readFileSync(peakFile, 'utf8');
    };
    try {
      // 1096 MB used, load 2.37.
      expect(await waitFor(/^1122304 237/)).toBe('1122304 237\n');
      meminfo(1000); // 3096 MB used
      expect(await waitFor(/^3170304 /)).toBe('3170304 237\n');
      meminfo(3500); // less in use now: the peak stays
      await new Promise((r) => setTimeout(r, 200));
      expect(fs.readFileSync(peakFile, 'utf8')).toBe('3170304 237\n');
      fs.writeFileSync(path.join(dir, 'memory-guard.log'), 'memory guard: killed PID 1 (x) using 1 MB\nmemory guard: killed PID 2 (y) using 1 MB\n');
      const [cmd, ...args] = diskCheckCommand('check', root);
      const out = spawnSync(cmd!, args, { encoding: 'utf8', env: { ...env, HOME: root } });
      expect(out.status).toBe(0);
      const check = parseDiskCheck(out.stdout)!;
      expect(check.peak).toEqual({ memoryKb: 3170304, load: 2.37, guardKills: 2 });
    } finally {
      fs.rmSync(path.join(dir, 'memory-guard.pid'), { force: true });
      spawnSync('pkill', ['-f', `${dir}/memory-guard.sh run`]);
    }
  });

  it('an older disk check without peaks still parses', () => {
    const line = 'KARMAX_USAGE disk_total_kb=100 disk_used_kb=50 disk_avail_kb=50 disk_avail_before_kb=50 mem_total_kb=10 mem_avail_kb=5 ballast=present ballast_kb=1';
    expect(parseDiskCheck(line)?.peak).toBeUndefined();
  });
});
