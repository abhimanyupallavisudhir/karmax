/** Search's one-time walk of a pramana-sized data resource (wiki
 * planned/files-drive D10; features/project-files § Search): the name index
 * filled from the native tree listing (A1) of scripts/files-drive-corpus.ts's
 * repository — 1,600,026 files, 42,000 folders — slice by slice as the
 * indexer runs it, stopped half way and resumed by a new indexer (a restart),
 * then a catch-up to snapshot `b` (8,000 files changed) from its tree diff.
 * PostgreSQL and SQLite; the walk unthrottled (its rate) and, for the record,
 * what the default throttle (KARMAX_FILE_INDEX_RATE, DEFAULT_INDEX_RATE) makes of it.
 *
 * The corpus is built and adopted by bench-files-drive-writer.ts --build-only:
 *   npx tsx scripts/bench-files-drive-writer.ts --dir /data/bench --bytes 0.001 --build-only
 *   npx tsx benchmarks/files-search-backfill.ts --dir /data/bench [--postgres <url>] [--out <file.json>] */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { DEFAULT_INDEX_RATE, FilesIndexer } from '../src/platform/files-search.js';
import { countPlace, indexedPlace, notePlace, updatePlace } from '../src/store/file-search.js';
import type { Corpus } from '../scripts/files-drive-corpus.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const dir = path.resolve(arg('--dir') ?? '');
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
if (!fs.existsSync(path.join(dir, 'corpus.json'))) throw new Error('build the corpus first: scripts/bench-files-drive-writer.ts --dir DIR --build-only');
process.env.KARMAX_RESTIC_NATIVE = '1';
const home = path.join(dir, 'home');
const corpus = JSON.parse(fs.readFileSync(path.join(dir, 'corpus.json'), 'utf8')) as Corpus;
const source = await Store.create(path.join(home, 'karmax.db'));
const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
const objects = new LocalObjectStore(path.join(home, 'objects'));
const resources = new ProjectResourceService(source, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker, undefined, undefined,
  { objects, cacheDir: path.join(home, 'restic-cache-search') });
const attachment = (await source.getResourceAttachment((await source.kvGet('bench:attachment'))!))!;
const revisionA = (await source.getResourceRevision((await source.kvGet('bench:revision:a'))!))!;
const log = (line: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

async function run(name: string, store: Store, cleanup: () => Promise<void>) {
  // The resource as this database knows it: the same attachment and version.
  await store.claimPersonalOrganization('bench');
  const project = await store.createProject('pramana');
  const { currentRevisionId: _current, ...fresh } = attachment;
  await store.createResourceAttachment({ ...fresh, projectId: project.id, organizationId: project.organizationId ?? attachment.organizationId });
  const a = await store.saveResourceRevision({ attachmentId: attachment.id, engine: revisionA.engine, sealedRef: revisionA.sealedRef, rootDigest: revisionA.rootDigest,
    bytes: revisionA.bytes, files: revisionA.files, ...(revisionA.storageLocationId ? { storageLocationId: revisionA.storageLocationId } : {}) } as any);
  await store.promoteResourceRevision(attachment.id, a.id, undefined);
  const layout = async () => ({ checkouts: [], mounts: [{ id: attachment.id, segments: ['raw_data'], name: 'raw_data', shape: 'directory' as const }] });
  const indexer = (rate = 0) => new FilesIndexer({ store, activity: { layout } as any, restic: resources.restic, rate });
  await notePlace(store.db, { projectId: project.id, place: attachment.id, kind: 'data' });
  // The walk, a slice (≤ 5 s) at a time; half way a new indexer takes over, as after a restart.
  const started = performance.now();
  let slices = 0, resumedAt = 0;
  let current = indexer();
  for (;;) {
    const place = (await indexedPlace(store.db, project.id, attachment.id))!;
    if (place.state === 'ready') break;
    await current.indexPlace(place);
    slices++;
    if (!resumedAt && place.files > corpus.files / 2) { resumedAt = place.files; current = indexer(); log(`${name}: a new indexer resumes after ${place.files.toLocaleString()} files (cursor ${place.cursor})`); }
    if (slices % 5 === 0) log(`${name}: ${place.files.toLocaleString()} files, ${((performance.now() - started) / 1000).toFixed(0)} s`);
  }
  const seconds = (performance.now() - started) / 1000;
  const counted = await countPlace(store.db, project.id, attachment.id);
  log(`${name}: walked ${counted.files.toLocaleString()} files, ${counted.folders.toLocaleString()} folders in ${seconds.toFixed(1)} s (${Math.round(counted.files / seconds).toLocaleString()} files/s), ${slices} slices`);
  // A catch-up: snapshot b (8,000 files changed) as the next version, from its tree diff.
  const fieldsB = resources.restic.revisionFields({ snapshot: corpus.snapshots.b, files: 0, bytes: 0, added: 0 }, resources.restic.repository(attachment, undefined));
  const b = await store.saveResourceRevision({ attachmentId: attachment.id, ...fieldsB, files: corpus.files, bytes: corpus.bytes, parentRevisionId: a.id } as any);
  await store.promoteResourceRevision(attachment.id, b.id, a.id);
  await updatePlace(store.db, project.id, attachment.id, { state: 'stale' });
  const t = performance.now();
  await indexer().indexPlace((await indexedPlace(store.db, project.id, attachment.id))!);
  const catchUp = (performance.now() - t) / 1000;
  const after = await indexedPlace(store.db, project.id, attachment.id);
  log(`${name}: caught up to b (8,000 changed) in ${catchUp.toFixed(2)} s, state ${after?.state}`);
  await cleanup();
  return { files: counted.files, folders: counted.folders, seconds: Math.round(seconds * 10) / 10, filesPerSecond: Math.round(counted.files / seconds), slices,
    resumedAfter: resumedAt, idempotent: counted.files === corpus.files, catchUpSeconds: Math.round(catchUp * 100) / 100, readyAfterCatchUp: after?.state === 'ready',
    throttledEstimateSeconds: Math.round((counted.files + counted.folders) / DEFAULT_INDEX_RATE) };
}

const results: Record<string, unknown> = { date: new Date().toISOString(), host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`,
  corpus: { files: corpus.files, bytesScale: corpus.bytesScale ?? 1 } };
if (postgresUrl) {
  const schema = `bench_backfill_${crypto.randomBytes(4).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { return await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl); url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  results.postgres = { version: (await admin('SHOW server_version')).rows[0].server_version, ...await run('PostgreSQL', store, async () => { await store.close(); await admin(`DROP SCHEMA ${schema} CASCADE`); }) };
}
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-backfill-'));
  const store = await Store.create(path.join(tmp, 'index.db'));
  results.sqlite = await run('SQLite', store, async () => { await store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
}
await source.close();
const target = out ?? path.join(import.meta.dirname, 'results', `files-search-backfill-${new Date().toISOString().slice(0, 10)}.json`);
fs.writeFileSync(target, `${JSON.stringify(results, null, 2)}\n`);
console.error(`wrote ${target}`);
