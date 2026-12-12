// The storage quota's refusal path at a realistic size (wiki
// features/managed-storage § Usage totals; task #1414): when the running totals
// say an upload would go over, the organization's totals are recounted from its
// file rows once before anything is refused. On the 2,000,000-row database of
// repository-usage.ts (the refused organization holds 1.6M of them), on
// PostgreSQL (KARMAX_BENCH_POSTGRES_URL) and SQLite:
//
//   fastPath        the quota read when the totals say it fits (no recount), beside
//                   storageLocationUsage alone, and a whole reservation + release
//   staleAccepted   the totals inflated far over the quota, the upload fits the
//                   exact total: recount, repair the 40 drifted totals, accept
//   trueRefusal     the exact total is over: recount (nothing drifted), refuse
//   servedRefusal   a refusal within RECOUNT_SERVES_MS of a recount: served by it
//   burst           20 refusals at once: one recount serves them all
//
//   npx tsx benchmarks/quota-refusal.ts [rows]
// Writes benchmarks/results/quota-refusal-<date>.json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { RECOUNT_SERVES_MS, Store } from '../src/store/db.js';
import { round, seed, timed } from './repository-usage-seed.js';

const ROWS = Number(process.argv[2] ?? 2_000_000);
const GIB = 1024 ** 3;
const UPLOAD = 16 * 1024 * 1024;

/** Counts the per-organization scans (recounts) the store runs. */
function countRecounts(store: Store) {
  const prepare = store.db.prepare.bind(store.db);
  const counter = { n: 0 };
  store.db.prepare = (sql: string) => {
    if (/FROM resource_repository_files WHERE kind <> 'locks' AND organizationId=\?/.test(sql)) counter.n++;
    return prepare(sql);
  };
  return counter;
}
const pause = () => new Promise((resolve) => setTimeout(resolve, RECOUNT_SERVES_MS + 100));

async function run(name: string, store: Store) {
  const seedStart = performance.now();
  const { big, managed } = await seed(store, ROWS);
  await store.migrateRepositoryUsage(true);
  const seedMs = round(performance.now() - seedStart);
  const count = Number(((await store.db.prepare('SELECT COUNT(*) AS n FROM resource_repository_files').get()) as { n: number }).n);
  const bigRows = Number(((await store.db.prepare('SELECT COUNT(*) AS n FROM resource_repository_files WHERE organizationId=?').get(big.id)) as { n: number }).n);
  const exact = (await store.storageLocationUsage(managed)).retainedBytes;
  const location = (await store.getStorageLocation(managed))!;
  const setQuota = (quotaBytes: number) => store.saveStorageLocation({ ...location, quotaBytes, updatedAt: Date.now() });
  const recounts = countRecounts(store);
  let upload = 0;
  const reserve = async () => {
    const id = `bench-${++upload}`;
    try { await store.reserveStorageUpload(id, big.id, managed, UPLOAD, Date.now() + 60_000); return 'accepted' as const; }
    catch (error) { if (/quota exceeded/.test(String(error))) return 'refused' as const; throw error; }
    finally { await store.releaseStorageUpload(id); }
  };
  const inflate = () => store.db.prepare('UPDATE resource_repository_usage SET bytes = bytes + ? WHERE organizationId = ?').run(10 * exact, big.id);

  // Room for the upload on the exact total.
  await setQuota(exact + GIB);
  const over = (usage: { retainedBytes: number; quotaBytes?: number }) => usage.retainedBytes + UPLOAD > usage.quotaBytes!;
  const usageRead = await timed(() => store.storageLocationUsage(managed), 21);
  const quotaRead = await timed(() => store.storageLocationUsageForQuota(managed, over), 21);
  const fastPath = await timed(reserve, 21);
  if (fastPath.result !== 'accepted' || recounts.n) throw new Error(`${name}: the fast path recounted or refused`);

  const stale: number[] = [];
  for (let i = 0; i < 5; i++) {
    await pause();
    await inflate();
    const start = performance.now();
    if (await reserve() !== 'accepted') throw new Error(`${name}: a stale total refused`);
    stale.push(performance.now() - start);
  }
  if ((await store.storageLocationUsage(managed)).retainedBytes !== exact) throw new Error(`${name}: totals not corrected`);

  // No room on the exact total either.
  await setQuota(exact - 1);
  const refusals: number[] = [];
  for (let i = 0; i < 5; i++) {
    await pause();
    const start = performance.now();
    if (await reserve() !== 'refused') throw new Error(`${name}: an over-quota upload was accepted`);
    refusals.push(performance.now() - start);
  }
  const served = await timed(reserve, 5);
  await pause();
  const before = recounts.n;
  const burstStart = performance.now();
  const outcomes = await Promise.all(Array.from({ length: 20 }, reserve));
  const burstMs = round(performance.now() - burstStart);
  if (outcomes.some((outcome) => outcome !== 'refused')) throw new Error(`${name}: burst accepted`);
  const median = (samples: number[]) => round([...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!);
  return {
    backend: name, rows: count, refusedOrganizationRows: bigRows, seedMs,
    fastPath: { usageReadMs: usageRead.medianMs, quotaReadMs: quotaRead.medianMs, reserveAndReleaseMs: fastPath.medianMs },
    staleTotalsAcceptedMs: { median: median(stale), samples: stale.map(round) },
    trueRefusalMs: { median: median(refusals), samples: refusals.map(round) },
    servedRefusalMs: served.medianMs,
    burst: { refusals: 20, ms: burstMs, recounts: recounts.n - before },
  };
}

const results: unknown[] = [];
const postgresUrl = process.env.KARMAX_BENCH_POSTGRES_URL;
if (postgresUrl) {
  const schema = `bench_quota_${crypto.randomBytes(4).toString('hex')}`;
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-quota-'));
  const store = await Store.create(path.join(dir, 'state.db'));
  try { results.push(await run('sqlite', store)); }
  finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const out = path.join(import.meta.dirname, 'results', `quota-refusal-${new Date().toISOString().slice(0, 10)}.json`);
fs.writeFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 1024 ** 3) }, results }, null, 2)}\n`);
console.log(JSON.stringify(results, null, 2));
console.log(`written ${out}`);
