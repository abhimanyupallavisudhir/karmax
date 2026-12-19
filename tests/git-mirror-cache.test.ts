import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evictionReason, freeFloor, MIRROR_PROOF_MAX_AGE_MS, MIRROR_RECENT_MS, mirrorCounters, onMirrorLog, readMirrored } from '../src/world/git-mirror.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';

// The Git mirror cache's eviction and pinned reads (src/world/git-mirror.ts; wiki ops/deriver § Git mirrors).
// tavya.io 2026-12-19: a 2 GiB cap below two 2.1 GB repositories re-cloned them for every converter job.

const GiB = 1024 ** 3;

function resolvable(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const MINUTE = 60_000;

describe('evictionReason', () => {
  const cache = { bytes: 30 * GiB, count: 5, free: 100 * GiB, floor: 20 * GiB, maxBytes: 20 * GiB, maxCount: 32 };
  const now = 1_000 * MINUTE;

  it('keeps a mirror used in the last 10 minutes past the cache size', () => {
    expect(evictionReason(cache, now - MINUTE, now)).toBeUndefined();
    expect(evictionReason(cache, now - MIRROR_RECENT_MS + 1, now)).toBeUndefined();
    expect(evictionReason(cache, now - MIRROR_RECENT_MS, now)).toBe('size');
  });

  it('keeps the only mirror past the cache size, however old', () => {
    expect(evictionReason({ ...cache, count: 1 }, now - 60 * MINUTE, now)).toBeUndefined();
  });

  it('evicts past the count only what is not recent', () => {
    const many = { ...cache, bytes: GiB, count: 33 };
    expect(evictionReason(many, now - MINUTE, now)).toBeUndefined();
    expect(evictionReason(many, now - 11 * MINUTE, now)).toBe('count');
    expect(evictionReason({ ...many, count: 32 }, now - 11 * MINUTE, now)).toBeUndefined();
  });

  it('lets the free-disk floor win over recency and the only mirror', () => {
    const short = { ...cache, bytes: GiB, free: 19 * GiB };
    expect(evictionReason(short, now, now)).toBe('floor');
    expect(evictionReason({ ...short, count: 1 }, now, now)).toBe('floor');
    expect(evictionReason({ ...short, free: 20 * GiB }, now, now)).toBeUndefined();
  });

  it('keeps everything within bounds', () => {
    expect(evictionReason({ ...cache, bytes: 10 * GiB }, now - 60 * MINUTE, now)).toBeUndefined();
  });
});

describe('freeFloor', () => {
  it('is the larger of 10% of the filesystem and 20 GiB', () => {
    expect(freeFloor(50 * GiB, {})).toBe(20 * GiB);
    expect(freeFloor(200 * GiB, {})).toBe(20 * GiB);
    expect(freeFloor(387 * GiB, {})).toBe(Math.ceil(38.7 * GiB));
    expect(freeFloor(1024 * GiB, {})).toBe(Math.ceil(102.4 * GiB));
  });

  it('takes KARMAX_GIT_MIRROR_MIN_FREE_BYTES; empty or invalid is unset, 0 turns it off', () => {
    expect(freeFloor(387 * GiB, { KARMAX_GIT_MIRROR_MIN_FREE_BYTES: '5368709120' })).toBe(5 * GiB);
    expect(freeFloor(387 * GiB, { KARMAX_GIT_MIRROR_MIN_FREE_BYTES: '0' })).toBe(0);
    expect(freeFloor(50 * GiB, { KARMAX_GIT_MIRROR_MIN_FREE_BYTES: '' })).toBe(20 * GiB);
    expect(freeFloor(50 * GiB, { KARMAX_GIT_MIRROR_MIN_FREE_BYTES: 'lots' })).toBe(20 * GiB);
    expect(freeFloor(50 * GiB, { KARMAX_GIT_MIRROR_MIN_FREE_BYTES: '-1' })).toBe(20 * GiB);
  });
});

describe('the mirror cache', () => {
  const cleanups: string[] = [];
  const saved: Record<string, string | undefined> = {};
  const ENV = ['KARMAX_HOME', 'KARMAX_GIT_MIRROR_MAX_BYTES', 'KARMAX_GIT_MIRROR_MIN_FREE_BYTES', 'GIT_TRACE2_EVENT'];
  let root: string;
  let env: Record<string, string>;

  beforeEach(() => {
    for (const name of ENV) saved[name] = process.env[name];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-mirror-cache-'));
    cleanups.push(root);
    process.env.KARMAX_HOME = path.join(root, 'home');
    env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/origins/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
    onMirrorLog(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ENV) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  });
  afterAll(() => { for (const dir of cleanups) fs.rmSync(dir, { recursive: true, force: true }); });

  const mirrorDir = () => path.join(process.env.KARMAX_HOME!, 'cache', 'git-mirrors');
  const mirrors = () => fs.existsSync(mirrorDir()) ? fs.readdirSync(mirrorDir()).filter((name) => name.endsWith('.git')).sort() : [];

  /** An origin with one commit holding `kb` KiB of incompressible history; `push` adds a commit. */
  async function origin(name: string, kb = 256) {
    const work = path.join(root, 'work', name);
    fs.mkdirSync(work, { recursive: true });
    await gitOrThrow(work, ['init', '-q', '-b', 'main']);
    await ensureIdentity(work);
    fs.writeFileSync(path.join(work, 'history.bin'), crypto.randomBytes(kb * 1024));
    await gitOrThrow(work, ['add', '-A']);
    await gitOrThrow(work, ['commit', '-q', '-m', 'base']);
    const bare = path.join(root, 'origins', `${name}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    await gitOrThrow(root, ['clone', '-q', '--bare', work, bare]);
    const push = async (file: string) => {
      fs.writeFileSync(path.join(work, file), `${file}\n`);
      await gitOrThrow(work, ['add', '-A']);
      await gitOrThrow(work, ['commit', '-q', '-m', file]);
      await gitOrThrow(work, ['push', '-q', bare, 'main']);
      return (await git(work, ['rev-parse', 'HEAD'])).stdout.trim();
    };
    return { remote: `git@example:${name}.git`, tip: (await git(work, ['rev-parse', 'HEAD'])).stdout.trim(), push };
  }

  /** A Files-style read (tips trusted for `maxAgeMs`) of `remote`, giving the commit read. */
  function read(remote: string, options: { commit?: string; maxAgeMs?: number } = {}, during?: () => Promise<void>) {
    const scratch = fs.mkdtempSync(path.join(root, 'scratch-'));
    return readMirrored(remote, env, { branch: 'main', scratch, maxAgeMs: options.maxAgeMs ?? 1, ...(options.commit ? { commit: options.commit } : {}) },
      async (_mirror, commit) => { await during?.(); return commit; })
      .finally(() => fs.rmSync(scratch, { recursive: true, force: true }));
  }

  /** The Git commands `action` ran, by their arguments. */
  async function traced(action: () => Promise<unknown>): Promise<string[][]> {
    const trace = path.join(root, `trace-${crypto.randomUUID()}.json`);
    process.env.GIT_TRACE2_EVENT = trace;
    try { await action(); }
    finally { delete process.env.GIT_TRACE2_EVENT; }
    if (!fs.existsSync(trace)) return [];
    return fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      .filter((event) => event.event === 'start').map((event) => event.argv.slice(1) as string[]);
  }
  const asked = (commands: string[][]) => commands.filter((argv) => argv.includes('ls-remote')).length;
  const fetched = (commands: string[][]) => commands.filter((argv) => argv[argv.indexOf('fetch') - 1] !== 'remote' && argv.includes('fetch')).length;

  it('keeps five large repositories in use at once, past a cache far smaller than any of them', async () => {
    process.env.KARMAX_GIT_MIRROR_MAX_BYTES = '1';
    process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = '0';
    const origins = await Promise.all([0, 1, 2, 3, 4].map((at) => origin(`big-${at}`, 512)));
    const clones = mirrorCounters.clones;
    // Two rounds of a converter job each, all five repositories at once: each is cloned once, never again.
    for (let round = 0; round < 2; round++) {
      const read5 = await Promise.all(origins.map((o) => read(o.remote)));
      expect(read5).toEqual(origins.map((o) => o.tip));
      expect(mirrors()).toHaveLength(5);
    }
    expect(mirrorCounters.clones - clones).toBe(5);
    // Ten minutes on, three were not used again: past the cap they go, least recently used first; the two in use stay.
    const old = new Date(Date.now() - MIRROR_RECENT_MS - MINUTE);
    const kept = mirrors();
    for (const name of kept.slice(0, 3)) fs.utimesSync(path.join(mirrorDir(), name), old, old);
    const evictions = mirrorCounters.evictions.size;
    await read(origins[0]!.remote);
    expect(mirrors()).toHaveLength(2);
    expect(mirrorCounters.evictions.size - evictions).toBe(3);
    expect(mirrors()).toEqual(kept.slice(3));
  });

  it('removes recent mirrors under the free-disk floor, never one mid-read, the only one too', async () => {
    process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
    const origins = await Promise.all([0, 1, 2, 3, 4].map((at) => origin(`floor-${at}`, 512)));
    // Five reads in progress at once, each holding its mirror until let go.
    const gates = origins.map(() => resolvable());
    const inside = origins.map(() => resolvable());
    const reads = origins.map((o, at) => read(o.remote, {}, async () => { inside[at]!.resolve(); await gates[at]!.promise; }));
    await Promise.all(inside.map((entered) => entered.promise));
    expect(mirrors()).toHaveLength(5);
    const evictions = mirrorCounters.evictions.floor;
    for (let at = 0; at < 5; at++) {
      gates[at]!.resolve();
      await reads[at];
      // The read that ended lost its mirror at once; the ones still reading kept theirs.
      expect(mirrors()).toHaveLength(4 - at);
    }
    expect(mirrorCounters.evictions.floor - evictions).toBe(5);
  });

  it('reads a pinned commit the mirror holds without asking origin', async () => {
    process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = '0';
    const o = await origin('pinned');
    const first = o.tip;
    // The first read asks origin (proving the credential) and clones.
    expect(asked(await traced(async () => expect(await read(o.remote)).toBe(first)))).toBe(1);
    const second = await o.push('two.txt');
    // The branch moved on origin; a job pinned to the version it was seen at reads it from the mirror, origin not asked.
    let commands = await traced(async () => expect(await read(o.remote, { commit: first })).toBe(first));
    expect(asked(commands)).toBe(0);
    expect(fetched(commands)).toBe(0);
    // Unpinned, origin is asked (its tip trusted only for maxAgeMs) and the new tip fetched.
    commands = await traced(async () => expect(await read(o.remote)).toBe(second));
    expect(asked(commands)).toBe(1);
    expect(fetched(commands)).toBe(1);
    // A pinned commit the mirror lacks is fetched as before.
    const third = await o.push('three.txt');
    commands = await traced(async () => expect(await read(o.remote, { commit: third })).toBe(third));
    expect(asked(commands)).toBe(1);
    expect(fetched(commands)).toBe(1);
    // Origin's answer is trusted only so long: after it, a pinned read asks again (access may have been withdrawn).
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + MIRROR_PROOF_MAX_AGE_MS + MINUTE);
    commands = await traced(async () => expect(await read(o.remote, { commit: first })).toBe(first));
    expect(asked(commands)).toBe(1);
    expect(fetched(commands)).toBe(0);
  });

  it('asks origin for a pinned read when the caller trusts no cached tip (the Git broker)', async () => {
    process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = '0';
    const o = await origin('broker');
    await read(o.remote);
    const scratch = fs.mkdtempSync(path.join(root, 'scratch-'));
    const commands = await traced(() => readMirrored(o.remote, env, { branch: 'main', scratch, commit: o.tip }, async (_m, commit) => commit));
    expect(asked(commands)).toBe(1);
  });

  it('treats an empty KARMAX_GIT_MIRROR_MAX_BYTES as unset, not as no cache', async () => {
    process.env.KARMAX_GIT_MIRROR_MAX_BYTES = '';
    process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = '';
    const o = await origin('compose');
    // The real filesystem's floor applies here: this checks only that the empty size keeps the cache on.
    const free = fs.statfsSync(root);
    const roomy = Number(free.bavail) * Number(free.bsize) >= freeFloor(Number(free.blocks) * Number(free.bsize));
    expect(await read(o.remote)).toBe(o.tip);
    expect(fs.existsSync(mirrorDir())).toBe(true);
    if (roomy) expect(mirrors()).toHaveLength(1);
  });
});
