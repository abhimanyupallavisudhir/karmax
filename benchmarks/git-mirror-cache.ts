/** What a Files read of a Git place costs when the mirror cache is smaller than the repositories it serves (wiki ops/deriver § Git mirrors; task #1607).
 *
 * tavya.io on 2026-12-19: two 2.1 GB mirrors (one repository under two scopes) and a 2 GiB cap. Each converter job's
 * read evicted the other's mirror and cloned its own again, ~65–80 s at ~35 MB/s; the deriver sat at 0% CPU.
 * Reproduced here at a smaller scale: `--repos` origins of `--mb` MiB of incompressible history each, a cache cap of
 * `--cap-mb` (below one repository), and `--reads` converter-job reads alternating between them, each pinned to the
 * commit its job was queued at (as feed and write jobs are) while one origin's branch moves on every few reads.
 * Origins are local (file://), so a clone costs disk and CPU only; over the network it costs the transfer too.
 *
 * Run it on a checkout before and after the change, with the same arguments:
 *   npx tsx benchmarks/git-mirror-cache.ts [--repos 2] [--mb 150] [--cap-mb 100] [--reads 20] [--out <file.json>]
 * Reports p50/p95 of a read, how many reads cloned (took over 1 s) and how many asked origin (ls-remote). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { readMirrored } from '../src/world/git-mirror.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';

const arg = (name: string, fallback: number) => { const at = process.argv.indexOf(name); return at > 0 ? Number(process.argv[at + 1]) : fallback; };
const out = (() => { const at = process.argv.indexOf('--out'); return at > 0 ? process.argv[at + 1] : undefined; })();
const REPOS = arg('--repos', 2);
const MB = arg('--mb', 150);
const CAP_MB = arg('--cap-mb', 100);
const READS = arg('--reads', 20);
const pct = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!; };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-mirror-cache-'));
process.env.KARMAX_HOME = path.join(root, 'home');
process.env.KARMAX_GIT_MIRROR_MAX_BYTES = String(CAP_MB * 1024 ** 2);
process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES ??= '0';
const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/origins/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
try {
  const origins = [];
  for (let at = 0; at < REPOS; at++) {
    const work = path.join(root, 'work', `r${at}`);
    fs.mkdirSync(work, { recursive: true });
    await gitOrThrow(work, ['init', '-q', '-b', 'main']);
    await ensureIdentity(work);
    for (let chunk = 0; chunk < MB / 10; chunk++) fs.writeFileSync(path.join(work, `blob-${chunk}.bin`), crypto.randomBytes(10 * 1024 ** 2));
    await gitOrThrow(work, ['add', '-A']);
    await gitOrThrow(work, ['commit', '-q', '-m', 'base']);
    const bare = path.join(root, 'origins', `r${at}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    await gitOrThrow(root, ['clone', '-q', '--bare', work, bare]);
    origins.push({ work, bare, remote: `git@example:r${at}.git`, tip: (await git(work, ['rev-parse', 'HEAD'])).stdout.trim() });
  }
  const trace = path.join(root, 'trace.json');
  const reads: Array<{ ms: number; askedOrigin: boolean }> = [];
  for (let at = 0; at < READS; at++) {
    const origin = origins[at % REPOS]!;
    // The first repository's branch moves every 4 reads: its queued jobs stay pinned to the commit they were seen at.
    if (at % REPOS === 0 && at > 0 && at % 4 === 0) {
      fs.writeFileSync(path.join(origin.work, `note-${at}.txt`), `${at}\n`);
      await gitOrThrow(origin.work, ['add', '-A']);
      await gitOrThrow(origin.work, ['commit', '-q', '-m', `note ${at}`]);
      await gitOrThrow(origin.work, ['push', '-q', origin.bare, 'main']);
    }
    const scratch = fs.mkdtempSync(path.join(root, 'scratch-'));
    fs.rmSync(trace, { force: true });
    process.env.GIT_TRACE2_EVENT = trace;
    const started = performance.now();
    await readMirrored(origin.remote, env, { branch: 'main', scratch, maxAgeMs: 30_000, commit: origin.tip },
      async (mirror, commit) => (await git(mirror, ['cat-file', '-s', `${commit}:blob-0.bin`])).stdout);
    const ms = performance.now() - started;
    delete process.env.GIT_TRACE2_EVENT;
    fs.rmSync(scratch, { recursive: true, force: true });
    const askedOrigin = fs.existsSync(trace) && fs.readFileSync(trace, 'utf8').split('\n').some((line) => line.includes('"ls-remote"'));
    reads.push({ ms, askedOrigin });
    console.log(`read ${at + 1}/${READS} r${at % REPOS}: ${ms.toFixed(0)} ms${askedOrigin ? ', asked origin' : ''}`);
  }
  const times = reads.map((read) => read.ms);
  const result = {
    date: new Date().toISOString(), revision: (await git(process.cwd(), ['rev-parse', '--short', 'HEAD'])).stdout.trim(),
    repos: REPOS, mbEach: MB, capMb: CAP_MB, reads: READS,
    readMs: { p50: Math.round(pct(times, 0.5)), p95: Math.round(pct(times, 0.95)), max: Math.round(Math.max(...times)) },
    cloned: times.filter((ms) => ms > 1_000).length, askedOrigin: reads.filter((read) => read.askedOrigin).length,
    jobsPerHourIfOpenOnly: Math.round(3_600_000 / pct(times, 0.5)),
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
