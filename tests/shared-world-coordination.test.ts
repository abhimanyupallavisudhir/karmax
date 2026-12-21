import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import { SharedWorldCoordination, WORLD_OPERATION_WAIT, WorldBusy } from '../src/world/shared-coordination.js';
import { WorldOperationLock } from '../src/world/operation-lock.js';
import { WorldRegistry } from '../src/world/registry.js';
import { acquireFileLock } from '../src/util/file-lock.js';
import { lockProbeStats, resetLockProbeForTests } from '../src/util/lock-probe.js';
import { lockContended } from './helpers/lock-waiters.js';
import { routeLabel, withAccessCaller } from '../src/world/access-holders.js';

const linux = process.platform === 'linux' ? it : it.skip;
const directories: string[] = [];
const children: ChildProcess[] = [];
const releases: Array<() => void> = [];
function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-shared-world-'));
  directories.push(dir);
  return dir;
}
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, 'close');
    child.kill('SIGKILL');
    await closed;
  }
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function childOwner(dir: string, kind: 'operation' | 'access', holder?: string) {
  const module = new URL('../src/world/shared-coordination.ts', import.meta.url).href;
  const code = `
    import { SharedWorldCoordination } from ${JSON.stringify(module)};
    const coordination = new SharedWorldCoordination(${JSON.stringify(dir)});
    setInterval(() => {}, 1000);
    if (${JSON.stringify(kind)} === 'access') {
      await coordination.holdAccess('world', ${JSON.stringify(holder ?? 'unnamed')});
      process.send('acquired');
    } else {
      await coordination.operation('world', async () => {
        process.send('acquired');
        await new Promise(() => {});
      });
    }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lock owner did not become ready')), 10_000);
    child.once('message', () => { clearTimeout(timer); resolve(); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('lock owner exited before readiness')); });
  });
  return child;
}

linux('excludes another process until its transition owner dies, without blocking the event loop', async () => {
  const dir = directory();
  const owner = await childOwner(dir, 'operation');
  const coordination = new SharedWorldCoordination(dir);
  let entered = false;
  const waiting = coordination.operation('world', async () => { entered = true; });
  // Blocked in the kernel behind the owner's lock, while this test keeps running.
  await lockContended((coordination as any).filename('world', 'operation'));
  expect(entered).toBe(false);
  const closed = once(owner, 'close');
  owner.kill('SIGKILL');
  await closed;
  await waiting;
  expect(entered).toBe(true);
});

linux('observes another process access pin and releases it on process death', async () => {
  const dir = directory();
  const owner = await childOwner(dir, 'access');
  const registry = new WorldRegistry({ coordinationDirectory: dir });
  expect(registry.activeAccessCount('world')).toBe(0);
  expect(await registry.hasActiveAccess('world')).toBe(true);
  expect(await registry.hasActiveAccess('different-world')).toBe(false);
  const local = await registry.holdAccess('world');
  releases.push(local);
  const closed = once(owner, 'close');
  owner.kill('SIGKILL');
  await closed;
  expect(await registry.hasActiveAccess('world')).toBe(true);
  local(); local();
  expect(await registry.hasActiveAccess('world')).toBe(false);
});

linux('keeps nested transition operations reentrant and releases on failure', async () => {
  const shared = new SharedWorldCoordination(directory());
  const first = new WorldOperationLock(shared);
  const second = new WorldOperationLock(shared);
  await expect(first.run('world', () => first.run('world', async () => {
    throw new Error('provider failed');
  }))).rejects.toThrow('provider failed');
  expect(await second.run('world', async () => 'recovered')).toBe('recovered');
});

linux('times out contention and closes the failed waiter before another acquisition', async () => {
  const filename = path.join(directory(), 'stable.lock');
  const release = (await acquireFileLock(filename))!;
  releases.push(release);
  expect(await acquireFileLock(filename, { waitMs: 0 })).toBeUndefined();
  await expect(acquireFileLock(filename, { waitMs: 20 })).rejects.toThrow('timed out');
  release();
  const next = await acquireFileLock(filename, { waitMs: 0 });
  expect(next).toBeTypeOf('function');
  next!();
});

// Load test 2026-10: each lock forked a `flock` helper, a third of the
// activity worker's core at 96 tenants. One process now shares one access pin
// per world, and a probe asks one long-lived helper (src/util/lock-probe.ts).
linux('shares one access lock among a process\'s holders and drops it after the last', async () => {
  const coordination = new SharedWorldCoordination(directory());
  const filename = (coordination as any).filename('world', 'access');
  const first = await coordination.holdAccess('world');
  const second = await coordination.holdAccess('world');
  expect(await coordination.hasAccess('world')).toBe(true);
  // Another process sees the pin while either holder keeps it.
  const probe = await acquireFileLock(filename, { waitMs: 0 });
  expect(probe).toBeUndefined();
  first(); first();
  expect(await coordination.hasAccess('world')).toBe(true);
  second();
  expect(await coordination.hasAccess('world')).toBe(false);
  const free = await acquireFileLock(filename, { waitMs: 0 });
  expect(free).toBeDefined();
  free!();
});

linux('finds another process\'s pin without forking a lock helper', async () => {
  const dir = directory();
  const coordination = new SharedWorldCoordination(dir);
  expect(await coordination.hasAccess('world')).toBe(false); // no lock file yet
  const owner = await childOwner(dir, 'access');
  const before = lockProbeStats();
  // With nothing on PATH, any attempt to fork a process would fail.
  const searchPath = process.env.PATH;
  process.env.PATH = '';
  try {
    for (let i = 0; i < 20; i++) expect(await coordination.hasAccess('world')).toBe(true);
    expect(await coordination.hasAccess('other-world')).toBe(false);
  } finally { process.env.PATH = searchPath; }
  expect(lockProbeStats()).toMatchObject({ helperStarts: before.helperStarts, forkedProbes: before.forkedProbes });
  const closed = once(owner, 'close');
  owner.kill('SIGKILL');
  await closed;
  expect(await coordination.hasAccess('world')).toBe(false);
});

linux('answers by forking `flock` per probe where there is no Python', async () => {
  resetLockProbeForTests({ python: false });
  try {
    const dir = directory();
    const coordination = new SharedWorldCoordination(dir);
    const release = await coordination.holdAccess('world');
    const other = new SharedWorldCoordination(dir);
    expect(await other.hasAccess('world')).toBe(true);
    release();
    expect(await other.hasAccess('world')).toBe(false);
    expect(lockProbeStats()).toMatchObject({ helperStarts: 0, forkedProbes: 2 });
  } finally { resetLockProbeForTests(); }
});

// CEO review of PR 2/2: an image without python3 must not take the dearer
// fallback silently.
linux('says once when there is no python3, and forks `flock` instead', async () => {
  resetLockProbeForTests();
  const previous = process.env.KARMAX_LOCK_PROBE_PYTHON;
  process.env.KARMAX_LOCK_PROBE_PYTHON = path.join(directory(), 'no-such-python3');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const dir = directory();
    const release = await new SharedWorldCoordination(dir).holdAccess('world');
    const other = new SharedWorldCoordination(dir);
    expect(await other.hasAccess('world')).toBe(true);
    release();
    expect(await other.hasAccess('world')).toBe(false);
    expect(lockProbeStats()).toMatchObject({ helperStarts: 1, forkedProbes: 2 });
    const said = warn.mock.calls.filter(([line]) => String(line).startsWith('[lock-probe] python3 not found'));
    expect(said).toHaveLength(1);
  } finally {
    warn.mockRestore();
    if (previous === undefined) delete process.env.KARMAX_LOCK_PROBE_PYTHON;
    else process.env.KARMAX_LOCK_PROBE_PYTHON = previous;
    resetLockProbeForTests();
  }
});

// pramana#155 (2026-11-01): publishing a task's resources waited 30 s for its
// world while another process held it (waking a parked Hetzner machine, or
// scanning a 1.1-million-file resource: minutes), three times, then stopped
// the task with "file lock admission timed out" for a person to press Retry.
function withWait(wait: Partial<typeof WORLD_OPERATION_WAIT>) {
  const saved = { ...WORLD_OPERATION_WAIT };
  Object.assign(WORLD_OPERATION_WAIT, wait);
  return () => Object.assign(WORLD_OPERATION_WAIT, saved);
}
function inActivity() {
  const controller = new AbortController();
  const heartbeat = vi.fn();
  const spy = vi.spyOn(Context, 'current').mockImplementation(() => ({ cancellationSignal: controller.signal, heartbeat }) as any);
  return { controller, heartbeat, restore: () => spy.mockRestore() };
}

linux('lets an activity wait out another process\'s long operation on the world, heartbeating', async () => {
  const restore = withWait({ activityMs: 20_000, requestMs: 500, roundMs: 300 });
  const activity = inActivity();
  try {
    const dir = directory();
    const owner = await childOwner(dir, 'operation');
    let entered = false;
    const waiting = new SharedWorldCoordination(dir).operation('world', async () => { entered = true; });
    // Well past what a request would wait, the activity is still waiting, and alive.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(entered).toBe(false);
    expect(activity.heartbeat).toHaveBeenCalled();
    const closed = once(owner, 'close');
    owner.kill('SIGKILL');
    await closed;
    await waiting;
    expect(entered).toBe(true);
  } finally { activity.restore(); restore(); }
}, 30_000);

linux('calls the world busy, as infrastructure, when the other operation outlasts the wait', async () => {
  const restore = withWait({ activityMs: 1_000, requestMs: 400, roundMs: 300 });
  try {
    const dir = directory();
    await childOwner(dir, 'operation');
    // A console request answers soon.
    const request = await new SharedWorldCoordination(dir).operation('world', async () => 'ran').catch((error) => error);
    expect(request).toBeInstanceOf(WorldBusy);
    expect(request.status).toBe(503);
    expect(request.message).toMatch(/^This task's computer was busy with another operation/);
    // An activity waits longer, then says the same.
    const activity = inActivity();
    try {
      const started = Date.now();
      const failure = await new SharedWorldCoordination(dir).operation('world', async () => 'ran').catch((error) => error);
      expect(failure).toBeInstanceOf(WorldBusy);
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    } finally { activity.restore(); }
  } finally { restore(); }
}, 30_000);

linux('stops waiting when its activity is cancelled', async () => {
  const restore = withWait({ activityMs: 20_000, roundMs: 300 });
  const activity = inActivity();
  try {
    const dir = directory();
    await childOwner(dir, 'operation');
    const waiting = new SharedWorldCoordination(dir).operation('world', async () => 'ran').catch((error) => error);
    await new Promise((resolve) => setTimeout(resolve, 400));
    activity.controller.abort(new Error('cancelled'));
    const result = await waiting;
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('cancelled');
  } finally { activity.restore(); restore(); }
}, 30_000);

// tavya#1599: a park in the worker gave up because something held the world,
// and nothing said what. Each process names its holders beside the lock.
linux('names who holds a world, in another process too, and forgets a holder whose process died', async () => {
  const dir = directory();
  const owner = await childOwner(dir, 'access', 'GET /api/tasks/:id/files');
  const coordination = new SharedWorldCoordination(dir);
  expect(coordination.accessHolders('world')).toEqual([`GET /api/tasks/:id/files (pid ${owner.pid})`]);
  const release = await coordination.holdAccess('world', 'activity parkWaitingWorld');
  expect(coordination.accessHolders('world').sort()).toEqual([`GET /api/tasks/:id/files (pid ${owner.pid})`,
    `activity parkWaitingWorld (pid ${process.pid})`].sort());
  release();
  expect(coordination.accessHolders('world')).toEqual([`GET /api/tasks/:id/files (pid ${owner.pid})`]);
  const closed = once(owner, 'close');
  owner.kill('SIGKILL');
  await closed;
  expect(coordination.accessHolders('world')).toEqual([]);
  expect(fs.readdirSync(path.join(dir, 'holders'))).toEqual([]);
});

it('labels an access with the route of the request that takes it, else the activity it runs in', async () => {
  // Only the routes' own words: a file's path or name never names a holder.
  expect(routeLabel('GET', '/api/tasks/task_mxuwcjl03b81cd8e30/files/src/a.ts')).toBe('GET /api/tasks/:id/files/:id/:id');
  expect(routeLabel('POST', '/api/tasks/task_abcdef123/preview/0123456789abcdef0123')).toBe('POST /api/tasks/:id/preview/:id');
  const worlds = new WorldRegistry();
  const release = await withAccessCaller(routeLabel('GET', '/api/tasks/task_abcdef123/agent-diagnostics'), () => worlds.holdAccess('world'));
  vi.spyOn(Context, 'current').mockReturnValue({ info: { activityType: 'runAgentTurn' } } as any);
  const turn = await worlds.holdAccess('world');
  expect((await worlds.accessHolders('world')).sort()).toEqual(['GET /api/tasks/:id/agent-diagnostics', 'activity runAgentTurn']);
  release(); turn();
  expect(await worlds.accessHolders('world')).toEqual([]);
  vi.restoreAllMocks();
});
