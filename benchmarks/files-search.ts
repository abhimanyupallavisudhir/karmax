/** Search in Files at pramana's size (wiki planned/files-drive D10;
 * features/project-files § Search): the name index holding pramana's raw_data
 * layout (1,600,026 files in 42,000 folders, scripts/files-drive-corpus.ts's
 * paths) beside 1,000,000 files of 50 other projects, on PostgreSQL and
 * SQLite. Times each kind of query p50/p95 over 51 runs (exact, prefix and
 * substring names, rare and very common; a path; a two-letter query; a
 * folder's scope; the organization's 51 projects; contents), the index's size,
 * and the write-time cost of a version's rows (1 file, 1,000 files) with the
 * index applying them against without. Prints and saves every plan.
 *
 * Usage: tsx benchmarks/files-search.ts [--postgres <url>] [--no-sqlite] [--others 1000000] [--out <file.json>] */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { insertFileActivity } from '../src/store/file-activity.js';
import { Folders, notePlace, putEntries, putFileText, searchIndex, sharedTrigrams, updatePlace, type SearchArea } from '../src/store/file-search.js';
import { normalQuery, parentOf, nameOf } from '../src/domain/file-search.js';
import { batches } from '../scripts/files-drive-corpus.js';
import { forEachConcurrent } from '../src/util/async-batch.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const OTHERS = Number(arg('--others') ?? 1_000_000);
const OTHER_PROJECTS = 50;
const RUNS = 51;
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const sqliteToo = !process.argv.includes('--no-sqlite');

const quantile = (values: number[], q: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!; };
const ms = (value: number) => Math.round(value * 100) / 100;
let seed = 0x9e3779b9;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) % 1_000_000) / 1_000_000; };
const NOW = Date.UTC(2026, 11, 14);
const TWO_YEARS = 2 * 365 * 86_400_000;
const hex = (n: number) => crypto.createHash('sha256').update(String(n)).digest('hex');
const WORDS = ['report', 'budget', 'invoice', 'notes', 'draft', 'plan', 'readme', 'index', 'main', 'test', 'data', 'photo', 'scan', 'meeting', 'design', 'spec', 'q3', 'final', 'summary', 'chart'];
const EXTS = ['md', 'pdf', 'csv', 'json', 'ts', 'py', 'png', 'jpg', 'docx', 'txt'];

async function seedPlace(store: Store, projectId: string, place: string, files: Iterable<{ path: string; size: number }>, log: (line: string) => void) {
  const db = store.db;
  await notePlace(db, { projectId, place, kind: 'data' });
  const folders = new Folders(db, projectId, place);
  const byFolder = new Map<string, Array<{ name: string; size: number }>>();
  let count = 0;
  const flush = async () => {
    await db.transaction(async () => {
      for (const [folder, entries] of byFolder) {
        const id = await folders.ensure(folder, NOW - Math.floor(random() * TWO_YEARS));
        await putEntries(db, projectId, id, entries.map((entry) => ({ name: entry.name, kind: 'file' as const, size: entry.size,
          modified: NOW - Math.floor(random() * TWO_YEARS), source: `d-${hex(count++)}` })));
      }
    });
    byFolder.clear();
  };
  let pending = 0;
  for (const file of files) {
    const folder = parentOf(file.path);
    const list = byFolder.get(folder) ?? [];
    list.push({ name: nameOf(file.path), size: file.size });
    byFolder.set(folder, list);
    if (++pending >= 5_000) { await flush(); pending = 0; if (count % 200_000 < 5_000) log(`  ${projectId}: ${count.toLocaleString()} files`); }
  }
  await flush();
  await updatePlace(db, projectId, place, { state: 'ready', version: 'v1' });
  return count;
}

function* corpusPaths() { for (const batch of batches(1, 'tavya', 0.001)) yield* batch.files; }
function* otherPaths(n: number) {
  for (let i = 0; i < n; i++) {
    const depth = 1 + Math.floor(random() * 3);
    const folders = Array.from({ length: depth }, () => WORDS[Math.floor(random() * WORDS.length)]!);
    yield { path: `${folders.join('/')}/${WORDS[Math.floor(random() * WORDS.length)]}-${i}.${EXTS[Math.floor(random() * EXTS.length)]}`, size: 1_000 + Math.floor(random() * 1e6) };
  }
}

interface Measure { name: string; query: string; p50: number; p95: number; results: number; partial?: boolean; tiers?: string }

async function run(name: 'SQLite' | 'PostgreSQL', store: Store, cleanup: () => Promise<void>) {
  const log = (line: string) => console.error(`[${name} ${new Date().toISOString().slice(11, 19)}] ${line}`);
  const db = store.db;
  await store.claimPersonalOrganization('bench');
  const pramana = await store.createProject('pramana');
  const organizationId = pramana.organizationId ?? 'org_personal';
  const started = performance.now();
  const files = await seedPlace(store, pramana.id, 'raw_data', corpusPaths(), log);
  log(`pramana: ${files.toLocaleString()} files in ${((performance.now() - started) / 1000).toFixed(0)} s`);
  const others: string[] = [];
  seed = 0x12345;
  for (let p = 0; p < OTHER_PROJECTS; p++) {
    const project = await store.createProject(`other-${p}`);
    others.push(project.id);
    await seedPlace(store, project.id, `data_${p}`, otherPaths(Math.floor(OTHERS / OTHER_PROJECTS)), () => {});
  }
  log(`others: ${OTHERS.toLocaleString()} files in ${OTHER_PROJECTS} projects (${((performance.now() - started) / 1000).toFixed(0)} s in all)`);
  // Contents: 20,000 texts of the organization (a repository's worth), 200 holding "kestrel".
  for (let i = 0; i < 20_000; i += 500) await db.transaction(async () => {
    for (let j = i; j < i + 500; j++) await putFileText(db, { organizationId, source: `d-${hex(j)}`, extractor: 'text',
      text: `${WORDS[j % WORDS.length]} line ${j} ${j % 100 === 0 ? 'kestrel sighting' : 'nothing special'} ${'lorem ipsum dolor sit amet '.repeat(40)}` });
  });
  if (name === 'PostgreSQL') await db.exec('VACUUM ANALYZE file_index_entries; VACUUM ANALYZE file_index_folders; VACUUM ANALYZE file_texts');
  else await db.exec('ANALYZE');

  const whole: SearchArea[] = [{ place: 'raw_data', folder: '' }];
  const queries: Array<{ name: string; query: string; areas?: SearchArea[]; contents?: boolean }> = [
    { name: 'exact, rare (1 file)', query: 'bottom.txt' },
    { name: 'exact, common (40,000 files named page-07.bin)', query: 'page-07.bin' },
    { name: 'prefix, rare', query: 'file-04217' },
    { name: 'prefix, common (1.5M names start "page-")', query: 'page-' },
    { name: 'substring, rare', query: '04217' },
    { name: 'substring, common ("age-0": 1.2M)', query: 'age-0' },
    { name: 'path (folder part)', query: 'offline/folder-123' },
    { name: 'path, no match by name ("b17/v03")', query: 'b17/v03' },
    { name: 'two letters ("07")', query: '07' },
    { name: 'no match', query: 'zebra-crossing' },
    { name: 'scoped to sources/s12 (37,000 files), common', query: 'page-1', areas: [{ place: 'raw_data', folder: 'sources/s12' }] },
    { name: 'contents (one word, 200 of 20,000 texts) + names', query: 'kestrel', contents: true },
  ];
  const measures: Measure[] = [];
  for (const q of queries) {
    const times: number[] = [];
    let last: Awaited<ReturnType<typeof searchIndex>> | undefined;
    for (let i = 0; i < RUNS + 3; i++) {
      const t = performance.now();
      last = await searchIndex(db, { projectId: pramana.id, organizationId, areas: q.areas ?? whole, query: normalQuery(q.query), limit: 30, ...(q.contents ? { contents: true } : {}) });
      if (i >= 3) times.push(performance.now() - t);
    }
    const tiers = [...new Set(last!.hits.map((hit) => hit.tier))].join(',');
    measures.push({ name: q.name, query: q.query, p50: ms(quantile(times, 0.5)), p95: ms(quantile(times, 0.95)), results: last!.hits.length,
      ...(last!.partial ? { partial: true } : {}), tiers });
    log(`${q.name}: p50 ${ms(quantile(times, 0.5))} ms, p95 ${ms(quantile(times, 0.95))} ms (${last!.hits.length} results ${tiers}${last!.partial ? ', partial' : ''})`);
  }
  // The organization's search: 51 projects, 4 at a time, as the service runs it.
  for (const query of ['report', 'page-07.bin', 'zebra-crossing']) {
    const times: number[] = [];
    const projects = [pramana.id, ...others];
    for (let i = 0; i < 21 + 2; i++) {
      const t = performance.now();
      const shared = sharedTrigrams(db);
      await forEachConcurrent(projects, async (projectId) => {
        await searchIndex(db, { projectId, organizationId, areas: [{ place: projectId === pramana.id ? 'raw_data' : `data_${others.indexOf(projectId)}`, folder: '' }], query: normalQuery(query), limit: 30,
          ...(shared ? { shared } : {}) });
      }, 4);
      if (i >= 2) times.push(performance.now() - t);
    }
    measures.push({ name: `organization: 51 projects, "${query}"`, query, p50: ms(quantile(times, 0.5)), p95: ms(quantile(times, 0.95)), results: -1 });
    log(`organization "${query}": p50 ${ms(quantile(times, 0.5))} ms, p95 ${ms(quantile(times, 0.95))} ms`);
  }

  // Write-time: a version's rows through insertFileActivity, the index applying them (ready) or not (stale: only its check).
  const write: Record<string, { withIndex: number; without: number; perFileWith: number; perFileWithout: number }> = {};
  for (const size of [1, 1_000]) {
    const timed = async (state: 'ready' | 'stale', runs: number) => {
      const times: number[] = [];
      for (let i = 0; i < runs; i++) {
        const place = `w_${state}_${size}`;
        await notePlace(db, { projectId: pramana.id, place, kind: 'data' });
        await updatePlace(db, pramana.id, place, { state, version: `v${i}` });
        const changes = Array.from({ length: size }, (_, n) => ({ path: `inbox/r${i}/file-${n}.dat`, op: 'add' as const, size: 100, contentId: hex(i * 10_000 + n) }));
        const t = performance.now();
        await db.transaction(() => insertFileActivity(db, { projectId: pramana.id, place, version: `v${i + 1}`, previousVersion: `v${i}`, at: NOW, actor: 'user:bench', via: 'files', changes }));
        times.push(performance.now() - t);
      }
      return quantile(times, 0.5);
    };
    const runs = size === 1 ? 101 : 11;
    const without = await timed('stale', runs), withIndex = await timed('ready', runs);
    write[`${size} file${size === 1 ? '' : 's'}`] = { withIndex: ms(withIndex), without: ms(without), perFileWith: ms(withIndex / size), perFileWithout: ms(without / size) };
    log(`write ${size}: ${ms(without)} ms without the index, ${ms(withIndex)} ms with (+${ms((withIndex - without) / size)} ms a file)`);
  }

  // Size.
  let sizes: Record<string, number> = {};
  if (name === 'PostgreSQL') {
    const rows = await db.prepare(`SELECT c.relname AS name, pg_relation_size(c.oid) AS bytes FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace
      AND (c.relname LIKE 'file_index%' OR c.relname LIKE 'idx_file_index%' OR c.relname LIKE 'file_texts%' OR c.relname LIKE 'idx_file_texts%')`).all() as Array<{ name: string; bytes: number }>;
    const toast = await db.prepare(`SELECT COALESCE(SUM(pg_total_relation_size(c.oid) - pg_relation_size(c.oid) - pg_indexes_size(c.oid)), 0) AS bytes FROM pg_class c
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'file_%'`).get() as { bytes: number };
    sizes = Object.fromEntries(rows.map((row) => [row.name, Number(row.bytes)]));
    sizes.toast = Number(toast.bytes);
  } else {
    try {
      const rows = await db.prepare(`SELECT name, SUM(pgsize) AS bytes FROM dbstat WHERE name LIKE '%file_index%' OR name LIKE '%file_texts%' GROUP BY name`).all() as Array<{ name: string; bytes: number }>;
      sizes = Object.fromEntries(rows.map((row) => [row.name, Number(row.bytes)]));
    } catch { sizes = {}; }
  }
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  log(`index size: ${(total / 1e6).toFixed(0)} MB for ${(files + OTHERS).toLocaleString()} files (${(total / (files + OTHERS)).toFixed(0)} B a file)`);

  // Plans of the common substring tier and the exact one.
  const plans: Record<string, string> = {};
  if (name === 'PostgreSQL') {
    for (const [label, sql, params] of [
      ['substring rare (candidates)', `SELECT e.id FROM file_index_entries e JOIN file_index_folders f ON f.id = e.folderId WHERE e.projectId = $1 AND f.projectId = $1 AND e.nameKey LIKE '%04217%' AND (f.place = 'raw_data') LIMIT 2001`, [pramana.id]],
      ['exact common (candidates)', `SELECT e.id FROM file_index_entries e JOIN file_index_folders f ON f.id = e.folderId WHERE e.projectId = $1 AND f.projectId = $1 AND e.nameKey = 'page-07.bin' AND (f.place = 'raw_data') LIMIT 2001`, [pramana.id]],
      ['walk window bound', `SELECT modified, id FROM file_index_entries WHERE projectId = $1 ORDER BY modified DESC, id DESC LIMIT 1 OFFSET 19999`, [pramana.id]],
    ] as Array<[string, string, unknown[]]>) {
      const rows = await db.prepare(`EXPLAIN (ANALYZE, BUFFERS) ${sql.replace(/\$1/g, '?')}`).all(...sql.match(/\$1/g)!.map(() => params[0])) as Array<Record<string, unknown>>;
      plans[label] = rows.map((row) => String(Object.values(row)[0])).join('\n');
    }
  }
  await cleanup();
  return { files: files + OTHERS, pramanaFiles: files, measures, write, sizes, totalBytes: total, plans };
}

const results: Record<string, unknown> = { date: new Date().toISOString(), host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`, runs: RUNS };
if (postgresUrl) {
  const schema = `bench_search_${crypto.randomBytes(4).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { return await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  const version = (await admin('SHOW server_version')).rows[0].server_version;
  const url = new URL(postgresUrl); url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  results.postgres = { version, ...await run('PostgreSQL', store, async () => { await store.close(); await admin(`DROP SCHEMA ${schema} CASCADE`); }) };
}
if (sqliteToo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-search-'));
  const store = await Store.create(path.join(dir, 'bench.db'));
  results.sqlite = await run('SQLite', store, async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
}
const target = out ?? path.join(import.meta.dirname, 'results', `files-search-${new Date().toISOString().slice(0, 10)}.json`);
fs.writeFileSync(target, `${JSON.stringify(results, null, 2)}\n`);
console.error(`wrote ${target}`);
