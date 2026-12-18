/** Recent and the file activity log at scale (wiki planned/files-drive D2, D7;
 * features/project-files § Recent): 1,000,000 activity rows over 50 projects
 * and 400 people and tasks, 100,000 opened-file rows, on SQLite and
 * PostgreSQL. Times each read the Files page makes (Recent's first and later
 * pages, a person with little history, one project's Recent, a file's
 * history, a folder's, the project's, opening a file) and prints each
 * query's plan.
 *
 * Usage: tsx benchmarks/files-recent.ts [--rows 1000000] [--postgres <url>] [--out <file.json>]
 * Without --postgres only SQLite runs (KARMAX_TEST_POSTGRES_URL is used when set). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import {
  fileHistory, insertFileActivity, projectActivity, recentFiles, recordOpen, type ActivityBatch,
} from '../src/store/file-activity.js';
import { pathHash } from '../src/domain/file-activity.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const ROWS = Number(arg('--rows') ?? 1_000_000);
const PROJECTS = 50;
const ACTORS = 400;
const OPENERS = 200;
const RUNS = 7;
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 100) / 100;
// A seeded generator: the same corpus on every run and both databases.
let seed = 0x9e3779b9;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) % 1_000_000) / 1_000_000; };
const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;

const projects = Array.from({ length: PROJECTS }, (_, i) => `proj_${String(i).padStart(2, '0')}`);
const actors = Array.from({ length: ACTORS }, (_, i) => (i < 300 ? `user:u${i}` : `task:t${i}`));
/** The measured person: an active one (an upload of 5,000 photos at one moment, and 15,000 more changes over the year). */
const HEAVY = 'user:u0';
/** Someone with a little history: 100 changes. */
const LIGHT = 'user:u1';
const START = Date.UTC(2026, 0, 1);
const YEAR = 365 * 86_400_000;

/** One version's changes: a few files in a folder (a save), or a batch. */
function* corpus(): Generator<ActivityBatch> {
  let written = 0, version = 0;
  const emit = (batch: ActivityBatch) => { written += batch.changes.length; version++; return batch; };
  // The heavy person's upload: 5,000 files at one moment, in one project.
  yield emit({ projectId: projects[3]!, place: 'resource_photos', version: `rev_upload`, at: START + YEAR - 86_400_000, actor: HEAVY, via: 'files',
    changes: Array.from({ length: 5_000 }, (_, i) => ({ path: `Camera/2026/IMG_${String(i).padStart(5, '0')}.HEIC`, op: 'add' as const, contentId: crypto.randomBytes(20).toString('hex'), size: 2_000_000 + i })) });
  for (let i = 0; i < 100; i++) yield emit(batch(LIGHT, i, 1));
  for (let i = 0; i < 3_000; i++) yield emit(batch(HEAVY, i, 5));
  while (written < ROWS) yield emit(batch(pick(actors.slice(2)), version, 1 + Math.floor(random() * 9)));
  function batch(actor: string, n: number, files: number): ActivityBatch {
    const projectId = actor === LIGHT ? projects[7]! : pick(projects);
    const folder = `folder-${Math.floor(random() * 200)}/sub-${Math.floor(random() * 20)}`;
    return { projectId, place: random() < 0.5 ? 'site' : `resource_${projectId}`, version: `v${version}`, previousVersion: version ? `v${version - 1}` : undefined,
      at: START + Math.floor(random() * YEAR), actor, via: actor.startsWith('task:') ? 'task' : 'files',
      changes: Array.from({ length: Math.min(files, ROWS - written || 1) }, (_, f) => ({ path: `${folder}/file-${n}-${f}.txt`, op: random() < 0.1 ? 'delete' as const : random() < 0.4 ? 'add' as const : 'change' as const,
        contentId: crypto.randomBytes(20).toString('hex'), size: Math.floor(random() * 1e7) })) };
  }
}

async function fill(store: Store): Promise<{ rows: number; seconds: number }> {
  const started = performance.now();
  seed = 0x9e3779b9;
  let rows = 0;
  let pending: ActivityBatch[] = [];
  const flush = async () => { const batches = pending; pending = []; await store.db.transaction(async () => { for (const batch of batches) rows += await insertFileActivity(store.db, batch); }); };
  for (const batch of corpus()) { pending.push(batch); if (pending.reduce((n, b) => n + b.changes.length, 0) >= 5_000) await flush(); }
  await flush();
  // Opened files: 500 for each of 200 people (the newest-500 bound), the measured person included.
  for (let person = 0; person < OPENERS; person++) {
    const personId = `user:u${person}`;
    const values: unknown[] = [];
    for (let i = 0; i < 500; i++) {
      const filePath = `folder-${Math.floor(random() * 200)}/sub-${Math.floor(random() * 20)}/opened-${i}.txt`;
      values.push(personId, pick(projects), 'site', pathHash(filePath), filePath, START + Math.floor(random() * YEAR));
    }
    for (let at = 0; at < values.length; at += 6 * 250) {
      const slice = values.slice(at, at + 6 * 250);
      await store.db.prepare(`INSERT INTO file_opens (personId, projectId, place, pathHash, path, at) VALUES ${Array.from({ length: slice.length / 6 }, () => '(?, ?, ?, ?, ?, ?)').join(', ')}
        ON CONFLICT DO NOTHING`).run(...slice);
    }
  }
  if (store.db.dialect === 'postgres') await store.db.exec('ANALYZE file_activity; ANALYZE file_opens;');
  else await store.db.exec('ANALYZE;');
  return { rows, seconds: Math.round((performance.now() - started) / 100) / 10 };
}

async function time(run: () => Promise<unknown>): Promise<{ median: number; first: number }> {
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) { const start = performance.now(); await run(); times.push(performance.now() - start); }
  return { median: ms(median(times)), first: ms(times[0]!) };
}

async function plan(store: Store, sql: string, params: unknown[]): Promise<string> {
  if (store.db.dialect === 'postgres') {
    const rows = await store.db.prepare(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) ${sql}`).all(...params) as Array<Record<string, string>>;
    return rows.map((row) => Object.values(row)[0]).join('\n');
  }
  const rows = await store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join('\n');
}

async function measure(name: string, store: Store) {
  console.log(`\n${name}: filling ${ROWS.toLocaleString('en')} rows…`);
  const filled = await fill(store);
  console.log(`  filled ${filled.rows.toLocaleString('en')} rows in ${filled.seconds} s`);
  const db = store.db;
  const recent = (actor: string, options: { projects?: readonly string[]; limit?: number; after?: { at: number; key: string } } = {}) =>
    recentFiles(db, actor, { projects: options.projects ?? projects, limit: options.limit ?? 20, ...(options.after ? { after: options.after } : {}), readable: () => true });
  const first = await recent(HEAVY);
  const second = await recent(HEAVY, { after: first.next! });
  const timings = {
    'Recent, first page (20), active person, 50 projects': await time(() => recent(HEAVY)),
    'Recent, second page': await time(() => recent(HEAVY, { after: first.next! })),
    'Recent, page 3 (inside the 5,000-file upload)': await time(() => recent(HEAVY, { after: second.next! })),
    'Recent, 5 rows (the Files root)': await time(() => recent(HEAVY, { limit: 5 })),
    'Recent, person with 100 changes': await time(() => recent(LIGHT)),
    'Recent, one project': await time(() => recent(HEAVY, { projects: [projects[11]!] })),
    'Open a file (upsert + keep newest 500)': await time(() => recordOpen(db, { personId: HEAVY, projectId: projects[1]!, place: 'site', path: `opened/${Math.random()}.txt`, at: Date.now() })),
    "A file's history": await time(() => fileHistory(db, projects[3]!, 'resource_photos', 'Camera/2026/IMG_00042.HEIC', { limit: 50 })),
    "The project's activity (50 rows)": await time(() => projectActivity(db, projects[5]!, { limit: 50 })),
    "A folder's activity (50 rows)": await time(() => projectActivity(db, projects[5]!, { limit: 50, place: 'site', folder: 'folder-10' })),
    'Write one version of 1,000 rows': await time(async () => { const v = crypto.randomBytes(6).toString('hex'); await db.transaction(() => insertFileActivity(db, { projectId: projects[9]!, place: 'site', version: v, at: Date.now(), actor: HEAVY, via: 'files',
      changes: Array.from({ length: 1_000 }, (_, i) => ({ path: `bulk/${v}/${i}.txt`, op: 'add' as const, size: i })) })); }),
  };
  const inProjects = `projectId IN (${projects.map(() => '?').join(', ')})`;
  const plans = {
    'Recent: changes by the person (actor, at)': await plan(store, `SELECT * FROM file_activity WHERE actor = ? AND at < ? AND ${inProjects} ORDER BY at DESC LIMIT ?`, [HEAVY, Number.MAX_SAFE_INTEGER, ...projects, 40]),
    'Recent: opens by the person (personId, at)': await plan(store, `SELECT projectId, place, path, at FROM file_opens WHERE personId = ? AND at < ? AND ${inProjects} ORDER BY at DESC LIMIT ?`, [HEAVY, Number.MAX_SAFE_INTEGER, ...projects, 40]),
    'Recent: a newer touch of the file': await plan(store, 'SELECT 1 AS found FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND at > ? AND actor = ? LIMIT 1', [projects[3], 'resource_photos', pathHash('Camera/2026/IMG_00042.HEIC'), 0, HEAVY]),
    "Recent and history: a file's last change": await plan(store, 'SELECT * FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND at < ? ORDER BY at DESC LIMIT ?', [projects[3], 'resource_photos', pathHash('Camera/2026/IMG_00042.HEIC'), Number.MAX_SAFE_INTEGER, 1]),
    "The project's activity (projectId, at)": await plan(store, 'SELECT * FROM file_activity WHERE projectId = ? AND at < ? ORDER BY at DESC LIMIT ?', [projects[5], Number.MAX_SAFE_INTEGER, 50]),
    'Trash: deletions (projectId, op, at)': await plan(store, "SELECT * FROM file_activity WHERE projectId = ? AND op = 'delete' AND at < ? ORDER BY at DESC LIMIT ?", [projects[5], Number.MAX_SAFE_INTEGER, 50]),
  };
  const firstRows = first.rows.length;
  console.log(`  Recent's first page: ${firstRows} rows; newest ${new Date(first.rows[0]?.at ?? 0).toISOString()}`);
  for (const [label, value] of Object.entries(timings)) console.log(`  ${label.padEnd(52)} median ${String(value.median).padStart(8)} ms   first ${String(value.first).padStart(8)} ms`);
  for (const [label, text] of Object.entries(plans)) console.log(`  ── ${label}\n${text.split('\n').map((line) => `     ${line}`).join('\n')}`);
  return { filled, timings, plans };
}

const results: Record<string, unknown> = { rows: ROWS, projects: PROJECTS, actors: ACTORS, openers: OPENERS, runs: RUNS, date: new Date().toISOString(),
  machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 1024 ** 3) } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-recent-'));
try {
  const sqlite = await Store.create(path.join(dir, 'bench.db'));
  results.SQLite = await measure('SQLite', sqlite);
  await sqlite.close();
  if (postgresUrl) {
    const schema = `files_recent_${crypto.randomBytes(4).toString('hex')}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const version = (await admin.query('SHOW server_version')).rows[0].server_version;
    try {
      const url = new URL(postgresUrl);
      url.searchParams.set('options', `-c search_path=${schema}`);
      const store = await Store.create(url.toString());
      results.PostgreSQL = { version, ...await measure(`PostgreSQL ${version}`, store) };
      await store.close();
    } finally { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`); console.log(`\nwrote ${out}`); }
