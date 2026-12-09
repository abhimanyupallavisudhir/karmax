#!/usr/bin/env -S npx tsx
// Files' reads of a pramana-sized data resource, through the restic binary
// (KARMAX_RESTIC_NATIVE=0: as before) and through the native reader (wiki
// features/resource-storage § Native reader; planned/files-drive D1), cold
// and warm:
//   list100k   the 100k-file folder's listing (what Files shows)
//   tail       a 1 MiB range at the end of the 5 GiB file (files/raw `Range`)
//   manifest   the offline manifest of a 20k-file folder
//   diff8k     what changed between two versions differing in 8,000 of 1.6M files
//              (before: `restic diff`, as ResticResources.changeSet; after: diffTrees)
//
//   npx tsx scripts/bench-files-drive-reader.ts --dir /data/bench [--scale 1] [--seed tavya] [--runs 3]
//
// The first run builds the corpus (scripts/files-drive-corpus.ts) inside an
// installation of its own under --dir (SQLite, vault, a local-disk object
// store: the repository server's layout, restic reaching it over loopback as
// on tavya.io), adopts it as a data resource with two versions (a, b) and a
// fast key, and keeps it for later runs. Cold = a new service, an empty
// restic cache, nothing read; warm = the repository already used (restic's
// cache, the native index) but the measured trees not cached. Writes
// benchmarks/results/files-drive-reader-<date>.json.
import { spawnSync } from 'node:child_process';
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
import { forgetReads, RESTIC_ENGINE, type Repository } from '../src/world/restic-engine.js';
import { ProjectFiles } from '../src/world/project-files.js';
import { diffTrees } from '../src/world/restic-native/index.js';
import { RESTIC_VERSION } from '../src/world/restic.js';
import { buildCorpus, content, type Corpus } from './files-drive-corpus.js';

const { values } = parseArgs({ options: { dir: { type: 'string' }, scale: { type: 'string', default: '1' }, seed: { type: 'string', default: 'tavya' },
  runs: { type: 'string', default: '3' }, out: { type: 'string' } } });
if (!values.dir) throw new Error('usage: bench-files-drive-reader.ts --dir DIR [--scale 1] [--seed tavya] [--runs 3]');
const dir = path.resolve(values.dir);
const home = path.join(dir, 'home');
fs.mkdirSync(home, { recursive: true });
const log = (line: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
const MiB = 1024 * 1024;

const store = await Store.create(path.join(home, 'karmax.db'));
const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
const objects = new LocalObjectStore(path.join(home, 'objects'));
const service = (cacheDir: string) => new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker,
  undefined, undefined, { objects, cacheDir });

// ── the installation and its data resource (made once) ──────────────────────
let projectId = await store.kvGet('bench:project');
if (!projectId) { projectId = (await store.createProject('Files reader bench')).id; await store.kvSet('bench:project', projectId); }
const project = (await store.getProject(projectId))!;
let attachmentId = await store.kvGet('bench:attachment');
if (!attachmentId) {
  attachmentId = (await store.createResourceAttachment({ organizationId: project.organizationId!, projectId, name: 'raw_data', driver: 'volume@1',
    target: { kind: 'path', path: 'raw_data' }, access: 'read', isolation: 'fork', source: {}, credentialHandles: [], publish: 'discard' })).id;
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
  corpus = buildCorpus({ dir, password: await repositoryPassword(broker, attachment, true), scale: Number(values.scale), seed: values.seed!, log });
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
  for (const name of ['a', 'b'] as const) {
    const revision = await store.saveResourceRevision({ attachmentId, ...setup.restic.revisionFields({ snapshot: corpus.snapshots[name], files: 0, bytes: 0, added: 0 }, repository),
      files: corpus.files, bytes: corpus.bytes, metadata: { bench: name } });
    await store.kvSet(`bench:revision:${name}`, revision.id);
  }
  await store.promoteResourceRevision(attachmentId, (await store.kvGet('bench:revision:a'))!, undefined);
  fs.writeFileSync(corpusFile, JSON.stringify(corpus));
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
const { a, b } = corpus.snapshots;
const bigSize = Math.round(5 * 1024 * MiB * corpus.scale);
const expectedTail = crypto.createHash('sha256').update(content(corpus.seed, corpus.folders.big, bigSize).subarray(bigSize - MiB)).digest('hex');

// Cold also means the disk: the kernel's page cache is dropped before each cold
// run where this user may (sudo without a password), so packs come off the disk
// as they would come off the object store, not out of RAM. Recorded in the report.
const pageCacheDropped = () => spawnSync('sudo', ['-n', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { stdio: 'ignore' }).status === 0;
let dropsPageCache = true;

// ── what is measured ────────────────────────────────────────────────────────
type Mode = 'binary' | 'native';
type Reads = ReturnType<typeof service>;
const filesOf = (resources: Reads) => new ProjectFiles({ store, resources, gitCredential: async () => ({}),
  workspaces: { project: async () => ({ repositories: [], resources: [{ id: attachment.id, name: 'raw_data', driver: 'volume@1', path: 'raw_data',
    shape: 'directory', access: 'read', revisionId: (await store.kvGet('bench:revision:a'))! }] }) as never } });
const measures: Record<string, (resources: Reads, mode: Mode) => Promise<string>> = {
  async list100k(resources) {
    const entries = (await resources.restic.treeAt(repository, a, corpus.folders.flat))!;
    return `${entries.length} entries`;
  },
  async tail(resources, mode) {
    const start = bigSize - MiB, hash = crypto.createHash('sha256');
    const opened = await resources.restic.open(repository, a, corpus.folders.big, { start, end: bigSize - 1 });
    // Through restic the stream starts at byte 0: read and drop what is before the range, as files/raw did.
    let offset = opened.offset;
    for await (const chunk of opened.stream) {
      const from = Math.max(0, start - offset);
      offset += chunk.length;
      if (from < chunk.length) hash.update(chunk.subarray(from));
    }
    await opened.done;
    const digest = hash.digest('hex');
    if (digest !== expectedTail) throw new Error(`${mode}: the tail read wrong bytes`);
    return 'sha256 ok';
  },
  async manifest(resources) {
    const manifest = await filesOf(resources).manifest(projectId!, `raw_data/${corpus.folders.offline}`, { data: true });
    return `${manifest.files.length} files, ${crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex').slice(0, 12)}`;
  },
  async diff8k(resources, mode) {
    if (mode === 'binary') {
      const changes = await resources.restic.changeSet(repository, a, b);
      return `${[...changes.files.values()].filter((op) => op === 'M').length} changed files`;
    }
    const reader = await resources.restic.native(repository);
    const [from, to] = await Promise.all([resources.restic.snapshotTree(repository, a), resources.restic.snapshotTree(repository, b)]);
    const changes = await diffTrees(reader, from, to);
    return `${changes.filter((change) => change.op === 'change').length} changed files`;
  },
};

const results: Record<string, Record<Mode, { cold: number[]; warm: number[]; result: string }>> = {};
const runs = Number(values.runs);
let native: { indexBytes: number; blobs: number; openMs: number } | undefined;
for (const mode of ['binary', 'native'] as Mode[]) {
  process.env.KARMAX_RESTIC_NATIVE = mode === 'native' ? '1' : '0';
  for (const [name, measure] of Object.entries(measures)) {
    const entry = (results[name] ??= {} as never)[mode] = { cold: [] as number[], warm: [] as number[], result: '' };
    for (let run = 0; run < runs; run++) {
      // Cold: a new service (no open repository, no index), an empty restic cache, nothing cached.
      forgetReads();
      const cacheDir = fs.mkdtempSync(path.join(home, 'restic-cache-'));
      const resources = service(cacheDir);
      dropsPageCache = pageCacheDropped() && dropsPageCache;
      let started = performance.now();
      entry.result = await measure(resources, mode);
      entry.cold.push(performance.now() - started);
      // Warm: the repository in use already (a listing of its root first), the measured trees not cached.
      await resources.restic.treeAt(repository, a, '');
      forgetReads();
      started = performance.now();
      const again = await measure(resources, mode);
      entry.warm.push(performance.now() - started);
      if (again !== entry.result) throw new Error(`${name} ${mode}: ${again} ≠ ${entry.result}`);
      if (mode === 'native' && !native) {
        const opening = performance.now();
        const reader = await service(fs.mkdtempSync(path.join(home, 'restic-cache-'))).restic.native(repository);
        native = { indexBytes: reader.indexBytes(), blobs: reader.blobCount, openMs: performance.now() - opening };
      }
      fs.rmSync(cacheDir, { recursive: true, force: true });
      log(`${name} ${mode} run ${run + 1}: cold ${entry.cold.at(-1)!.toFixed(0)} ms, warm ${entry.warm.at(-1)!.toFixed(0)} ms (${entry.result})`);
    }
  }
}
for (const [name, modes] of Object.entries(results))
  if (modes.binary.result !== modes.native.result) throw new Error(`${name}: restic gives ${modes.binary.result}, the native reader ${modes.native.result}`);

const median = (values: number[]) => { const sorted = [...values].sort((x, y) => x - y); return Math.round(sorted[Math.floor(sorted.length / 2)]!); };
const report = {
  benchmark: 'files-drive-reader', date: new Date().toISOString(), restic: RESTIC_VERSION, engine: RESTIC_ENGINE,
  host: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 1024 ** 3), node: process.version },
  corpus: { files: corpus.files, bytes: corpus.bytes, scale: corpus.scale, seed: corpus.seed, changedInB: corpus.changed.length,
    generator: 'scripts/files-drive-corpus.ts', store: 'local disk (LocalObjectStore), restic over the repository server on loopback' },
  cold: `a new service and restic cache${dropsPageCache ? ', the page cache dropped' : ' (page cache not dropped: no sudo)'}`,
  nativeIndex: native && { ...native, bytesPerBlob: Math.round(native.indexBytes / native.blobs) },
  runs,
  results: Object.fromEntries(Object.entries(results).map(([name, modes]) => [name, {
    result: modes.native.result,
    before: { coldMs: median(modes.binary.cold), warmMs: median(modes.binary.warm), allColdMs: modes.binary.cold.map(Math.round), allWarmMs: modes.binary.warm.map(Math.round) },
    after: { coldMs: median(modes.native.cold), warmMs: median(modes.native.warm), allColdMs: modes.native.cold.map(Math.round), allWarmMs: modes.native.warm.map(Math.round) },
  }])),
};
const out = values.out ?? path.join('benchmarks/results', `files-drive-reader-${report.date.slice(0, 10)}${corpus.scale === 1 ? '' : `-scale-${corpus.scale}`}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
await store.close();
