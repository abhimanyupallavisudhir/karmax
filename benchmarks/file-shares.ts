/** The share check on Files' hot path, at scale (wiki planned/files-drive D11;
 * features/project-files § Sharing, features/permission-engine § File shares).
 *
 * 1,000,000 `file_grants` rows: 2,000 projects in 200 organizations, 100,000
 * people; one heavy person holds 5,000 shares (50 in one project). Times, on
 * SQLite and PostgreSQL:
 *  - what every Files request asks of a member (two capability checks), the
 *    path that is unchanged by sharing (the share lookup never runs for them);
 *  - the same request by someone holding only shares: the two refused checks,
 *    the principal, and the engine's `fileShareRoots` (grants read + the
 *    token's fences + the organization's member/outside check);
 *  - someone with neither (refused after one empty indexed read);
 *  - Shared with me (50 rows, then the next page) and sharing one path;
 * and prints each query's plan.
 *
 * Usage: tsx benchmarks/file-shares.ts [--rows 1000000] [--postgres <url>] [--out <file.json>]
 * Without --postgres only SQLite runs (KARMAX_TEST_POSTGRES_URL is used when set). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { granteeProjectGrants, holdFileShares, putFileGrant, releaseFileShares, sharedWith } from '../src/store/file-shares.js';
import { pathHash } from '../src/domain/file-activity.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { engineFor } from '../src/platform/authz/index.js';
import { FILE_SHARE_REACH, fileShareRoots } from '../src/platform/authz/rules/file-shares.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const ROWS = Number(arg('--rows') ?? 1_000_000);
const PROJECTS = 2_000;
const ORGANIZATIONS = 200;
const PEOPLE = 100_000;
const RUNS = 201;
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');

const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;
const ms = (value: number) => Math.round(value * 1000) / 1000;
let seed = 0x2545f491;
const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) % 1_000_000) / 1_000_000; };
const HEAVY = 'user:heavy';

async function fill(store: Store, target: { projectId: string; organizationId: string }): Promise<{ rows: number; seconds: number }> {
  const started = performance.now();
  const db = store.db;
  let rows = 0;
  const pending: unknown[][] = [];
  const flush = async () => {
    if (!pending.length) return;
    const batch = pending.splice(0);
    await db.transaction(async () => {
      for (let i = 0; i < batch.length; i += 200) {
        const slice = batch.slice(i, i + 200);
        await db.prepare(`INSERT INTO file_grants (id, projectId, organizationId, path, pathHash, kind, grantee, access, data, expiresAt, createdBy, createdAt, updatedAt)
          VALUES ${slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`).run(...slice.flat());
      }
    });
  };
  const add = (projectId: string, organizationId: string, grantee: string, filesPath: string, at: number, expiresAt: number | null) => {
    pending.push([`fg_${crypto.randomBytes(12).toString('base64url')}`, projectId, organizationId, filesPath, pathHash(filesPath), 'folder', grantee,
      random() < 0.3 ? 'write' : 'read', 1, expiresAt, 'user:owner', at, at]);
    rows++;
  };
  // The heavy person: 50 shares in the measured project, 4,950 across others (some expired).
  for (let i = 0; i < 50; i++) add(target.projectId, target.organizationId, HEAVY, `site/clients/client-${i}`, 1_000 + i, null);
  for (let i = 0; i < 4_950; i++) add(`proj_${i % PROJECTS}`, `org_${i % ORGANIZATIONS}`, HEAVY, `drive/folder-${i}`, 2_000 + i, i % 10 === 0 ? 1 : null);
  while (rows < ROWS) {
    const project = Math.floor(random() * PROJECTS);
    add(`proj_${project}`, `org_${project % ORGANIZATIONS}`, `user:p${Math.floor(random() * PEOPLE)}`, `folder-${Math.floor(random() * 500)}/sub-${rows}`,
      10_000 + rows, random() < 0.1 ? 5 : null);
    if (pending.length >= 5_000) await flush();
  }
  await flush();
  if (db.dialect === 'postgres') await db.exec('ANALYZE file_grants'); else await db.exec('ANALYZE');
  return { rows, seconds: Math.round((performance.now() - started) / 100) / 10 };
}

async function time(run: () => Promise<unknown>): Promise<{ median: number; p95: number }> {
  for (let i = 0; i < 5; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) { const start = performance.now(); await run(); times.push(performance.now() - start); }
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

async function measure(name: string, store: Store) {
  await store.claimPersonalOrganization('owner');
  const organization = await store.createOrganization({ name: `Bench ${crypto.randomBytes(3).toString('hex')}`, ownerUserId: 'owner' });
  const project = await store.createProject('Measured', {}, organization.id);
  await store.setOrganizationMembership(organization.id, 'heavy', 'member');
  console.log(`\n${name}: filling ${ROWS.toLocaleString('en')} grants…`);
  const filled = await fill(store, { projectId: project.id, organizationId: organization.id });
  console.log(`  filled ${filled.rows.toLocaleString('en')} rows in ${filled.seconds} s`);
  const tokens = new TokenAuthority(store);
  const engine = engineFor({ store, tokens });
  const scope = { projectId: project.id, organizationId: organization.id };
  // Tokens as the gateway mints them for a session in this project.
  const member = (await tokens.mintPrincipal('user:member', ['repository:read', 'project:settings:read'], project.id, undefined, organization.id)).token;
  const grantee = (await tokens.mintPrincipal(HEAVY, [], project.id, undefined, organization.id, undefined, { shares: FILE_SHARE_REACH })).token;
  const stranger = (await tokens.mintPrincipal('user:stranger', [], project.id, undefined, organization.id, undefined, { shares: FILE_SHARE_REACH })).token;
  /** What the gateway's `filesAccess` asks for each Files request. */
  const filesAccess = async (token: string) => {
    const [read, data] = await Promise.all([engine.check(token, 'repository:read', scope), engine.check(token, 'project:settings:read', scope)]);
    if (read.ok) return { read: true, data: data.ok };
    const principal = await engine.principal(token);
    const roots = principal ? await fileShareRoots(engine, principal, project.id) : [];
    return { read: roots.length > 0, roots };
  };
  if (!(await filesAccess(grantee)).read || (await filesAccess(stranger)).read || !(await filesAccess(member)).read) throw new Error('the corpus does not decide as expected');
  const page1 = await sharedWith(store.db, HEAVY, Date.now(), { limit: 50 });
  // A rename through Files in a project of ~500 grants (proj_0): its shares held while it runs, then carried to the new name (and back, next run).
  let renamed = false;
  const rename = async () => {
    const [from, to] = renamed ? ['folder-7-renamed', 'folder-7'] : ['folder-7', 'folder-7-renamed'];
    const hold = crypto.randomBytes(6).toString('hex');
    await holdFileShares(store.db, 'proj_0', [from], hold, Date.now());
    await releaseFileShares(store.db, 'proj_0', hold, [{ op: 'move', from, to }], Date.now());
    renamed = !renamed;
  };
  const projectGrants = Number((await store.db.prepare('SELECT COUNT(*) AS n FROM file_grants WHERE projectId = ?').get('proj_0') as { n: number }).n);
  const timings = {
    'A member’s Files request (two capability checks; no share lookup)': await time(() => filesAccess(member)),
    'Someone holding only shares (50 here, 5,000 in all): checks + grants + fences + organization': await time(() => filesAccess(grantee)),
    'The share part alone (fileShareRoots)': await time(async () => fileShareRoots(engine, (await engine.principal(grantee))!, project.id)),
    'The grants read alone (granteeProjectGrants)': await time(() => granteeProjectGrants(store.db, HEAVY, project.id, Date.now())),
    'Someone with neither: refused after one empty read': await time(() => filesAccess(stranger)),
    'Shared with me, first page (50 of 5,000)': await time(() => sharedWith(store.db, HEAVY, Date.now(), { limit: 50 })),
    'Shared with me, next page': await time(() => sharedWith(store.db, HEAVY, Date.now(), { limit: 50, before: page1.next! })),
    [`A rename through Files (hold + carry), project of ${projectGrants} grants`]: await time(rename),
    'Share a path with one person (upsert)': await time(() => putFileGrant(store.db, { projectId: project.id, organizationId: organization.id, path: `bench/${Math.random()}`,
      kind: 'folder', grantee: 'user:p1', access: 'read', data: true, createdBy: 'user:owner', at: Date.now() })),
  };
  const plans = {
    'Hot path: a person’s grants in a project (grantee, projectId)': await plan(store,
      'SELECT id, path, kind, access, data, expiresAt FROM file_grants WHERE grantee = ? AND projectId = ? AND endedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?)', [HEAVY, project.id, Date.now()]),
    'Shared with me (grantee, createdAt)': await plan(store,
      'SELECT * FROM file_grants WHERE grantee = ? AND endedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?) ORDER BY createdAt DESC, id DESC LIMIT ?', [HEAVY, Date.now(), 51]),
    'Shared with me, next page (row-value cursor)': await plan(store,
      'SELECT * FROM file_grants WHERE grantee = ? AND endedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?) AND createdAt <= ? AND (createdAt, id) < (?, ?) ORDER BY createdAt DESC, id DESC LIMIT ?',
      [HEAVY, Date.now(), page1.next!.at, page1.next!.at, page1.next!.id, 51]),
    'A move holds a project’s shares at a path: the project’s live grants (projectId prefix)': await plan(store,
      'SELECT id, path FROM file_grants WHERE projectId = ? AND endedAt IS NULL', ['proj_0']),
    'Who a path is shared with (projectId, pathHash)': await plan(store,
      'SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? AND endedAt IS NULL ORDER BY createdAt LIMIT ?', [project.id, pathHash('site/clients/client-1'), 200]),
  };
  for (const [label, value] of Object.entries(timings)) console.log(`  ${label}: median ${value.median} ms, p95 ${value.p95} ms`);
  for (const [label, value] of Object.entries(plans)) console.log(`  plan — ${label}:\n    ${value.split('\n').join('\n    ')}`);
  return { filled, timings, plans };
}

const results: Record<string, unknown> = { rows: ROWS, projects: PROJECTS, organizations: ORGANIZATIONS, people: PEOPLE, runs: RUNS,
  host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`, at: new Date().toISOString() };
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-file-shares-bench-'));
  const store = await Store.create(path.join(dir, 'bench.sqlite'));
  try { results.sqlite = await measure('SQLite', store); } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
if (postgresUrl) {
  const schema = `bench_shares_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  try {
    const version = await admin.query('SHOW server_version');
    results.postgres = { version: version.rows[0].server_version, ...(await measure('PostgreSQL', store)) };
  } finally { await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
}
if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`); console.log(`\nwrote ${out}`); }
