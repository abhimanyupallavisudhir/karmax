#!/usr/bin/env -S npx tsx
// Files' per-file writes to a pramana-sized data resource (wiki
// planned/files-drive D1, B1), through the native writer, end to end as Files
// makes them (ProjectResourceService.changeFiles: the save lease, restic's
// lock, chunking, packs, trees on the path, index, snapshot, the revision row
// and its compare-and-swap), cold and warm:
//   upload10kFlat   a 10 KB file into the 100k-file folder
//   upload10kDeep   a 10 KB file into a 37-file folder three levels down
//   burst300        300 uploads of 10 KB at once (how many versions they make)
//   moveFolder      renaming the 100k-file folder (a tree edit: no bytes)
//   upload2g        a 2 GiB file, streamed
//   tailAfter       1 MiB at the end of the 5 GiB file, in the newest version
//   list100kAfter   the 100k-file folder's listing, in the newest version
// Before B1 every one of these writes restored the whole resource first, and
// was refused past 2 GiB: at this size, refused.
//
//   npx tsx scripts/bench-files-drive-writer.ts --dir /data/bench [--scale 1] [--bytes 1] [--seed tavya] [--runs 3]
//
// --bytes shrinks the files' sizes (not their count, nor the 5 GiB file's)
// where the disk cannot hold 200 GB (scripts/files-drive-corpus.ts). The first
// run builds the corpus and adopts it as a data resource, as
// bench-files-drive-reader.ts does. Writes benchmarks/results/files-drive-b1.json.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { repositoryObjectKey, repositoryPassword } from '../src/world/resource-repository.js';
import { forgetReads, RESTIC_ENGINE, storedRef, type Repository } from '../src/world/restic-engine.js';
import { RESTIC_VERSION, hostResticBinary } from '../src/world/restic.js';
import { buildCorpus, contentRange, type Corpus } from './files-drive-corpus.js';

const { values } = parseArgs({ options: { dir: { type: 'string' }, scale: { type: 'string', default: '1' }, bytes: { type: 'string', default: '1' },
  seed: { type: 'string', default: 'tavya' }, runs: { type: 'string', default: '3' }, out: { type: 'string' },
  // Only build and adopt the corpus (for other benchmarks of the same installation, e.g. bench-files-resumable-upload.ts).
  'build-only': { type: 'boolean', default: false } } });
if (!values.dir) throw new Error('usage: bench-files-drive-writer.ts --dir DIR [--scale 1] [--bytes 1] [--seed tavya] [--runs 3]');
const dir = path.resolve(values.dir);
const home = path.join(dir, 'home');
fs.mkdirSync(home, { recursive: true });
const log = (line: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
const MiB = 1024 * 1024;
process.env.KARMAX_RESTIC_NATIVE = '1';

const store = await Store.create(path.join(home, 'karmax.db'));
const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
const objects = new LocalObjectStore(path.join(home, 'objects'));
const service = (cacheDir: string) => new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker,
  undefined, undefined, { objects, cacheDir });

// ── the installation and its data resource (made once) ──────────────────────
let projectId = await store.kvGet('bench:project');
if (!projectId) { projectId = (await store.createProject('Files writer bench')).id; await store.kvSet('bench:project', projectId); }
const project = (await store.getProject(projectId))!;
let attachmentId = await store.kvGet('bench:attachment');
if (!attachmentId) {
  attachmentId = (await store.createResourceAttachment({ organizationId: project.organizationId!, projectId, name: 'raw_data', driver: 'volume@1',
    target: { kind: 'path', path: 'raw_data' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' })).id;
  await store.kvSet('bench:attachment', attachmentId);
}
const attachment = (await store.getResourceAttachment(attachmentId))!;
const setup = service(path.join(home, 'restic-cache-setup'));
const repository: Repository = setup.restic.repository(attachment, undefined);
const corpusFile = path.join(dir, 'corpus.json');
let corpus: Corpus;
if (fs.existsSync(corpusFile)) corpus = JSON.parse(fs.readFileSync(corpusFile, 'utf8'));
else {
  const started = Date.now();
  corpus = buildCorpus({ dir, password: await repositoryPassword(broker, attachment, true), scale: Number(values.scale), bytesScale: Number(values.bytes),
    seed: values.seed!, log });
  log(`corpus built in ${((Date.now() - started) / 60_000).toFixed(1)} min`);
  // Adopted as the repository server stores it: objects by kind, a row per file.
  for (const kind of ['keys', 'snapshots', 'index', 'data', 'locks']) {
    const files: Array<[string, string]> = [];
    const base = path.join(corpus.repository, kind);
    if (kind === 'data') for (const prefix of fs.readdirSync(base)) for (const name of fs.readdirSync(path.join(base, prefix))) files.push([name, path.join(base, prefix, name)]);
    else for (const name of fs.existsSync(base) ? fs.readdirSync(base) : []) files.push([name, path.join(base, name)]);
    for (const [name, file] of files) await adopt(kind, name, file);
  }
  await adopt('config', 'config', path.join(corpus.repository, 'config'));
  await setup.restic.addFastKey(repository);
  const revision = await store.saveResourceRevision({ attachmentId, ...setup.restic.revisionFields({ snapshot: corpus.snapshots.a, files: 0, bytes: 0, added: 0 }, repository),
    files: corpus.files, bytes: corpus.bytes, metadata: { bench: 'a' } });
  await store.promoteResourceRevision(attachmentId, revision.id, undefined);
  await store.kvSet('bench:revision:a', revision.id);
  fs.writeFileSync(corpusFile, JSON.stringify(corpus));
  fs.rmSync(path.join(dir, 'source'), { recursive: true, force: true });
}
async function adopt(kind: string, name: string, file: string) {
  const key = repositoryObjectKey(repository.name, kind, name);
  const target = path.join(home, 'objects', key);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const bytes = fs.statSync(file).size;
  fs.renameSync(file, target);
  await store.recordRepositoryFile({ repository: repository.name, attachmentId: attachment.id, organizationId: attachment.organizationId,
    kind, name, bytes });
}
if (values['build-only']) { log(`corpus ready: ${corpus.files} files`); await store.close(); process.exit(0); }
const bigSize = Math.round(5 * 1024 * MiB * corpus.scale);
const expectedTail = crypto.createHash('sha256').update(contentRange(corpus.seed, corpus.folders.big, bigSize - MiB, MiB)).digest('hex');
const pageCacheDropped = () => spawnSync('sudo', ['-n', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { stdio: 'ignore' }).status === 0;
let dropsPageCache = true;

type Service = ReturnType<typeof service>;
const newest = async () => storedRef((await store.getResourceRevision((await store.getResourceAttachment(attachmentId!))!.currentRevisionId!))!).snapshot!;
const tenKb = (tag: string) => () => [crypto.randomBytes(10 * 1024).fill(tag.charCodeAt(0), 0, 1)];
let unique = 0;
// Where the 100k-file folder is now: a run's moveFolder renames it, and the next run moves it back.
let flatAt = (await setup.restic.treeAt(repository, await newest(), corpus.folders.flat)) ? corpus.folders.flat : 'flat-moved';

const measures: Record<string, { runs?: number; measure: (resources: Service) => Promise<string> }> = {
  upload10kFlat: { measure: async (resources) => {
    const at = `${flatAt}/upload-${Date.now()}-${unique++}.bin`;
    const { revisionId } = await resources.changeFiles(attachmentId!, [{ op: 'write', path: at, source: tenKb('f') }], { actor: 'user:bench', via: 'files' });
    return `version ${revisionId.slice(-6)}`;
  } },
  upload10kDeep: { measure: async (resources) => {
    const at = `sources/s05/b10/v07/upload-${Date.now()}-${unique++}.bin`;
    const { revisionId } = await resources.changeFiles(attachmentId!, [{ op: 'write', path: at, source: tenKb('d') }], { actor: 'user:bench', via: 'files' });
    return `version ${revisionId.slice(-6)}`;
  } },
  burst300: { runs: 1, measure: async (resources) => {
    const before = (await store.listResourceRevisions(attachmentId!)).length;
    const stamp = Date.now();
    await Promise.all(Array.from({ length: 300 }, (_, i) => resources.changeFiles(attachmentId!,
      [{ op: 'write', path: `photos/burst-${stamp}/${i}.jpg`, source: tenKb('p') }], { actor: 'user:bench', via: 'files' })));
    return `300 uploads, ${(await store.listResourceRevisions(attachmentId!)).length - before} versions`;
  } },
  moveFolder: { runs: 1, measure: async (resources) => {
    const to = flatAt === corpus.folders.flat ? 'flat-moved' : corpus.folders.flat;
    await resources.changeFiles(attachmentId!, [{ op: 'move', from: flatAt, to }], { actor: 'user:bench', via: 'files' });
    const from = flatAt;
    flatAt = to;
    return `${from} (100k files) → ${to}`;
  } },
  upload2g: { runs: 1, measure: async (resources) => {
    const source = path.join(dir, 'upload-2g.bin');
    if (!fs.existsSync(source)) {
      const fd = fs.openSync(source, 'w');
      const cipher = crypto.createCipheriv('aes-256-ctr', crypto.randomBytes(32), Buffer.alloc(16));
      for (let written = 0; written < 2 * 1024 * MiB; written += 64 * MiB) fs.writeSync(fd, cipher.update(Buffer.alloc(64 * MiB)));
      fs.closeSync(fd);
    }
    const started = performance.now();
    await resources.changeFiles(attachmentId!, [{ op: 'write', path: `media/upload-2g-${Date.now()}.bin`, source: () => fs.createReadStream(source, { highWaterMark: 4 * MiB }) }],
      { actor: 'user:bench', via: 'files' });
    return `${(2 * 1024 / ((performance.now() - started) / 1000)).toFixed(0)} MiB/s`;
  } },
  tailAfter: { measure: async (resources) => {
    const snapshot = await newest();
    const opened = await resources.restic.open(resources.restic.repository(attachment, undefined), snapshot, corpus.folders.big, { start: bigSize - MiB, end: bigSize - 1 });
    const hash = crypto.createHash('sha256');
    for await (const chunk of opened.stream) hash.update(chunk);
    await opened.done;
    if (hash.digest('hex') !== expectedTail) throw new Error('the tail read wrong bytes');
    return 'sha256 ok';
  } },
  list100kAfter: { measure: async (resources) => {
    const entries = (await resources.restic.treeAt(resources.restic.repository(attachment, undefined), await newest(), flatAt))!;
    return `${entries.length} entries`;
  } },
};

const results: Record<string, { cold: number[]; warm: number[]; result: string }> = {};
const runs = Number(values.runs);
let index: { indexBytes: number; blobs: number; openMs: number } | undefined;
for (const [name, { runs: fixed, measure }] of Object.entries(measures)) {
  const entry = results[name] = { cold: [] as number[], warm: [] as number[], result: '' };
  for (let run = 0; run < (fixed ?? runs); run++) {
    // Cold: a new service (nothing open, no index read), the page cache dropped.
    forgetReads();
    const cacheDir = fs.mkdtempSync(path.join(home, 'restic-cache-'));
    const resources = service(cacheDir);
    dropsPageCache = pageCacheDropped() && dropsPageCache;
    let started = performance.now();
    entry.result = await measure(resources);
    entry.cold.push(performance.now() - started);
    if (!index) {
      const opening = performance.now();
      const reader = await service(fs.mkdtempSync(path.join(home, 'restic-cache-'))).restic.native(repository);
      index = { indexBytes: reader.indexBytes(), blobs: reader.blobCount, openMs: performance.now() - opening };
    }
    // Warm: the same service again (its index read, recent trees cached).
    if (!fixed) {
      started = performance.now();
      await measure(resources);
      entry.warm.push(performance.now() - started);
    }
    fs.rmSync(cacheDir, { recursive: true, force: true });
    log(`${name} run ${run + 1}: cold ${entry.cold.at(-1)!.toFixed(0)} ms${entry.warm.length ? `, warm ${entry.warm.at(-1)!.toFixed(0)} ms` : ''} (${entry.result})`);
  }
}

// What restic says of the repository after every write: all of it read back and checked (`check --read-data`).
const checker = service(fs.mkdtempSync(path.join(home, 'restic-cache-')));
const env = await checker.restic.clientEnvironment(repository, await checker.loopbackUrl(), 'read');
const checkStarted = performance.now();
// Async: restic reads through this process's loopback server, which a spawnSync would block.
const check = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
  const child = spawn(hostResticBinary(), ['check', '--read-data', '--no-lock'], { env: { ...process.env, ...env, RESTIC_CACHE_DIR: path.join(home, 'check-cache') } });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', (status) => resolve({ status, stdout, stderr }));
});
const checked = { ok: check.status === 0, ms: Math.round(performance.now() - checkStarted), says: (check.stdout + check.stderr).trim().split('\n').slice(-2).join(' ') };
log(`restic check --read-data: ${checked.ok ? 'ok' : 'FAILED'} in ${(checked.ms / 1000).toFixed(0)} s: ${checked.says}`);
const median = (list: number[]) => { if (!list.length) return undefined; const sorted = [...list].sort((x, y) => x - y); return Math.round(sorted[Math.floor(sorted.length / 2)]!); };
const report = {
  benchmark: 'files-drive-b1', date: new Date().toISOString(), restic: RESTIC_VERSION, engine: RESTIC_ENGINE,
  host: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 1024 ** 3), node: process.version },
  corpus: { files: corpus.files, bytes: corpus.bytes, scale: corpus.scale, bytesScale: corpus.bytesScale ?? 1, seed: corpus.seed,
    generator: 'scripts/files-drive-corpus.ts', store: 'local disk (LocalObjectStore)',
    scaling: corpus.bytesScale && corpus.bytesScale !== 1
      ? `every count and folder as pramana's raw_data (1.6M files); file sizes ×${corpus.bytesScale} but the 5 GiB file's (the disk holds ~20 GB, not 200)` : 'full size' },
  cold: `a new service (no repository open, no index read)${dropsPageCache ? ', the page cache dropped' : ''}`,
  before: 'every write restored the whole resource first and was refused past 2 GiB: at this size, refused',
  nativeIndex: index && { ...index, bytesPerBlob: Math.round(index.indexBytes / index.blobs) },
  runs,
  results: Object.fromEntries(Object.entries(results).map(([name, entry]) => [name, { result: entry.result,
    coldMs: median(entry.cold), ...(entry.warm.length ? { warmMs: median(entry.warm) } : {}), allColdMs: entry.cold.map(Math.round),
    ...(entry.warm.length ? { allWarmMs: entry.warm.map(Math.round) } : {}) }])),
  resticCheck: checked,
};
const out = values.out ?? path.join(import.meta.dirname, '..', 'benchmarks', 'results', 'files-drive-b1.json');
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
log(`wrote ${out}`);
await store.close();
