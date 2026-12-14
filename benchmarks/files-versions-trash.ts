/** Versions and Trash at scale (wiki planned/files-drive D3, D4; features/project-files
 * § Versions and Trash), on PostgreSQL (and SQLite):
 *
 * A. The store and the service's reads, among 1,000,000 other activity rows:
 *    - Versions of a file with 1,000 versions (the oldest 300 expired: their
 *      revision rows deleted, as retention does): the first page, and every
 *      page to the end;
 *    - Trash of a project with 100,000 deletions (90,000 in data, 10,000 in a
 *      repository, within 30 days): the first page, a page 100 pages deep, the
 *      first page after 10,000 were deleted forever and after one place was
 *      emptied; Delete forever of 1,000 items, Empty and its undo, looking up
 *      100 items to restore. Each read's plan is printed.
 * B. Restoring a deleted folder of 10,000 files through the real API (a real
 *    restic repository and a real Git remote; the database PostgreSQL):
 *    data (one graft, one new version) and Git (one commit of 10,000 blobs).
 *
 * Usage: tsx benchmarks/files-versions-trash.ts [--noise 1000000] [--postgres <url>] [--skip-api] [--out <file.json>]
 * Without --postgres, KARMAX_TEST_POSTGRES_URL is used when set. */
import crypto from 'node:crypto';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { insertFileActivity, type ActivityBatch } from '../src/store/file-activity.js';
import { TRASH_MS, emptyTrash, leaveTrash, trashCandidates, trashRows, undoEmptyTrash } from '../src/store/file-trash.js';
import { FilesVersions } from '../src/platform/files-versions.js';
import type { FilesActivity, FilesCaller, PlaceInfo } from '../src/platform/files-activity.js';
import { pathHash } from '../src/domain/file-activity.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const NOISE = Number(arg('--noise') ?? 1_000_000);
const RUNS = 7;
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 100) / 100;
let seed = 0x2545f491;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) % 1_000_000) / 1_000_000; };
const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');

async function freshSchema(url: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const schema = `karmax_bench_${hex(5)}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return { url: scoped.toString(), drop: () => admin(`DROP SCHEMA ${schema} CASCADE`) };
}

async function time<T>(run: () => Promise<T>, runs = RUNS): Promise<{ ms: number; value: T }> {
  const spans: number[] = [];
  let value!: T;
  for (let i = 0; i < runs; i++) { const start = performance.now(); value = await run(); spans.push(performance.now() - start); }
  return { ms: ms(median(spans)), value };
}

async function plan(store: Store, backend: string, sql: string, params: unknown[]): Promise<string> {
  const rows = await store.db.prepare(`${backend === 'PostgreSQL' ? 'EXPLAIN ANALYZE' : 'EXPLAIN QUERY PLAN'} ${sql}`).all(...params) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row['QUERY PLAN'] ?? row.detail ?? JSON.stringify(row))).join('\n');
}

async function partA(backend: string, store: Store) {
  const results: Record<string, unknown> = {};
  const now = Date.now();
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Drive');
  const attachment = await store.createResourceAttachment({ id: 'resource_drive', organizationId: project.organizationId!, projectId: project.id,
    name: 'Files', driver: 'volume@1', target: { kind: 'path', path: '.' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  const revision = (base: string | undefined, n: number) => ({ attachmentId: attachment.id, parentRevisionId: base, engine: 'restic@1',
    sealedRef: JSON.stringify({ snapshot: hex(32) }), rootDigest: `digest-${n}`, bytes: n, files: n });

  // Noise: 1,000,000 rows in 50 other projects (and this one's other files).
  let start = performance.now();
  let written = 0, v = 0;
  while (written < NOISE) {
    const size = 1 + Math.floor(random() * 9);
    const projectId = written % 10 === 0 ? project.id : `proj_${Math.floor(random() * 50)}`;
    const batch: ActivityBatch = { projectId, place: projectId === project.id ? 'site' : 'resource_x', version: `noise_${v++}`, previousVersion: `noise_${v - 2}`,
      at: now - Math.floor(random() * 365 * 86_400_000), actor: `user:u${Math.floor(random() * 300)}`, via: 'files',
      changes: Array.from({ length: size }, (_, i) => ({ path: `folder-${Math.floor(random() * 200)}/f-${v}-${i}.txt`, op: random() < 0.15 ? 'delete' as const : 'add' as const, size: 100 })) };
    await insertFileActivity(store.db, batch);
    written += size;
  }
  results.noiseSeconds = ms((performance.now() - start) / 1000);

  // A file with 1,000 versions, each its own revision (a Files save), over the year.
  start = performance.now();
  let current: string | undefined;
  const revisions: string[] = [];
  for (let i = 0; i < 1_000; i++) {
    const saved = await store.saveAndPromoteResourceRevision(revision(current, i), current,
      { actor: `user:u${i % 5}`, via: 'files', changes: [{ path: 'Finance/Q4 forecast.xlsx', op: i ? 'change' : 'add', contentId: hex(16), size: 80_000 + i }] });
    revisions.push(saved.id);
    current = saved.id;
  }
  // The oldest 300 expired (retention deletes a version's row).
  for (const id of revisions.slice(0, 300)) await store.db.prepare('DELETE FROM resource_revisions WHERE id = ?').run(id);
  results.versionsSetupSeconds = ms((performance.now() - start) / 1000);
  const info: PlaceInfo = { kind: 'data', place: attachment.id, segments: [], name: 'Files', shape: 'directory' };
  const activity = {
    readablePlace: async () => ({ info, inside: 'Finance/Q4 forecast.xlsx' }),
    filesPath: (_info: PlaceInfo, inside: string) => inside,
    layout: async () => ({ kind: 'branch', checkouts: [{ name: 'site', segments: ['site'], role: 'development', sshUrl: 'x', branch: 'main' }], mounts: [{ segments: [], id: attachment.id, name: 'Files', shape: 'directory' }] }),
  } as unknown as FilesActivity;
  const caller: FilesCaller = { principal: 'user:u0', access: async () => ({ read: true, data: true }), mayWrite: async () => true };
  const key = crypto.randomBytes(32);
  const service = new FilesVersions({ store, activity, files: {} as never, changes: () => ({}) as never,
    seal: async (purpose, message) => crypto.createHmac('sha256', key).update(`${purpose}\0${message}`).digest('base64url') });
  const first = await time(() => service.versions(caller, project.id, 'Finance/Q4 forecast.xlsx', { limit: 50 }));
  results.versionsFirstPage = { ms: first.ms, shown: first.value.versions.length };
  const all = await time(async () => {
    let cursor: string | undefined, pages = 0, shown = 0;
    do { const page = await service.versions(caller, project.id, 'Finance/Q4 forecast.xlsx', { limit: 50, ...(cursor ? { cursor } : {}) }); shown += page.versions.length; cursor = page.next; pages++; } while (cursor);
    return { pages, shown };
  }, 3);
  results.versionsEveryPage = { ms: all.ms, ...all.value };
  results.versionsPlan = await plan(store, backend, 'SELECT * FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND at < ? ORDER BY at DESC LIMIT ?',
    [project.id, attachment.id, pathHash('Finance/Q4 forecast.xlsx'), Number.MAX_SAFE_INTEGER, 100]);

  // Trash: 100,000 deletions in the last 30 days: 90,000 in data (over 900 versions, all still kept), 10,000 in a repository.
  start = performance.now();
  for (let i = 0; i < 900; i++) {
    const saved = await store.saveAndPromoteResourceRevision(revision(current, 2_000 + i), current,
      { actor: `user:u${i % 7}`, via: 'files', changes: Array.from({ length: 100 }, (_, j) => ({ path: `Scans/${i}/scan-${j}.pdf`, op: 'delete' as const, size: 2_000_000 })) });
    current = saved.id;
    // Spread over the 30 days (a version's rows keep its moment).
    const at = now - Math.floor(((i + 0.5) / 900) * (TRASH_MS - 86_400_000));
    await store.db.prepare('UPDATE file_activity SET at = ? WHERE version = ?').run(at, saved.id);
  }
  for (let i = 0; i < 100; i++)
    await insertFileActivity(store.db, { projectId: project.id, place: 'site', version: `commit_${i}`, previousVersion: `commit_${i - 1}`, at: now - i * 3_600_000 - 1_000,
      actor: 'task:t1', via: 'task', changes: Array.from({ length: 100 }, (_, j) => ({ path: `old/${i}/file-${j}.md`, op: 'delete' as const, size: 1_000 })) });
  results.trashSetupSeconds = ms((performance.now() - start) / 1000);
  // As autovacuum would have by now: the planner sees the tables as they are.
  // As autovacuum would have by now (dead tuples of the setup's updates gone, statistics current).
  await store.db.exec(backend === 'PostgreSQL' ? 'VACUUM ANALYZE' : 'ANALYZE');
  const places = { data: [attachment.id], git: ['site'] };
  const since = now - TRASH_MS;
  const firstTrash = await time(() => service.trash(caller, project.id, { limit: 50 }));
  results.trashFirstPage = { ms: firstTrash.ms, shown: firstTrash.value.items.length };
  // 100 pages deep (5,000 items in), by cursor.
  let after: { at: number; id: string } | undefined;
  for (let page = 0; page < 100; page++) after = (await trashRows(store.db, project.id, { places, since, limit: 50, ...(after ? { after } : {}) })).next;
  const deep = await time(() => trashRows(store.db, project.id, { places, since, limit: 50, after }));
  results.trashPage100 = { ms: deep.ms, shown: deep.value.rows.length };
  const trashSql = `SELECT fa.* FROM file_activity fa LEFT JOIN file_trash_emptied e ON e.projectId = fa.projectId AND e.place = fa.place
    WHERE fa.projectId = ? AND fa.op = 'delete' AND fa.at > ? AND (e.upTo IS NULL OR fa.at > e.upTo)
      AND NOT EXISTS (SELECT 1 FROM file_trash_exits x WHERE x.activityId = fa.id)
      AND (fa.place IN (?) OR (fa.place IN (?) AND EXISTS (SELECT 1 FROM resource_revisions r WHERE r.id = fa.previousVersion AND r.attachmentId = fa.place)))
    ORDER BY fa.at DESC, fa.id DESC LIMIT ?`;
  results.trashPlan = await plan(store, backend, trashSql, [project.id, since, 'site', attachment.id, 51]);
  // Look up 100 items to restore; delete 1,000 forever; then the first page skips 10,000 deleted forever.
  const ids = (await trashRows(store.db, project.id, { places, since, limit: 500 })).rows.map((row) => row.id);
  results.trashCandidates100 = (await time(() => trashCandidates(store.db, project.id, ids.slice(0, 100)))).ms;
  // Delete forever of 1,000 items, through the service (who may, the candidates, the records, the audit row), 10 rounds: 10,000 deleted forever.
  const reads: number[] = [], forevers: number[] = [];
  for (let round = 0; round < 10; round++) {
    let at = performance.now();
    // The 1,000 newest still in Trash, as a client reads them: pages of 100 (TRASH_PAGE_MAX), by cursor.
    const rows: Array<{ id: string }> = [];
    let cursor: { at: number; id: string } | undefined;
    while (rows.length < 1_000) {
      const page = await trashRows(store.db, project.id, { places, since, limit: 100, ...(cursor ? { after: cursor } : {}) });
      rows.push(...page.rows);
      if (!page.next) break;
      cursor = page.next;
    }
    reads.push(performance.now() - at);
    at = performance.now();
    const done = await service.deleteForever(caller, project.id, rows.slice(0, 1_000).map((row) => row.id));
    forevers.push(performance.now() - at);
    if (done.deleted.length !== 1_000) throw new Error(`deleted ${done.deleted.length}`);
  }
  results.deleteForever1000 = { ms: ms(median(forevers)), readThem: ms(median(reads)), note: 'the service call alone (who may, the candidates, the records, the audit row); readThem: reading those 1,000 from Trash first, 10 pages of 100' };
  results.trashPlanPage100 = await plan(store, backend, trashSql, [project.id, since, 'site', attachment.id, 101]);
  void leaveTrash;
  results.trashFirstPageAfter10000Forever = (await time(() => trashRows(store.db, project.id, { places, since, limit: 50 }))).ms;
  results.trashPlanAfter10000Forever = await plan(store, backend, trashSql, [project.id, since, 'site', attachment.id, 51]);
  const emptied = await time(() => emptyTrash(store.db, project.id, [attachment.id], now, 'user:u0', now), 1);
  results.emptyOnePlace = emptied.ms;
  results.trashFirstPageAfterEmpty = (await time(() => trashRows(store.db, project.id, { places, since, limit: 50 }))).ms;
  results.undoEmpty = (await time(() => undoEmptyTrash(store.db, project.id, emptied.value), 1)).ms;
  return results;
}

async function partB(url: string | undefined) {
  const { projectFilesFixture } = await import('../tests/helpers/project-files-fixture.js');
  const { capsOf } = await import('../tests/helpers/project-files-fixture.js');
  const cleanups: Array<() => Promise<void> | void> = [];
  const results: Record<string, unknown> = {};
  try {
    const files: Record<string, string> = {};
    for (let i = 0; i < 10_000; i++) files[`bulk/${String(Math.floor(i / 100)).padStart(3, '0')}/file-${i}.txt`] = `file ${i}\n`;
    let start = performance.now();
    const f = await projectFilesFixture(cleanups, { files, ...(url ? { store: url } : {}) });
    // The same 10,000 files as data, beside what the fixture keeps there.
    await f.resources.importFiles(f.data.id, [...f.corpus, ...Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text) }))]);
    results.setupSeconds = ms((performance.now() - start) / 1000);
    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const json = await response.json() as any;
      if (response.status !== 200) throw new Error(`${route}: ${response.status} ${JSON.stringify(json)}`);
      return json;
    };
    for (const [label, where] of [['data', 'site/data/raw/bulk'], ['git', 'site/bulk']] as const) {
      start = performance.now();
      await call('POST', '/files/changes', { changes: [{ op: 'delete', path: where }] });
      const deleted = performance.now() - start;
      const listed = await call('GET', '/files/trash');
      const item = listed.items.find((one: any) => one.path === where);
      start = performance.now();
      const restored = await call('POST', '/files/trash/restore', { ids: [item.id] });
      const took = performance.now() - start;
      if (restored.restored[0]?.path !== where) throw new Error(`${label}: ${JSON.stringify(restored)}`);
      const check = await f.get(`${where}/099/file-9999.txt`, token, true);
      results[`restoreFolder10000_${label}`] = { ms: ms(took), deleteMs: ms(deleted), restoredFileReads: check.status === 200 && (await check.text()) === 'file 9999\n' };
    }
  } finally { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  return results;
}

const report: Record<string, unknown> = { at: new Date().toISOString(), host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30) }, noise: NOISE };
for (const [backend, open] of [
  ...(postgresUrl ? [['PostgreSQL', async () => { const schema = await freshSchema(postgresUrl); return { store: await Store.create(schema.url), drop: schema.drop }; }] as const] : []),
  ['SQLite', async () => ({ store: await Store.create(':memory:'), drop: async () => {} })] as const,
]) {
  const { store, drop } = await open();
  try {
    console.log(`\n== ${backend}`);
    const results = await partA(backend, store);
    console.log(JSON.stringify(results, null, 2));
    report[backend] = results;
  } finally { await store.close(); await drop(); }
}
if (!process.argv.includes('--skip-api')) {
  const schema = postgresUrl ? await freshSchema(postgresUrl) : undefined;
  try {
    const results = await partB(schema?.url);
    console.log('\n== Restore a folder of 10,000 files through the API', schema ? '(PostgreSQL)' : '(SQLite)');
    console.log(JSON.stringify(results, null, 2));
    report.restore = { database: schema ? 'PostgreSQL' : 'SQLite', ...results };
  } finally { await schema?.drop(); }
}
if (out) { (await import('node:fs')).writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`); console.log(`\nwritten ${out}`); }
process.exit(0);
