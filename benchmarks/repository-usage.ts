// Storage usage totals at a realistic size (wiki features/managed-storage §
// Usage totals): 2,000,000 resource_repository_files rows — one organization
// holding 1.6M (pramana-sized: 1.6M files' packs in 40 resources) and 400k
// across 200 others — on PostgreSQL (KARMAX_BENCH_POSTGRES_URL) and SQLite.
//
// Measures what the change replaced and what it adds:
//   scan        the old per-upload quota read: SUM over the organization's file rows
//   usage       Store.storageLocationUsage now (running totals)
//   meter       GET …/storage-usage's work (storageUsageView)
//   up          the migration computing every total once
//   write       recordRepositoryFile with its total, vs the bare insert it was
//   check       the daily drift check (a full GROUP BY over the rows)
//
//   npx tsx benchmarks/repository-usage.ts [rows]
// Writes benchmarks/results/repository-usage-<date>.json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { checkRepositoryUsage } from '../src/store/repository-usage.js';
import { storageUsageView } from '../src/platform/storage-usage.js';

const ROWS = Number(process.argv[2] ?? 2_000_000);
const BIG_SHARE = 0.8;
const BIG_RESOURCES = 40, SMALL_ORGS = 200;

async function timed<T>(run: () => Promise<T>, times = 5): Promise<{ medianMs: number; minMs: number; result: T }> {
  const samples: number[] = [];
  let result!: T;
  for (let i = 0; i < times; i++) { const start = performance.now(); result = await run(); samples.push(performance.now() - start); }
  samples.sort((a, b) => a - b);
  return { medianMs: round(samples[Math.floor(samples.length / 2)]!), minMs: round(samples[0]!), result };
}
const round = (ms: number) => Math.round(ms * 100) / 100;

async function seed(store: Store) {
  const big = await store.createOrganization({ name: 'Big', ownerUserId: 'owner' });
  const bigProject = await store.createProject('Raw data', {}, big.id);
  const attachment = async (organizationId: string, projectId: string, name: string) => (await store.createResourceAttachment({
    organizationId, projectId, name, driver: 'volume@1', target: { kind: 'path', path: name }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' })).id;
  const bigAttachments: string[] = [];
  for (let i = 0; i < BIG_RESOURCES; i++) bigAttachments.push(await attachment(big.id, bigProject.id, `part${i}`));
  const small: Array<{ organizationId: string; attachmentId: string }> = [];
  for (let i = 0; i < SMALL_ORGS; i++) {
    const org = await store.createOrganization({ name: `Org ${i}`, ownerUserId: `owner${i}` });
    const project = await store.createProject(`P${i}`, {}, org.id);
    small.push({ organizationId: org.id, attachmentId: await attachment(org.id, project.id, 'data') });
  }
  // Bulk rows: a VALUES table of (attachment, organization) joined to a series, so the database generates them.
  const bigRows = Math.round(ROWS * BIG_SHARE), smallRows = ROWS - bigRows;
  const owners = [...bigAttachments.map((attachmentId) => ({ organizationId: big.id, attachmentId, rows: Math.round(bigRows / BIG_RESOURCES) })),
    ...small.map((entry) => ({ ...entry, rows: Math.round(smallRows / SMALL_ORGS) }))];
  const postgres = store.db.dialect === 'postgres';
  for (const owner of owners) {
    const sql = postgres
      ? `INSERT INTO resource_repository_files (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt)
         SELECT 'res-${owner.attachmentId}', '${owner.attachmentId}', '${owner.organizationId}', NULL,
           CASE WHEN g % 50 = 0 THEN 'index' WHEN g % 997 = 0 THEN 'snapshots' ELSE 'data' END, md5(g::text || '${owner.attachmentId}'),
           (g * 7919) % 16777216 + 1, NULL, 0 FROM generate_series(1, ${owner.rows}) g`
      : `WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < ${owner.rows})
         INSERT INTO resource_repository_files (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt)
         SELECT 'res-${owner.attachmentId}', '${owner.attachmentId}', '${owner.organizationId}', NULL,
           CASE WHEN n % 50 = 0 THEN 'index' WHEN n % 997 = 0 THEN 'snapshots' ELSE 'data' END, hex(randomblob(16)) || n,
           (n * 7919) % 16777216 + 1, NULL, 0 FROM g`;
    await store.db.exec(sql);
  }
  if (postgres) await store.db.exec('ANALYZE resource_repository_files');
  const managed = `loc_managed_${big.id}`;
  await store.saveStorageLocation({ id: managed, organizationId: big.id, name: 'Managed storage', kind: 'managed', config: {},
    isDefault: true, status: 'ready', quotaBytes: 10 * 1024 ** 4 });
  return { big, bigProject, bigAttachments, managed };
}

async function run(name: string, store: Store) {
  await store.revertRepositoryUsage(); // seed as a database from before the totals
  const seedStart = performance.now();
  const { big, bigAttachments, managed } = await seed(store);
  const seedMs = round(performance.now() - seedStart);
  const count = Number(((await store.db.prepare('SELECT COUNT(*) AS n FROM resource_repository_files').get()) as { n: number }).n);

  const scanQuery = () => store.db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_files
    WHERE organizationId=? AND kind<>'locks' AND (storageLocationId=? OR (storageLocationId IS NULL AND ?=1))`).get(big.id, managed, 1);
  const scan = await timed(scanQuery);
  const up = await timed(() => store.migrateRepositoryUsage(true), 1);
  const usage = await timed(() => store.storageLocationUsage(managed));
  const scannedBytes = Number((scan.result as { bytes: number }).bytes);
  if (usage.result.retainedBytes !== scannedBytes) throw new Error(`${name}: totals ${usage.result.retainedBytes} ≠ scan ${scannedBytes}`);
  const meter = await timed(() => storageUsageView(store, big.id, { seeTotal: true, readable: async () => true }));

  // 1,000 uploads: with their totals, and the bare insert the old path did.
  const writes = 1000;
  const withTotals = await timed(async () => {
    for (let i = 0; i < writes; i++) await store.recordRepositoryFile({ repository: `res-${bigAttachments[0]}`, attachmentId: bigAttachments[0]!,
      organizationId: big.id, kind: 'data', name: crypto.randomBytes(16).toString('hex'), bytes: 4096 });
  }, 1);
  const bare = await timed(async () => {
    for (let i = 0; i < writes; i++) await store.db.prepare(`INSERT OR IGNORE INTO resource_repository_files
      (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`res-${bigAttachments[1]}`, bigAttachments[1], big.id, null, 'data', crypto.randomBytes(16).toString('hex'), 4096, null, Date.now());
  }, 1);
  const check = await timed(() => checkRepositoryUsage(store.db, { repair: true }), 1);
  const after = await checkRepositoryUsage(store.db);
  return {
    backend: name, rows: count, seedMs,
    perUploadQuotaRead: { scanBeforeMs: scan.medianMs, totalsNowMs: usage.medianMs, speedup: round(scan.medianMs / Math.max(usage.medianMs, 0.01)) },
    meterRequestMs: meter.medianMs,
    migrationUpMs: up.medianMs,
    recordFile: { withTotalMsEach: round(withTotals.medianMs / writes), bareInsertMsEach: round(bare.medianMs / writes) },
    dailyCheck: { ms: check.medianMs, driftFound: check.result.length, driftAfterRepair: after.length },
  };
}

const results: unknown[] = [];
const postgresUrl = process.env.KARMAX_BENCH_POSTGRES_URL;
if (postgresUrl) {
  const schema = `bench_usage_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl); url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  const version = (await admin.query('SHOW server_version')).rows[0].server_version as string;
  try { results.push({ ...(await run('postgres', store)), serverVersion: version }); }
  finally { await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-usage-'));
  const store = await Store.create(path.join(dir, 'state.db'));
  try { results.push(await run('sqlite', store)); }
  finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const out = path.join(import.meta.dirname, 'results', `repository-usage-${new Date().toISOString().slice(0, 10)}.json`);
fs.writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 1024 ** 3) }, results }, null, 2)}\n`);
console.log(JSON.stringify(results, null, 2));
console.log(`written ${out}`);
