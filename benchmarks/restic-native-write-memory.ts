/** What N large native writes at once hold in memory (wiki planned/files-drive § Native writer memory).
 *
 * N writers each stream a large incompressible file into their own restic repository (restic made the
 * base), through a store that uploads like R2 did on the Files round trip: ~13 MiB/s per connection and
 * ~60 MiB/s for the whole host's link (six connections at once), so closed packs back up the way they do
 * against a real object store. It samples the process's RSS and Node's ArrayBuffer bytes every 25 ms, and
 * reads the write budget's peak.
 *
 * Run it once with the default budget and once with the budget out of the way to compare:
 *   tsx benchmarks/restic-native-write-memory.ts --writers 10 --size-mb 256
 *   KARMAX_RESTIC_NATIVE_WRITE_MB=1000000 tsx benchmarks/restic-native-write-memory.ts --writers 10 --size-mb 256
 * Options: --mibps <per-connection MiB/s> (13), --link-mibps <whole link MiB/s> (60), --out <file.json>. */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hostResticBinary } from '../src/world/restic.js';
import { DirectoryBackend, NativeRepository, writeBudget, writeVersion } from '../src/world/restic-native/index.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const WRITERS = Number(arg('--writers') ?? 10);
const SIZE = Number(arg('--size-mb') ?? 256) * 1024 * 1024;
const MIBPS = Number(arg('--mibps') ?? 13);
const LINK_MIBPS = Number(arg('--link-mibps') ?? 60);
const out = arg('--out');
const MiB = 1024 * 1024;
const PASSWORD = 'a benchmark password';
const mib = (bytes: number) => Math.round(bytes / MiB);

class ObjectStoreLike extends DirectoryBackend {
  static uploading = 0;
  static mostUploading = 0;
  /** When the shared link has sent everything queued on it (first come, first served). */
  static linkFreeAt = 0;
  override async write(kind: Parameters<DirectoryBackend['write']>[0], name: string, data: Buffer): Promise<void> {
    if (kind !== 'data') return super.write(kind, name, data);
    ObjectStoreLike.uploading += data.length;
    ObjectStoreLike.mostUploading = Math.max(ObjectStoreLike.mostUploading, ObjectStoreLike.uploading);
    try {
      const now = performance.now();
      ObjectStoreLike.linkFreeAt = Math.max(now, ObjectStoreLike.linkFreeAt) + (data.length / MiB / LINK_MIBPS) * 1000;
      const done = Math.max(ObjectStoreLike.linkFreeAt, now + (data.length / MiB / MIBPS) * 1000);
      await new Promise((resolve) => setTimeout(resolve, done - now));
      await super.write(kind, name, data);
    } finally { ObjectStoreLike.uploading -= data.length; }
  }
}

/** Incompressible bytes, made a MiB at a time so the input itself holds no memory. */
async function* bytes(seed: string, size: number): AsyncGenerator<Buffer> {
  const cipher = crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(16));
  const zero = Buffer.alloc(MiB);
  for (let at = 0; at < size; at += MiB) yield cipher.update(zero.subarray(0, Math.min(MiB, size - at)));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-write-memory-'));
try {
  const bases = Array.from({ length: WRITERS }, (_, n) => {
    const repo = path.join(root, `repo-${n}`), source = path.join(root, `source-${n}`);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'seed.txt'), 'seed\n');
    const env = { PATH: process.env.PATH ?? '', HOME: root, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: PASSWORD, RESTIC_CACHE_DIR: path.join(root, 'cache') };
    const restic = (args: string[]) => execFileSync(hostResticBinary(), args, { env, cwd: source, encoding: 'utf8' });
    restic(['init', '-q', '--repository-version', '2']);
    const summary = restic(['backup', '--json', '--host', 'tavya', '.']).split('\n').filter((line) => line.includes('"summary"')).map((line) => JSON.parse(line)).at(-1);
    return { repo, snapshot: summary.snapshot_id as string };
  });
  globalThis.gc?.();
  const idle = process.memoryUsage();
  let peakRss = idle.rss, peakBuffers = idle.arrayBuffers;
  const sampler = setInterval(() => {
    const now = process.memoryUsage();
    peakRss = Math.max(peakRss, now.rss);
    peakBuffers = Math.max(peakBuffers, now.arrayBuffers);
  }, 25);
  const start = performance.now();
  await Promise.all(bases.map(async ({ repo, snapshot }, n) => {
    const repository = await NativeRepository.open(new ObjectStoreLike(repo), PASSWORD);
    await writeVersion(repository, { snapshot }, [[{ op: 'write', path: 'big.bin', source: () => bytes(`writer ${n}`, SIZE) }]], { quota: false });
  }));
  const seconds = (performance.now() - start) / 1000;
  clearInterval(sampler);
  const result = {
    writers: WRITERS, sizeMiB: mib(SIZE), perConnectionMiBps: MIBPS, linkMiBps: LINK_MIBPS,
    budgetCapMiB: mib(writeBudget.cap()), budgetPeakMiB: mib(writeBudget.peak), mostUploadingMiB: mib(ObjectStoreLike.mostUploading),
    idleRssMiB: mib(idle.rss), peakRssMiB: mib(peakRss), rssGrowthMiB: mib(peakRss - idle.rss),
    idleArrayBuffersMiB: mib(idle.arrayBuffers), peakArrayBuffersMiB: mib(peakBuffers),
    seconds: Math.round(seconds * 10) / 10, totalMiBps: Math.round((WRITERS * SIZE) / MiB / seconds),
    node: process.version, cpus: os.cpus().length,
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
