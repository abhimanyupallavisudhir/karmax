/** What a Files extraction feed's room check costs, and how often held feeds touch the database (wiki ops/deriver; task #1600).
 *
 * The queue as tavya.io had it on 2026-12-19 (backfill jobs queued per organization × extractor, read-only):
 * org A text 34 / pdf 3,389 / office 1,485 / ocr 18,718; org B pdf 95 / office 39 / ocr 10,985;
 * org C pdf 16 / office 22 / ocr 7,787; org D ocr 326 — and 75 feeds (29 / 31 / 15 projects in A / B / C).
 *
 * 1. The room check, p50/p95 over many runs for org A: before (one `COUNT(*) … GROUP BY deriver` over every queued
 *    backfill job of the organization's extractors, room = max − the largest) and after (`backfillRoom`: each
 *    extractor counted only up to the max), with all four extractors looked at and with OCR held (not looked at).
 * 2. Feed touches: the indexer run every 2 s (the old retry's pace: an upper bound on the new one's wakes) for
 *    12 simulated minutes (a held feed reads its project again after 10); statements counted that write a feed row, count room, read a page of feeds, and read a project.
 *
 * Usage: npx tsx benchmarks/files-feed-room.ts [--postgres <url> | --sqlite] [--runs 2000] [--out <file.json>] */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { backfillRoom, enqueueDerivations } from '../src/store/derivatives.js';
import { DERIVE_PRIORITY, EXTRACTORS, extractorsSignature } from '../src/domain/derivatives.js';
import { FEED_QUEUED_MAX, FilesIndexer } from '../src/platform/files-search.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const postgres = process.argv.includes('--sqlite') ? undefined : arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const RUNS = Number(arg('--runs') ?? 2_000);
const out = arg('--out');
const pct = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!; };
const ms = (value: number) => Math.round(value * 1000) / 1000;

let schema: string | undefined;
const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgres }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
let store: Store;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-room-'));
if (postgres) {
  schema = `bench_${crypto.randomBytes(5).toString('hex')}`;
  await admin(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgres);
  url.searchParams.set('options', `-c search_path=${schema}`);
  store = await Store.create(url.toString());
} else store = await Store.create(path.join(home, 'karmax.db'));
const db = store.db;

// ── the queue and the feeds, as on tavya.io ─────────────────────────────────
const shape: Record<string, { counts: Record<string, number>; projects: number }> = {
  A: { counts: { text: 34, pdf: 3_389, office: 1_485, ocr: 18_718 }, projects: 29 },
  B: { counts: { pdf: 95, office: 39, ocr: 10_985 }, projects: 31 },
  C: { counts: { pdf: 16, office: 22, ocr: 7_787 }, projects: 15 },
  D: { counts: { ocr: 326 }, projects: 0 },
};
const names: Record<string, string> = { text: 'f.md', pdf: 'f.pdf', office: 'f.docx', ocr: 'f.png' };
let n = 0;
const organizations: Record<string, string> = {};
for (const [label, { counts, projects }] of Object.entries(shape)) {
  const organization = await store.createOrganization({ name: `Org ${label}`, slug: `org-${label.toLowerCase()}-${crypto.randomBytes(3).toString('hex')}` });
  organizations[label] = organization.id;
  const made: Array<{ id: string }> = [];
  for (let i = 0; i < Math.max(1, projects); i++) made.push(await store.createProject(`p-${label}-${i}`, {}, organization.id));
  for (const [deriver, count] of Object.entries(counts)) {
    const spec = EXTRACTORS.find((extractor) => extractor.name === deriver)!;
    for (let at = 0; at < count; at += 2_000) {
      const sightings = Array.from({ length: Math.min(2_000, count - at) }, () => ({ source: `d-${(++n).toString(16).padStart(40, '0')}`, projectId: made[0]!.id,
        place: 'resource_x', path: `a/${n}-${names[deriver]}`, version: 'v1', name: `${n}-${names[deriver]}`, size: 1_000 }));
      await enqueueDerivations(db, organization.id, sightings, { priority: DERIVE_PRIORITY.backfill, registry: [spec], now: 1 });
    }
  }
  for (const project of made.slice(0, projects))
    await db.prepare(`INSERT INTO file_text_feeds (projectId, signature, modified, entry, done, fed, read, updatedAt) VALUES (?, ?, -1, '', 0, 0, 0, 0)`)
      .run(project.id, extractorsSignature());
}
console.log('seeded', n, 'jobs on', postgres ? 'PostgreSQL' : 'SQLite');

// ── 1. the room check ───────────────────────────────────────────────────────
const org = organizations.A!;
const all = EXTRACTORS.map((extractor) => extractor.name);
const before = async () => {
  const rows = await db.prepare(`SELECT deriver, COUNT(*) AS n FROM derive_jobs WHERE organizationId = ? AND state = 'queued' AND priority = ?
    AND deriver IN (${all.map(() => '?').join(', ')}) GROUP BY deriver`).all(org, DERIVE_PRIORITY.backfill, ...all) as Array<{ n: unknown }>;
  return FEED_QUEUED_MAX - Math.max(0, ...rows.map((row) => Number(row.n)));
};
const timed = async (run: () => Promise<unknown>) => {
  for (let i = 0; i < 50; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) { const started = performance.now(); await run(); times.push(performance.now() - started); }
  return { p50Ms: ms(pct(times, 0.5)), p95Ms: ms(pct(times, 0.95)) };
};
const roomCheck = {
  before: await timed(before),
  afterAllFour: await timed(() => backfillRoom(db, org, all, FEED_QUEUED_MAX)),
  afterOcrHeld: await timed(() => backfillRoom(db, org, ['text', 'pdf', 'office'], FEED_QUEUED_MAX)),
};
console.log('room check (org A)', roomCheck, 'room after:', Object.fromEntries(await backfillRoom(db, org, all, FEED_QUEUED_MAX)));

// ── 2. feed touches while held ──────────────────────────────────────────────
const statements = { feedWrites: 0, roomCounts: 0, feedReads: 0, projectReads: 0 };
const getProject = store.getProject.bind(store);
(store as { getProject: typeof store.getProject }).getProject = ((id: string) => { statements.projectReads++; return getProject(id); }) as typeof store.getProject;
const prepare = db.prepare.bind(db);
(db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
  if (sql.startsWith('UPDATE file_text_feeds')) statements.feedWrites++;
  else if (sql.includes('FROM derive_jobs WHERE organizationId = ? AND deriver = ?') && sql.includes('LIMIT ?')) statements.roomCounts++;
  else if (sql.startsWith('SELECT * FROM file_text_feeds WHERE')) statements.feedReads++;
  return prepare(sql);
}) as typeof db.prepare;
let clock = Date.now();
const indexer = new FilesIndexer({ store, activity: { layout: async () => ({ checkouts: [], mounts: [] }) as never }, now: () => clock });
const perMinute: Array<typeof statements> = [];
for (let minute = 0; minute < 12; minute++) {
  const start = { ...statements };
  for (let tick = 0; tick < 30; tick++) { await indexer.runUntilIdle(); clock += 2_000; }
  perMinute.push({ feedWrites: statements.feedWrites - start.feedWrites, roomCounts: statements.roomCounts - start.roomCounts, feedReads: statements.feedReads - start.feedReads,
    projectReads: statements.projectReads - start.projectReads });
}
const feeds = await prepare('SELECT done, cursors FROM file_text_feeds').all() as Array<{ done: unknown; cursors: unknown }>;
const touches = { perMinute, feeds: feeds.length, done: feeds.filter((feed) => Number(feed.done)).length,
  heldBy: Object.entries(feeds.reduce<Record<string, number>>((acc, feed) => {
    const cursors = JSON.parse(String(feed.cursors ?? '{}')) as Record<string, unknown>;
    const waiting = all.filter((name) => cursors[name] !== 'done').join('+');
    acc[waiting] = (acc[waiting] ?? 0) + 1;
    return acc;
  }, {})) };
console.log('touches', JSON.stringify(touches));

const results = { at: new Date().toISOString(), database: postgres ? 'PostgreSQL' : 'SQLite', host: { cpus: os.cpus().length, model: os.cpus()[0]?.model }, runs: RUNS,
  queue: shape, roomCheck, touches };
if (out) fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
await store.close();
if (schema) await admin(`DROP SCHEMA ${schema} CASCADE`);
fs.rmSync(home, { recursive: true, force: true });
