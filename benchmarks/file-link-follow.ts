/** What following a Latest link's file costs per serve (review of #1368, item
 * 4b; wiki features/project-files § Sharing, "Latest links follow their file";
 * src/platform/file-link-follow.ts), at a log the size pramana's data makes.
 *
 * `file_activity` gets 3,010,000 rows: 1,600,000 adds of one project's data
 * (corpus/vNN/pNN/fNNNN.txt), 400,000 edits of 40,000 of them, 5,000 renames,
 * 5,000 deletes and 1,000,000 rows of 2,000 other projects. Then the backfill
 * of old moves (`backfillFromPathHash`, as at boot) is timed, and `followLink`
 * itself, per serve: a link with nothing new since its cursor (the steady
 * state), one whose file was edited, renamed or deleted since (its first serve
 * after), with each lookup's plan.
 *
 * Usage: tsx benchmarks/file-link-follow.ts [--rows 3010000] [--postgres <url>] [--out <file.json>]
 * Without --postgres only SQLite runs (KARMAX_TEST_POSTGRES_URL is used when set). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { backfillFromPathHash, insertFileActivity, FROM_PATH_HASH_DONE } from '../src/store/file-activity.js';
import { pathHash } from '../src/domain/file-activity.js';
import { createFileLink, fileLinkById } from '../src/store/file-shares.js';
import { followLink, type FollowDeps } from '../src/platform/file-link-follow.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const SCALE = Number(arg('--rows') ?? 3_010_000) / 3_010_000;
const FILES = Math.round(1_600_000 * SCALE), EDITS = Math.round(400_000 * SCALE), OTHERS = Math.round(1_000_000 * SCALE);
const RUNS = 400;
const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;
const ms = (value: number) => Math.round(value * 1000) / 1000;
const PROJECT = 'proj_pramana', PLACE = 'att_corpus';
const file = (n: number) => `corpus/v${Math.floor(n / 16_000)}/p${Math.floor(n / 160) % 100}/f${n % 160}.txt`;

async function measure(name: string, store: Store) {
  const db = store.db;
  // Filled by the database itself (a recursive series), paths hashed as the log hashes them only where a link looks.
  const started = performance.now();
  const series = (count: number) => `WITH RECURSIVE g(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM g WHERE n < ${count - 1})`;
  const fill = async (count: number, select: string) => {
    for (let from = 0; from < count; from += 200_000) {
      const size = Math.min(200_000, count - from);
      await db.prepare(`INSERT INTO file_activity (id, projectId, place, path, pathHash, op, fromPath, fromPathHash, kind, version, at, actor, via)
        ${series(size)} ${select.replaceAll('N', `(n + ${from})`)}`).run();
    }
  };
  const text = (expression: string) => db.dialect === 'postgres' ? `CAST(${expression} AS TEXT)` : expression;
  await fill(FILES, `SELECT 'fa_' || ${text('N')}, '${PROJECT}', '${PLACE}', 'corpus/' || ${text('N')}, 'h' || ${text('N')}, 'add', NULL, NULL, 'file', 'rev_1', 1700000000000 + N, 'task:t1', 'task' FROM g`);
  await fill(EDITS, `SELECT 'fc_' || ${text('N')}, '${PROJECT}', '${PLACE}', 'corpus/' || ${text(`N % ${Math.max(1, Math.round(40_000 * SCALE))}`)}, 'h' || ${text(`N % ${Math.max(1, Math.round(40_000 * SCALE))}`)}, 'change', NULL, NULL, 'file', 'rev_c' || ${text('N / 1000')}, 1710000000000 + N, 'task:t2', 'task' FROM g`);
  await fill(5_000, `SELECT 'fm_' || ${text('N')}, '${PROJECT}', '${PLACE}', 'corpus/moved/m' || ${text('N')}, 'm' || ${text('N')}, 'move', 'corpus/old/m' || ${text('N')}, NULL, 'file', 'rev_m', 1720000000000 + N, 'user:u', 'files' FROM g`);
  await fill(5_000, `SELECT 'fd_' || ${text('N')}, '${PROJECT}', '${PLACE}', 'corpus/gone/d' || ${text('N')}, 'd' || ${text('N')}, 'delete', NULL, NULL, 'file', 'rev_d', 1720000100000 + N, 'user:u', 'files' FROM g`);
  await fill(OTHERS, `SELECT 'fo_' || ${text('N')}, 'proj_' || ${text('N % 2000')}, 'site', 'src/f' || ${text('N')}, 'o' || ${text('N')}, 'add', NULL, NULL, 'file', 'c' || ${text('N')}, 1700000000000 + N, 'user:u', 'files' FROM g`);
  const fillSeconds = (performance.now() - started) / 1000;
  if (db.dialect === 'postgres') await db.exec('ANALYZE file_activity');
  const rows = Number((await db.prepare('SELECT COUNT(*) AS n FROM file_activity').get() as { n: number }).n);

  // As a log written before the column: the backfill of old moves, as at boot.
  await db.prepare('UPDATE file_activity SET fromPathHash = NULL WHERE fromPathHash IS NOT NULL').run();
  await db.exec('DROP INDEX IF EXISTS idx_file_activity_from');
  await store.kvDelete(FROM_PATH_HASH_DONE);
  const backfill = await backfillFromPathHash(db, store, { pauseMs: 5 });

  // The links: the history of their files written as the log writes it (real path hashes).
  const at = 1730000000000;
  const link = async (path: string, history: Array<{ op: 'change' | 'move' | 'delete'; to?: string }>) => {
    const made = (await createFileLink(db, { projectId: PROJECT, path: `data/${path}`, kind: 'latest', nodeKind: 'file', data: true, createdAt: at, createdBy: 'user:u' })).link;
    let current = path;
    for (const [i, change] of history.entries()) {
      const version = `rev_${crypto.randomBytes(6).toString('hex')}`;
      const row = change.op === 'move' ? { path: change.to!, op: 'move' as const, fromPath: current, kind: 'file' as const } : { path: current, op: change.op, kind: 'file' as const };
      await insertFileActivity(db, { projectId: PROJECT, place: PLACE, version, at: at + 1 + i, actor: 'user:u', via: 'task', changes: [row] });
      if (change.op === 'move') current = change.to!;
    }
    return made.id;
  };
  const deps: FollowDeps = { db, kv: store,
    locate: async (_project, filesPath) => ({ info: { kind: 'data', place: PLACE, segments: ['data'], name: 'corpus', shape: 'directory' }, inside: filesPath.replace(/^data\//, '') }),
    presentAt: async () => 'there' };
  const time = async (label: string, ids: () => Promise<string>, reset: boolean) => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const id = await ids();
      if (reset) await db.prepare('UPDATE file_links SET followPath = NULL, followAt = NULL, endedAt = NULL, endedWhy = NULL WHERE id = ?').run(id);
      const current = (await fileLinkById(db, id)) ?? { ...(await db.prepare('SELECT * FROM file_links WHERE id = ?').get(id) as any), kind: 'latest' };
      const t = performance.now();
      await followLink(deps, current);
      if (i >= 50) times.push(performance.now() - t);
    }
    return { [label]: { p50: ms(quantile(times, 0.5)), p95: ms(quantile(times, 0.95)) } };
  };
  const steady = await Promise.all(Array.from({ length: 20 }, (_, i) => link(file(i * 997 % FILES), [])));
  const edited = await link(file(17), [{ op: 'change' }, { op: 'change' }, { op: 'change' }]);
  const renamed = await link(file(23), [{ op: 'move', to: 'corpus/renamed/x.txt' }]);
  const deleted = await link(file(29), [{ op: 'delete' }]);
  let next = 0;
  const serves = {
    ...(await time('nothing new since its cursor', async () => steady[next++ % steady.length]!, false)),
    ...(await time('first serve after 3 edits', async () => edited, true)),
    ...(await time('first serve after a rename', async () => renamed, true)),
    ...(await time('first serve after a delete', async () => deleted, true)),
  };
  const hashes = ['corpus', 'corpus/v0', 'corpus/v0/p0', 'corpus/v0/p0/f17.txt'].map(pathHash);
  const marks = hashes.map(() => '?').join(', ');
  // The lookups as followLink makes them (SQLite: the index named).
  const plan = async (column: string, index: string) => (await db.prepare(`${db.dialect === 'postgres' ? 'EXPLAIN' : 'EXPLAIN QUERY PLAN'} SELECT id FROM file_activity${db.dialect === 'postgres' ? '' : ` INDEXED BY ${index}`}
    WHERE projectId = ? AND place = ? AND ${column} IN (${marks})${column === 'fromPathHash' ? ' AND fromPathHash IS NOT NULL' : ''} AND at > ? ORDER BY at, id LIMIT 256`).all(PROJECT, PLACE, ...hashes, at) as Array<Record<string, unknown>>)
    .map((row) => String(row['QUERY PLAN'] ?? row.detail)).join(' | ');
  const result = { backend: name, rows, fillSeconds: Math.round(fillSeconds), backfill, serves, plans: { arriving: await plan('pathHash', 'idx_file_activity_file'), leaving: await plan('fromPathHash', 'idx_file_activity_from') } };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

const results = [];
{
  const store = await Store.create(':memory:');
  try { results.push(await measure('SQLite', store)); } finally { await store.close(); }
}
if (postgresUrl) {
  const schema = `bench_${crypto.randomBytes(5).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  try { results.push(await measure('PostgreSQL', store)); } finally { await store.close(); await admin(`DROP SCHEMA ${schema} CASCADE`); }
}
if (out) fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
