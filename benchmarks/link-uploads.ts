/** Upload-only links at scale (wiki features/project-files § Sharing;
 * planned/files-drive C3b).
 *
 * 1. The rate limits' reads, on SQLite and PostgreSQL: `file_link_uploads`
 *    holding 1,000,000 rows (a day of anonymous uploads on a busy
 *    installation) over 50,000 links and 200,000 addresses, one link with
 *    10,000 rows in its window and one address with 1,000 (both at their
 *    limits), and 50,000 open resumable uploads (1,000 of the hot link's, the
 *    most one link may have open; the usage joins them by id to count what
 *    arrived rather than what was declared, C3c). Times what every new file
 *    through a link asks (two usage reads),
 *    when a refused one may try again (the hot link's whole window read), and
 *    recording one; prints each query's plan.
 * 2. End to end over HTTP (SQLite, a real restic repository, an in-process
 *    gateway): a 10 KB file through a link in one request and as tus (create +
 *    the part that saves it) beside a signed-in tus upload (create + part +
 *    change); HEAD through a link beside a signed-in HEAD (what checking the
 *    link on every request costs); 1 GiB through a link in 64 MiB parts beside
 *    the same signed in.
 *
 * Usage: tsx benchmarks/link-uploads.ts [--rows 1000000] [--postgres <url>] [--http 0] [--out <file.json>]
 * Without --postgres only SQLite runs (KARMAX_TEST_POSTGRES_URL is used when set). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { LINK_UPLOAD_RESERVE_MS, insertLinkUpload, linkUploadsFreeAt, linkUploadUsage, linkUploadUsageSql, linkOpenUploadsSql } from '../src/store/link-uploads.js';
import { RESUMABLE_LIMITS } from '../src/world/resumable-uploads.js';
import { LINK_UPLOAD_LIMITS } from '../src/gateway/link-uploads.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const ROWS = Number(arg('--rows') ?? 1_000_000);
const LINKS = 50_000, CLIENTS = 200_000, RUNS = 201, OPEN_UPLOADS = 50_000;
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const DAY = 24 * 3_600_000, HOUR = 3_600_000;

const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;
const ms = (value: number) => Math.round(value * 1000) / 1000;
let seed = 0x2545f491;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) % 1_000_000) / 1_000_000; };

async function time(run: () => Promise<unknown>, runs = RUNS): Promise<{ median: number; p95: number }> {
  for (let i = 0; i < 5; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) { const start = performance.now(); await run(); times.push(performance.now() - start); }
  return { median: ms(quantile(times, 0.5)), p95: ms(quantile(times, 0.95)) };
}

async function plan(store: Store, sql: string, params: unknown[]): Promise<string> {
  if (store.db.dialect === 'postgres') {
    const rows = await store.db.prepare(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY OFF) ${sql}`).all(...params) as Array<Record<string, string>>;
    return rows.map((row) => Object.values(row)[0]).join('\n');
  }
  const rows = await store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join('\n');
}

async function measureStore(name: string, store: Store) {
  const db = store.db, now = Date.now();
  const started = performance.now();
  const pending: unknown[][] = [];
  let rows = 0;
  const flush = async () => {
    const batch = pending.splice(0);
    await db.transaction(async () => {
      for (let i = 0; i < batch.length; i += 200) {
        const slice = batch.slice(i, i + 200);
        await db.prepare(`INSERT INTO file_link_uploads (id, projectId, link, client, size, createdAt) VALUES ${slice.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`).run(...slice.flat());
      }
    });
  };
  const add = (link: string, client: string, size: number, at: number) => { pending.push([crypto.randomBytes(18).toString('base64url'), `proj_${link.length % 2000}`, link, client, size, at]); rows++; };
  // The hot link: 10,000 files in its day (its limit); the hot address: 1,000 in its hour.
  for (let i = 0; i < LINK_UPLOAD_LIMITS.link.files; i++) add('link:hot', `c${Math.floor(random() * CLIENTS)}`, 5_000_000, now - DAY + 60_000 + i * 8_000);
  for (let i = 0; i < LINK_UPLOAD_LIMITS.client.files; i++) add(`link:${Math.floor(random() * LINKS)}`, 'c-hot', 1_000_000, now - HOUR + 60_000 + i * 3_000);
  while (rows < ROWS) {
    add(`link:${Math.floor(random() * LINKS)}`, `c${Math.floor(random() * CLIENTS)}`, Math.floor(random() * 50_000_000), now - Math.floor(random() * DAY));
    if (pending.length >= 5_000) await flush();
  }
  await flush();
  // Open resumable uploads: 50,000 across the installation, and the hot link's, as many as one link may have
  // (half of them going on): the usage joins them by id.
  const open = (id: string, principal: string, made: number, at: number) => db.prepare(`INSERT INTO resumable_uploads (id, organizationId, projectId, principal,
      attachmentId, repository, path, view, metadata, size, received, cut, parts, madeAttachment, createdAt, updatedAt, expiresAt)
    VALUES (?, 'org', 'proj_1', ?, 'att', 'repo', 'a', '{}', '{}', 5000000, 1000, 0, 0, 0, ?, ?, ?)`).run(id, principal, made, at, at + DAY);
  await db.transaction(async () => {
    for (let i = 0; i < OPEN_UPLOADS; i++) { const at = now - Math.floor(random() * DAY); await open(crypto.randomBytes(18).toString('base64url'), `user:${i % 5000}`, at, at); }
  });
  const hot = await db.prepare('SELECT id, createdAt FROM file_link_uploads WHERE link = ? ORDER BY createdAt DESC LIMIT ?').all('link:hot', RESUMABLE_LIMITS.open) as Array<Record<string, unknown>>;
  await db.transaction(async () => {
    for (const [i, row] of hot.entries()) await open(String(row.id), 'link:hot', Number(row.createdAt), i % 2 ? now : Number(row.createdAt));
  });
  if (db.dialect === 'postgres') await db.exec('ANALYZE file_link_uploads; ANALYZE resumable_uploads'); else await db.exec('ANALYZE');
  const filled = { rows, seconds: Math.round((performance.now() - started) / 100) / 10 };
  console.log(`${name}: ${rows.toLocaleString()} rows in ${filled.seconds} s`);
  const usage = async (key: { link: string } | { client: string }, windowMs: number) => linkUploadUsage(db, key, Date.now() - windowMs, Date.now());
  const timings = {
    'A new file through a link: its usage and its address\'s (a typical link)': await time(async () => {
      await usage({ link: `link:${Math.floor(random() * LINKS)}` }, DAY); await usage({ client: `c${Math.floor(random() * CLIENTS)}` }, HOUR); }),
    'The same for the hot link (10,000 files today) and the hot address (1,000 this hour)': await time(async () => {
      await usage({ link: 'link:hot' }, DAY); await usage({ client: 'c-hot' }, HOUR); }),
    'Refused: when the hot link may take files again (its window read)': await time(() =>
      linkUploadsFreeAt(db, { link: 'link:hot' }, Date.now(), DAY, LINK_UPLOAD_LIMITS.link), 51),
    'Refused: when the hot address may again': await time(() => linkUploadsFreeAt(db, { client: 'c-hot' }, Date.now(), HOUR, LINK_UPLOAD_LIMITS.client)),
    'Record one file (with the day-old trim)': await time(() => insertLinkUpload(db, { id: crypto.randomBytes(18).toString('base64url'), projectId: 'proj_1',
      link: `link:${Math.floor(random() * LINKS)}`, client: `c${Math.floor(random() * CLIENTS)}`, size: 1000, createdAt: Date.now() })),
  };
  const plans = {
    'Usage of a link (link, createdAt; its open uploads by principal)': await plan(store, linkUploadUsageSql('link'), ['link:hot', now - DAY, now, now - LINK_UPLOAD_RESERVE_MS, 'link:hot', now - DAY]),
    'Usage of an address (client, createdAt)': await plan(store, linkUploadUsageSql('client'), ['c-hot', now - HOUR, now, now - LINK_UPLOAD_RESERVE_MS, 'c-hot', now - HOUR]),
    'When free again (link, createdAt)': await plan(store, 'SELECT id, size, createdAt FROM file_link_uploads WHERE link = ? AND createdAt >= ? ORDER BY createdAt LIMIT 50000', ['link:hot', now - DAY]),
    'When free again: the link\'s open uploads (principal; then by id)': await plan(store, linkOpenUploadsSql('link'), [now, now - LINK_UPLOAD_RESERVE_MS, 'link:hot', now - DAY]),
    'Trim (createdAt)': await plan(store, 'DELETE FROM file_link_uploads WHERE createdAt < ?', [now - DAY]),
  };
  for (const [label, value] of Object.entries(timings)) console.log(`  ${label}: median ${value.median} ms, p95 ${value.p95} ms`);
  for (const [label, value] of Object.entries(plans)) console.log(`  plan — ${label}:\n    ${value.split('\n').join('\n    ')}`);
  return { filled, timings, plans };
}

/** The HTTP side: an in-process gateway over a real restic repository. */
async function measureHttp() {
  const { findFreePortFrom } = await import('../src/util/ports.js');
  const { Gateway } = await import('../src/gateway/server.js');
  const { KarmaxApi } = await import('../src/platform/api.js');
  const { TokenAuthority } = await import('../src/platform/tokens.js');
  const { KarmaxBus } = await import('../src/contrib/bus.js');
  const { ContributionRegistry } = await import('../src/contrib/registry.js');
  const { Overlays } = await import('../src/store/overlays.js');
  const { LocalObjectStore } = await import('../src/store/objects.js');
  const { Vault } = await import('../src/autonomy/vault.js');
  const { CredentialBroker } = await import('../src/autonomy/broker.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { ObjectSnapshotEngine, ProjectResourceService } = await import('../src/world/resources.js');
  const { DEFAULT_AUTHORIZATION_PROFILES } = await import('../src/platform/authorization.js');
  process.env.KARMAX_RESTIC_NATIVE = '1';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-link-upload-bench-'));
  const store = await Store.create(path.join(home, 'karmax.db'));
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const objects = new LocalObjectStore(path.join(home, 'objects'));
  const resources = new ProjectResourceService(store, new WorldRegistry(), new ObjectSnapshotEngine(objects, broker), broker,
    undefined, undefined, { objects, cacheDir: path.join(home, 'restic-cache') });
  const project = await store.createProject('Link upload bench');
  const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id, name: 'inbox', driver: 'volume@1',
    target: { kind: 'path', path: 'inbox' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
  await resources.importFiles(attachment.id, [{ path: 'README.txt', data: Buffer.from('bench\n') }]);
  await store.kvSet(`conversation-sharing:organization:${project.organizationId}`, 'enabled');
  const tokens = new TokenAuthority(store);
  const client = { workflow: { getHandle: () => ({}) } } as never;
  const worlds = new WorldRegistry();
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'bench', resources });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'bench', resources, broker, objects,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web', agentInfo: { provider: 'mock', reason: 'link upload bench' } });
  const server = await gateway.listen(await findFreePortFrom(52_400));
  const capabilities = DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === 'maintainer')!.capabilities as string[];
  const token = (await tokens.mintPrincipal('user:bench', capabilities, project.id)).token;
  // Limits out of the way: this measures the path, not the limits.
  LINK_UPLOAD_LIMITS.link = { files: 1e9, bytes: 1e18, windowMs: DAY };
  LINK_UPLOAD_LIMITS.client = { files: 1e9, bytes: 1e18, windowMs: HOUR };
  const base = server.url;
  const auth = { authorization: `Bearer ${token}` };
  const made = await (await fetch(`${base}/api/projects/${project.id}/file-shares?path=inbox`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'upload' }) })).json() as any;
  const link = (made.links.find((entry: any) => entry.kind === 'upload').url as string).split('/').pop()!;
  const meta = (fields: Record<string, string>) => Object.entries(fields).map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');
  const tus = { 'tus-resumable': '1.0.0' };
  const ok = (response: Response, status: number) => { if (response.status !== status) throw new Error(`HTTP ${response.status}, expected ${status}`); return response; };
  let n = 0;
  const linkTus = async (bytes: number, part = 64 * 1024 * 1024) => {
    const created = ok(await fetch(`${base}/api/shared-files/${link}/uploads`, { method: 'POST', headers: { ...tus, 'upload-length': String(bytes), 'upload-metadata': meta({ filename: `f${n++}.bin` }) } }), 201);
    const location = created.headers.get('location')!;
    for (let at = 0; at < bytes; at += part) {
      const body = crypto.randomBytes(Math.min(part, bytes - at));
      ok(await fetch(`${base}${location}`, { method: 'PATCH', headers: { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) }, body }), 204);
    }
    return location;
  };
  const signedTus = async (bytes: number, part = 64 * 1024 * 1024) => {
    const where = `inbox/s${n++}.bin`;
    const created = ok(await fetch(`${base}/api/projects/${project.id}/files/uploads`, { method: 'POST', headers: { ...auth, ...tus, 'upload-length': String(bytes), 'upload-metadata': meta({ path: where }) } }), 201);
    const location = created.headers.get('location')!;
    for (let at = 0; at < bytes; at += part) {
      const body = crypto.randomBytes(Math.min(part, bytes - at));
      ok(await fetch(`${base}${location}`, { method: 'PATCH', headers: { ...auth, ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) }, body }), 204);
    }
    ok(await fetch(`${base}/api/projects/${project.id}/files/changes`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ op: 'write', path: where, upload: location.split('/').pop(), expect: null }] }) }), 200);
    return location;
  };
  const linkOnce = async (bytes: number) => ok(await fetch(`${base}/api/shared-files/${link}/uploads?name=o${n++}.bin`, { method: 'POST',
    headers: { 'content-type': 'application/octet-stream' }, body: crypto.randomBytes(bytes) }), 200);
  const timings: Record<string, { median: number; p95: number }> = {
    '10 KB through a link, one request': await time(() => linkOnce(10_000), 21),
    '10 KB through a link, tus (create + the part that saves it)': await time(() => linkTus(10_000), 21),
    '10 KB signed in, tus (create + part + change)': await time(() => signedTus(10_000), 21),
  };
  // A link's HEAD (the link read anew) beside a signed-in HEAD (a session's token checked).
  const open = await (await fetch(`${base}/api/shared-files/${link}/uploads`, { method: 'POST', headers: { ...tus, 'upload-length': '100', 'upload-metadata': meta({ filename: 'open.bin' }) } })).headers.get('location')!;
  const signedOpen = (await fetch(`${base}/api/projects/${project.id}/files/uploads`, { method: 'POST', headers: { ...auth, ...tus, 'upload-length': '100', 'upload-metadata': meta({ path: 'inbox/open.bin' }) } })).headers.get('location')!;
  timings['HEAD through a link'] = await time(async () => ok(await fetch(`${base}${open}`, { method: 'HEAD', headers: tus }), 200));
  timings['HEAD signed in'] = await time(async () => ok(await fetch(`${base}${signedOpen}`, { method: 'HEAD', headers: { ...auth, ...tus } }), 200));
  const GiB = 1024 ** 3;
  const big: Record<string, { seconds: number; mibPerSecond: number }> = {};
  for (const [label, run] of [['1 GiB through a link (64 MiB parts)', () => linkTus(GiB)], ['1 GiB signed in (64 MiB parts)', () => signedTus(GiB)]] as const) {
    const start = performance.now();
    await run();
    const seconds = (performance.now() - start) / 1000;
    big[label] = { seconds: Math.round(seconds * 10) / 10, mibPerSecond: Math.round(1024 / seconds * 10) / 10 };
  }
  for (const [label, value] of Object.entries(timings)) console.log(`  ${label}: median ${value.median} ms, p95 ${value.p95} ms`);
  for (const [label, value] of Object.entries(big)) console.log(`  ${label}: ${value.seconds} s, ${value.mibPerSecond} MiB/s`);
  await server.close();
  await store.close();
  fs.rmSync(home, { recursive: true, force: true });
  return { timings, big };
}

const results: Record<string, unknown> = { rows: ROWS, links: LINKS, clients: CLIENTS, runs: RUNS, limits: structuredClone(LINK_UPLOAD_LIMITS),
  host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`, at: new Date().toISOString() };
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-link-uploads-bench-'));
  const store = await Store.create(path.join(dir, 'bench.sqlite'));
  try { results.sqlite = await measureStore('SQLite', store); } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
if (postgresUrl) {
  const schema = `bench_link_uploads_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  try {
    const version = await admin.query('SHOW server_version');
    results.postgres = { version: version.rows[0].server_version, ...(await measureStore('PostgreSQL', store)) };
  } finally { await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
}
if (arg('--http') !== '0') results.http = await measureHttp();
if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`); console.log(`\nwrote ${out}`); }
process.exit(0);
