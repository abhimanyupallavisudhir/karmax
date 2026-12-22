import { afterAll, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { hostResticBinary } from '../src/world/restic.js';
import { unpackedFile } from '../src/world/restic-native/writer.js';
import { BlobWorkers } from '../src/world/restic-native/blob-workers.js';
import { Chunker, DirectoryBackend, EditRefused, NativeRepository, PACK_BYTES, RepositoryLocked, RepositoryLockLost, contentIdentity, lockRepository, parseTree,
  treeJson, writeVersion, WriteBudget, writeBudget, type FileEdit } from '../src/world/restic-native/index.js';
import { ABORT_MS, REFRESH_MS } from '../src/world/restic-native/lock.js';
import { newRepositoryFiles } from '../src/world/restic-native/init.js';

// The native restic writer (wiki planned/files-drive D1, B1) against real
// repositories of the restic worlds pin (0.19.1): what it writes, restic
// checks (`check --read-data`) and restores byte for byte; what restic wrote,
// it deduplicates against, and the reverse; it changes only the trees on the
// way to a change; and it keeps restic's lock protocol beside a running
// `backup` and `prune` (the CEO's conditions 1 and 2).

const PASSWORD = 'a repository password';
const run = promisify(execFile);
const sha = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');
const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function seeded(seed: string, size: number): Buffer {
  const cipher = crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(16));
  return cipher.update(Buffer.alloc(size));
}

interface Fixture {
  dir: string; repo: string; source: string; env: Record<string, string>;
  restic(args: string[], options?: { cwd?: string }): string;
  backup(cwd?: string): { id: string; summary: Record<string, number> };
  open(): Promise<NativeRepository>;
  restore(snapshot: string): string;
  check(): void;
}

/** `made`: the files of a repository tavya made (restic-native/init.ts) instead of `restic init`. */
function fixture(version: 1 | 2 = 2, made?: { key: { name: string; body: Buffer }; config: Buffer }): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-writer-'));
  roots.push(dir);
  const repo = path.join(dir, 'repo'), source = path.join(dir, 'source');
  fs.mkdirSync(source);
  const env = { PATH: process.env.PATH ?? '', HOME: dir, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: PASSWORD, RESTIC_CACHE_DIR: path.join(dir, 'cache') };
  const restic = (args: string[], options: { cwd?: string } = {}) => execFileSync(hostResticBinary(), args,
    { env, cwd: options.cwd ?? source, encoding: 'utf8', stdio: 'pipe', maxBuffer: 256 * 1024 * 1024 });
  if (!made) restic(['init', '-q', '--repository-version', String(version)]);
  else {
    // The layout restic's local backend expects (its init makes these folders; tavya's repository server has none).
    for (const folder of ['keys', 'locks', 'snapshots', 'index']) fs.mkdirSync(path.join(repo, folder), { recursive: true });
    for (let i = 0; i < 256; i++) fs.mkdirSync(path.join(repo, 'data', i.toString(16).padStart(2, '0')), { recursive: true });
    fs.writeFileSync(path.join(repo, 'keys', made.key.name), made.key.body);
    fs.writeFileSync(path.join(repo, 'config'), made.config);
  }
  let restores = 0;
  return {
    dir, repo, source, env, restic,
    backup: (cwd = source) => {
      const out = restic(['backup', '--json', '--host', 'tavya', '--ignore-inode', '.'], { cwd });
      const summary = out.split('\n').filter((line) => line.includes('"message_type":"summary"')).map((line) => JSON.parse(line)).at(-1);
      return { id: summary.snapshot_id as string, summary };
    },
    open: () => NativeRepository.open(new DirectoryBackend(repo), PASSWORD),
    restore: (snapshot) => {
      const target = path.join(dir, `restored-${restores++}`);
      restic(['restore', snapshot, '--target', target]);
      return target;
    },
    check: () => { restic(['check', '--read-data']); },
  };
}

function write(root: string, file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), data);
}

/** Every file (hash), folder and link under a directory: what must match byte for byte. */
function listing(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(root, child);
      if (entry.isDirectory()) { out[`${child}/`] = 'dir'; visit(child); }
      else if (entry.isSymbolicLink()) out[child] = `link:${fs.readlinkSync(full)}`;
      else if (entry.isFile()) out[child] = `${sha(fs.readFileSync(full))}:${(fs.statSync(full).mode & 0o777).toString(8)}`;
    }
  };
  visit('');
  return out;
}

/** The tree ids of a snapshot's folders, by path (restic's own view). */
function treeIds(f: Fixture, snapshot: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const line of f.restic(['ls', '--json', '--no-lock', snapshot]).split('\n')) {
    if (!line.startsWith('{')) continue;
    const node = JSON.parse(line);
    if (node.struct_type === 'node' && node.type === 'dir') ids.set(node.path, node.subtree ?? '');
  }
  // ls does not print subtrees: read each folder's node from its parent's tree.
  const out = new Map<string, string>();
  const visit = (dir: string, tree: string) => {
    out.set(dir, tree);
    for (const node of JSON.parse(f.restic(['cat', '--no-lock', 'blob', tree])).nodes ?? [])
      if (node.type === 'dir') visit(dir ? `${dir}/${node.name}` : node.name, node.subtree);
  };
  visit('', JSON.parse(f.restic(['cat', '--no-lock', 'snapshot', snapshot])).tree);
  return out;
}

const fromBytes = (data: Buffer | string) => () => [Buffer.from(data)];
const packSizes = (f: Fixture) => fs.readdirSync(path.join(f.repo, 'data')).flatMap((prefix) =>
  fs.readdirSync(path.join(f.repo, 'data', prefix)).map((name) => fs.statSync(path.join(f.repo, 'data', prefix, name)).size));

describe('the chunker', () => {
  it('cuts where restic cuts, with each repository’s own polynomial', async () => {
    for (let n = 0; n < 3; n++) {
      const f = fixture();
      // Random bytes over many chunks, sizes at the edges of the chunker's bounds, text that cuts at the 8 MiB maximum.
      write(f.source, 'random.bin', seeded(`random-${n}`, 21 * 1024 * 1024 + 17));
      write(f.source, 'min.bin', seeded(`min-${n}`, 512 * 1024));
      write(f.source, 'min-1.bin', seeded(`min1-${n}`, 512 * 1024 - 1));
      write(f.source, 'zeros.bin', Buffer.alloc(17 * 1024 * 1024));
      write(f.source, 'small.txt', 'small\n');
      write(f.source, 'empty', '');
      const { id } = f.backup();
      const config = JSON.parse(f.restic(['cat', 'config']));
      const nodes = JSON.parse(f.restic(['cat', '--no-lock', 'tree', id])).nodes;
      for (const node of nodes) {
        const data = fs.readFileSync(path.join(f.source, node.name));
        const chunker = new Chunker(config.chunker_polynomial);
        const ids: string[] = [];
        // Pieces of odd sizes: where a piece ends never moves a cut.
        for (let at = 0; at < data.length; at += 333_331) for (const chunk of chunker.push(data.subarray(at, at + 333_331))) ids.push(sha(chunk));
        for (const chunk of chunker.end()) ids.push(sha(chunk));
        expect({ name: node.name, ids }).toEqual({ name: node.name, ids: node.content ?? [] });
      }
    }
  }, 120_000);
});

describe('a repository tavya makes without restic (task #1579)', () => {
  it('is one restic opens, checks and restores, with a polynomial restic cuts by, and natively written versions in it are too', async () => {
    const made = await newRepositoryFiles(PASSWORD);
    const f = fixture(2, made);
    const config = JSON.parse(f.restic(['cat', 'config']));
    expect(config).toEqual(made.configJson);
    expect(config.version).toBe(2);
    expect(BigInt(`0x${config.chunker_polynomial}`).toString(2)).toHaveLength(54);
    // restic chunks with the new polynomial where tavya's chunker does.
    const data = seeded('made', 9 * 1024 * 1024 + 5);
    write(f.source, 'big.bin', data);
    write(f.source, 'docs/a.txt', 'a\n');
    const base = f.backup();
    const nodes = JSON.parse(f.restic(['cat', '--no-lock', 'tree', base.id])).nodes as Array<{ name: string; content?: string[] }>;
    const chunker = new Chunker(config.chunker_polynomial);
    const ids = [...chunker.push(data), ...chunker.end()].map((chunk) => sha(chunk));
    expect(nodes.find((node) => node.name === 'big.bin')!.content).toEqual(ids);
    expect(ids.length).toBeGreaterThan(1);
    // A version written natively into it: restic checks it and restores it byte for byte.
    const written = await writeVersion(await f.open(), { snapshot: base.id }, [[
      { op: 'write', path: 'docs/b.txt', source: fromBytes('b\n') }]], { quota: false });
    f.check();
    const restored = f.restore(written.snapshot!);
    expect(fs.readFileSync(path.join(restored, 'docs/b.txt'), 'utf8')).toBe('b\n');
    expect(sha(fs.readFileSync(path.join(restored, 'big.bin')))).toBe(sha(data));
    // Its one key is a fast key; restic opens with it.
    expect(JSON.parse(made.key.body.toString('utf8')).N).toBe(1024);
    expect(f.restic(['key', 'list', '--json'])).toContain(made.key.name.slice(0, 8));
  }, 120_000);
});

describe('a version written natively into a repository restic wrote', () => {
  it('is checked and restored by restic byte for byte, changes only the trees on its way, and names its base as parent', async () => {
    const f = fixture();
    write(f.source, 'docs/deep/a/b/notes.txt', 'notes\n'.repeat(1000));
    write(f.source, 'docs/deep/a/other.txt', 'other\n');
    write(f.source, 'docs/untouched/x.txt', 'x\n');
    write(f.source, 'photos/2026/img-1.jpg', seeded('img-1', 700_000));
    write(f.source, 'photos/2026/img-2.jpg', seeded('img-2', 300_000));
    write(f.source, 'big.bin', seeded('big', 3 * 1024 * 1024));
    write(f.source, 'weird name #1 ü.txt', 'odd\n');
    fs.mkdirSync(path.join(f.source, 'emptydir'));
    fs.symlinkSync('docs/deep/a/other.txt', path.join(f.source, 'link'));
    fs.chmodSync(path.join(f.source, 'docs/deep/a/other.txt'), 0o600);
    const base = f.backup();
    const before = treeIds(f, base.id);
    const repository = await f.open();
    const written = await writeVersion(repository, { snapshot: base.id, files: base.summary.total_files_processed, bytes: base.summary.total_bytes_processed }, [[
      { op: 'write', path: 'docs/deep/a/b/notes.txt', source: fromBytes('notes, rewritten\n') },
      { op: 'write', path: 'docs/deep/a/other.txt', source: fromBytes('other, rewritten\n') },
      { op: 'write', path: 'new/folder/made/on/the/way.txt', source: fromBytes('made\n') },
      { op: 'mkdir', path: 'emptydir/inner' },
      { op: 'delete', path: 'big.bin' },
      { op: 'move', from: 'photos/2026/img-2.jpg', to: 'photos/img-2-moved.jpg' },
      { op: 'copy', from: 'photos/2026', to: 'photos/2026 copy' },
      { op: 'write', path: 'Zürich/ünïcödé ✓.txt', source: fromBytes('unicode\n') },
    ]], { quota: false });
    expect(written.results).toEqual([{ ok: true, changes: expect.any(Array) }]);
    f.check();
    // What restic restores is what the same changes make of the files.
    const expected = path.join(f.dir, 'expected');
    fs.cpSync(f.source, expected, { recursive: true, verbatimSymlinks: true });
    write(expected, 'docs/deep/a/b/notes.txt', 'notes, rewritten\n');
    write(expected, 'docs/deep/a/other.txt', 'other, rewritten\n');
    write(expected, 'new/folder/made/on/the/way.txt', 'made\n');
    fs.mkdirSync(path.join(expected, 'emptydir/inner'));
    fs.rmSync(path.join(expected, 'big.bin'));
    fs.renameSync(path.join(expected, 'photos/2026/img-2.jpg'), path.join(expected, 'photos/img-2-moved.jpg'));
    fs.cpSync(path.join(expected, 'photos/2026'), path.join(expected, 'photos/2026 copy'), { recursive: true });
    write(expected, 'Zürich/ünïcödé ✓.txt', 'unicode\n');
    expect(listing(f.restore(written.snapshot!))).toEqual(listing(expected));
    // Its parent is the base; its totals are the base's and the changes'.
    const snapshot = JSON.parse(f.restic(['cat', '--no-lock', 'snapshot', written.snapshot!]));
    expect(snapshot.parent).toBe(base.id);
    expect(written.files).toBe(Object.values(listing(expected)).filter((value) => !value.startsWith('dir') && !value.startsWith('link')).length);
    // Folders off every changed path keep their trees: only the ones on the way are new.
    const after = treeIds(f, written.snapshot!);
    expect(after.get('docs/untouched')).toBe(before.get('docs/untouched'));
    expect(after.get('emptydir')).not.toBe(before.get('emptydir'));
    // The copy was made after img-2 moved out: it is that folder, the same tree.
    expect(after.get('photos/2026 copy')).toBe(after.get('photos/2026'));
    expect(after.get('docs')).not.toBe(before.get('docs'));
    expect(after.get('docs/deep/a/b')).not.toBe(before.get('docs/deep/a/b'));
    // The file kept its mode; the changes say what they did, in order.
    expect(listing(f.restore(written.snapshot!))['docs/deep/a/other.txt']).toMatch(/:600$/);
    const changes = (written.results[0] as { changes: unknown[] }).changes;
    expect(changes).toEqual([
      { path: 'docs/deep/a/b/notes.txt', op: 'change', kind: 'file', contentId: expect.any(String), size: 17 },
      { path: 'docs/deep/a/other.txt', op: 'change', kind: 'file', contentId: expect.any(String), size: 17 },
      { path: 'new', op: 'add', kind: 'folder' },
      { path: 'new/folder', op: 'add', kind: 'folder' },
      { path: 'new/folder/made', op: 'add', kind: 'folder' },
      { path: 'new/folder/made/on', op: 'add', kind: 'folder' },
      { path: 'new/folder/made/on/the', op: 'add', kind: 'folder' },
      { path: 'new/folder/made/on/the/way.txt', op: 'add', kind: 'file', contentId: expect.any(String), size: 5 },
      { path: 'emptydir/inner', op: 'add', kind: 'folder' },
      { path: 'big.bin', op: 'delete', kind: 'file', contentId: expect.any(String), size: 3 * 1024 * 1024 },
      { path: 'photos/img-2-moved.jpg', op: 'move', fromPath: 'photos/2026/img-2.jpg', kind: 'file', contentId: expect.any(String), size: 300_000 },
      { path: 'photos/2026 copy', op: 'add', kind: 'folder' },
      { path: 'photos/2026 copy/img-1.jpg', op: 'add', kind: 'file', contentId: expect.any(String), size: 700_000 },
      { path: 'Zürich', op: 'add', kind: 'folder' },
      { path: 'Zürich/ünïcödé ✓.txt', op: 'add', kind: 'file', contentId: expect.any(String), size: 8 },
    ]);
    // The content identity is the one Files reads (restic-native/identity.ts).
    const nodes = JSON.parse(f.restic(['cat', '--no-lock', 'tree', `${written.snapshot}:/docs/deep/a`])).nodes;
    expect((changes[1] as { contentId: string }).contentId).toBe(contentIdentity(nodes.find((node: { name: string }) => node.name === 'other.txt').content));
  }, 120_000);

  it('moves, renames and copies without writing a byte of content', async () => {
    const f = fixture();
    for (let i = 0; i < 50; i++) write(f.source, `album/${i}.jpg`, seeded(`photo-${i}`, 20_000));
    const base = f.backup();
    const before = treeIds(f, base.id);
    const written = await writeVersion(await f.open(), { snapshot: base.id }, [[
      { op: 'move', from: 'album', to: 'Albums/2026 summer' },
      { op: 'copy', from: 'Albums/2026 summer', to: 'Backup of album' },
      { op: 'move', from: 'Albums/2026 summer/3.jpg', to: 'Albums/2026 summer/three.jpg' },
    ]], { quota: false });
    expect(written.stats.dataBlobs).toBe(0);
    f.check();
    const after = treeIds(f, written.snapshot!);
    // The copy made before the rename inside is the original folder, untouched.
    expect(after.get('Backup of album')).toBe(before.get('album'));
    expect(Object.keys(listing(f.restore(written.snapshot!))).filter((name) => name.endsWith('three.jpg'))).toEqual(['Albums/2026 summer/three.jpg']);
  }, 60_000);

  it('puts back a file or folder of an earlier version without a byte of content; restic checks and restores it (Versions, Trash)', async () => {
    const f = fixture();
    for (let i = 0; i < 20; i++) write(f.source, `album/${i}.jpg`, seeded(`photo-${i}`, 20_000));
    write(f.source, 'notes.txt', 'first\n');
    const base = f.backup();
    const before = treeIds(f, base.id);
    const repository = await f.open();
    // A later version: the album deleted, the notes changed, another album.jpg where the folder was.
    // Its base names no totals: what it removes must never make the snapshot's totals negative (restic refuses those).
    const later = await writeVersion(repository, { snapshot: base.id }, [[{ op: 'delete', path: 'album' }, { op: 'delete', path: 'notes.txt' },
      { op: 'write', path: 'notes.txt', source: () => [Buffer.from('second\n')] }, { op: 'mkdir', path: 'album' }]], { quota: false });
    const deleted = later.results[0]!.ok ? later.results[0]!.changes.find((change) => change.path === 'album' && change.op === 'delete') : undefined;
    // A deleted folder's row keeps what it held.
    expect(deleted).toEqual({ path: 'album', op: 'delete', kind: 'folder', size: 20 * 20_000 });
    const top = await repository.tree((await repository.snapshot(base.id)).tree);
    const old = contentIdentity(top.find((node) => node.name === 'notes.txt')!.content as string[]);
    const restored = await writeVersion(repository, { snapshot: later.snapshot!, files: later.files, bytes: later.bytes }, [
      // The folder back beside the one now holding its name; the file's first version back over the second.
      [{ op: 'graft', path: 'album', from: { snapshot: base.id, path: 'album' }, free: true }],
      [{ op: 'graft', path: 'notes.txt', from: { snapshot: base.id, path: 'notes.txt' }, expect: old }],
      // Content that is not the version's: refused, nothing of it applied.
      [{ op: 'graft', path: 'x.txt', from: { snapshot: base.id, path: 'notes.txt' }, expect: 'not-this-content' }],
      [{ op: 'graft', path: 'y.txt', from: { snapshot: base.id, path: 'nothing.txt' } }],
    ], { quota: false });
    expect(restored.stats.dataBlobs).toBe(0);
    expect(restored.results.map((result) => result.ok ? result.changes.map((change) => [change.op, change.path, change.kind, change.size]) : (result.error as EditRefused).kind))
      .toEqual([[['add', 'album (restored)', 'folder', 400_000]], [['change', 'notes.txt', 'file', 6]], 'missing', 'missing']);
    // Its totals count what came back: the 20 photos (the notes replaced a file).
    expect(restored.files - later.files).toBe(20);
    f.check();
    // The grafted folder is the old tree itself; restic restores it byte for byte.
    expect(treeIds(f, restored.snapshot!).get('album (restored)')).toBe(before.get('album'));
    const files = listing(f.restore(restored.snapshot!));
    const original = listing(f.restore(base.id));
    for (let i = 0; i < 20; i++) expect(files[`album (restored)/${i}.jpg`]).toBe(original[`album/${i}.jpg`]);
    expect(files['notes.txt']).toBe(original['notes.txt']);
    // A snapshot no longer kept: refused as missing.
    const gone = await writeVersion(repository, { snapshot: restored.snapshot! }, [[{ op: 'graft', path: 'z', from: { snapshot: 'f'.repeat(64), path: 'album' } }]], { quota: false });
    expect(gone.results[0]).toEqual({ ok: false, error: expect.objectContaining({ kind: 'missing', message: 'That version is no longer kept.' }) });
  }, 60_000);

  it('deduplicates against what restic stored, and restic against what it stored', async () => {
    const f = fixture();
    const shared = seeded('shared', 5 * 1024 * 1024);
    write(f.source, 'stored-by-restic.bin', shared);
    const base = f.backup();
    // The same bytes under another name: nothing new but trees.
    const written = await writeVersion(await f.open(), { snapshot: base.id }, [[{ op: 'write', path: 'again.bin', source: fromBytes(shared) }]], { quota: false });
    expect(written.stats.dataBlobs).toBe(0);
    // New bytes written natively: restic saving them again stores no data.
    const fresh = seeded('fresh', 4 * 1024 * 1024 + 5);
    const second = await writeVersion(await f.open(), { snapshot: written.snapshot }, [[{ op: 'write', path: 'native.bin', source: fromBytes(fresh) }]], { quota: false });
    expect(second.stats.dataBlobs).toBeGreaterThan(0);
    const other = path.join(f.dir, 'other');
    write(other, 'same-bytes.bin', fresh);
    expect(f.backup(other).summary.data_blobs).toBe(0);
    f.check();
  }, 60_000);

  it('stores a file whose bytes are a tree’s JSON as data, though a tree of that id exists', async () => {
    // An empty folder's tree is `{"nodes":[]}` and a newline; a file of exactly
    // those bytes is a data blob with the same id. restic indexes (id, type),
    // so both must be stored.
    const treeBytes = Buffer.from(treeJson([]));
    expect(treeBytes.toString()).toBe('{"nodes":[]}\n');
    const f = fixture();
    fs.mkdirSync(path.join(f.source, 'empty'));
    write(f.source, 'a.txt', 'a\n');
    const base = f.backup();
    const written = await writeVersion(await f.open(), { snapshot: base.id }, [[{ op: 'write', path: 'tree.json', source: fromBytes(treeBytes) }]], { quota: false });
    expect(written.stats.dataBlobs).toBe(1);
    f.check();
    expect(fs.readFileSync(path.join(f.restore(written.snapshot!), 'tree.json'))).toEqual(treeBytes);

    // And within one write: the file first (data), then a new empty folder (its tree).
    const g = fixture();
    write(g.source, 'a.txt', 'a\n');
    const plain = g.backup();
    const both = await writeVersion(await g.open(), { snapshot: plain.id }, [[{ op: 'write', path: 'tree.json', source: fromBytes(treeBytes) }, { op: 'mkdir', path: 'new-empty' }]], { quota: false });
    expect(both.stats.dataBlobs).toBe(1);
    g.check();
    expect(listing(g.restore(both.snapshot!))).toMatchObject({ 'tree.json': `${sha(treeBytes)}:644`, 'new-empty/': 'dir' });
  }, 60_000);

  it('streams a file over many packs, each at most 16 MiB, and restic reads it back', async () => {
    const f = fixture();
    write(f.source, 'seed.txt', 'seed\n');
    const base = f.backup();
    const size = 70 * 1024 * 1024 + 123;
    const big = seeded('a large upload', size);
    async function* stream() { for (let at = 0; at < size; at += 1 << 20) yield big.subarray(at, at + (1 << 20)); }
    const written = await writeVersion(await f.open(), { snapshot: base.id }, [[{ op: 'write', path: 'video/big.mp4', source: stream }]], { quota: false });
    expect(written.stats.packs).toBeGreaterThanOrEqual(5);
    expect(Math.max(...packSizes(f))).toBeLessThanOrEqual(PACK_BYTES);
    f.check();
    expect(sha(fs.readFileSync(path.join(f.restore(written.snapshot!), 'video/big.mp4')))).toBe(sha(big));
  }, 120_000);

  it('uploads packs over as many connections as restic does (s3.connections: 5), never more', async () => {
    // One upload to R2 runs at ~13 MiB/s; two at once held a large write to ~22 MiB/s,
    // slower than master's restic (the round trip, benchmarks/results/files-roundtrip-*).
    const f = fixture();
    write(f.source, 'seed.txt', 'seed\n');
    const base = f.backup();
    let uploading = 0, most = 0;
    class SlowStore extends DirectoryBackend {
      override async write(kind: Parameters<DirectoryBackend['write']>[0], name: string, data: Buffer): Promise<void> {
        if (kind !== 'data') return super.write(kind, name, data);
        most = Math.max(most, ++uploading);
        try { await new Promise((resolve) => setTimeout(resolve, 1500)); await super.write(kind, name, data); }
        finally { uploading--; }
      }
    }
    const repository = await NativeRepository.open(new SlowStore(f.repo), PASSWORD);
    const size = 120 * 1024 * 1024;
    const big = seeded('many connections', size);
    async function* stream() { for (let at = 0; at < size; at += 1 << 20) yield big.subarray(at, at + (1 << 20)); }
    const written = await writeVersion(repository, { snapshot: base.id }, [[{ op: 'write', path: 'big.bin', source: stream }]], { quota: false });
    expect(written.stats.packs).toBeGreaterThanOrEqual(7);
    expect(most).toBe(5);
    f.check();
  }, 120_000);

  it('holds every writer of the process to one write budget: ten large writes at once never upload more than it, and a small edit is not queued behind them', async () => {
    // Five connections of 16 MiB packs per write is ~80 MiB each: ten uploads at once held ~800 MiB, nothing capped it.
    const saved = process.env.KARMAX_RESTIC_NATIVE_WRITE_MB;
    process.env.KARMAX_RESTIC_NATIVE_WRITE_MB = '48';
    const cap = 48 * 1024 * 1024;
    try {
      let inFlight = 0, most = 0;
      class SlowStore extends DirectoryBackend {
        override async write(kind: Parameters<DirectoryBackend['write']>[0], name: string, data: Buffer): Promise<void> {
          if (kind !== 'data') return super.write(kind, name, data);
          inFlight += data.length; most = Math.max(most, inFlight);
          try { await new Promise((resolve) => setTimeout(resolve, 400)); await super.write(kind, name, data); }
          finally { inFlight -= data.length; }
        }
      }
      const size = 40 * 1024 * 1024;
      const writers = Array.from({ length: 11 }, () => { const f = fixture(); write(f.source, 'seed.txt', 'seed\n'); return { f, base: f.backup() }; });
      const peakBefore = writeBudget.peak;
      const finished: string[] = [];
      const large = writers.slice(0, 10).map(async ({ f, base }, n) => {
        const big = seeded(`large ${n}`, size);
        async function* stream() { for (let at = 0; at < size; at += 1 << 20) yield big.subarray(at, at + (1 << 20)); }
        const repository = await NativeRepository.open(new SlowStore(f.repo), PASSWORD);
        const written = await writeVersion(repository, { snapshot: base.id }, [[{ op: 'write', path: 'big.bin', source: stream }]], { quota: false });
        finished.push(`large ${n}`);
        return { f, written, big };
      });
      // Once large writes wait for room, a small edit elsewhere still goes ahead of them.
      for (let waited = 0; writeBudget.queued === 0 && waited < 20_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      const queued = writeBudget.queued;
      const small = writers[10]!;
      const repository = await NativeRepository.open(new SlowStore(small.f.repo), PASSWORD);
      await writeVersion(repository, { snapshot: small.base.id }, [[{ op: 'write', path: 'note.txt', source: fromBytes(Buffer.from('a small edit\n')) }]], { quota: false });
      finished.push('small');
      const done = await Promise.all(large);
      // What the store held at once, and what the budget counted, never passed the cap.
      expect(most, `${(most / 1024 / 1024).toFixed(0)} MiB uploading at once`).toBeLessThanOrEqual(cap);
      expect(queued).toBeGreaterThan(0);
      expect(finished.indexOf('small')).toBeLessThan(5);
      expect(Math.max(writeBudget.peak, peakBefore)).toBeLessThanOrEqual(Math.max(cap, peakBefore));
      expect(writeBudget.held).toBe(0);
      for (const { f, written, big } of done) {
        expect(written.stats.packs).toBeGreaterThanOrEqual(3);
        expect(sha(fs.readFileSync(path.join(f.restore(written.snapshot!), 'big.bin')))).toBe(sha(big));
      }
      small.f.check();
    } finally {
      if (saved === undefined) delete process.env.KARMAX_RESTIC_NATIVE_WRITE_MB; else process.env.KARMAX_RESTIC_NATIVE_WRITE_MB = saved;
    }
  }, 300_000);

  it('grants the write budget first-fit, and keeps two packs of room that sealing cannot take', async () => {
    const budget = new WriteBudget(() => 64 * 1024 * 1024);
    expect(budget.cap()).toBe(64 * 1024 * 1024);
    const sealed: Array<() => void> = [];
    // Sealing stops two packs short of the cap.
    sealed.push(await budget.sealing(32 * 1024 * 1024));
    let more = false;
    const blocked = budget.sealing(1024).then((release) => { more = true; return release; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(more).toBe(false);
    // Closed packs still fit, up to the cap; then a large one waits and a small one goes ahead of it.
    const first = await budget.pack(PACK_BYTES);
    const second = await budget.pack(PACK_BYTES - 1024 * 1024);
    let largeGranted = false;
    const large = budget.pack(PACK_BYTES).then((release) => { largeGranted = true; return release; });
    const tiny = await budget.pack(4096);
    expect(largeGranted).toBe(false);
    expect(budget.held).toBe(63 * 1024 * 1024 + 4096);
    tiny(); first(); second();
    (await large)();
    expect(largeGranted).toBe(true);
    sealed[0]!();
    (await blocked)();
    expect([budget.held, budget.queued, budget.peak <= budget.cap()]).toEqual([0, 0, true]);
    // A cap smaller than three packs is raised to three.
    expect(new WriteBudget(() => 1).cap()).toBe(3 * PACK_BYTES);
  });

  it('chunks, hashes, compresses and encrypts a large file off the main thread', async () => {
    const f = fixture();
    write(f.source, 'seed.txt', 'seed\n');
    const base = f.backup();
    const size = 96 * 1024 * 1024;
    const big = seeded('off the main thread', size);
    async function* stream() { for (let at = 0; at < size; at += 1 << 20) yield big.subarray(at, at + (1 << 20)); }
    const repository = await f.open();
    // Warm the workers, so what is measured is the write, not their start.
    await writeVersion(repository, { snapshot: base.id }, [[{ op: 'write', path: 'warm.bin', source: fromBytes(seeded('warm', 2 << 20)) }]], { quota: false });
    const started = performance.eventLoopUtilization();
    const written = await writeVersion(repository, { snapshot: base.id }, [[{ op: 'write', path: 'video/big.mp4', source: stream }]], { quota: false });
    const busy = performance.eventLoopUtilization(started).utilization;
    // Inline, the main thread is busy ~100% of the write; here it only reads the index and packs
    // (~0.25 alone). Not 0.5: sharing one process (isolate: false) with the files its CI shard runs
    // first (tests/store.test.ts's retained heap) raises it to 0.4 here and 0.53 on a CI runner,
    // with no idle load at all, so only the write's own GC and scheduling can account for it.
    expect(busy).toBeLessThan(0.75);
    f.check();
    expect(sha(fs.readFileSync(path.join(f.restore(written.snapshot!), 'video/big.mp4')))).toBe(sha(big));
  }, 120_000);

  it('applies a batch whole or not at all, and refuses what a world’s files refuse', async () => {
    const f = fixture();
    write(f.source, 'a/file.txt', 'a\n');
    write(f.source, 'b.txt', 'b\n');
    const base = f.backup();
    const repository = await f.open();
    const edit = (batch: FileEdit[]) => writeVersion(repository, { snapshot: base.id }, [batch], { quota: false });
    const refused = async (batch: FileEdit[]) => {
      const result = (await edit(batch)).results[0]!;
      if (result.ok) throw new Error('applied');
      expect(result.error).toBeInstanceOf(EditRefused);
      return { message: (result.error as Error).message, kind: (result.error as EditRefused).kind };
    };
    expect(await refused([{ op: 'write', path: 'a', source: fromBytes('x') }])).toEqual({ message: 'a is a folder.', kind: 'conflict' });
    expect(await refused([{ op: 'write', path: 'b.txt/c', source: fromBytes('x') }])).toEqual({ message: 'b.txt is a file.', kind: 'conflict' });
    expect(await refused([{ op: 'write', path: 'b.txt', source: fromBytes('x'), expect: null }])).toEqual({ message: 'b.txt already exists.', kind: 'conflict' });
    expect(await refused([{ op: 'write', path: 'b.txt', source: fromBytes('x'), expect: 'not-its-version' }])).toEqual({ message: 'b.txt changed since you opened it.', kind: 'conflict' });
    expect(await refused([{ op: 'write', path: 'gone.txt', source: fromBytes('x'), expect: 'some-version' }])).toEqual({ message: 'gone.txt was deleted since you opened it.', kind: 'conflict' });
    expect(await refused([{ op: 'delete', path: 'nothing/here' }])).toEqual({ message: 'Nothing at nothing', kind: 'missing' });
    expect(await refused([{ op: 'delete', path: 'nope.txt' }])).toEqual({ message: 'Nothing at nope.txt', kind: 'missing' });
    // A sync client's delete names the version it saw: another one, or a folder, is refused under the lock.
    expect(await refused([{ op: 'delete', path: 'b.txt', expect: 'not-its-version' }])).toEqual({ message: 'b.txt changed since you opened it.', kind: 'conflict' });
    expect(await refused([{ op: 'delete', path: 'a', expect: 'not-its-version' }])).toEqual({ message: 'a changed since you opened it.', kind: 'conflict' });
    expect(await refused([{ op: 'move', from: 'a', to: 'a/inside' }])).toEqual({ message: 'A folder can’t go inside itself.', kind: 'conflict' });
    expect(await refused([{ op: 'copy', from: 'a', to: 'b.txt' }])).toEqual({ message: 'b.txt already exists.', kind: 'conflict' });
    expect(await refused([{ op: 'mkdir', path: '.git/hooks' }])).toEqual({ message: 'That path can’t be changed.', kind: 'refused' });
    expect(await refused([{ op: 'write', path: 'x/.karmax-injection/y', source: fromBytes('x') }])).toEqual({ message: 'That path can’t be changed.', kind: 'refused' });
    // A batch refused part-way leaves nothing of itself; the next batch of the same version still applies.
    const two = await writeVersion(repository, { snapshot: base.id }, [
      [{ op: 'write', path: 'first/kept.txt', source: fromBytes('lost') }, { op: 'delete', path: 'missing' }],
      [{ op: 'write', path: 'second.txt', source: fromBytes('kept\n') }],
    ], { quota: false });
    expect(two.results.map((result) => result.ok)).toEqual([false, true]);
    expect(Object.keys(listing(f.restore(two.snapshot!))).sort()).toEqual(['a/', 'a/file.txt', 'b.txt', 'second.txt']);
    // An editor's save with the version it opened is applied.
    const node = JSON.parse(f.restic(['cat', '--no-lock', 'tree', base.id])).nodes.find((entry: { name: string }) => entry.name === 'b.txt');
    expect((await edit([{ op: 'delete', path: 'b.txt', expect: contentIdentity(node.content) }])).results[0]!.ok).toBe(true);
    expect((await edit([{ op: 'write', path: 'b.txt', source: fromBytes('b2\n'), expect: contentIdentity(node.content) }])).results[0]!.ok).toBe(true);
    // Nothing applied at all: no version.
    expect((await edit([{ op: 'delete', path: 'nope' }])).snapshot).toBeUndefined();
    f.check();
  }, 60_000);

  it('keeps a version in parts: a change writes only its part’s snapshot', async () => {
    const f = fixture();
    write(f.source, 'photos/a.jpg', seeded('a', 1000));
    write(f.source, 'docs/b.txt', 'b\n');
    write(f.source, 'loose.txt', 'loose\n');
    const base = f.backup();
    const partOf = (node: { name: string; type: string }) => node.type === 'dir' ? node.name : '.';
    const repository = await f.open();
    // A version kept whole becomes parts on its first change.
    const parted = await writeVersion(repository, { snapshot: base.id }, [[{ op: 'write', path: 'docs/c.txt', source: fromBytes('c\n') }]], { quota: false, partOf });
    expect(Object.keys(parted.parts!).sort()).toEqual(['.', 'docs', 'photos']);
    expect(parted.parts!.photos).toMatchObject({ files: 1, bytes: 1000 });
    expect(parted.parts!.docs).toMatchObject({ files: 2, bytes: 4 });
    const next = await writeVersion(repository, { parts: parted.parts }, [[
      { op: 'write', path: 'photos/new.jpg', source: fromBytes(seeded('new', 2000)) },
      { op: 'move', from: 'loose.txt', to: 'Inbox/loose.txt' },
    ]], { quota: false, partOf });
    // docs kept its snapshot; photos and the loose files changed; Inbox is a new part.
    expect(next.parts!.docs).toEqual(parted.parts!.docs);
    expect(next.parts!.photos!.snapshot).not.toBe(parted.parts!.photos!.snapshot);
    expect(next.parts!.photos).toMatchObject({ files: 2, bytes: 3000 });
    expect(next.parts!.Inbox).toMatchObject({ files: 1, bytes: 6 });
    // The loose files' part is empty now: gone.
    expect(next.parts!['.']).toBeUndefined();
    expect(JSON.parse(f.restic(['cat', '--no-lock', 'snapshot', next.parts!.photos!.snapshot])).parent).toBe(parted.parts!.photos!.snapshot);
    // Each part restores to its own top-level entry.
    expect(Object.keys(listing(f.restore(next.parts!.Inbox!.snapshot)))).toEqual(['Inbox/', 'Inbox/loose.txt']);
    f.check();
  }, 60_000);

  it('writes format 1 repositories too (uncompressed)', async () => {
    const f = fixture(1);
    write(f.source, 'a.txt', 'a\n');
    const base = f.backup();
    const written = await writeVersion(await f.open(), { snapshot: base.id }, [[{ op: 'write', path: 'b/c.txt', source: fromBytes(seeded('v1', 900_000)) }]], { quota: false });
    f.check();
    expect(sha(fs.readFileSync(path.join(f.restore(written.snapshot!), 'b/c.txt')))).toBe(sha(seeded('v1', 900_000)));
  }, 60_000);
});

describe('the writer’s worker threads', () => {
  it('fail a write loudly, never hang it, when a worker fails or stops', async () => {
    const pool = new BlobWorkers(() => 1);
    const key = { encryption: crypto.randomBytes(32), macK: crypto.randomBytes(16), macR: crypto.randomBytes(16) };
    try {
      expect((await pool.seal(key, true, Buffer.from('fine'))).length).toBeGreaterThan(32);
      await expect(pool.seal({ ...key, encryption: crypto.randomBytes(7) }, true, Buffer.from('a bad key'))).rejects.toThrow(/worker failed/);
      const session = pool.chunker('3dea92648f6e83');
      const cut = session.push(seeded('cut short', 4 << 20));
      const stopping = pool.close();
      await expect(cut).rejects.toThrow(/stopped/);
      await stopping;
      // A pool that lost its workers starts new ones.
      expect((await pool.seal(key, false, Buffer.from('again'))).length).toBe(5 + 32);
    } finally { await pool.close(); }
  }, 60_000);
});

describe('trees', () => {
  it('keeps 64-bit numbers exact and sorts names bytewise, as restic does', () => {
    const raw = Buffer.from('{"nodes":[{"name":"b","type":"file","inode":18446744073709551615,"device_id":9007199254740993,"content":[]},{"name":"a","type":"file","content":[]}]}\n');
    const nodes = parseTree(raw);
    const json = treeJson([...nodes, { name: '\u{1F600}', type: 'file', content: [] }, { name: '�', type: 'file', content: [] }, { name: 'Z', type: 'file', content: [] }]);
    expect(json).toContain('"inode":18446744073709551615,"device_id":9007199254740993');
    // UTF-8 order: U+FFFD (EF BF BD) before U+1F600 (F0 9F 98 80), though UTF-16 puts the emoji's surrogate (D83D) first.
    expect(JSON.parse(json).nodes.map((node: { name: string }) => node.name)).toEqual(['Z', 'a', 'b', '�', '\u{1F600}']);
    expect(json.endsWith(']}\n')).toBe(true);
  });

  it('parses a large folder at JSON.parse speed when its numbers fit (digits in content ids are not numbers)', () => {
    // Every content id here has a run of 16+ digits, as ~1 in 6 real ones do.
    const nodes = Array.from({ length: 40_000 }, (_, i) => ({ name: `f-${i}`, type: 'file', mode: 420, inode: 2_614_397 + i, size: 64,
      content: [`${String(i).padStart(20, '1')}${'ab'.repeat(22)}`] }));
    const raw = Buffer.from(`{"nodes":${JSON.stringify(nodes)}}\n`);
    const time = (run: () => unknown) => { const started = performance.now(); for (let i = 0; i < 3; i++) run(); return performance.now() - started; };
    time(() => JSON.parse(raw.toString('utf8')));
    const plain = time(() => JSON.parse(raw.toString('utf8')));
    const parsed = time(() => parseTree(raw));
    expect(parseTree(raw)).toEqual(nodes);
    // The exact (64-bit) parse is ~6× JSON.parse: it is only for trees that need it.
    expect(parsed).toBeLessThan(plain * 2.5 + 30);
    // A wide number still found anywhere a number can be: after a key, in an array, after spaces.
    expect(treeJson(parseTree(Buffer.from('{"nodes":[{"name":"a","type":"file","x":[1, 18446744073709551615]}]}')))).toContain('18446744073709551615');
  });
});

describe('restic’s lock protocol', () => {
  /** A repository with enough data that a backup or prune runs for a while. */
  async function busy(): Promise<{ f: Fixture; base: string }> {
    const f = fixture();
    for (let i = 0; i < 6; i++) write(f.source, `bulk/${i}.bin`, seeded(`bulk-${i}`, 24 * 1024 * 1024));
    write(f.source, 'keep/a.txt', 'a\n');
    const base = f.backup();
    return { f, base: base.id };
  }

  it('writes beside a running restic backup (both shared locks); restic checks both', async () => {
    const { f, base } = await busy();
    const other = path.join(f.dir, 'other');
    for (let i = 0; i < 4; i++) write(other, `more/${i}.bin`, seeded(`more-${i}-${Math.random()}`, 24 * 1024 * 1024));
    const backup = run(hostResticBinary(), ['backup', '--json', '--host', 'tavya', '.'], { env: f.env, cwd: other, maxBuffer: 64 * 1024 * 1024 });
    // Once restic holds its lock.
    await waitFor(() => fs.readdirSync(path.join(f.repo, 'locks')).length > 0);
    const written = await writeVersion(await f.open(), { snapshot: base }, [[{ op: 'write', path: 'keep/b.bin', source: fromBytes(seeded(`b-${Math.random()}`, 3_000_000)) }]],
      { quota: false, lock: { waitMs: 60_000 } });
    const backedUp = (await backup).stdout.split('\n').filter((line) => line.includes('"summary"')).map((line) => JSON.parse(line)).at(-1).snapshot_id;
    f.check();
    expect(Object.keys(listing(f.restore(written.snapshot!)))).toContain('keep/b.bin');
    expect(Object.keys(listing(f.restore(backedUp)))).toContain('more/3.bin');
    expect(fs.readdirSync(path.join(f.repo, 'locks'))).toEqual([]);
  }, 180_000);

  it('waits for a running restic prune (exclusive), then writes; restic checks it', async () => {
    const { f, base } = await busy();
    // A second snapshot without the bulk, the first forgotten: prune repacks and deletes ~144 MB.
    fs.rmSync(path.join(f.source, 'bulk'), { recursive: true });
    const kept = f.backup().id;
    f.restic(['forget', base]);
    let pruned = 0;
    const prune = run(hostResticBinary(), ['prune', '--max-unused', '0'], { env: f.env, cwd: f.source, maxBuffer: 64 * 1024 * 1024 })
      .then((result) => { pruned = Date.now(); return result; });
    await waitFor(() => fs.readdirSync(path.join(f.repo, 'locks')).length > 0);
    const repository = await f.open();
    let locked = 0;
    const written = await writeVersion(repository, { snapshot: kept }, [[{ op: 'write', path: 'keep/during-prune.txt', source: () => { locked = Date.now(); return [Buffer.from('written after the prune\n')]; } }]],
      { quota: false, lock: { waitMs: 120_000 } });
    await prune;
    // The write took its lock only once the prune had let go of its own.
    expect(locked).toBeGreaterThanOrEqual(pruned - 1_000);
    f.check();
    expect(fs.readFileSync(path.join(f.restore(written.snapshot!), 'keep/during-prune.txt'), 'utf8')).toBe('written after the prune\n');
  }, 180_000);

  it('holds a prune off while it writes, and what it wrote survives the prune', async () => {
    const { f, base } = await busy();
    const repository = await f.open();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const writing = new Promise<void>((resolve) => { started = resolve; });
    async function* slow() { yield seeded(`slow-${Math.random()}`, 2_000_000); started(); await gate; yield Buffer.from('end\n'); }
    const written = writeVersion(repository, { snapshot: base }, [[{ op: 'write', path: 'slow/upload.bin', source: slow }]], { quota: false });
    await writing;
    // restic refuses to prune while the native write holds its lock.
    await expect(run(hostResticBinary(), ['prune'], { env: f.env, cwd: f.source })).rejects.toMatchObject({ stderr: expect.stringMatching(/locked/) });
    release();
    const done = await written;
    // Then everything prunes, and nothing the version names is lost.
    f.restic(['forget', base]);
    f.restic(['prune', '--max-unused', '0']);
    f.check();
    expect(fs.statSync(path.join(f.restore(done.snapshot!), 'slow/upload.bin')).size).toBe(2_000_004);
  }, 180_000);

  it('reads while its lock settles, and drops what it read when an exclusive lock came meanwhile', async () => {
    const f = fixture();
    write(f.source, 'a.txt', 'a\n');
    f.backup();
    const repository = await f.open();
    let reads = 0;
    const lock = await lockRepository(repository, { waitMs: 10_000 }, async () => {
      reads++;
      if (reads === 1) {
        // A prune locks between the write's two checks (it would see the write's lock and back off; here it stays a moment).
        const data = unpackedFile(repository, { time: new Date().toISOString(), exclusive: true, hostname: 'upkeep', username: 'restic', pid: 1, uid: 0, gid: 0 });
        const name = sha(data);
        await repository.backend.write!('locks', name, data);
        setTimeout(() => fs.rmSync(path.join(f.repo, 'locks', name)), 500);
      }
      return reads;
    });
    try {
      // The first reads were dropped with the lock; the kept ones were made under the lock that held.
      expect(lock.settled).toBe(2);
      expect(fs.readdirSync(path.join(f.repo, 'locks'))).toEqual([lock.name]);
    } finally { await lock.release(); }
  }, 60_000);

  it('never trusts an index read before its lock: what a prune deleted meanwhile is stored again', async () => {
    const f = fixture();
    const doomed = seeded(`doomed-${Math.random()}`, 300_000);
    write(f.source, 'doomed.bin', doomed);
    write(f.source, 'keep.txt', 'kept\n');
    const base = f.backup().id;
    // A backend whose index reads can be held open once read: a refresh then
    // finishes with what it listed and read before a prune.
    let gate: Promise<void> | undefined;
    let open!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    class Held extends DirectoryBackend {
      override async read(kind: Parameters<DirectoryBackend['read']>[0], name: string): Promise<Buffer> {
        const data = await super.read(kind, name);
        if (kind === 'index' && gate) { held(); await gate; }
        return data;
      }
    }
    const repository = await NativeRepository.open(new Held(f.repo), PASSWORD);
    fs.rmSync(path.join(f.source, 'doomed.bin'));
    const kept = f.backup().id;
    // A refresh begins before the write's lock (a reader's), reads the new index file, and is held.
    gate = new Promise<void>((resolve) => { open = resolve; });
    const early = repository.refreshIndex();
    await holding;
    // Meanwhile a prune deletes the doomed bytes and rewrites the index.
    f.restic(['forget', base]);
    f.restic(['prune', '--max-unused', '0']);
    expect(f.restic(['list', 'blobs'])).not.toContain(sha(doomed));
    // The write locks, then the early refresh finishes with its stale index.
    const written = writeVersion(repository, { snapshot: kept }, [[{ op: 'write', path: 'again.bin', source: fromBytes(doomed) }]], { quota: false });
    await waitFor(() => fs.readdirSync(path.join(f.repo, 'locks')).length > 0);
    gate = undefined;
    open();
    await early;
    const done = await written;
    // The doomed blob was stored again, not taken as present.
    expect(done.stats.dataBlobs).toBe(1);
    f.check();
    expect(sha(fs.readFileSync(path.join(f.restore(done.snapshot!), 'again.bin')))).toBe(sha(doomed));
  }, 120_000);

  it('gives a lock up once it could not be refreshed for 22.5 minutes, and writes nothing more under it', async () => {
    const f = fixture();
    write(f.source, 'a.txt', 'a\n');
    const base = f.backup().id;
    let failing = false;
    class Failing extends DirectoryBackend {
      override async write(kind: Parameters<DirectoryBackend['write']>[0], name: string, data: Buffer): Promise<void> {
        if (failing && kind === 'locks') throw new Error('the storage stopped answering');
        return super.write(kind, name, data);
      }
    }
    const repository = await NativeRepository.open(new Failing(f.repo), PASSWORD);
    let clock = Date.now();
    const now = () => clock;
    expect(ABORT_MS).toBe(22.5 * 60_000);

    // A refresh that works keeps the lock; one that fails does not, once ABORT_MS passed since the last good one.
    const lock = await lockRepository(repository, { now });
    try {
      clock += REFRESH_MS;
      await lock.refresh();
      clock += ABORT_MS - 1_000;
      expect(() => lock.check()).not.toThrow();
      failing = true;
      await lock.refresh();
      clock += 2_000;
      expect(() => lock.check()).toThrow(RepositoryLockLost);
      // Lost stays lost, even if the storage answers again.
      failing = false;
      await lock.refresh();
      expect(() => lock.check()).toThrow(RepositoryLockLost);
    } finally { await lock.release(); }
    expect(fs.readdirSync(path.join(f.repo, 'locks'))).toEqual([]);

    // A write whose lock is lost midway stops: no index, no snapshot.
    const snapshots = fs.readdirSync(path.join(f.repo, 'snapshots'));
    const indexes = fs.readdirSync(path.join(f.repo, 'index'));
    async function* stalled() {
      yield seeded('first', 100_000);
      failing = true;
      clock += ABORT_MS + 1;
      yield seeded('second', 100_000);
    }
    await expect(writeVersion(repository, { snapshot: base }, [[{ op: 'write', path: 'b.bin', source: stalled }]], { quota: false, lock: { now } }))
      .rejects.toBeInstanceOf(RepositoryLockLost);
    expect(fs.readdirSync(path.join(f.repo, 'snapshots'))).toEqual(snapshots);
    expect(fs.readdirSync(path.join(f.repo, 'index'))).toEqual(indexes);
    expect(fs.readdirSync(path.join(f.repo, 'locks'))).toEqual([]);
    failing = false;
    f.check();
  }, 60_000);

  it('gives up when a lock stays past its wait, saying the repository is busy', async () => {
    const f = fixture();
    write(f.source, 'a.txt', 'a\n');
    f.backup();
    const repository = await f.open();
    const exclusive = await lockRepository(repository, { exclusive: true });
    try {
      await expect(lockRepository(repository, { waitMs: 1_500 })).rejects.toBeInstanceOf(RepositoryLocked);
      // restic itself sees the native exclusive lock.
      expect(() => f.restic(['backup', '.'])).toThrow(/locked/);
    } finally { await exclusive.release(); }
    expect(fs.readdirSync(path.join(f.repo, 'locks'))).toEqual([]);
  }, 60_000);
});

async function waitFor(condition: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
