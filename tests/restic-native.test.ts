import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { hostResticBinary } from '../src/world/restic.js';
import { fastKeyFile, openKeyFile, type ResticKeyFile } from '../src/world/restic-keys.js';
import { newRepositoryFiles } from '../src/world/restic-native/init.js';
import { BlobIndex, DirectoryBackend, NativeRepository, RepositoryIntegrityError, RepositoryKeyError, RepositoryPool, repositoryPoolMetrics, contentIdentity, openUnpacked, type IndexFile,
  decrypt, diffTrees, encrypt, masterKeyOf, readPack, readBudget, treeCache, type RepositoryBackend, type TreeNode } from '../src/world/restic-native/index.js';

// The native restic reader (wiki features/resource-storage § Native reader)
// against real repositories written by the restic worlds pin
// (src/world/restic-release.json): every format and compression, every kind
// of node, files spanning many packs, a 100k-entry folder, a prune that
// repacked, a rewrite, a wrong key, a damaged blob. Bytes are compared by
// hash, never as buffers (vitest's equality on MBs: wiki features/resource-storage).

const PASSWORD = 'a repository password';
const sha = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');
const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

/** Deterministic random bytes (AES-CTR of zeros under a seed's key). */
function seeded(seed: string, size: number): Buffer {
  const cipher = crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(16));
  return cipher.update(Buffer.alloc(size));
}

interface Fixture { dir: string; repo: string; source: string; restic(args: string[], env?: Record<string, string>): string;
  dump(snapshot: string, file: string): Buffer; snapshot(): string; backend: RepositoryBackend }

function makeRepository(options: { version: 1 | 2; compression?: 'auto' | 'max' | 'off' }): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-native-'));
  roots.push(dir);
  const repo = path.join(dir, 'repo');
  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  const env = { PATH: process.env.PATH ?? '', HOME: dir, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: PASSWORD, RESTIC_CACHE_DIR: path.join(dir, 'cache') };
  const restic = (args: string[], extra: Record<string, string> = {}) => execFileSync(hostResticBinary(), args,
    { env: { ...env, ...extra }, cwd: source, encoding: 'utf8', stdio: 'pipe', maxBuffer: 256 * 1024 * 1024 });
  restic(['init', '-q', '--repository-version', String(options.version)]);
  const compression = options.version === 2 ? ['--compression', options.compression ?? 'auto'] : [];
  return {
    dir, repo, source, restic,
    dump: (snapshot, file) => execFileSync(hostResticBinary(), ['dump', '--no-lock', snapshot, `/${file}`],
      { env, maxBuffer: 256 * 1024 * 1024 }),
    snapshot: () => {
      restic(['backup', '-q', '--host', 'tavya', '--pack-size', '4', ...compression, '.']);
      return JSON.parse(restic(['snapshots', '--json', '--latest', '1'])).at(-1).id as string;
    },
    backend: new DirectoryBackend(repo),
  };
}

/** Every kind of node: folders (deep and empty), text that compresses, random
 * bytes over many packs, an empty file, a symlink, a FIFO, odd names. */
// restic closes a pack once it holds --pack-size (4 MiB, its smallest), so a pack holds under 4 MiB + one blob
// (8 MiB at most) of a file: 64 MiB spans at least 6 packs whatever the chunker cuts. (24 MiB spanned only 4 when
// the chunker cut large blobs, 1 run in 20.)
const BIG = 64 * 1024 * 1024;

function populate(source: string) {
  const write = (file: string, data: Buffer | string) => {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), data);
  };
  write('docs/deep/a/b/c/notes.txt', 'a line of notes that repeats\n'.repeat(8_000));
  write('text.log', Array.from({ length: 60_000 }, (_, i) => `${i} GET /api/files?path=${i % 97} 200\n`).join(''));
  write('big.bin', seeded('big', BIG));
  write('empty.txt', '');
  write('weird name #1 ü.txt', 'spaces, a hash and an umlaut\n');
  fs.mkdirSync(path.join(source, 'emptydir'));
  fs.symlinkSync('docs/deep/a/b/c/notes.txt', path.join(source, 'link'));
  spawnSync('mkfifo', [path.join(source, 'fifo')]);
}

/** Every folder and file of a source directory (relative). */
function walk(source: string): { dirs: string[]; files: string[] } {
  const dirs = [''], files: string[] = [];
  const visit = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(source, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { dirs.push(child); visit(child); }
      else if (entry.isFile()) files.push(child);
    }
  };
  visit('');
  return { dirs, files };
}

async function readAll(repository: NativeRepository, content: readonly string[], range?: { start: number; end: number }): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of repository.read(content, range)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** The raw tree blob restic prints for a folder of a snapshot. */
function resticTree(fixture: Fixture, snapshot: string, dir: string): TreeNode[] {
  return JSON.parse(fixture.restic(['cat', '--no-lock', 'tree', dir ? `${snapshot}:/${dir}` : snapshot])).nodes ?? [];
}

describe.each([
  { version: 2 as const, compression: 'auto' as const },
  { version: 2 as const, compression: 'max' as const },
  { version: 2 as const, compression: 'off' as const },
  { version: 1 as const },
])('a format $version repository, compression $compression, written by restic', (options) => {
  let fixture: Fixture;
  let snapshot: string;
  let repository: NativeRepository;
  beforeAll(async () => {
    fixture = makeRepository(options);
    populate(fixture.source);
    snapshot = fixture.snapshot();
    repository = await NativeRepository.open(fixture.backend, PASSWORD);
  }, 120_000);

  it('reads the config, the snapshot and every folder exactly as restic does', async () => {
    expect(repository.config.version).toBe(options.version);
    expect(repository.config.chunker_polynomial).toMatch(/^[0-9a-f]+$/);
    const root = (await repository.snapshot(snapshot)).tree;
    expect(root).toBe(JSON.parse(fixture.restic(['cat', '--no-lock', 'snapshot', snapshot])).tree);
    for (const dir of walk(fixture.source).dirs) {
      const tree = await repository.subtree(root, dir.split('/').filter(Boolean));
      expect(await repository.tree(tree!), dir).toEqual(resticTree(fixture, snapshot, dir));
    }
    // Every kind of node, as restic recorded it.
    const nodes = await repository.tree(root);
    expect(Object.fromEntries(nodes.map((node) => [node.name, node.type]))).toEqual({ 'big.bin': 'file', docs: 'dir', 'empty.txt': 'file',
      emptydir: 'dir', fifo: 'fifo', link: 'symlink', 'text.log': 'file', 'weird name #1 ü.txt': 'file' });
    expect(nodes.find((node) => node.name === 'empty.txt')!.content ?? []).toEqual([]);
    expect(nodes.find((node) => node.name === 'link')!.linktarget).toBe('docs/deep/a/b/c/notes.txt');
    // A path that is not a folder, or not there, has no tree.
    expect(await repository.subtree(root, ['big.bin'])).toBeUndefined();
    expect(await repository.subtree(root, ['nope', 'deeper'])).toBeUndefined();
  });

  it('reads every file byte-identically to restic dump, whole and in ranges', async () => {
    const root = (await repository.snapshot(snapshot)).tree;
    for (const file of walk(fixture.source).files) {
      const node = (await repository.node(root, file.split('/')))!;
      const content = node.content ?? [];
      const dumped = fixture.dump(snapshot, file);
      expect(sha(await readAll(repository, content)), file).toBe(sha(dumped));
      expect(await repository.contentSize(content)).toBe(dumped.length);
      const size = dumped.length;
      if (!size) { expect((await readAll(repository, content, { start: 0, end: 0 })).length).toBe(0); continue; }
      const ranges = [[0, 0], [0, Math.min(99, size - 1)], [size - 1, size - 1], [Math.max(0, size - 1024 * 1024), size - 1],
        [Math.floor(size / 3), Math.floor(size / 3) + Math.min(5 * 1024 * 1024, size - Math.floor(size / 3) - 1)], [7, size - 8]];
      for (const [start, end] of ranges) {
        if (start! > end!) continue;
        expect(sha(await readAll(repository, content, { start: start!, end: end! })), `${file} ${start}-${end}`)
          .toBe(sha(dumped.subarray(start!, end! + 1)));
      }
    }
  });

  it('fetches only the blobs covering a range, so the end of a file spanning many packs costs a blob or two', async () => {
    const root = (await repository.snapshot(snapshot)).tree;
    const content = (await repository.node(root, ['big.bin']))!.content!;
    const packs = new Set(await Promise.all(content.map(async (id) => (await repository.entry(id, 'data')).pack)));
    expect(packs.size).toBeGreaterThanOrEqual(5);
    const size = BIG;
    // The blobs that hold the last MiB, from the end.
    const covering: Array<{ length: number }> = [];
    for (let at = content.length - 1, held = 0; at >= 0 && held < 1024 * 1024; at--) {
      const entry = await repository.entry(content[at]!, 'data');
      covering.push(entry);
      held += entry.uncompressedLength || entry.length - 32;
    }
    const before = { ...repository.stats };
    const tail = await readAll(repository, content, { start: size - 1024 * 1024, end: size - 1 });
    expect(sha(tail)).toBe(sha(seeded('big', size).subarray(size - 1024 * 1024)));
    expect(repository.stats.blobs - before.blobs).toBe(covering.length);
    expect(repository.stats.requests - before.requests).toBeLessThanOrEqual(covering.length);
    expect(repository.stats.bytes - before.bytes).toBe(covering.reduce((sum, entry) => sum + entry.length, 0));
    expect(repository.stats.bytes - before.bytes).toBeLessThan(size / 3);
  });

  it('indexes data and tree blobs, compressed exactly when the repository compresses', async () => {
    const root = (await repository.snapshot(snapshot)).tree;
    const text = (await repository.node(root, ['text.log']))!.content!;
    const big = (await repository.node(root, ['big.bin']))!.content!;
    const compressed = (id: string, type: 'data' | 'tree' = 'data') => repository.entry(id, type).then((entry) => Boolean(entry.uncompressedLength));
    expect((await repository.entry(root, 'tree')).type).toBe('tree');
    expect((await repository.entry(text[0]!, 'data')).type).toBe('data');
    // Indexed by type too: the tree is not a data blob, nor the content a tree.
    expect(repository.has(root, 'data')).toBe(false);
    expect(repository.has(text[0]!, 'tree')).toBe(false);
    const compresses = options.version === 2 && options.compression !== 'off';
    expect(await compressed(text[0]!)).toBe(compresses);
    expect(await compressed(big[0]!)).toBe(compresses);
    // Format 2 compresses trees whatever --compression says (it applies to file contents).
    expect(await compressed(root, 'tree')).toBe(options.version === 2);
  });

  it('gives the content identity Files has always given', async () => {
    const root = (await repository.snapshot(snapshot)).tree;
    for (const node of await repository.tree(root)) {
      if (node.type !== 'file') continue;
      const restic = resticTree(fixture, snapshot, '').find((candidate) => candidate.name === node.name)!;
      expect(contentIdentity(node.content ?? [])).toBe(contentIdentity(Array.isArray(restic.content) ? restic.content : []));
    }
  });
});

describe('opening', () => {
  it('opens with the fast key first, reading no other key, and refuses a wrong password saying nothing more', async () => {
    const fixture = makeRepository({ version: 2 });
    fs.writeFileSync(path.join(fixture.source, 'a.txt'), 'a');
    fixture.snapshot();
    const [slow] = fs.readdirSync(path.join(fixture.repo, 'keys'));
    const master = (await openKeyFile(JSON.parse(fs.readFileSync(path.join(fixture.repo, 'keys', slow!), 'utf8')) as ResticKeyFile, PASSWORD))!;
    const fast = await fastKeyFile(master, PASSWORD);
    fs.writeFileSync(path.join(fixture.repo, 'keys', fast.name), fast.body);
    const reads: string[] = [];
    const counting: RepositoryBackend = { list: (kind) => fixture.backend.list(kind),
      read: (kind, name) => { reads.push(`${kind}/${name}`); return fixture.backend.read(kind, name); },
      readRange: (kind, name, offset, length) => fixture.backend.readRange(kind, name, offset, length) };
    const started = performance.now();
    const opened = await NativeRepository.open(counting, PASSWORD, { keyHint: fast.name });
    expect(performance.now() - started).toBeLessThan(400);
    expect(opened.keyName).toBe(fast.name);
    expect(reads.filter((read) => read.startsWith('keys/'))).toEqual([`keys/${fast.name}`]);
    // Without a hint, fast keys are still tried before restic's own.
    expect((await NativeRepository.open(fixture.backend, PASSWORD)).keyName).toBe(fast.name);
    const refusal = await NativeRepository.open(fixture.backend, 'not the password').catch((error) => error);
    expect(refusal).toBeInstanceOf(RepositoryKeyError);
    expect(refusal.message).toBe('no key of the repository opens with its password');
  });

  it('keeps open repositories under an index budget, closing the one used longest ago', async () => {
    const one = makeRepository({ version: 2 }), two = makeRepository({ version: 2 });
    for (const fixture of [one, two]) { fs.writeFileSync(path.join(fixture.source, 'a.txt'), fixture.dir); fixture.snapshot(); }
    let budget = 1024 * 1024 * 1024;
    const pool = new RepositoryPool(() => budget, { idleMs: 0 });
    const first = await pool.get('one', () => NativeRepository.open(one.backend, PASSWORD));
    await pool.get('two', () => NativeRepository.open(two.backend, PASSWORD));
    expect(pool.size).toBe(2);
    expect(await pool.get('one', async () => { throw new Error('opened again'); })).toBe(first);
    budget = 1;
    await pool.get('two', () => NativeRepository.open(two.backend, PASSWORD));
    expect(pool.size).toBe(1);
    let reopened = false;
    await pool.get('one', () => { reopened = true; return NativeRepository.open(one.backend, PASSWORD); });
    expect(reopened).toBe(true);
  });

  it('serves a repository already open while another one is still opening', async () => {
    const one = makeRepository({ version: 2 }), two = makeRepository({ version: 2 });
    for (const fixture of [one, two]) { fs.writeFileSync(path.join(fixture.source, 'a.txt'), fixture.dir); fixture.snapshot(); }
    const pool = new RepositoryPool(() => 1, { idleMs: 0 });
    const first = await pool.get('one', () => NativeRepository.open(one.backend, PASSWORD));
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const opening = pool.get('two', async () => { await slow; return NativeRepository.open(two.backend, PASSWORD); });
    const again = await Promise.race([pool.get('one', async () => { throw new Error('opened again'); }),
      new Promise((resolve) => setTimeout(() => resolve('waited'), 1_000))]);
    expect(again).toBe(first);
    expect(pool.size).toBe(2);
    release();
    await opening;
    // Once it is open its index counts: over the budget, the other closes.
    expect(pool.size).toBe(1);
  });

  it('never closes a repository in use to make room: two read in turn each open once (#1666)', async () => {
    // tavya.io, 2026-12-20: the deriver read a 163 GB resource and another
    // organization's in turn; each read closed the other repository (together
    // over the budget), so the big one's whole index was read again every ~18 s.
    const one = makeRepository({ version: 2 }), two = makeRepository({ version: 2 });
    for (const fixture of [one, two]) { fs.writeFileSync(path.join(fixture.source, 'a.txt'), fixture.dir); fixture.snapshot(); }
    let now = 1_000_000;
    const pool = new RepositoryPool(() => 1, { idleMs: 60_000, now: () => now, ceiling: () => Number.MAX_SAFE_INTEGER });
    const opens = { one: 0, two: 0 };
    const read = (name: 'one' | 'two') => pool.get(name, () => { opens[name]++; return NativeRepository.open((name === 'one' ? one : two).backend, PASSWORD); });
    for (let turn = 0; turn < 10; turn++) {
      await read('one'); now += 5_000;
      await read('two'); now += 5_000;
    }
    expect(opens).toEqual({ one: 1, two: 1 });
    expect(pool.size).toBe(2);
    // Once one falls idle, the budget applies again: the next read closes it.
    now += 61_000;
    await read('two');
    expect(pool.size).toBe(1);
    await read('one');
    expect(opens).toEqual({ one: 2, two: 1 });
  });

  it('closes repositories over the budget once they fall idle, without another read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const one = makeRepository({ version: 2 }), two = makeRepository({ version: 2 });
      for (const fixture of [one, two]) { fs.writeFileSync(path.join(fixture.source, 'a.txt'), fixture.dir); fixture.snapshot(); }
      const pool = new RepositoryPool(() => 1, { idleMs: 60_000, ceiling: () => Number.MAX_SAFE_INTEGER });
      await pool.get('one', () => NativeRepository.open(one.backend, PASSWORD));
      await pool.get('two', () => NativeRepository.open(two.backend, PASSWORD));
      expect(pool.size).toBe(2);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(pool.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('index pool ceiling (#1666)', () => {
  // Many large repositories read within minutes of each other (a backfill going
  // round organizations) would all stay open as "in use": a ceiling bounds them.
  function fixtures(count: number) {
    return Array.from({ length: count }, () => {
      const fixture = makeRepository({ version: 2 });
      fs.writeFileSync(path.join(fixture.source, 'a.txt'), fixture.dir); fixture.snapshot();
      return fixture;
    });
  }

  it('past the ceiling closes the repository used longest ago even while in use, never the one being read', async () => {
    const [one, two, three] = fixtures(3);
    let now = 1_000_000;
    let ceiling = Number.MAX_SAFE_INTEGER;
    const pool = new RepositoryPool(() => 1, { idleMs: 60_000, now: () => now, ceiling: () => ceiling });
    const opens: Record<string, number> = { one: 0, two: 0, three: 0 };
    const backends: Record<string, typeof one> = { one: one!, two: two!, three: three! };
    const read = (name: string) => pool.get(name, () => { opens[name]!++; return NativeRepository.open(backends[name]!.backend, PASSWORD); });
    await read('one');
    const unit = pool.bytes();
    expect(unit).toBeGreaterThan(0);
    ceiling = Math.floor(2.5 * unit);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const before = repositoryPoolMetrics().forcedEvictions;
      now += 1_000; await read('two');
      expect(pool.size).toBe(2); // under the ceiling: both in use stay, over the budget
      now += 1_000; await read('three');
      // Three in use are over the ceiling: 'one', used longest ago, is closed; 'three' (being read) and 'two' stay.
      expect(pool.size).toBe(2);
      expect(pool.bytes()).toBeLessThanOrEqual(ceiling);
      expect(repositoryPoolMetrics().forcedEvictions).toBe(before + 1);
      now += 1_000; await read('two');
      expect(opens).toEqual({ one: 1, two: 1, three: 1 });
      now += 1_000; await read('one'); // opened again, and 'three' (now used longest ago) closed for it
      expect(opens).toEqual({ one: 2, two: 1, three: 1 });
      expect(repositoryPoolMetrics().forcedEvictions).toBe(before + 2);
      // Logged once a minute at most.
      expect(warn.mock.calls.filter(([line]) => String(line).includes('past its ceiling'))).toHaveLength(1);
      // A minute on, the others are idle: the budget closes them, nothing is forced.
      now += 61_000; await read('three');
      expect(pool.size).toBe(1);
      expect(repositoryPoolMetrics().forcedEvictions).toBe(before + 2);
      // Three in use again, past the ceiling: forced, and logged again (a minute has passed).
      now += 1_000; await read('one');
      now += 1_000; await read('two');
      expect(pool.size).toBe(2);
      expect(repositoryPoolMetrics().forcedEvictions).toBe(before + 3);
      expect(warn.mock.calls.filter(([line]) => String(line).includes('past its ceiling'))).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });

  it('keeps the repository being read even when it alone is over the ceiling', async () => {
    const [one, two] = fixtures(2);
    const pool = new RepositoryPool(() => 1, { idleMs: 60_000, ceiling: () => 1 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = await pool.get('one', () => NativeRepository.open(one!.backend, PASSWORD));
      expect(pool.size).toBe(1);
      const second = await pool.get('two', () => NativeRepository.open(two!.backend, PASSWORD));
      expect(pool.size).toBe(1);
      expect(second.indexBytes()).toBeGreaterThan(1);
      expect(first).not.toBe(second);
      expect(await pool.get('two', () => { throw new Error('must not open again'); })).toBe(second);
    } finally { warn.mockRestore(); }
  });

  it('defaults to four times the budget, and KARMAX_RESTIC_NATIVE_INDEX_MAX_MB sets it', async () => {
    const [one, two] = fixtures(2);
    const saved = process.env.KARMAX_RESTIC_NATIVE_INDEX_MAX_MB;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      delete process.env.KARMAX_RESTIC_NATIVE_INDEX_MAX_MB;
      const probe = new RepositoryPool(() => Number.MAX_SAFE_INTEGER);
      await probe.get('one', () => NativeRepository.open(one!.backend, PASSWORD));
      const unit = probe.bytes();
      // Budget a third of one index: the default ceiling (4/3 of one) holds one in use, not two.
      const byDefault = new RepositoryPool(() => unit / 3, { idleMs: 60_000 });
      await byDefault.get('one', () => NativeRepository.open(one!.backend, PASSWORD));
      await byDefault.get('two', () => NativeRepository.open(two!.backend, PASSWORD));
      expect(byDefault.size).toBe(1);
      // A ceiling set in MiB well above both: both stay.
      process.env.KARMAX_RESTIC_NATIVE_INDEX_MAX_MB = '64';
      const set = new RepositoryPool(() => unit / 3, { idleMs: 60_000 });
      await set.get('one', () => NativeRepository.open(one!.backend, PASSWORD));
      await set.get('two', () => NativeRepository.open(two!.backend, PASSWORD));
      expect(set.size).toBe(2);
      const gauges = repositoryPoolMetrics();
      expect(gauges.repositories).toBeGreaterThanOrEqual(3);
      expect(gauges.indexBytes).toBeGreaterThanOrEqual(set.bytes());
    } finally {
      warn.mockRestore();
      if (saved === undefined) delete process.env.KARMAX_RESTIC_NATIVE_INDEX_MAX_MB; else process.env.KARMAX_RESTIC_NATIVE_INDEX_MAX_MB = saved;
    }
  });
});

describe('reads in flight', () => {
  /** A backend whose ranged reads take a while, recording each and its signal. */
  const slowly = (backend: RepositoryBackend, ms: number) => {
    const reads: Array<{ length: number; signal?: AbortSignal; done: boolean }> = [];
    let outstanding = 0, peak = 0;
    const wrapped: RepositoryBackend = { list: (kind) => backend.list(kind), read: (kind, name) => backend.read(kind, name),
      readRange: async (kind, name, offset, length, signal) => {
        const read = { length, signal, done: false };
        reads.push(read);
        outstanding += length; peak = Math.max(peak, outstanding);
        try {
          await new Promise((resolve) => setTimeout(resolve, ms));
          return await backend.readRange(kind, name, offset, length, signal);
        } finally { outstanding -= length; read.done = true; }
      } };
    return { backend: wrapped, reads, peak: () => peak };
  };

  it('stops reading from the store as soon as a stream is stopped', async () => {
    const fixture = makeRepository({ version: 2, compression: 'off' });
    fs.writeFileSync(path.join(fixture.source, 'video.bin'), seeded('video', 40 * 1024 * 1024));
    const snapshot = fixture.snapshot();
    const slow = slowly(fixture.backend, 50);
    const repository = await NativeRepository.open(slow.backend, PASSWORD);
    const content = (await repository.node((await repository.snapshot(snapshot)).tree, ['video.bin']))!.content!;
    const read = repository.stream(content);
    await new Promise<void>((resolve) => read.stream.once('data', () => resolve()));
    read.stop();
    await read.done;
    const started = slow.reads.length;
    expect(started).toBeLessThan(8);
    // Every read still in flight was told to stop; none started after.
    expect(slow.reads.filter((entry) => !entry.done).every((entry) => entry.signal?.aborted)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(slow.reads.length).toBe(started);
    expect(readBudget.held).toBe(0);
  });

  it('keeps concurrent streams under the read budget, each reading the right bytes', async () => {
    const fixture = makeRepository({ version: 2, compression: 'off' });
    fs.writeFileSync(path.join(fixture.source, 'a.bin'), seeded('a', 24 * 1024 * 1024));
    const snapshot = fixture.snapshot();
    const slow = slowly(fixture.backend, 20);
    const repository = await NativeRepository.open(slow.backend, PASSWORD);
    const content = (await repository.node((await repository.snapshot(snapshot)).tree, ['a.bin']))!.content!;
    const previous = process.env.KARMAX_RESTIC_NATIVE_READ_MB;
    process.env.KARMAX_RESTIC_NATIVE_READ_MB = '20';
    readBudget.peak = 0;
    try {
      const results = await Promise.all(Array.from({ length: 6 }, (_, at) => readAll(repository, content, at % 2 ? { start: 5_000_000, end: 23_000_000 } : undefined)));
      const whole = seeded('a', 24 * 1024 * 1024);
      results.forEach((result, at) => expect(sha(result)).toBe(sha(at % 2 ? whole.subarray(5_000_000, 23_000_001) : whole)));
    } finally {
      if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE_READ_MB; else process.env.KARMAX_RESTIC_NATIVE_READ_MB = previous;
    }
    expect(readBudget.peak).toBeLessThanOrEqual(20 * 1024 * 1024);
    expect(slow.peak()).toBeLessThanOrEqual(20 * 1024 * 1024);
    expect(readBudget.held).toBe(0);
  });

  it('serves new reads at once while other streams are paused, holding at most the cap', async () => {
    const MiB = 1024 * 1024;
    const fixture = makeRepository({ version: 2, compression: 'off' });
    // video.bin saved alone first, so its blobs fill its own packs (saved
    // beside six.bin, restic may interleave them).
    fs.writeFileSync(path.join(fixture.source, 'video.bin'), seeded('video', 40 * MiB));
    fixture.snapshot();
    fs.writeFileSync(path.join(fixture.source, 'small.txt'), seeded('small', 10_000));
    fs.writeFileSync(path.join(fixture.source, 'six.bin'), seeded('six', 6 * MiB));
    const snapshot = fixture.snapshot();
    const slow = slowly(fixture.backend, 20);
    const repository = await NativeRepository.open(slow.backend, PASSWORD);
    const tree = (await repository.snapshot(snapshot)).tree;
    const contentOf = async (name: string) => (await repository.node(tree, [name]))!.content!;
    const video = await contentOf('video.bin');
    const previous = process.env.KARMAX_RESTIC_NATIVE_READ_MB;
    process.env.KARMAX_RESTIC_NATIVE_READ_MB = '20';
    readBudget.peak = 0;
    const revokedBefore = readBudget.revoked;
    try {
      // Eight players read a little, then stop reading and stay connected.
      const starts = [0, 20, 5, 33, 1, 12, 27, 38].map((at) => at * MiB);
      const paused = await Promise.all(starts.map(async (start) => {
        const read = repository.stream(video, { start });
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve) => read.stream.once('data', (chunk: Buffer) => { chunks.push(chunk); read.stream.pause(); resolve(); }));
        return { read, chunks, start };
      }));
      // Once nothing is in flight (no store read, every group decrypted and
      // its lease shrunk to the plaintext, no change for 100 ms), the cap
      // becomes exactly what they hold. How much that is depends on where
      // restic cut the blobs and how it packed them (its chunker polynomial
      // is random per repository), and whatever stayed free would let the
      // reads below start without taking anything back: so the cap is made
      // full rather than counted on to be.
      let held = -1;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (!slow.reads.some((read) => !read.done) && readBudget.held === held) break;
        held = readBudget.held;
      }
      expect(held, 'the paused streams hold their groups').toBeGreaterThan(4 * MiB);
      process.env.KARMAX_RESTIC_NATIVE_READ_MB = String(held / MiB);
      // What a paused stream keeps outside the budget: its buffer and one piece.
      for (const { read } of paused) expect(read.stream.readableLength).toBeLessThanOrEqual(2 * MiB);
      const timed = async (read: () => Promise<Buffer>) => { const began = Date.now(); const data = await read(); return { data, ms: Date.now() - began }; };
      const small = await timed(async () => readAll(repository, await contentOf('small.txt')));
      const tail = await timed(async () => readAll(repository, await contentOf('six.bin'), { start: 5 * MiB, end: 6 * MiB - 1 }));
      expect(sha(small.data)).toBe(sha(seeded('small', 10_000)));
      expect(sha(tail.data)).toBe(sha(seeded('six', 6 * MiB).subarray(5 * MiB)));
      expect(small.ms).toBeLessThan(1_000);
      expect(tail.ms).toBeLessThan(1_000);
      expect(readBudget.revoked).toBeGreaterThan(revokedBefore);
      // Resumed, each paused stream reads on with the right bytes (what was
      // taken back is fetched again).
      const whole = seeded('video', 40 * MiB);
      const fetchedBefore = repository.stats.bytes;
      let sentAfter = 0;
      for (const { read, chunks, start } of paused) {
        read.stream.on('data', (chunk: Buffer) => { chunks.push(chunk); sentAfter += chunk.length; });
        read.stream.resume();
        await read.done;
        expect(sha(Buffer.concat(chunks))).toBe(sha(whole.subarray(start)));
      }
      // Store bytes fetched per byte sent once they resume: a stream taken back
      // refetches from the blob holding the next byte, not the whole group.
      const ratio = (repository.stats.bytes - fetchedBefore) / sentAfter;
      expect(ratio).toBeLessThan(1.5);
    } finally {
      if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE_READ_MB; else process.env.KARMAX_RESTIC_NATIVE_READ_MB = previous;
    }
    // Bytes held, and bytes being read from the store, never exceed the cap.
    expect(readBudget.peak).toBeLessThanOrEqual(20 * 1024 * 1024);
    expect(slow.peak()).toBeLessThanOrEqual(20 * 1024 * 1024);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readBudget.held).toBe(0);
  }, 120_000);

  it('keeps no more memory than the cap plus each paused stream\'s buffer and one piece', async () => {
    const MiB = 1024 * 1024, N = 16, CAP = 20 * MiB;
    const fixture = makeRepository({ version: 2, compression: 'off' });
    fs.writeFileSync(path.join(fixture.source, 'video.bin'), seeded('video', 40 * MiB));
    fixture.snapshot();
    fs.writeFileSync(path.join(fixture.source, 'small.txt'), seeded('small', 10_000));
    const snapshot = fixture.snapshot();
    const repository = await NativeRepository.open(slowly(fixture.backend, 20).backend, PASSWORD);
    const tree = (await repository.snapshot(snapshot)).tree;
    const video = (await repository.node(tree, ['video.bin']))!.content!;
    const small = (await repository.node(tree, ['small.txt']))!.content!;
    const starts = Array.from({ length: N }, (_, at) => Math.floor((at * 39 * MiB) / N));
    const expected = ((whole: Buffer) => starts.map((start) => sha(whole.subarray(start))))(seeded('video', 40 * MiB));
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const arrayBuffers = () => { gc(); gc(); return process.memoryUsage().arrayBuffers; };
    const previous = process.env.KARMAX_RESTIC_NATIVE_READ_MB;
    process.env.KARMAX_RESTIC_NATIVE_READ_MB = String(CAP / MiB);
    const revokedBefore = readBudget.revoked;
    try {
      const baseline = arrayBuffers();
      // N players read a little at different places, then stop reading and stay connected.
      const paused: Array<{ read: ReturnType<NativeRepository['stream']>; hash: crypto.Hash }> = [];
      for (const start of starts) {
        const read = repository.stream(video, { start });
        const hash = crypto.createHash('sha256');
        await new Promise<void>((resolve) => read.stream.once('data', (chunk: Buffer) => { hash.update(chunk); read.stream.pause(); resolve(); }));
        paused.push({ read, hash });
      }
      expect(sha(await readAll(repository, small))).toBe(sha(seeded('small', 10_000)));
      expect(readBudget.revoked).toBeGreaterThan(revokedBefore);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const real = arrayBuffers() - baseline;
      const buffered = paused.reduce((sum, { read }) => sum + read.stream.readableLength, 0);
      const pieces = paused.reduce((sum, { read }) => sum + read.piece(), 0);
      const highWaterMark = paused[0]!.read.stream.readableHighWaterMark;
      // What is held: the budget's bytes, and per paused stream its buffer and
      // the piece its reader last yielded (V8 keeps it in the generator's
      // frame, also once passed on, while the reader waits for room).
      expect(real).toBeLessThanOrEqual(CAP + N * (highWaterMark + MiB) + 2 * MiB);
      expect(real).toBeLessThanOrEqual(readBudget.held + buffered + pieces + 2 * MiB);
      // Resumed, each reads on with exact bytes (what was taken back is fetched again).
      for (const [at, { read, hash }] of paused.entries()) {
        read.stream.on('data', (chunk: Buffer) => hash.update(chunk));
        read.stream.resume();
        await read.done;
        expect(hash.digest('hex')).toBe(expected[at]);
      }
    } finally {
      if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE_READ_MB; else process.env.KARMAX_RESTIC_NATIVE_READ_MB = previous;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readBudget.held).toBe(0);
  }, 120_000);

  it('finds a blob saved after a refresh it joined had listed the index', async () => {
    const fixture = makeRepository({ version: 2 });
    fs.writeFileSync(path.join(fixture.source, 'a.txt'), 'first');
    fixture.snapshot();
    let gate: Promise<void> | undefined, stale: string[] | undefined;
    const gated: RepositoryBackend = { ...fixture.backend, read: (kind, name) => fixture.backend.read(kind, name),
      readRange: (kind, name, offset, length, signal) => fixture.backend.readRange(kind, name, offset, length, signal),
      list: async (kind) => {
        if (kind !== 'index' || !gate) return fixture.backend.list(kind);
        const names = stale!; const wait = gate; gate = undefined;
        await wait;
        return names;
      } };
    const repository = await NativeRepository.open(gated, PASSWORD);
    // A refresh lists the index as it was…
    stale = await fixture.backend.list('index');
    let release!: () => void;
    gate = new Promise((resolve) => { release = resolve; });
    const refreshing = repository.refreshIndex();
    // …then restic saves a new snapshot, and a read of it joins that refresh.
    fs.writeFileSync(path.join(fixture.source, 'b.txt'), 'second');
    const second = fixture.snapshot();
    const root = (await repository.snapshot(second)).tree;
    const listing = repository.tree(root);
    release();
    await refreshing;
    expect((await listing).map((node) => node.name).sort()).toEqual(['a.txt', 'b.txt']);
  });
});

describe('a repository restic keeps changing', () => {
  it('reads only new index files after a backup, and recovers after a prune repacked what it had read', async () => {
    const fixture = makeRepository({ version: 2 });
    fs.writeFileSync(path.join(fixture.source, 'keep.bin'), seeded('keep', 3 * 1024 * 1024));
    fs.writeFileSync(path.join(fixture.source, 'drop.bin'), seeded('drop', 6 * 1024 * 1024));
    const first = fixture.snapshot();
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const indexFiles = () => fs.readdirSync(path.join(fixture.repo, 'index')).length;
    const loaded = repository.stats.indexFiles;
    expect(loaded).toBe(indexFiles());

    fs.writeFileSync(path.join(fixture.source, 'new.txt'), 'new');
    const second = fixture.snapshot();
    const root = (await repository.snapshot(second)).tree;
    // The new snapshot's tree is not in the index read at open: read once more, only the new files.
    const node = (await repository.node(root, ['new.txt']))!;
    expect(sha(await readAll(repository, node.content!))).toBe(sha(Buffer.from('new')));
    expect(repository.stats.indexFiles - loaded).toBe(indexFiles() - loaded);

    // A prune that repacks: drop.bin's blobs go, keep.bin's packs are rewritten.
    const keep = (await repository.node((await repository.snapshot(first)).tree, ['keep.bin']))!.content!;
    fs.rmSync(path.join(fixture.source, 'drop.bin'));
    const third = fixture.snapshot();
    fixture.restic(['forget', '-q', first, second]);
    fixture.restic(['prune', '-q', '--max-unused', '0', '--repack-small']);
    // Read through the stale index: the pack is gone, the index is read again, the bytes are the same.
    expect(sha(await readAll(repository, keep))).toBe(sha(seeded('keep', 3 * 1024 * 1024)));
    const kept = (await repository.node((await repository.snapshot(third)).tree, ['keep.bin']))!.content!;
    expect(sha(await readAll(repository, kept))).toBe(sha(fixture.dump(third, 'keep.bin')));

    // A rewrite (what splitting an on-demand version does): a new snapshot, same blobs.
    const ids = () => (JSON.parse(fixture.restic(['snapshots', '--json'])) as Array<{ id: string }>).map((entry) => entry.id);
    const existing = new Set(ids());
    fixture.restic(['rewrite', '-q', '--exclude', 'new.txt', third]);
    const rewritten = ids().find((id) => !existing.has(id))!;
    expect(rewritten).toMatch(/^[0-9a-f]{64}$/);
    const rewrittenRoot = (await repository.snapshot(rewritten)).tree;
    expect((await repository.tree(rewrittenRoot)).map((entry) => entry.name)).toEqual(['keep.bin']);
    expect(sha(await readAll(repository, (await repository.node(rewrittenRoot, ['keep.bin']))!.content!))).toBe(sha(seeded('keep', 3 * 1024 * 1024)));
  }, 120_000);

  it('detects a damaged blob and says only that the repository is damaged', async () => {
    const fixture = makeRepository({ version: 2 });
    // Over restic's largest chunk (8 MiB), so always at least two blobs
    // whatever the repository's random chunker polynomial.
    fs.writeFileSync(path.join(fixture.source, 'file.bin'), seeded('file', 12 * 1024 * 1024));
    const snapshot = fixture.snapshot();
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const content = (await repository.node((await repository.snapshot(snapshot)).tree, ['file.bin']))!.content!;
    expect(content.length).toBeGreaterThan(1);
    const entry = await repository.entry(content.at(-1)!, 'data');
    const pack = path.join(fixture.repo, 'data', entry.pack.slice(0, 2), entry.pack);
    fs.chmodSync(pack, 0o600);
    const bytes = fs.readFileSync(pack);
    bytes[entry.offset + 40] = bytes[entry.offset + 40]! ^ 0x01;
    fs.writeFileSync(pack, bytes);
    const failure = await readAll(repository, content).catch((error) => error);
    expect(failure).toBeInstanceOf(RepositoryIntegrityError);
    expect(failure.message).toBe('the repository is damaged: a blob does not authenticate');
    // Bytes before the damaged blob still read.
    expect((await readAll(repository, content, { start: 0, end: 0 })).length).toBe(1);
  });

  it('lists a folder of 100,000 entries as restic does', async () => {
    const fixture = makeRepository({ version: 2 });
    const folder = path.join(fixture.source, 'many');
    fs.mkdirSync(folder);
    for (let i = 0; i < 100_000; i++) fs.writeFileSync(path.join(folder, `file-${String(i).padStart(6, '0')}.txt`), String(i % 1000));
    const snapshot = fixture.snapshot();
    treeCache.clear();
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const root = (await repository.snapshot(snapshot)).tree;
    const tree = (await repository.subtree(root, ['many']))!;
    const nodes = await repository.tree(tree);
    expect(nodes).toHaveLength(100_000);
    const restic = JSON.parse(fixture.restic(['cat', '--no-lock', 'blob', tree])).nodes as TreeNode[];
    expect(sha(Buffer.from(JSON.stringify(nodes)))).toBe(sha(Buffer.from(JSON.stringify(restic))));
  }, 300_000);
});

describe('tree diff', () => {
  it('lists what changed between two versions, reading only the subtrees whose ids differ', async () => {
    const fixture = makeRepository({ version: 2 });
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(fixture.source, file)), { recursive: true });
      fs.writeFileSync(path.join(fixture.source, file), text);
    };
    for (let i = 0; i < 20; i++) write(`untouched/${i}/file.txt`, `same ${i}`);
    write('a/b/changed.txt', 'before');
    write('a/b/same.txt', 'same');
    write('a/touched.txt', 'only its time changes');
    write('gone/one.txt', '1');
    write('gone/sub/two.txt', '2');
    write('kind', 'a file that becomes a folder');
    fs.symlinkSync('a/b/same.txt', path.join(fixture.source, 'link'));
    const before = fixture.snapshot();

    write('a/b/changed.txt', 'after');
    fs.utimesSync(path.join(fixture.source, 'a/touched.txt'), new Date(2020, 1, 1), new Date(2020, 1, 1));
    fs.rmSync(path.join(fixture.source, 'gone'), { recursive: true });
    fs.rmSync(path.join(fixture.source, 'kind'));
    write('kind/inside.txt', 'now a folder');
    write('new/deep/file.txt', 'added');
    fs.rmSync(path.join(fixture.source, 'link'));
    fs.symlinkSync('a/b/changed.txt', path.join(fixture.source, 'link'));
    const after = fixture.snapshot();

    treeCache.clear();
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const [from, to] = [(await repository.snapshot(before)).tree, (await repository.snapshot(after)).tree];
    const trees = repository.stats.trees;
    const changes = await diffTrees(repository, from, to);
    expect(changes.map(({ path: file, op, before: was, after: now }) => `${op} ${file} ${was?.type ?? ''}>${now?.type ?? ''}`)).toEqual([
      'change a/b/changed.txt file>file',
      'delete gone >dir',
      'delete gone/one.txt file>',
      'delete gone/sub dir>',
      'delete gone/sub/two.txt file>',
      'delete kind file>',
      'add kind >dir',
      'add kind/inside.txt >file',
      'change link symlink>symlink',
      'add new >dir',
      'add new/deep >dir',
      'add new/deep/file.txt >file',
    ].map((line) => line.replace('delete gone >dir', 'delete gone dir>')));
    expect(changes.find((change) => change.path === 'a/b/changed.txt')!.after!.identity).toBe(contentIdentity(
      (await repository.node(to, ['a', 'b', 'changed.txt']))!.content!));
    // Roots, a, a/b, gone, gone/sub, kind, new, new/deep on the sides that have them: never untouched/*.
    expect(repository.stats.trees - trees).toBeLessThanOrEqual(11);
    expect(await diffTrees(repository, to, to)).toEqual([]);
    // From nothing: everything is added; several roots form one (an on-demand version's parts).
    expect((await diffTrees(repository, undefined, to)).filter((change) => change.after?.type === 'file')).toHaveLength(25);
    expect(await diffTrees(repository, [from], [from])).toEqual([]);
  }, 60_000);

  it('reads many folders in a few store reads, not one each (restic keeps a backup’s trees together)', async () => {
    // A world's first save of 20k files in ~425 folders spent 4.5–6.8 s on one
    // ranged GET per folder (the round trip, benchmarks/results/files-roundtrip-2026-12-17.md).
    const fixture = makeRepository({ version: 2 });
    for (let s = 0; s < 20; s++) for (let b = 0; b < 20; b++) {
      fs.mkdirSync(path.join(fixture.source, `corpus/s${s}/b${b}`), { recursive: true });
      fs.writeFileSync(path.join(fixture.source, `corpus/s${s}/b${b}/doc.json`), `{"s":${s},"b":${b}}`);
    }
    const snapshot = fixture.snapshot();
    treeCache.clear();
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const root = (await repository.snapshot(snapshot)).tree;
    const requests = repository.stats.requests;
    const changes = await diffTrees(repository, undefined, root);
    expect(changes.filter((change) => change.after?.type === 'file')).toHaveLength(400);
    expect(changes.filter((change) => change.after?.type === 'dir')).toHaveLength(421);
    // 422 trees in four levels: one read per level, not one per tree.
    expect(repository.stats.requests - requests).toBeLessThanOrEqual(8);
    // What is cached already is not read again; one changed file reads only its way down.
    expect(await diffTrees(repository, root, root)).toEqual([]);
    fs.writeFileSync(path.join(fixture.source, 'corpus/s7/b7/doc.json'), 'changed');
    const next = (await repository.snapshot(fixture.snapshot())).tree;
    treeCache.clear();
    const fresh = await NativeRepository.open(fixture.backend, PASSWORD);
    expect((await diffTrees(fresh, root, next)).map((change) => `${change.op} ${change.path}`)).toEqual(['change corpus/s7/b7/doc.json']);
    expect(fresh.stats.trees).toBeLessThanOrEqual(8);
  }, 60_000);
});

/** The longest the event loop stood still while `work` ran (a 1 ms timer's longest gap). */
async function longestStall<T>(work: () => Promise<T>): Promise<{ result: T; stall: number }> {
  let last = performance.now(), stall = 0;
  const timer = setInterval(() => { const now = performance.now(); stall = Math.max(stall, now - last); last = now; }, 1);
  try {
    const result = await work();
    stall = Math.max(stall, performance.now() - last);
    return { result, stall };
  } finally { clearInterval(timer); }
}

describe('the event loop while trees are read (#1897)', () => {
  // Production's worker stood still 1.5–1.7 s in parsedTree and tree-diff's
  // factsOf: a group of trees resolved together and was decrypted, hashed and
  // parsed in one go, and a level of folders already loaded was compared
  // without the loop ever turning.
  it('reads 1,500 trees of one store read letting the loop turn between them', async () => {
    const fixture = makeRepository({ version: 2 });
    for (let d = 0; d < 1500; d++) {
      fs.mkdirSync(path.join(fixture.source, `d${d}`));
      for (let f = 0; f < 60; f++) fs.writeFileSync(path.join(fixture.source, `d${d}/f${f}.txt`), `${d}-${f}`);
    }
    const snapshot = fixture.snapshot();
    treeCache.clear();
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const root = (await repository.snapshot(snapshot)).tree;
    const folders = (await repository.tree(root)).map((node) => node.subtree!);
    expect(folders).toHaveLength(1500);
    const { stall } = await longestStall(() => repository.trees(folders));
    expect(repository.stats.trees).toBe(1501);
    expect(stall).toBeLessThan(150);
  }, 120_000);

  it('compares a level of loaded folders letting the loop turn', async () => {
    // 1,000 folders on each side under other tree ids holding the same 200 files: every file's facts are read, nothing differs.
    const files: TreeNode[] = Array.from({ length: 200 }, (_, f) => ({ name: `f${f}.txt`, type: 'file', size: 1,
      content: [crypto.createHash('sha256').update(String(f)).digest('hex')] }));
    const folders = (side: string): TreeNode[] => Array.from({ length: 1000 }, (_, d) => ({ name: `d${d}`, type: 'dir', subtree: `${side}${d}` }));
    const trees = new Map<string, TreeNode[]>([['before', folders('b')], ['after', folders('a')]]);
    for (let d = 0; d < 1000; d++) { trees.set(`b${d}`, files.map((node) => ({ ...node }))); trees.set(`a${d}`, files.map((node) => ({ ...node }))); }
    const repository = { tree: async (id: string) => trees.get(id)! };
    const { result, stall } = await longestStall(() => diffTrees(repository, 'before', 'after'));
    expect(result).toEqual([]);
    expect(stall).toBeLessThan(150);
  }, 60_000);
});

describe('the blob index', () => {
  it('holds a blob in under 100 bytes and finds every one', () => {
    const index = new BlobIndex();
    const blobs = Array.from({ length: 200_000 }, (_, i) => ({ id: sha(Buffer.from(`blob ${i}`)), type: (i % 5 ? 'data' : 'tree') as 'data' | 'tree',
      offset: (i % 16) * 1_000_000, length: 1_000_000, ...(i % 2 ? { uncompressedLength: 2_000_000 } : {}) }));
    for (let at = 0; at < blobs.length; at += 16) index.addPack(sha(Buffer.from(`pack ${at}`)), blobs.slice(at, at + 16));
    expect(index.size).toBe(200_000);
    expect(index.bytes() / index.size).toBeLessThan(100);
    for (const blob of [blobs[0]!, blobs[77_777]!, blobs.at(-1)!]) expect(index.lookup(blob.id, blob.type)).toMatchObject({ type: blob.type, offset: blob.offset, length: blob.length });
    expect(index.lookup(sha(Buffer.from('never stored')), 'data')).toBeUndefined();
  });

  it('keeps a data blob and a tree blob of the same id apart, as restic does', () => {
    const index = new BlobIndex();
    const id = sha(Buffer.from('{"nodes":[]}\n'));
    index.addPack(sha(Buffer.from('tree pack')), [{ id, type: 'tree', offset: 0, length: 40 }]);
    expect(index.lookup(id, 'tree')).toMatchObject({ type: 'tree', length: 40 });
    expect(index.has(id, 'data')).toBe(false);
    index.addPack(sha(Buffer.from('data pack')), [{ id, type: 'data', offset: 100, length: 50 }]);
    expect(index.size).toBe(2);
    expect(index.lookup(id, 'data')).toMatchObject({ pack: sha(Buffer.from('data pack')), type: 'data', offset: 100, length: 50 });
    expect(index.lookup(id, 'tree')).toMatchObject({ pack: sha(Buffer.from('tree pack')), offset: 0 });
  });
});

describe('a large index', () => {
  // tavya-error 51418bff3c9e7555: opening a 159 GB resource (92 index files,
  // ~4M blobs) held the gateway's event loop for 11.5 s, adding every index
  // file in one synchronous run once all were read. restic writes index files
  // of at most 50k blobs (150k compressed), so one file is the most a reader
  // should ever handle without a turn of the loop between.
  it('opens a repository of a million blobs without holding the event loop, and keeps the first copy of a blob listed twice', async () => {
    const made = await newRepositoryFiles(PASSWORD);
    const master = masterKeyOf((await openKeyFile(JSON.parse(made.key.body.toString('utf8')), PASSWORD))!);
    const FILES = 20, PER_FILE = 50_000;
    const randomIds = crypto.randomBytes(FILES * PER_FILE * 32);
    const twice = randomIds.toString('hex', 0, 32);
    const index = new Map<string, Buffer>();
    for (let file = 0; file < FILES; file++) {
      const packs: IndexFile['packs'] = [];
      for (let first = 0; first < PER_FILE; first += 50) {
        packs.push({ id: sha(Buffer.from(`pack ${file} ${first}`)), blobs: Array.from({ length: 50 }, (_, k) => {
          const blob = file * PER_FILE + first + k;
          return { id: randomIds.toString('hex', blob * 32, blob * 32 + 32), type: blob % 7 ? 'data' as const : 'tree' as const,
            offset: k * 1000, length: 1000, uncompressed_length: 2000 };
        }) });
      }
      // The blob listed again, in a pack of its own, by every file after the first.
      if (file) packs.push({ id: sha(Buffer.from(`copy ${file}`)), blobs: [{ id: twice, type: 'tree', offset: file, length: 77 }] });
      const sealed = encrypt(master, Buffer.concat([Buffer.from([2]), zlib.zstdCompressSync(Buffer.from(JSON.stringify({ packs })))]));
      index.set(sha(sealed), sealed);
    }
    const files: Record<string, Map<string, Buffer>> = { keys: new Map([[made.key.name, made.key.body]]), index };
    const later = <T>(value: T) => new Promise<T>((resolve) => setImmediate(() => resolve(value)));
    const backend: RepositoryBackend = {
      list: (kind) => later([...files[kind]?.keys() ?? []]),
      read: (kind, name) => later(kind === 'config' ? made.config : files[kind]!.get(name)!),
      readRange: () => Promise.reject(new Error('no packs here')),
    };
    let longest = 0;
    let last = performance.now();
    const ticker = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
    let repository: NativeRepository;
    try {
      repository = await NativeRepository.open(backend, PASSWORD);
      longest = Math.max(longest, performance.now() - last);
    } finally { clearInterval(ticker); }
    expect(repository.blobCount).toBe(FILES * PER_FILE);
    // Before: 1.4 s at once on an 8-core machine (7.7 s at 4M blobs); one file's decoding is ~50 ms.
    expect(longest).toBeLessThan(400);
    const first = [...index.keys()].sort().find((name) => openUnpacked<IndexFile>(master, index.get(name)!, 'an index file')
      .packs.some((pack) => pack.blobs.some((blob) => blob.id === twice && blob.type === 'tree')))!;
    const listed = openUnpacked<IndexFile>(master, index.get(first)!, 'an index file').packs
      .flatMap((pack) => pack.blobs.map((blob) => ({ pack: pack.id, ...blob }))).find((blob) => blob.id === twice)!;
    expect(repository.has(twice, 'data')).toBe(false);
    expect(await repository.entry(twice, 'tree')).toEqual({ pack: listed.pack, type: 'tree', offset: listed.offset, length: listed.length,
      ...(listed.uncompressed_length ? { uncompressedLength: listed.uncompressed_length } : {}) });
    const last50k = FILES * PER_FILE - 1;
    expect(await repository.entry(randomIds.toString('hex', last50k * 32, last50k * 32 + 32), last50k % 7 ? 'data' : 'tree'))
      .toMatchObject({ offset: 49 * 1000, length: 1000, uncompressedLength: 2000 });
  }, 120_000);

  it('adds nothing of an index file that is damaged anywhere', () => {
    const index = new BlobIndex();
    const good = { id: sha(Buffer.from('good blob')), type: 'data' as const, offset: 0, length: 10 };
    const file: IndexFile = { packs: [{ id: sha(Buffer.from('pack')), blobs: [good] },
      { id: sha(Buffer.from('pack 2')), blobs: [{ ...good, id: 'Z'.repeat(64) }] }] };
    expect(() => index.addIndexFile('damaged', file)).toThrow(RepositoryIntegrityError);
    expect(index.size).toBe(0);
    expect(index.loaded.has('damaged')).toBe(false);
    expect(() => index.addPack('not a pack', [good])).toThrow(RepositoryIntegrityError);
    expect(() => index.addPack(sha(Buffer.from('pack')), [{ ...good, type: 'other' as 'data' }])).toThrow(RepositoryIntegrityError);
    expect(index.size).toBe(0);
  });
});

describe('the pieces a writer shares', () => {
  it('encrypts what decrypts, refuses a changed byte, and reads a pack header restic wrote', async () => {
    const key = masterKeyOf(JSON.stringify({ mac: { k: crypto.randomBytes(16).toString('base64'), r: crypto.randomBytes(16).toString('base64') },
      encrypt: crypto.randomBytes(32).toString('base64') }));
    const plain = crypto.randomBytes(100_000);
    const sealed = encrypt(key, plain);
    expect(sha(decrypt(key, sealed)!)).toBe(sha(plain));
    sealed[50] = sealed[50]! ^ 1;
    expect(decrypt(key, sealed)).toBeUndefined();

    const fixture = makeRepository({ version: 2 });
    fs.writeFileSync(path.join(fixture.source, 'a.txt'), 'x'.repeat(10_000));
    fixture.snapshot();
    const [slow] = fs.readdirSync(path.join(fixture.repo, 'keys'));
    const master = masterKeyOf((await openKeyFile(JSON.parse(fs.readFileSync(path.join(fixture.repo, 'keys', slow!), 'utf8')), PASSWORD))!);
    const repository = await NativeRepository.open(fixture.backend, PASSWORD);
    const index = new BlobIndex();
    for (const pack of await fixture.backend.list('data')) index.addPack(pack, readPack(master, await fixture.backend.read('data', pack)));
    expect(index.size).toBe(repository.blobCount);
  });
});
