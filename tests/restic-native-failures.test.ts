import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { hostResticBinary } from '../src/world/restic.js';
import { DirectoryBackend, NativeRepository, PACK_BYTES, RepositoryQuotaExceeded, RepositoryWriteStalled, WriteBudget, writeBudget,
  writeVersion, type RepositoryBackend, type WritableKind } from '../src/world/restic-native/index.js';

// How the native writer fails (wiki planned/files-drive § Native writer
// failures; the CEO's review of PR 1368, items 6 and 12): a write that fails
// part way removes the packs it stored that no index lists (so the quota stops
// counting them) and asks for a prune of anything else; a pack the storage
// never stores, or a client that stops sending, fails the write after a
// bounded stall instead of holding its share of the write budget (and the
// repository's lock) for ever; and a waiting 16 MiB pack is not passed over
// for ever by a stream of small edits.

const PASSWORD = 'a repository password';
const MiB = 1024 * 1024;
const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

const previousStall = process.env.KARMAX_RESTIC_NATIVE_STALL_MS;
afterEach(() => { if (previousStall === undefined) delete process.env.KARMAX_RESTIC_NATIVE_STALL_MS; else process.env.KARMAX_RESTIC_NATIVE_STALL_MS = previousStall; });

function seeded(seed: string, size: number): Buffer {
  const cipher = crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(16));
  return cipher.update(Buffer.alloc(size));
}

/** A restic-made repository with one snapshot, and its pack files. */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-failures-'));
  roots.push(dir);
  const repo = path.join(dir, 'repo'), source = path.join(dir, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'seed.txt'), 'seed\n');
  const env = { PATH: process.env.PATH ?? '', HOME: dir, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: PASSWORD, RESTIC_CACHE_DIR: path.join(dir, 'cache') };
  const restic = (args: string[]) => execFileSync(hostResticBinary(), args, { env, cwd: source, encoding: 'utf8', stdio: 'pipe' });
  restic(['init', '-q', '--repository-version', '2']);
  const out = restic(['backup', '--json', '--host', 'tavya', '.']);
  const base = JSON.parse(out.split('\n').filter((line) => line.includes('"message_type":"summary"')).at(-1)!).snapshot_id as string;
  const files = (kind: string) => {
    const root = path.join(repo, kind);
    if (!fs.existsSync(root)) return [];
    return kind === 'data' ? fs.readdirSync(root).flatMap((prefix) => fs.readdirSync(path.join(root, prefix))).sort() : fs.readdirSync(root).sort();
  };
  return { repo, base, restic, files, check: () => restic(['check', '--read-data']) };
}

/** A backend that stores through `inner` unless `write` says otherwise. */
function wrapped(inner: DirectoryBackend, write: (kind: WritableKind, name: string, data: Buffer, options: { quota?: boolean; signal?: AbortSignal } | undefined,
  store: () => Promise<void>) => Promise<void>): RepositoryBackend {
  return {
    list: (kind) => inner.list(kind), read: (kind, name) => inner.read(kind, name),
    readRange: (kind, name, offset, length, signal) => inner.readRange(kind, name, offset, length, signal),
    write: (kind, name, data, options) => write(kind, name, data, options, () => inner.write(kind, name, data)),
    unlock: (name) => inner.unlock(name),
    remove: (kind, name) => inner.remove(kind, name),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('a native write that fails part way', () => {
  it('removes the packs it stored that no index lists, and asks for a prune', async () => {
    const f = fixture();
    const before = f.files('data');
    let packs = 0;
    const backend = wrapped(new DirectoryBackend(f.repo), async (kind, _name, _data, _options, store) => {
      // The organization's quota fills while the second pack goes up.
      if (kind === 'data' && ++packs === 2) throw new RepositoryQuotaExceeded(1000, 1000);
      await store();
    });
    const repository = await NativeRepository.open(backend, PASSWORD);
    let prunes = 0;
    const big = seeded('part way', 3 * PACK_BYTES);
    await expect(writeVersion(repository, { snapshot: f.base }, [[{ op: 'write', path: 'big.bin', source: () => [big] }]],
      { quota: true, schedulePrune: async () => { prunes++; } })).rejects.toBeInstanceOf(RepositoryQuotaExceeded);
    expect(packs).toBeGreaterThanOrEqual(2);
    // What it stored is gone (the quota no longer counts it), no index or snapshot names anything of it, and the next prune is asked for.
    expect(f.files('data')).toEqual(before);
    expect(f.files('locks')).toEqual([]);
    expect(prunes).toBe(1);
    expect(writeBudget.held).toBe(0);
    f.check();
  }, 120_000);

  it('asks for no prune when it failed before storing anything', async () => {
    const f = fixture();
    const repository = await NativeRepository.open(new DirectoryBackend(f.repo), PASSWORD);
    let prunes = 0;
    const failing = (async function* () { yield Buffer.from('a few bytes'); throw new Error('the client went away'); })();
    await expect(writeVersion(repository, { snapshot: f.base }, [[{ op: 'write', path: 'gone.txt', source: () => failing }]],
      { quota: true, schedulePrune: async () => { prunes++; } })).rejects.toThrow('the client went away');
    expect(prunes).toBe(0);
    expect(f.files('locks')).toEqual([]);
  });
});

/** A backend that stages (task #1579): a staged file is stored out of sight
 * and put in place only when recorded, as rows make a file seen on tavya. */
function staging(inner: DirectoryBackend, root: string, log: string[], fail?: (kind: WritableKind) => boolean): RepositoryBackend {
  const hidden = fs.mkdtempSync(path.join(root, '..', 'staged-'));
  return {
    list: (kind) => inner.list(kind), read: (kind, name) => inner.read(kind, name),
    readRange: (kind, name, offset, length, signal) => inner.readRange(kind, name, offset, length, signal),
    write: async (kind, name, data) => {
      if (fail?.(kind)) throw new Error(`the storage lost a ${kind} file`);
      await inner.write(kind, name, data);
      if (kind !== 'locks') log.push(`seen ${kind}`);
    },
    stage: async (kind, name, data) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      fs.writeFileSync(path.join(hidden, `${kind}-${name}`), data);
      log.push(`stored ${kind}`);
      return async () => { await inner.write(kind, name, fs.readFileSync(path.join(hidden, `${kind}-${name}`))); log.push(`seen ${kind}`); };
    },
    unlock: (name) => inner.unlock(name),
    remove: (kind, name) => inner.remove(kind, name),
  };
}

describe('a version staged and recorded (task #1579)', () => {
  it('stores the index and snapshot beside the packs, and makes them seen after the packs, in restic’s order', async () => {
    const f = fixture();
    const log: string[] = [];
    const repository = await NativeRepository.open(staging(new DirectoryBackend(f.repo), f.repo, log), PASSWORD);
    const written = await writeVersion(repository, { snapshot: f.base }, [[{ op: 'write', path: 'notes.txt', source: () => [Buffer.from('notes\n')] }]], { quota: true });
    // Every pack was seen before the index, the index before the snapshot.
    const seen = log.filter((line) => line.startsWith('seen ')).map((line) => line.slice(5));
    expect(seen.slice(0, -2).every((kind) => kind === 'data')).toBe(true);
    expect(seen.slice(-2)).toEqual(['index', 'snapshots']);
    expect(log.filter((line) => line.startsWith('stored '))).toEqual(['stored index', 'stored snapshots']);
    f.check();
    expect(f.restic(['dump', written.snapshot!, '/notes.txt'])).toBe('notes\n');
  }, 120_000);

  it('makes nothing seen when a pack fails: no index, no snapshot, and restic still checks the repository', async () => {
    const f = fixture();
    const before = { index: f.files('index'), snapshots: f.files('snapshots'), data: f.files('data') };
    const log: string[] = [];
    let prunes = 0;
    const repository = await NativeRepository.open(staging(new DirectoryBackend(f.repo), f.repo, log, (kind) => kind === 'data'), PASSWORD);
    await expect(writeVersion(repository, { snapshot: f.base }, [[{ op: 'write', path: 'notes.txt', source: () => [Buffer.from('notes\n')] }]],
      { quota: true, schedulePrune: async () => { prunes++; } })).rejects.toThrow('the storage lost a data file');
    expect({ index: f.files('index'), snapshots: f.files('snapshots'), data: f.files('data') }).toEqual(before);
    expect(log.filter((line) => line.startsWith('seen '))).toEqual([]);
    expect(f.files('locks')).toEqual([]);
    expect(prunes).toBe(1);
    expect(writeBudget.held).toBe(0);
    f.check();
  }, 120_000);
});

describe('a stalled write', () => {
  it('gives up on a pack the storage never stores: its budget is released, the write fails, and a prune is asked for', async () => {
    process.env.KARMAX_RESTIC_NATIVE_STALL_MS = '400';
    const f = fixture();
    const aborted: boolean[] = [];
    const backend = wrapped(new DirectoryBackend(f.repo), async (kind, _name, _data, options, store) => {
      // The storage accepts the connection and then never answers (the abort is honoured, or not: either way the budget goes).
      if (kind === 'data') {
        await new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => { aborted.push(true); resolve(); }));
        return new Promise(() => {});
      }
      await store();
    });
    const repository = await NativeRepository.open(backend, PASSWORD);
    let prunes = 0;
    const started = Date.now();
    await expect(writeVersion(repository, { snapshot: f.base }, [[{ op: 'write', path: 'big.bin', source: () => [seeded('hung', 2 * PACK_BYTES)] }]],
      { quota: true, schedulePrune: async () => { prunes++; } })).rejects.toBeInstanceOf(RepositoryWriteStalled);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(aborted.length).toBeGreaterThan(0);
    expect(writeBudget.held).toBe(0);
    expect(f.files('locks')).toEqual([]);
    expect(prunes).toBe(1);
  }, 60_000);

  it('gives up on a client that stops sending: its lock and budget go, and the write fails', async () => {
    process.env.KARMAX_RESTIC_NATIVE_STALL_MS = '1000';
    const f = fixture();
    const repository = await NativeRepository.open(new DirectoryBackend(f.repo), PASSWORD);
    const before = f.files('data');
    // A request body whose client sent 40 MiB, a megabyte at a time, and then nothing more.
    const sent = seeded('first megabytes', 40 * MiB);
    let at = 0;
    const stalled = new Readable({ read() { if (at < sent.length) { this.push(sent.subarray(at, at + MiB)); at += MiB; } } });
    let prunes = 0;
    await expect(writeVersion(repository, { snapshot: f.base }, [[{ op: 'write', path: 'stalled.bin', source: () => stalled }]],
      { quota: true, schedulePrune: async () => { prunes++; } })).rejects.toBeInstanceOf(RepositoryWriteStalled);
    // Packs of the first megabytes went up before the stall: removed, and a prune asked for.
    expect(prunes).toBe(1);
    expect(f.files('data')).toEqual(before);
    expect(f.files('locks')).toEqual([]);
    expect(writeBudget.held).toBe(0);
    await settle();
    // The request is let go.
    expect(stalled.destroyed).toBe(true);
    f.check();
  }, 60_000);
});

describe('the write budget', () => {
  it('ages a waiting pack: a steady stream of small edits passes it only for a while', async () => {
    let now = 0;
    const budget = new WriteBudget(() => 64 * MiB, { now: () => now, ageMs: 2_000 });
    // Sixty small edits hold 60 MiB; a 16 MiB pack needs 48 or less.
    const held: Array<() => void> = [];
    for (let i = 0; i < 60; i++) held.push(await budget.pack(MiB));
    let granted: number | undefined;
    const pack = budget.pack(PACK_BYTES).then((release) => { granted = now; return release; });
    // Every 100 ms an edit ends and another starts, for 20 seconds.
    for (let tick = 0; tick < 200 && granted === undefined; tick++) {
      now += 100;
      const next = budget.pack(MiB).then((release) => { held.push(release); });
      held.shift()!();
      await settle();
      void next;
    }
    // First fit at first; once it has waited 2 s nothing passes it, and it goes as soon as the edits before it end.
    expect(granted).toBeDefined();
    expect(granted!).toBeLessThanOrEqual(2_000 + 1_300);
    (await pack)();
    for (let i = 0; i < 1_000 && (budget.queued || held.length); i++) { held.shift()?.(); await settle(); }
    expect([budget.held, budget.queued]).toEqual([0, 0]);
  });

  it('never lets a waiting blob to seal hold back a closed pack (the pack is what frees it)', async () => {
    let now = 0;
    const budget = new WriteBudget(() => 64 * MiB, { now: () => now, ageMs: 1_000 });
    const sealing = await budget.sealing(31 * MiB);
    let more = false;
    const waiting = budget.sealing(2 * MiB).then((release) => { more = true; return release; });
    now += 5_000;
    // Aged, the blob still does not fit sealing's share; a closed pack fits the cap and goes.
    const pack = await budget.pack(PACK_BYTES);
    expect(more).toBe(false);
    pack(); sealing();
    (await waiting)();
    expect([budget.held, budget.queued]).toEqual([0, 0]);
  });
});
