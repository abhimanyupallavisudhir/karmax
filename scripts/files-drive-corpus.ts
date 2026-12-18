#!/usr/bin/env -S npx tsx
// A restic repository shaped like pramana's raw_data (1.6M files, ~200 GB),
// for the Files → Drive engine benchmarks (wiki planned/files-drive §
// Measuring; A1 reads, B1 writes). Every byte is derived from --seed, so the
// same corpus can be made again anywhere:
//
//   npx tsx scripts/files-drive-corpus.ts --dir /data/corpus --password-file pw [--scale 1] [--seed tavya] [--bytes 1]
//
// --scale shrinks everything (file counts and sizes); --bytes shrinks only the
// sizes of the files (not media/video-5g.bin), keeping every count and folder
// as at scale 1: what per-file writes and listings cost depends on the counts
// (the index's blobs, the trees on a path), so a disk too small for 200 GB still
// measures them at pramana's shape (files-drive B1).
//
// Layout (at scale 1):
//   flat/                 100,000 files of 2 KB in one folder
//   offline/              20,000 files of ~50 KB: 200 folders × 100
//   media/                video-5g.bin (5 GiB), video-3g.bin, video-2g.bin
//   deep/l01/…/l24/       a folder 24 levels deep
//   sources/sNN/bNN/vNN/  the rest: 40 × 50 × 20 folders × 37 files; 9 in 10
//                         of 1–49 KB, 1 in 10 of 0.5–1.5 MB (~125 KB a file)
// 1,600,026 files, ~187 GiB (~201 GB) of random bytes in all.
//
// The disk needs the repository (~the corpus) and one batch: files are written
// a batch at a time, saved (`restic backup`, parent = the previous save), then
// made sparse with their size and mtime kept, which restic (`--ignore-inode`,
// as tavya saves) takes as unchanged. Snapshot `a` holds everything; snapshot
// `b` is `a` with 8,000 files changed (in four source folders), for diffs.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { hostResticBinary } from '../src/world/restic.js';

export interface CorpusFile { path: string; size: number }
export interface Corpus { repository: string; snapshots: { a: string; b: string }; files: number; bytes: number;
  folders: { flat: string; offline: string; big: string; deep: string }; changed: string[]; seed: string; scale: number;
  /** Sizes (not counts) scaled by this, but the 5 GiB file's (absent: 1). */
  bytesScale?: number }

const KB = 1024, MB = 1024 * KB, GB = 1024 * MB;

/** The corpus's files in batches (each saved on its own), by the layout above. */
export function* batches(scale: number, seed: string, bytesScale = 1): Generator<{ name: string; files: CorpusFile[] }> {
  const count = (n: number) => Math.max(1, Math.round(n * scale));
  const sized = (size: number) => Math.max(64, Math.round(size * bytesScale));
  const random = rng(`${seed}:sizes`);
  const flat: CorpusFile[] = [];
  for (let i = 0; i < count(100_000); i++) flat.push({ path: `flat/file-${String(i).padStart(6, '0')}.dat`, size: sized(2 * KB) });
  yield { name: 'flat', files: flat };
  const offline: CorpusFile[] = [];
  for (let f = 0; f < count(200); f++) for (let i = 0; i < 100; i++)
    offline.push({ path: `offline/folder-${String(f).padStart(3, '0')}/page-${String(i).padStart(3, '0')}.json`, size: sized(40 * KB + Math.floor(random() * 20 * KB)) });
  yield { name: 'offline', files: offline };
  yield { name: 'media', files: [{ path: 'media/video-5g.bin', size: Math.round(5 * GB * scale) }, { path: 'media/video-3g.bin', size: sized(Math.round(3 * GB * scale)) },
    { path: 'media/video-2g.bin', size: sized(Math.round(2 * GB * scale)) }] };
  const deep = Array.from({ length: 24 }, (_, i) => `l${String(i + 1).padStart(2, '0')}`).join('/');
  yield { name: 'deep', files: [{ path: `deep/${deep}/bottom.txt`, size: 100 }] };
  for (let s = 0; s < count(40); s++) {
    const files: CorpusFile[] = [];
    for (let b = 0; b < count(50); b++) for (let v = 0; v < 20; v++) for (let p = 0; p < 37; p++) {
      const large = random() < 0.1;
      files.push({ path: `sources/s${String(s).padStart(2, '0')}/b${String(b).padStart(2, '0')}/v${String(v).padStart(2, '0')}/page-${String(p).padStart(2, '0')}.bin`,
        size: sized(large ? 512 * KB + Math.floor(random() * MB) : KB + Math.floor(random() * 48 * KB)) });
    }
    yield { name: `sources/s${String(s).padStart(2, '0')}`, files };
  }
}

/** The files snapshot `b` changes: 8,000 at scale 1 (fewer below), spread
 * evenly over the first four source folders. */
export function changedFiles(scale: number, seed: string): string[] {
  const pool: string[] = [];
  for (const batch of batches(scale, seed)) {
    if (!batch.name.startsWith('sources/')) continue;
    pool.push(...batch.files.map((file) => file.path));
    if (pool.length && batch.name === 'sources/s03') break;
  }
  const count = Math.min(pool.length, Math.max(4, Math.round(8_000 * Math.min(1, scale * 4))));
  const step = pool.length / count;
  return Array.from({ length: count }, (_, i) => pool[Math.floor(i * step)]!);
}

/** A file's bytes: AES-256-CTR keystream under a key derived from the seed and its path. */
export function content(seed: string, file: string, size: number, version = ''): Buffer {
  const key = crypto.createHash('sha256').update(`${seed}\0${file}\0${version}`).digest();
  return crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16)).update(Buffer.alloc(size));
}

/** Bytes [start, start + length) of a file: the keystream seeked to its block (CTR counter = start / 16). */
export function contentRange(seed: string, file: string, start: number, length: number, version = ''): Buffer {
  const key = crypto.createHash('sha256').update(`${seed}\0${file}\0${version}`).digest();
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(Math.floor(start / 16)), 8);
  const skip = start % 16;
  return crypto.createCipheriv('aes-256-ctr', key, iv).update(Buffer.alloc(skip + length)).subarray(skip);
}

/** Write a file's bytes in 64 MiB pieces (a 5 GiB file never sits in memory). */
function writeContent(target: string, seed: string, file: string, size: number, version = ''): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const key = crypto.createHash('sha256').update(`${seed}\0${file}\0${version}`).digest();
  const cipher = crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
  const fd = fs.openSync(target, 'w');
  try {
    const piece = Buffer.alloc(Math.min(size, 64 * MB));
    for (let written = 0; written < size;) {
      const length = Math.min(piece.length, size - written);
      fs.writeSync(fd, cipher.update(piece.subarray(0, length)));
      written += length;
    }
  } finally { fs.closeSync(fd); }
  // Whole seconds, derived from the path: kept exactly when the file is made sparse (a Date would drop the nanoseconds).
  const when = MTIME_BASE + (crypto.createHash('sha256').update(`${file}\0${version}`).digest().readUInt32LE(0) % 31_536_000) + (version ? 31_536_000 : 0);
  fs.utimesSync(target, when, when);
}

/** 2025-01-01 UTC: every file is modified some second of the year after it (`b`'s changes the year after that). */
const MTIME_BASE = 1_735_689_600;

/** The same size and modification time, no blocks: restic sees it unchanged. */
function sparsify(target: string): void {
  const stat = fs.statSync(target);
  fs.truncateSync(target, 0);
  fs.truncateSync(target, stat.size);
  fs.utimesSync(target, stat.atimeMs / 1000, stat.mtimeMs / 1000);
  if (fs.statSync(target, { bigint: true }).mtimeNs % 1_000_000_000n) throw new Error(`${target}: not a whole-second mtime`);
}

export function buildCorpus(options: { dir: string; password: string; scale?: number; seed?: string; bytesScale?: number; log?: (line: string) => void }): Corpus {
  const scale = options.scale ?? 1, seed = options.seed ?? 'tavya', log = options.log ?? (() => {}), bytesScale = options.bytesScale ?? 1;
  const repository = path.join(options.dir, 'repo');
  const source = path.join(options.dir, 'source');
  const env = { PATH: process.env.PATH ?? '', HOME: options.dir, RESTIC_REPOSITORY: repository, RESTIC_PASSWORD: options.password,
    RESTIC_CACHE_DIR: path.join(options.dir, 'restic-cache') };
  const restic = (args: string[]) => execFileSync(hostResticBinary(), args, { env, cwd: source, encoding: 'utf8', maxBuffer: 1024 * MB });
  const save = (parent?: string) => {
    const lines = restic(['backup', '--json', '-q', '--host', 'tavya', '--ignore-inode', ...(parent ? ['--parent', parent] : []), '.']).split('\n');
    const summary = lines.map((line) => { try { return JSON.parse(line); } catch { return undefined; } }).find((line) => line?.message_type === 'summary');
    if (!summary?.snapshot_id) throw new Error('restic backup gave no snapshot');
    return summary.snapshot_id as string;
  };
  fs.mkdirSync(source, { recursive: true });
  restic(['init', '-q']);
  let parent: string | undefined, files = 0, bytes = 0;
  for (const batch of batches(scale, seed, bytesScale)) {
    const started = Date.now();
    for (const file of batch.files) writeContent(path.join(source, file.path), seed, file.path, file.size);
    parent = save(parent);
    for (const file of batch.files) sparsify(path.join(source, file.path));
    files += batch.files.length;
    bytes += batch.files.reduce((sum, file) => sum + file.size, 0);
    log(`${batch.name}: ${batch.files.length} files, ${(bytes / GB).toFixed(1)} GiB so far, ${((Date.now() - started) / 1000).toFixed(0)} s`);
  }
  const a = parent!;
  const changed = changedFiles(scale, seed);
  for (const file of changed) writeContent(path.join(source, file), seed, file, 4 * KB, 'b');
  const b = save(a);
  for (const file of changed) sparsify(path.join(source, file));
  log(`b: ${changed.length} files changed`);
  return { repository, snapshots: { a, b }, files, bytes, changed, seed, scale, ...(bytesScale !== 1 ? { bytesScale } : {}),
    folders: { flat: 'flat', offline: 'offline', big: 'media/video-5g.bin', deep: 'deep' } };
}

function rng(seed: string): () => number {
  let state = crypto.createHash('sha256').update(seed).digest().readUInt32LE(0) || 1;
  return () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 0x1_0000_0000; };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { dir: { type: 'string' }, 'password-file': { type: 'string' }, scale: { type: 'string', default: '1' },
    seed: { type: 'string', default: 'tavya' }, bytes: { type: 'string', default: '1' } } });
  if (!values.dir || !values['password-file']) throw new Error('usage: files-drive-corpus.ts --dir DIR --password-file FILE [--scale 1] [--seed tavya]');
  const corpus = buildCorpus({ dir: path.resolve(values.dir), password: fs.readFileSync(values['password-file'], 'utf8').trim(),
    scale: Number(values.scale), seed: values.seed!, bytesScale: Number(values.bytes), log: (line) => console.error(line) });
  const { changed: _changed, ...summary } = corpus;
  fs.writeFileSync(path.join(path.resolve(values.dir), 'corpus.json'), JSON.stringify(corpus));
  console.log(JSON.stringify(summary, null, 2));
}
