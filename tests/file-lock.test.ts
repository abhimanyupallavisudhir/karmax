import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireFileLock, FileLockHelperFailed } from '../src/util/file-lock.js';
import { lockContended } from './helpers/lock-waiters.js';

const linux = process.platform === 'linux' ? it : it.skip;
const directories: string[] = [];
const children: ChildProcess[] = [];
const releases: Array<() => void> = [];
const originalPath = process.env.PATH;
const realFlock = process.platform === 'linux' ? execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim() : 'flock';

function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-file-lock-'));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  process.env.PATH = originalPath;
  for (const release of releases.splice(0)) release();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, 'close');
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    await closed;
  }
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A `flock` on PATH that fails the way the real one can. */
function fakeFlock(script: string) {
  const bin = directory();
  fs.writeFileSync(path.join(bin, 'flock'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${originalPath}`;
}

// tavya.error eb2d2aee986d5e4d (2026-11-10): the container's init (dumb-init)
// forwards SIGTERM to the app's whole process group, and so did a terminal's
// Ctrl-C to `npm start`. A lock helper in that group died mid-wait, and a sweep
// step that was only waiting for a world failed "file lock helper failed".
linux('keeps waiting through a signal sent to the app\'s process group', async () => {
  const file = path.join(directory(), 'world.lock');
  const holder = await acquireFileLock(file);
  releases.push(holder!);
  const module = new URL('../src/util/file-lock.ts', import.meta.url).href;
  const code = `
    import { acquireFileLock } from ${JSON.stringify(module)};
    process.on('SIGTERM', () => {}); // the app shuts down gracefully, finishing its work
    acquireFileLock(${JSON.stringify(file)}, { waitMs: 20_000 })
      .then((release) => { release(); process.send('acquired'); },
        (error) => process.send('failed: ' + error.message))
      .finally(() => process.disconnect());
  `;
  // detached: the app leads its own process group, as under dumb-init.
  const app = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], detached: true,
  });
  children.push(app);
  const outcome = new Promise<string>((resolve, reject) => {
    app.once('message', (message) => resolve(String(message)));
    app.once('error', reject);
  });
  await lockContended(file);
  process.kill(-app.pid!, 'SIGTERM');
  // A helper killed by the signal answers at once; give it the chance.
  await new Promise((resolve) => setTimeout(resolve, 300));
  releases.pop()!();
  holder!();
  expect(await outcome).toBe('acquired');
});

/** The `flock` helpers this process runs, by pid. */
function lockHelpers(): number[] {
  return fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).map(Number).filter((pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return stat.includes('(flock)') && Number(fields[1]) === process.pid;
    } catch { return false; }
  });
}

// tavya.error 25977dfa67436ffe (2026-12-12 10:03:45, a deploy's `docker stop`):
// a lifecycle sweep step waiting for a world's operation lock failed "file lock
// helper failed (killed by SIGTERM)". The helper was already in its own session,
// out of reach of dumb-init's group forwarding (checked on production's image),
// so the signal came from elsewhere, and whoever sends it next must not fail a
// lock wait: a helper that dies holds nothing the parent cannot take again.
linux('keeps waiting when its helper is signalled mid-wait', async () => {
  const file = path.join(directory(), 'world.lock');
  const holder = await acquireFileLock(file);
  releases.push(holder!);
  const waiting = acquireFileLock(file, { waitMs: 20_000 });
  await lockContended(file);
  const [helper] = lockHelpers();
  expect(helper).toBeTypeOf('number');
  process.kill(helper!, 'SIGTERM');
  await vi.waitFor(() => expect(lockHelpers().filter((pid) => pid !== helper)).toHaveLength(1), { timeout: 10_000 });
  releases.pop()!();
  const release = await waiting;
  expect(release).toBeTypeOf('function');
  release!();
});

linux('takes the lock a signalled helper had already taken', async () => {
  const file = path.join(directory(), 'lock');
  const marker = path.join(directory(), 'signalled');
  // The first helper takes the lock on the shared descriptor, then is killed
  // before it can report: the parent's descriptor holds the lock regardless.
  fakeFlock(`if [ ! -e ${marker} ]; then : > ${marker}; ${realFlock} --exclusive --nonblock 3 && kill -TERM $$; fi\nexec ${realFlock} "$@"`);
  const release = await acquireFileLock(file, { waitMs: 1000 });
  expect(release).toBeTypeOf('function');
  process.env.PATH = originalPath;
  expect(await acquireFileLock(file, { waitMs: 0 })).toBeUndefined();
  release!();
  const again = await acquireFileLock(file, { waitMs: 0 });
  expect(again).toBeTypeOf('function');
  again!();
});

linux('fails, naming the signal, when every helper is signalled', async () => {
  const file = path.join(directory(), 'lock');
  const count = path.join(directory(), 'count');
  fakeFlock(`echo x >> ${count}; kill -TERM $$`);
  await expect(acquireFileLock(file, { waitMs: 1000 })).rejects.toThrow('file lock helper failed (killed by SIGTERM)');
  expect(fs.readFileSync(count, 'utf8').trim().split('\n')).toHaveLength(3);
});

linux('says how the helper failed: its exit status and what it printed', async () => {
  const file = path.join(directory(), 'lock');
  fakeFlock(`echo "flock: cannot flock descriptor 3: Cannot allocate memory" >&2; exit 71`);
  const failure = await acquireFileLock(file, { waitMs: 1000 }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(FileLockHelperFailed);
  expect((failure as Error).message).toBe('file lock helper failed (exit 71): flock: cannot flock descriptor 3: Cannot allocate memory');
});

linux('says which signal killed the helper', async () => {
  const file = path.join(directory(), 'lock');
  fakeFlock('kill -KILL $$');
  await expect(acquireFileLock(file, { waitMs: 1000 })).rejects.toThrow('file lock helper failed (killed by SIGKILL)');
});

linux('still takes, times out and releases the lock', async () => {
  const file = path.join(directory(), 'lock');
  const first = await acquireFileLock(file, { waitMs: 0 });
  expect(first).toBeTypeOf('function');
  expect(await acquireFileLock(file, { waitMs: 0 })).toBeUndefined();
  await expect(acquireFileLock(file, { waitMs: 100 })).rejects.toThrow('file lock admission timed out');
  first!();
  const second = await acquireFileLock(file, { waitMs: 0 });
  expect(second).toBeTypeOf('function');
  second!();
});
