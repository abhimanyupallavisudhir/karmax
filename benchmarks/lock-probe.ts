/**
 * CPU cost of asking whether a file lock is held (src/util/lock-probe.ts), in a
 * process with a large heap, as the activity worker has: one long-lived helper
 * answering over a pipe, against forking `flock` per probe (the fallback, and
 * what `foreignProcessesLive` did per foreign anchor every 5 s before).
 *
 *   npx tsx benchmarks/lock-probe.ts [heapMiB=1024] [probes=3000]
 *
 * Counts this process's CPU and its children's (the helper's once it exits).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireFileLock } from '../src/util/file-lock.js';
import { lockProbeStats, probeLock, resetLockProbeForTests } from '../src/util/lock-probe.js';

const heapMiB = Number(process.argv[2] ?? 1024);
const probes = Number(process.argv[3] ?? 3000);

// A heap like the worker's: many small live objects (page tables are what a fork copies).
const ballast: unknown[] = [];
for (let mib = 0; mib < heapMiB; mib++) ballast.push(Array.from({ length: 16_384 }, (_, i) => ({ i })));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-probe-bench-'));
const files = Array.from({ length: 96 }, (_, i) => path.join(dir, `${i}.access.lock`));
// Half of them pinned, as worlds in use are.
const releases: Array<(() => void) | undefined> = [];
for (const [i, file] of files.entries()) releases.push(i % 2 ? undefined : await acquireFileLock(file, { shared: true }));
for (const file of files) fs.appendFileSync(file, '');

/** CPU ms of this process and of its children that have been waited for. */
function cpu(): { self: number; children: number } {
  const fields = fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1]!.split(' ');
  const tick = 1000 / 100; // USER_HZ
  return { self: (Number(fields[11]) + Number(fields[12])) * tick, children: (Number(fields[13]) + Number(fields[14])) * tick };
}

async function measure(label: string, n: number, run: (file: string) => Promise<unknown> | unknown, after?: () => Promise<void>) {
  const before = cpu();
  const started = performance.now();
  for (let i = 0; i < n; i++) await run(files[i % files.length]!);
  const wall = performance.now() - started;
  await after?.();
  const now = cpu();
  const self = now.self - before.self;
  const children = now.children - before.children;
  console.log(`${label.padEnd(34)} ${n} probes: ${((self + children) / n).toFixed(3)} ms CPU each (this process ${(self / n).toFixed(3)}, children ${(children / n).toFixed(3)}), ${(wall / n).toFixed(3)} ms wall each`);
  return (self + children) / n;
}

console.log(`heap ${Math.round(process.memoryUsage().heapUsed / 2 ** 20)} MiB used, ${os.cpus().length} CPUs, ${os.release()}`);
const killHelper = async () => { resetLockProbeForTests(); await new Promise((resolve) => setTimeout(resolve, 300)); };
const helper = await measure('one long-lived helper', probes, (file) => probeLock(file), killHelper);
resetLockProbeForTests({ python: false });
const forked = await measure('fork `flock` per probe', Math.min(probes, 500), (file) => probeLock(file));
const forkedSync = await measure('spawnSync `flock` per probe (before)', Math.min(probes, 500), (file) => {
  const fd = fs.openSync(file, 'r');
  try { spawnSync('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }); }
  finally { fs.closeSync(fd); }
});
console.log(JSON.stringify({ heapMiB, helperMs: helper, forkedMs: forked, spawnSyncMs: forkedSync, stats: lockProbeStats() }));
for (const release of releases) release?.();
fs.rmSync(dir, { recursive: true, force: true });
void ballast;
process.exit(0);
