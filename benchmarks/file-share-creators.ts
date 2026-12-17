/** What a share's creator check adds to every serve (review of #1368, item 4a;
 * wiki features/project-files § Sharing): a Latest link served through
 * `publicFileLink`, and a named share's roots (`fileShareRoots`), each timed
 * with and without judging the creator by what they hold now
 * (src/platform/file-share-creators.ts: one `capabilitiesAsync` read).
 *
 * The authorization tables are filled as a busy installation's: 2,000
 * organizations, 4,000 projects, 20,000 people each a member of one
 * organization with an organization grant, plus 20,000 project grants. The
 * sharer is one of them; the person a share is with holds only shares.
 *
 * Usage: tsx benchmarks/file-share-creators.ts [--postgres <url>] [--out <file.json>]
 * Without --postgres only SQLite runs (KARMAX_TEST_POSTGRES_URL is used when set). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { createFileLink, putFileGrant } from '../src/store/file-shares.js';
import { publicFileLink } from '../src/gateway/file-sharing.js';
import { ShareCreators } from '../src/platform/file-share-creators.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { engineFor } from '../src/platform/authz/index.js';
import { FILE_SHARE_REACH, fileShareRoots } from '../src/platform/authz/rules/file-shares.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const ORGANIZATIONS = 2_000, PROJECTS = 4_000, PEOPLE = 20_000, RUNS = 600;
void PROJECTS;
const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;
const ms = (value: number) => Math.round(value * 1000) / 1000;

async function time(run: () => Promise<unknown>): Promise<{ p50: number; p95: number }> {
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const started = performance.now();
    await run();
    if (i >= 100) times.push(performance.now() - started);
  }
  return { p50: ms(quantile(times, 0.5)), p95: ms(quantile(times, 0.95)) };
}

async function measure(name: string, store: Store) {
  const db = store.db;
  const started = performance.now();
  const authorization = await AuthorizationService.create(store);
  const project = await store.createProject('Benchmark');
  const organizationId = project.organizationId!;
  // Organizations, memberships and grants, written straight into their tables (the service's own writes would take minutes).
  const insert = async (sql: string, width: number, rows: unknown[][]) => db.transaction(async () => {
    for (let i = 0; i < rows.length; i += 200) {
      const slice = rows.slice(i, i + 200);
      await db.prepare(`${sql} VALUES ${slice.map(() => `(${Array(width).fill('?').join(', ')})`).join(', ')} ON CONFLICT DO NOTHING`).run(...slice.flat());
    }
  });
  await insert('INSERT INTO organizations (id, name, slug, kind, createdAt)', 5,
    Array.from({ length: ORGANIZATIONS }, (_, i) => [`org_b${i}`, `Org ${i}`, `org-b${i}`, 'team', 1]));
  await insert('INSERT INTO organization_memberships (organizationId, userId, role, joinedAt)', 4,
    Array.from({ length: PEOPLE }, (_, u) => [`org_b${u % ORGANIZATIONS}`, `u${u}`, 'member', 1]));
  const grant = (principalId: string, scopeKey: string, profileId: string) => [principalId, scopeKey,
    JSON.stringify({ principalId, scopeKey, profileId, grantedBy: 'system:bench', grantedAt: 1 })];
  await insert('INSERT INTO principal_grants (principalId, scopeKey, json)', 3, Array.from({ length: PEOPLE }, (_, u) => [
    grant(`user:u${u}`, organizationScope(`org_b${u % ORGANIZATIONS}`), 'developer'), grant(`user:u${u}`, projectScope(`proj_b${u % PROJECTS}`), 'viewer')]).flat());
  // The sharer: a member with a project grant, through the service.
  await authorization.grant('system:bench', { principalId: 'user:sharer', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await store.setOrganizationMembership(organizationId, 'sharer', 'member');
  const filled = Number((await db.prepare('SELECT COUNT(*) AS n FROM principal_grants').get() as { n: number }).n);
  const fillSeconds = (performance.now() - started) / 1000;
  await store.kvSet(`conversation-sharing:organization:${organizationId}`, 'enabled');
  const link = (await createFileLink(db, { projectId: project.id, path: 'site/docs', kind: 'latest', nodeKind: 'directory', data: true,
    createdAt: Date.now(), createdBy: 'user:sharer' })).link;
  await putFileGrant(db, { projectId: project.id, organizationId, path: 'site/docs', kind: 'folder', grantee: 'user:holder', access: 'read', data: true,
    createdBy: 'user:sharer', at: Date.now() });
  const creators = new ShareCreators({ store, authorization });
  const tokens = new TokenAuthority(store);
  const holder = (await tokens.mintPrincipal('user:holder', [], project.id, undefined, organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
  const principal = (await engineFor({ store, tokens }).principal(holder))!;
  const withCheck = engineFor({ store, tokens, authorization });
  // The engine without the service (engineFor keeps one per token authority): no creator to judge with.
  const bare = engineFor({ store, tokens: new TokenAuthority(store) });
  const result = {
    backend: name, fillSeconds: Math.round(fillSeconds * 10) / 10, principalGrants: filled,
    creatorReach: await time(() => creators.reach('user:sharer', project.id)),
    publicLink: { without: await time(() => publicFileLink(store, link.id)), with: await time(() => publicFileLink(store, link.id, Date.now(), { creators })) },
    shareRoots: {
      without: await time(() => fileShareRoots(bare, principal, project.id)),
      with: await time(() => fileShareRoots(withCheck, principal, project.id)),
    },
  };
  console.log(JSON.stringify(result));
  return result;
}

const results = [];
{
  const store = await Store.create(':memory:');
  results.push(await measure('SQLite', store));
  await store.close();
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
