import crypto from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { FILE_SHARE_REACH } from '../src/platform/authz/rules/file-shares.js';
import { ProjectFileChanges, StorageQuotaError } from '../src/world/project-file-changes.js';
import { projectScope } from '../src/platform/authorization.js';
import { FilesActivity } from '../src/platform/files-activity.js';

/**
 * Sharing files with people and by link through the API (wiki
 * planned/files-drive D11; features/project-files § Sharing): a share is a
 * grant of the permission engine, so the person reads (and, with Can edit,
 * changes) that file or folder through the routes members use, and nothing
 * else of the project — listings, files, Recent, bookmarks and the activity
 * log are each checked for leaks. Real bare "GitHub" remotes, real restic
 * data, a real gateway; SQLite, or PostgreSQL 16 with KARMAX_TEST_POSTGRES_URL.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// People who signed in and verified their address; Mallory signed up with someone else's and never verified it; Eve is of no organization here.
const PEOPLE = [
  { id: 'alice', name: 'Alice', email: 'alice@example.com', emailVerified: true },
  { id: 'bob', name: 'Bob', email: 'bob@example.com', emailVerified: true },
  { id: 'olga', name: 'Olga Outside', email: 'olga@elsewhere.test', emailVerified: true },
  { id: 'dana', name: 'Dana', email: 'dana@example.com', emailVerified: true },
  { id: 'mallory', name: 'Mallory', email: 'ceo@corp.test', emailVerified: false },
  { id: 'ceo', name: 'The CEO', email: 'ceo.personal@corp.test', emailVerified: true },
  { id: 'eve', name: 'Eve', email: 'eve@elsewhere.test', emailVerified: true },
];

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const backends = [{ name: 'SQLite', postgres: false }, ...(postgresUrl ? [{ name: 'PostgreSQL', postgres: true }] : [])];
let backend = backends[0]!;

/** A schema of its own on the test PostgreSQL server, dropped after the test. */
async function postgresStore(): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  const url = new URL(postgresUrl!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

async function fixture(options: { authorization?: boolean; repositories?: string[] } = {}) {
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const email = { configured: async () => true, send: async (message: { to: string; subject: string; text: string }) => { sent.push(message); } };
  const f = await projectFilesFixture(cleanups, { gateway: { email }, ...(options.authorization ? { authorization: true } : {}),
    ...(options.repositories ? { repositories: options.repositories } : {}),
    ...(backend.postgres ? { store: await postgresStore() } : {}) });
  const organizationId = f.project.organizationId!;
  f.store.connectUserNames(() => PEOPLE);
  await f.store.setOrganizationMembership(organizationId, 'alice', 'owner');
  await f.store.setOrganizationMembership(organizationId, 'bob', 'member');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const admin = (await f.tokens.mintPrincipal('user:alice', capsOf('administrator') as string[], undefined, undefined, organizationId)).token;
  // People with no grant in the project: their browser sessions hold nothing there, and reach what is shared with them (as auth() mints them).
  const personToken = async (id: string) => (await f.tokens.mintPrincipal(`user:${id}`, [], f.project.id, undefined, organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
  const bob = await personToken('bob');
  const olga = await personToken('olga');
  const dana = await personToken('dana');
  const call = async (method: string, route: string, token: string | undefined, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json, text };
  };
  const projectRoute = (rest: string) => `/api/projects/${f.project.id}${rest}`;
  const files = (token: string, filesPath: string, query = '') => call('GET', projectRoute(`/files?path=${encodeURIComponent(filesPath)}${query}`), token);
  const raw = (token: string, filesPath: string) => call('GET', projectRoute(`/files/raw?path=${encodeURIComponent(filesPath)}`), token);
  const change = (token: string, changes: unknown[]) => call('POST', projectRoute('/files/changes'), token, { changes });
  const share = (path: string, people: string[], access: 'read' | 'write' = 'read', extra: Record<string, unknown> = {}, token = maintainer) =>
    call('POST', projectRoute('/file-shares/people'), token, { path, people, access, ...extra });
  const dialog = (path: string, token = maintainer) => call('GET', projectRoute(`/file-shares?path=${encodeURIComponent(path)}`), token);
  const link = (path: string, kind: string, extra: Record<string, unknown> = {}, token = maintainer) =>
    call('POST', projectRoute(`/file-shares?path=${encodeURIComponent(path)}`), token, { kind, ...extra });
  const shared = (id: string, query = '') => call('GET', `/api/shared-files/${id}${query}`, undefined);
  return { ...f, organizationId, sent, maintainer, admin, bob, olga, dana, personToken, call, projectRoute, files, raw, change, share, dialog, link, shared };
}

const linkId = (url: string) => url.split('/').pop()!;

describe.each(backends)('sharing files ($name)', (chosen) => {
  backend = chosen;
describe('with people', () => {
  beforeEach(() => { backend = chosen; });
  it('opens one folder to a person through the routes members use, and nothing else of the project', async () => {
    const f = await fixture();
    // Before: nothing.
    expect((await f.files(f.bob, 'site/docs')).status).toBe(403);
    const made = await f.share('site/docs', ['user:bob']);
    expect(made.status).toBe(200);
    expect(made.body.people).toEqual([expect.objectContaining({ grantee: 'user:bob', name: 'Bob', email: 'bob@example.com', access: 'read', path: 'site/docs' })]);
    // The folder and what is in it.
    const folder = await f.files(f.bob, 'site/docs');
    expect(folder.status).toBe(200);
    expect(folder.body.entries.map((entry: any) => entry.name)).toEqual(['guide.md']);
    expect(folder.body.writable).toBe(false);
    expect(folder.text).not.toContain(f.owner); // no repository URL or owner
    const guide = await f.raw(f.bob, 'site/docs/guide.md');
    expect(guide.status).toBe(200);
    expect(guide.text).toBe('## Guide\n');
    // Everything else answers exactly as a path that does not exist.
    const missing = await f.files(f.bob, 'site/nope');
    expect(missing.status).toBe(404);
    for (const outside of ['', 'site', 'site/src', 'site/data/raw', 'site-wiki', 'site/docs-other', 'site/docs/../src']) {
      const answer = await f.files(f.bob, outside);
      expect([outside, answer.status, answer.body]).toEqual([outside, 404, missing.body]);
    }
    for (const outside of ['site/src/app.ts', 'site/README.md', 'site/link-to-app', 'site/data/raw/pages/a.txt'])
      expect([outside, (await f.raw(f.bob, outside)).status]).toEqual([outside, 404]);
    // Only the default view; no branch list, task views, artifacts or the project's other shares.
    expect((await f.files(f.bob, 'site/docs', '&branch=main')).status).toBe(404);
    expect((await f.call('GET', f.projectRoute('/files/views'), f.bob)).status).toBe(403);
    expect((await f.call('GET', f.projectRoute('/artifacts'), f.bob)).status).toBe(403);
    expect((await f.call('GET', f.projectRoute('/file-shares'), f.bob)).status).toBe(403);
    expect((await f.call('GET', f.projectRoute(''), f.bob)).status).toBe(403);
    // The apps' offline manifest: the folder's files only.
    const manifest = await f.call('GET', f.projectRoute('/files/manifest?path=site/docs'), f.bob);
    expect(manifest.status).toBe(200);
    expect(manifest.body.files.map((file: any) => file.path)).toEqual(['guide.md']);
    expect((await f.call('GET', f.projectRoute('/files/manifest?path=site'), f.bob)).status).toBe(404);
    // The apps' check of what they keep: a pin inside the share is checked, one outside is as nothing.
    const checked = await f.call('POST', '/api/offline-files/check', f.bob, { pins: [
      { projectId: f.project.id, path: 'site/docs', revision: manifest.body.revision },
      { projectId: f.project.id, path: 'site/src', revision: 'x' },
      { projectId: f.project.id, path: 'site/docs', revision: 'x', branch: 'main' },
    ] });
    expect(checked.status).toBe(200);
    expect(checked.body.results.map((result: any) => result.status)).toEqual(['current', 'missing', 'missing']);
    // Can view: no changes, no staged uploads.
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/docs/new.md', text: 'x', expect: null }])).status).toBe(403);
    expect((await f.call('POST', f.projectRoute('/files/uploads'), f.bob, 'bytes', { 'content-type': 'application/octet-stream' })).status).toBe(403);
    // Ended: nothing again, at once.
    const grantId = made.body.people[0].id;
    expect((await f.call('DELETE', f.projectRoute(`/file-shares/people/${grantId}`), f.maintainer)).status).toBe(200);
    expect((await f.files(f.bob, 'site/docs')).status).toBe(403);
  }, 120_000);

  it('shows a share\'s subtree only in Recent, bookmarks and the activity log', async () => {
    const f = await fixture();
    // Alice works inside and outside the folder, bookmarks both, and opens a file outside.
    expect((await f.change(f.maintainer, [
      { op: 'write', path: 'site/docs/a.md', text: 'a\n', expect: null },
      { op: 'write', path: 'site/src/secret-plans.ts', text: 'x\n', expect: null },
    ])).status).toBe(200);
    for (const path of ['site/docs/guide.md', 'site/src'])
      expect((await f.call('POST', f.projectRoute('/bookmarks'), f.maintainer, { kind: 'file', path })).status).toBe(201);
    expect((await f.share('site/docs', ['bob@example.com'], 'write')).status).toBe(200);
    // Bob edits inside, then Alice moves a file from outside into it.
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/docs/c.md', text: 'c\n', expect: null }])).status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'move', from: 'site/docs/a.md', to: 'site/docs/z/a.md' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'site/src/secret-plans.ts', to: 'site/docs/plans.ts' }])).status).toBe(200);
    expect((await f.call('POST', f.projectRoute('/files/opens'), f.bob, { path: 'site/docs/guide.md' })).status).toBe(200);
    expect((await f.call('POST', f.projectRoute('/files/opens'), f.bob, { path: 'site/src/app.ts' })).status).toBe(404);
    // The project's log: only what happened inside, and never where a file came from outside it.
    const log = await f.call('GET', f.projectRoute('/files/activity'), f.bob);
    expect(log.status).toBe(200);
    const paths = log.body.activity.map((row: any) => [row.filesPath, row.fromFilesPath ?? null, row.path, row.place]);
    expect(paths.length).toBeGreaterThan(0);
    for (const [filesPath, fromFilesPath] of paths) {
      expect(filesPath.startsWith('site/docs/')).toBe(true);
      if (fromFilesPath) expect(fromFilesPath.startsWith('site/docs/')).toBe(true);
    }
    expect(log.text).not.toContain('secret-plans');
    expect(log.text).not.toContain('site/src');
    // A folder's log outside the share, or above it: as nothing.
    expect((await f.call('GET', f.projectRoute('/files/activity?path=site/src'), f.bob)).status).toBe(404);
    expect((await f.call('GET', f.projectRoute('/files/activity?path=site'), f.bob)).status).toBe(404);
    expect((await f.call('GET', f.projectRoute('/files/activity?path=site/docs'), f.bob)).body.activity.length).toBeGreaterThan(0);
    // Bookmarks: the one inside.
    const marks = await f.call('GET', f.projectRoute('/bookmarks'), f.bob);
    expect(marks.body.bookmarks.map((mark: any) => mark.path)).toEqual(['site/docs/guide.md']);
    expect((await f.files(f.bob, 'site/docs')).body.bookmarkedEntries).toEqual(['guide.md']);
    // Recent, in the project and across the organization: inside only.
    const recent = await f.call('GET', f.projectRoute('/files/recent'), f.bob);
    expect(recent.status).toBe(200);
    expect(recent.body.recent.map((row: any) => row.path).sort()).toEqual(['site/docs/c.md', 'site/docs/guide.md', 'site/docs/z/a.md']);
    // Across the organization (Bob is a member: he reads the organization, not this project).
    const member = (await f.tokens.mintPrincipal('user:bob', ['organization:read'], undefined, undefined, f.organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
    const org = await f.call('GET', `/api/organizations/${f.organizationId}/files/recent`, member);
    expect(org.status).toBe(200);
    expect(org.body.recent.length).toBeGreaterThan(0);
    expect(org.body.recent.every((row: any) => row.path.startsWith('site/docs/'))).toBe(true);
  }, 180_000);

  it('lets Can edit change what is inside, never the shared folder itself or anything outside; data inside needs no settings right', async () => {
    const f = await fixture();
    expect((await f.share('site/data/raw', ['user:bob'], 'write')).status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/data/raw/pages/n.txt', text: 'new\n', expect: null }])).status).toBe(200);
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/n.txt')).text).toBe('new\n');
    const upload = await f.call('POST', f.projectRoute('/files/uploads'), f.bob, 'uploaded', { 'content-type': 'application/octet-stream' });
    expect(upload.status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/data/raw/up.txt', upload: upload.body.upload, expect: null }])).status).toBe(200);
    // The shared folder itself stays (403: it is shared, not his); anything outside is as nothing (404).
    for (const [refused, status] of [
      [[{ op: 'delete', path: 'site/data/raw' }], 403],
      [[{ op: 'move', from: 'site/data/raw', to: 'site/data/raw/x' }], 403],
      [[{ op: 'move', from: 'site/data/raw/pages/a.txt', to: 'site/a.txt' }], 404],
      [[{ op: 'copy', from: 'site/README.md', to: 'site/data/raw/readme.md' }], 404],
      [[{ op: 'write', path: 'site/src/x.ts', text: 'x', expect: null }], 404],
      [[{ op: 'copy', from: 'site/data/raw/pages/a.txt', to: 'site/data/raw/a.txt', fromBranch: 'main' }], 404],
    ] as const) expect([refused, (await f.change(f.bob, refused as unknown as unknown[])).status]).toEqual([refused, status]);
    expect((await f.change(f.bob, [{ op: 'delete', path: 'site/data/raw' }])).body.error).not.toMatch(/data|settings/);
    expect((await f.raw(f.maintainer, 'site/src/x.ts')).status).toBe(404);
    // A shared file: its content may change, the file itself stays.
    expect((await f.share('site/README.md', ['user:bob'], 'write')).status).toBe(200);
    const readme = await f.files(f.bob, 'site/README.md');
    expect(readme.body.writable).toBe(true);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/README.md', text: '# Edited\n', expect: readme.body.version }])).status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'delete', path: 'site/README.md' }])).status).toBe(403);
    expect((await f.raw(f.bob, 'site/README.md')).text).toBe('# Edited\n');
  }, 180_000);

  it('stops at its expiry without anything running, and changes when its owner changes it', async () => {
    const f = await fixture();
    // Made with an expiry no runner, however slow, reaches before the checks below (a 5 s one was refused as
    // already past on a loaded CI runner); the expiry itself is tested by moving it close and waiting it out.
    const made = await f.share('site/docs', ['user:bob'], 'read', { expiresAt: Date.now() + 10 * 60_000 });
    expect(made.status).toBe(200);
    expect((await f.files(f.bob, 'site/docs')).status).toBe(200);
    const shareId = made.body.people[0].id;
    let endsAt = 0;
    // Moved close: a date that passed before the request arrived is refused as past, so try a fresh one.
    for (let attempt = 0; attempt < 5; attempt++) {
      endsAt = Date.now() + 2_000;
      const moved = await f.call('PATCH', f.projectRoute(`/file-shares/people/${shareId}`), f.maintainer, { expiresAt: endsAt });
      if (moved.status === 200) break;
      expect(moved.status).toBe(400);
      expect(Date.now()).toBeGreaterThan(endsAt);
    }
    while (Date.now() <= endsAt) await new Promise((resolve) => setTimeout(resolve, endsAt - Date.now() + 50));
    expect((await f.files(f.bob, 'site/docs')).status).toBe(403);
    // A date already past is refused; no expiry at all is fine.
    expect((await f.share('site/docs', ['user:bob'], 'read', { expiresAt: Date.now() - 1 })).status).toBe(400);
    const grantId = shareId;
    expect((await f.call('PATCH', f.projectRoute(`/file-shares/people/${grantId}`), f.maintainer, { expiresAt: null, access: 'write' })).status).toBe(200);
    expect((await f.files(f.bob, 'site/docs')).body.writable).toBe(true);
    // The dialog lists who it is shared with.
    expect((await f.dialog('site/docs')).body.people).toEqual([expect.objectContaining({ id: grantId, access: 'write', name: 'Bob' })]);
  }, 120_000);

  it('follows who may share: inside the organization always, outside while the organization allows it, by email with an invite', async () => {
    const f = await fixture();
    // Sharing is a maintainer's (project:files:share); Bob cannot reshare what he was given.
    expect((await f.share('site/docs', ['user:bob'])).status).toBe(200);
    expect((await f.share('site/docs', ['user:olga'], 'read', {}, f.bob)).status).toBe(403);
    // Outside the organization: allowed by default.
    expect((await f.share('site/docs', ['olga@elsewhere.test'])).status).toBe(200);
    expect((await f.files(f.olga, 'site/docs')).status).toBe(200);
    // An administrator turns it off: no new outside shares, and the existing ones stop while it is off.
    const policy = await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { outside: false });
    expect(policy.status).toBe(200);
    expect(policy.body.outside).toBe(false);
    expect((await f.call('GET', `/api/organizations/${f.organizationId}/conversation-sharing`, f.maintainer)).body.outside).toBe(false);
    const refused = await f.share('site/src', ['user:olga']);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/outside/i);
    expect((await f.files(f.olga, 'site/docs')).status).toBe(404); // Outside the organization: the answer a missing one gets (wiki features/public-projects § Zero leakage).
    expect((await f.share('site/src', ['user:bob'])).status).toBe(200);
    expect((await f.dialog('site/docs')).body.outside).toBe(false);
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { outside: true });
    expect((await f.files(f.olga, 'site/docs')).status).toBe(200);
    // Someone without an account: an invite to sign in, the only email sent (people with accounts find it in Shared with me).
    expect(f.sent.length).toBe(0);
    const invited = await f.share('site/docs', ['newcomer@example.org'], 'write');
    expect(invited.status).toBe(200);
    expect(invited.body.people).toEqual([expect.objectContaining({ grantee: 'email:newcomer@example.org', pending: true, access: 'write' })]);
    expect(f.sent).toEqual([expect.objectContaining({ to: 'newcomer@example.org', subject: expect.stringContaining('docs') })]);
    expect(f.sent[0]!.text).toContain('Alice');
    // An address that has an account is that person: no email.
    const byEmail = await f.share('site/src', ['DANA@example.com']);
    expect(byEmail.body.people).toEqual([expect.objectContaining({ grantee: 'user:dana', name: 'Dana' })]);
    expect(f.sent.length).toBe(1);
    // Not an address or a person: refused before anything is shared.
    expect((await f.share('site/docs', ['not an address'])).status).toBe(400);
    expect((await f.share('site/docs', ['user:nobody'])).status).toBe(400);
  }, 120_000);

  it('gives what was shared with an email address to whoever signs in with it', async () => {
    const f = await fixture();
    f.store.connectUserNames(() => PEOPLE.filter((person) => person.id !== 'dana'));
    expect((await f.share('site/docs', ['dana@example.com'])).body.people[0].pending).toBe(true);
    // Dana creates her account with that address.
    f.store.connectUserNames(() => PEOPLE);
    const mine = await f.call('GET', '/api/files/shared-with-me', f.dana);
    expect(mine.status).toBe(200);
    expect(mine.body.shared).toEqual([expect.objectContaining({ path: 'site/docs', name: 'docs', access: 'read' })]);
    expect((await f.files(f.dana, 'site/docs')).status).toBe(200);
    expect((await f.dialog('site/docs')).body.people).toEqual([expect.objectContaining({ grantee: 'user:dana', name: 'Dana' })]);
  }, 120_000);

  it('lists Shared with me from write-time rows, newest first, from every organization, without what expired', async () => {
    const f = await fixture();
    const other = await f.store.createOrganization({ name: 'Elsewhere Inc', ownerUserId: 'olga' });
    const elsewhere = await f.store.createProject('Reports', {}, other.id);
    expect((await f.share('site/docs', ['user:bob'])).status).toBe(200);
    expect((await f.share('site/README.md', ['user:bob'], 'write', { expiresAt: Date.now() + 60_000 })).status).toBe(200);
    expect((await f.share('site/src', ['user:bob'], 'read', { expiresAt: Date.now() + 1_000 })).status).toBe(200);
    // Shared by Olga in her own organization's project (written as the API would).
    const { putFileGrant } = await import('../src/store/file-shares.js');
    await putFileGrant(f.store.db, { projectId: elsewhere.id, organizationId: other.id, path: 'q3', kind: 'folder', grantee: 'user:bob', access: 'read',
      data: true, createdBy: 'user:olga', at: Date.now() + 5 });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    // A token of Bob's that no project fences (a token lists only the shares it reaches).
    const anywhere = (await f.tokens.mintPrincipal('user:bob', [], undefined, undefined, undefined, undefined, { shares: FILE_SHARE_REACH })).token;
    const mine = await f.call('GET', '/api/files/shared-with-me', anywhere);
    expect(mine.status).toBe(200);
    expect(mine.body.shared.map((row: any) => [row.name, row.projectName, row.organizationName, row.access, row.sharedByLabel])).toEqual([
      ['q3', 'Reports', 'Elsewhere Inc', 'read', 'Olga Outside'],
      ['README.md', 'Site Builder', expect.any(String), 'write', 'Alice'],
      ['docs', 'Site Builder', expect.any(String), 'read', 'Alice'],
    ]);
    expect(mine.body.shared[1]).toEqual(expect.objectContaining({ kind: 'file', path: 'site/README.md', projectId: f.project.id, expiresAt: expect.any(Number) }));
    // A page at a time.
    const first = await f.call('GET', '/api/files/shared-with-me?limit=2', anywhere);
    expect(first.body.shared.length).toBe(2);
    const second = await f.call('GET', `/api/files/shared-with-me?limit=2&after=${encodeURIComponent(first.body.next)}`, anywhere);
    expect(second.body.shared.map((row: any) => row.name)).toEqual(['docs']);
    // One entry by its id (the console opens it so); someone else's is not there.
    const one = await f.call('GET', `/api/files/shared-with-me/${mine.body.shared[2].id}`, anywhere);
    expect(one.body).toEqual(expect.objectContaining({ name: 'docs', path: 'site/docs', projectId: f.project.id }));
    expect((await f.call('GET', `/api/files/shared-with-me/${mine.body.shared[2].id}`, f.olga)).status).toBe(404);
    // Only people have a Shared with me.
    expect((await f.call('GET', '/api/files/shared-with-me', undefined)).status).toBe(401);
  }, 120_000);

  it('works the same for a token of the person that no project fences, and not for one fenced elsewhere or given no reach', async () => {
    const f = await fixture();
    expect((await f.share('site/docs', ['user:bob'])).status).toBe(200);
    const unscoped = (await f.tokens.mintPrincipal('user:bob', [], undefined, undefined, undefined, undefined, { shares: FILE_SHARE_REACH })).token;
    expect((await f.files(unscoped, 'site/docs')).status).toBe(200);
    expect((await f.files(unscoped, 'site/src')).status).toBe(404);
    // A token fenced to another project does not reach it.
    const fenced = (await f.tokens.mintPrincipal('user:bob', [], 'project_elsewhere', undefined, undefined, undefined, { shares: FILE_SHARE_REACH })).token;
    expect((await f.files(fenced, 'site/docs')).status).toBe(403);
    // Nor one that holds nothing and was given no reach (shares reach only as far as a token's own authority).
    const bare = (await f.tokens.mintPrincipal('user:bob', [], undefined)).token;
    expect((await f.files(bare, 'site/docs')).status).toBe(403);
  }, 120_000);
});

describe('by link: latest, snapshot and upload only, with expiry', () => {
  beforeEach(() => { backend = chosen; });
  it('serves the latest version under a Latest link, the pinned one under a Snapshot, and ends each at its expiry', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    const latest = await f.link('site/docs', 'latest');
    expect(latest.status).toBe(200);
    // Made with an expiry far enough ahead that no runner, however slow, reaches it before the checks below;
    // the expiry itself is tested by moving it close (PATCH) and waiting until it has passed.
    const madeExpiry = Date.now() + 10 * 60_000;
    const snapshot = await f.link('site/docs', 'snapshot', { expiresAt: madeExpiry });
    expect(snapshot.status).toBe(200);
    const dialog = await f.dialog('site/docs');
    expect(dialog.body.links.map((entry: any) => entry.kind)).toEqual(['latest', 'snapshot']);
    expect(dialog.body.links[1].expiresAt).toBe(madeExpiry);
    const [latestId, snapshotId] = dialog.body.links.map((entry: any) => linkId(entry.url));
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/docs/later.md', text: 'later\n', expect: null }])).status).toBe(200);
    expect((await f.shared(latestId)).body.entries.map((entry: any) => entry.name)).toEqual(['guide.md', 'later.md']);
    expect((await f.shared(latestId, '/raw?path=later.md')).text).toBe('later\n');
    expect((await f.shared(snapshotId)).body.entries.map((entry: any) => entry.name)).toEqual(['guide.md']);
    // Nothing outside the shared folder, by either link.
    for (const id of [latestId, snapshotId]) {
      expect((await f.shared(id, '?path=..')).status).toBe(404);
      expect((await f.shared(id, '/raw?path=../src/app.ts')).status).toBe(404);
    }
    // Its expiry: gone, page and API, with nothing running.
    const endsAt = Date.now() + 2_000;
    expect((await f.call('PATCH', f.projectRoute('/file-shares?path=site/docs&kind=snapshot'), f.maintainer, { expiresAt: endsAt })).body.expiresAt).toBe(endsAt);
    while (Date.now() <= endsAt) await new Promise((resolve) => setTimeout(resolve, endsAt - Date.now() + 50));
    expect((await f.shared(snapshotId)).status).toBe(404);
    expect((await fetch(`${f.server.url}/share/files/${snapshotId}`)).status).toBe(404);
    expect((await f.shared(latestId)).status).toBe(200);
    // Changing a link's expiry, and ending it.
    expect((await f.call('PATCH', f.projectRoute('/file-shares?path=site/docs&kind=latest'), f.maintainer, { expiresAt: Date.now() + 60_000 })).body.expiresAt)
      .toBeGreaterThan(Date.now());
    expect((await f.call('DELETE', f.projectRoute('/file-shares?path=site/docs&kind=latest'), f.maintainer)).status).toBe(200);
    expect((await f.shared(latestId)).status).toBe(404);
  }, 120_000);

  it('makes a Latest link when no kind is given; a Latest link beside a Snapshot ("Share latest instead") leaves the snapshot showing what was shared', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    // No kind: Latest (as Drive's Get link), and the dialog's own fields name it.
    const made = await f.call('POST', f.projectRoute('/file-shares?path=site/docs'), f.maintainer, {});
    expect(made.status).toBe(200);
    expect(made.body.links.map((entry: any) => entry.kind)).toEqual(['latest']);
    expect(made.body).toEqual(expect.objectContaining({ url: made.body.links[0].url, kind: 'directory' }));
    const latestId = linkId(made.body.links[0].url);
    // Without a kind, changing and ending one mean the Latest link too.
    expect((await f.call('PATCH', f.projectRoute('/file-shares?path=site/docs'), f.maintainer, { expiresAt: Date.now() + 60_000 })).body.kind).toBe('latest');
    expect((await f.call('DELETE', f.projectRoute('/file-shares?path=site/docs'), f.maintainer)).status).toBe(200);
    expect((await f.shared(latestId)).status).toBe(404);
    // Share this version, then Share latest instead: a new Latest link; the snapshot's URL keeps the version that was shared.
    const snapshot = await f.link('site/docs/guide.md', 'snapshot');
    const snapshotId = linkId(snapshot.body.links[0].url);
    const latest = await f.link('site/docs/guide.md', 'latest');
    expect(latest.body.links.map((entry: any) => entry.kind)).toEqual(['latest', 'snapshot']);
    const newId = linkId(latest.body.links[0].url);
    expect(newId).not.toBe(snapshotId);
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/docs/guide.md', text: '## Guide, now\n' }])).status).toBe(200);
    expect((await f.shared(newId, '/raw')).text).toBe('## Guide, now\n');
    expect((await f.shared(snapshotId, '/raw')).text).toBe('## Guide\n');
    // Removing the snapshot stays its own choice.
    expect((await f.call('DELETE', f.projectRoute('/file-shares?path=site/docs/guide.md&kind=snapshot'), f.maintainer)).status).toBe(200);
    expect((await f.shared(snapshotId)).status).toBe(404);
    expect((await f.shared(newId, '/raw')).text).toBe('## Guide, now\n');
  }, 120_000);

  it('answers every link only while the organization allows public links', async () => {
    const f = await fixture();
    expect((await f.link('site/docs', 'latest')).status).toBe(409); // feature_off, as every switched-off feature answers
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    const made = await f.link('site/docs', 'latest');
    expect(made.status).toBe(200);
    const id = linkId(made.body.links.find((entry: any) => entry.kind === 'latest').url);
    expect((await f.shared(id)).status).toBe(200);
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: false });
    expect((await f.shared(id)).status).toBe(404);
    // People's shares do not depend on it.
    expect((await f.share('site/docs', ['user:bob'])).status).toBe(200);
  }, 120_000);

  it('takes files into a data folder through an Upload only link, which shows nothing of what is there', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    // Only into data: a drop box never commits to a repository.
    expect((await f.link('site/docs', 'upload')).status).toBe(400);
    const made = await f.link('site/data/raw/pages', 'upload');
    expect(made.status).toBe(200);
    const id = linkId(made.body.links.find((entry: any) => entry.kind === 'upload').url);
    // What the drop page learns: that it is a drop box, and its folder's name. No entries, no files.
    const info = await f.shared(id);
    expect(info.status).toBe(200);
    expect(info.body).toEqual({ shared: { kind: 'upload', name: 'pages', createdAt: expect.any(Number) } });
    expect((await f.shared(id, '?path=a.txt')).status).toBe(404);
    expect((await f.shared(id, '/raw?path=a.txt')).status).toBe(404);
    const drop = (name: string, bytes: string) => f.call('POST', `/api/shared-files/${id}/uploads?name=${encodeURIComponent(name)}`, undefined, bytes,
      { 'content-type': 'application/octet-stream' });
    const one = await drop('hello.txt', 'hello\n');
    // Received, and nothing more: the name it got would say which names are there (CEO review of #1368).
    expect(one).toEqual(expect.objectContaining({ status: 200, body: { received: true, size: 6 } }));
    // A name already there is never overwritten (the uploader cannot see it): the new file gets another name, untold.
    expect((await drop('hello.txt', 'again\n')).body).toEqual({ received: true, size: 6 });
    expect((await drop('a.txt', 'not alpha\n')).body).toEqual({ received: true, size: 10 });
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/a (1).txt')).text).toBe('not alpha\n');
    // A name with a path keeps its last part only.
    expect((await drop('../../evil.sh', 'x')).body).toEqual({ received: true, size: 1 });
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/hello.txt')).text).toBe('hello\n');
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/hello (1).txt')).text).toBe('again\n');
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/a.txt')).text).toBe('alpha\n');
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/evil.sh')).status).toBe(200);
    // The activity log says it came through a link.
    const log = await f.call('GET', f.projectRoute('/files/activity?path=site/data/raw/pages/hello.txt'), f.maintainer);
    expect(log.body.activity[0]).toEqual(expect.objectContaining({ op: 'add' }));
    // Reads through it are refused, uploads through other links too.
    const latest = await f.link('site/docs', 'latest');
    const latestId = linkId(latest.body.links.find((entry: any) => entry.kind === 'latest').url);
    expect((await f.call('POST', `/api/shared-files/${latestId}/uploads?name=x.txt`, undefined, 'x', { 'content-type': 'application/octet-stream' })).status).toBe(404);
    // Ended: nothing more lands.
    await f.call('DELETE', f.projectRoute('/file-shares?path=site/data/raw/pages&kind=upload'), f.maintainer);
    expect((await drop('late.txt', 'late')).status).toBe(404);
  }, 180_000);

describe('what a share may not do (review 1)', () => {
  beforeEach(() => { backend = chosen; });
  it('gives nothing to an account that only claims an address, and no bearer token claims its invite', async () => {
    const f = await fixture();
    // Mallory signed up as ceo@corp.test without proving it: the share waits for whoever reads that address's mail.
    const made = await f.share('site/docs', ['ceo@corp.test'], 'write');
    expect(made.body.people).toEqual([expect.objectContaining({ grantee: 'email:ceo@corp.test', pending: true })]);
    expect(f.sent.length).toBe(1);
    const mallory = await f.personToken('mallory');
    expect((await f.call('GET', '/api/files/shared-with-me', mallory)).body.shared).toEqual([]);
    expect((await f.files(mallory, 'site/docs')).status).toBe(404); // Outside the organization: the answer a missing one gets (wiki features/public-projects § Zero leakage).
    // The invite carries a secret, claimed only from a person's own sign-in (tests/file-sharing-sessions.test.ts): never with a bearer token.
    const secret = /\/invite\?share=([A-Za-z0-9_-]{43})/.exec(f.sent[0]!.text)?.[1];
    expect(secret).toBeTruthy();
    expect((await f.call('POST', '/api/files/shared-with-me/claim', mallory, { token: secret })).status).toBe(403);
    expect((await f.files(mallory, 'site/docs')).status).toBe(404);
    // Shared again with that address: still nobody's account, a new invite.
    expect((await f.share('site/src', ['ceo@corp.test'])).body.people[0].pending).toBe(true);
  }, 120_000);

  it('names by id only people of the organization or already shared with in it; anyone else answers as nobody', async () => {
    const f = await fixture();
    const eve = await f.share('site/docs', ['user:eve']);
    const nobody = await f.share('site/docs', ['user:nobody']);
    expect([eve.status, eve.body]).toEqual([nobody.status, { error: nobody.body.error.replace('user:nobody', 'user:eve') }]);
    expect(eve.status).toBe(400);
    // By address, Eve is found; then she is someone it shares with, by id too.
    expect((await f.share('site/docs', ['eve@elsewhere.test'])).body.people[0].grantee).toBe('user:eve');
    expect((await f.share('site/src', ['user:eve'])).status).toBe(200);
  }, 120_000);

  it('answers an Upload only link 507 when the organization\'s storage is full, as every write path does', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    const made = await f.link('site/data/raw/pages', 'upload');
    expect(made.status).toBe(200);
    const id = linkId(made.body.links.find((entry: any) => entry.kind === 'upload').url);
    // The data writer refuses for room as it does past the quota (tests/files-native-writes.test.ts drives the real refusal).
    vi.spyOn(ProjectFileChanges.prototype, 'apply').mockRejectedValue(new StorageQuotaError());
    const refused = await f.call('POST', `/api/shared-files/${id}/uploads?name=big.bin`, undefined, crypto.randomBytes(200_000),
      { 'content-type': 'application/octet-stream' });
    expect(refused).toEqual(expect.objectContaining({ status: 507, body: { error: 'Not enough storage: the organization’s storage quota is used up.' } }));
    vi.restoreAllMocks();
  }, 180_000);

  it('shows a link\'s URL only to who may share it, an upload link\'s only to who may change data', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    expect((await f.link('site/docs', 'latest')).status).toBe(200);
    expect((await f.link('site/data/raw', 'upload')).status).toBe(200);
    const sharer = await f.tokenFor((capsOf('maintainer') as string[]).filter((cap) => !cap.startsWith('project:settings')).concat('project:settings:read'));
    for (const [who, token, latest, upload] of [['viewer', f.viewer, false, false], ['sharer', sharer, true, false], ['maintainer', f.maintainer, true, true]] as const) {
      const all = await f.call('GET', f.projectRoute('/file-shares'), token);
      expect(all.status).toBe(200);
      const byKind = Object.fromEntries(all.body.links.map((link: any) => [link.kind, link]));
      expect([who, 'url' in byKind.latest, 'url' in byKind.upload]).toEqual([who, latest, upload]);
      expect(byKind.upload).toEqual(expect.objectContaining({ kind: 'upload', path: 'site/data/raw' }));
      const one = await f.dialog('site/data/raw', token);
      expect([who, one.body.links.some((link: any) => 'url' in link)]).toEqual([who, upload]);
      if (!upload) expect(JSON.stringify([all.body, one.body])).not.toMatch(/\/share\/files\/[A-Za-z0-9_-]{43}"[^}]*"upload"|"kind":"upload"[^}]*\/share\/files\//);
    }
    expect((await f.dialog('site/docs', f.viewer)).body.links[0]).not.toHaveProperty('url');
  }, 120_000);

  it('lets Can edit bookmark inside a share, as it changes there, never the shared item itself', async () => {
    const f = await fixture();
    expect((await f.share('site/docs', ['user:bob'], 'write')).status).toBe(200);
    expect((await f.call('POST', f.projectRoute('/bookmarks'), f.bob, { kind: 'file', path: 'site/docs/guide.md' })).status).toBe(201);
    expect((await f.call('POST', f.projectRoute('/bookmarks'), f.bob, { kind: 'file', path: 'site/docs' })).status).toBe(403);
    expect((await f.call('POST', f.projectRoute('/bookmarks'), f.maintainer, { kind: 'file', path: 'site/docs' })).status).toBe(201);
    expect((await f.call('DELETE', f.projectRoute(`/bookmarks?path=${encodeURIComponent('site/docs')}`), f.bob)).status).toBe(403);
    expect((await f.files(f.bob, 'site/docs')).body.mayBookmark).toBe(false);
  }, 120_000);

  it('holds writes through a share while the project moves, as members\' are held', async () => {
    const f = await fixture();
    expect((await f.share('site/docs', ['user:bob'], 'write')).status).toBe(200);
    await f.store.kvSet(`project-transfer-lock:${f.project.id}`, JSON.stringify({ expiresAt: Date.now() + 60_000, kind: 'move' }));
    const held = await f.change(f.bob, [{ op: 'write', path: 'site/docs/x.md', text: 'x', expect: null }]);
    expect([held.status, held.body.error]).toEqual([409, expect.stringMatching(/move in progress/)]);
    expect((await f.files(f.bob, 'site/docs')).status).toBe(200);
    expect((await f.files(f.bob, 'site/docs')).body.writable).toBe(false);
    await f.store.kvDelete(`project-transfer-lock:${f.project.id}`);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/docs/x.md', text: 'x', expect: null }])).status).toBe(200);
  }, 120_000);

  it('carries shares, links and bookmarks along a rename through Files, ends them at a delete, and leaves a new folder at the old path unshared', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    expect((await f.share('site/docs', ['user:bob'])).status).toBe(200);
    const latest = linkId((await f.link('site/docs', 'latest')).body.links.find((link: any) => link.kind === 'latest').url);
    expect((await f.call('POST', f.projectRoute('/bookmarks'), f.maintainer, { kind: 'file', path: 'site/docs/guide.md' })).status).toBe(201);
    // A move that fails (onto a file there) leaves everything where it was.
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'site/docs', to: 'site/README.md' }])).status).not.toBe(200);
    expect((await f.files(f.bob, 'site/docs')).status).toBe(200);
    // Renamed: the share, the Latest link and the bookmark follow it.
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'site/docs', to: 'site/manual' }])).status).toBe(200);
    expect((await f.files(f.bob, 'site/manual')).body.entries.map((entry: any) => entry.name)).toEqual(['guide.md']);
    expect((await f.dialog('site/manual')).body.people).toEqual([expect.objectContaining({ grantee: 'user:bob' })]);
    expect((await f.dialog('site/docs')).body.people).toEqual([]);
    const followed = await f.shared(latest);
    expect([followed.status, followed.body.entries?.map((entry: any) => entry.name)]).toEqual([200, ['guide.md']]);
    expect((await f.call('GET', f.projectRoute('/bookmarks'), f.maintainer)).body.bookmarks.map((mark: any) => mark.path)).toEqual(['site/manual/guide.md']);
    // A new folder made at the old path is nobody's share.
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/docs/new.md', text: 'new\n', expect: null }])).status).toBe(200);
    expect((await f.files(f.bob, 'site/docs')).status).toBe(404);
    expect((await f.shared(latest)).body.entries.map((entry: any) => entry.name)).toEqual(['guide.md']);
    // Deleted: it opens nothing; the rows are kept (ended) for a restore from Trash.
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/manual' }])).status).toBe(200);
    expect((await f.files(f.bob, 'site/manual')).status).toBe(403);
    expect((await f.shared(latest)).status).toBe(404);
    const ended = await f.store.db.prepare("SELECT COUNT(*) AS n FROM file_grants WHERE projectId = ? AND endedWhy LIKE 'deleted:%'").get(f.project.id) as { n: number };
    expect(Number(ended.n)).toBe(1);
  }, 180_000);
});

describe('Can edit reaches only the place it is made in (review 5)', () => {
  beforeEach(() => { backend = chosen; });
  it('gives nothing to change through a root Can edit share in a project with one repository (no top-level data)', async () => {
    const f = await fixture();
    const sharer = await f.tokenFor(['repository:read', 'project:read', 'project:settings:read', 'project:settings:write', 'project:files:share']);
    expect((await f.share('', ['user:bob'], 'write', {}, sharer)).status).toBe(200);
    for (const refused of [
      [{ op: 'write', path: 'site/new.md', text: 'x', expect: null }],
      [{ op: 'delete', path: 'site/README.md' }],
      [{ op: 'move', from: 'site/README.md', to: 'site/README2.md' }],
      [{ op: 'write', path: 'site/data/raw/new.txt', text: 'x', expect: null }],
      [{ op: 'write', path: 'top.txt', text: 'x', expect: null }],
    ]) expect([refused, [403, 404]]).toEqual([refused, expect.arrayContaining([(await f.change(f.bob, refused)).status])]);
    expect((await f.files(f.maintainer, 'site/new.md')).status).toBe(404);
    expect((await f.files(f.bob, '')).body.writable).toBe(false);
  }, 180_000);

  it('lets a sharer without merge-into share the root Can edit, which then changes its top-level data and never a repository', async () => {
    const f = await fixture({ repositories: ['notes'] });
    // The project's top level holds data of its own (made by its first file there): the place a root share is made in.
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'top.txt', text: 'top\n', expect: null }])).status).toBe(200);
    // May change data and share, may not change any repository.
    const sharer = await f.tokenFor(['repository:read', 'project:read', 'project:settings:read', 'project:settings:write', 'project:files:share']);
    expect((await f.share('site', ['user:bob'], 'write', {}, sharer))).toEqual(expect.objectContaining({ status: 403 }));
    expect((await f.share('', ['user:bob'], 'write', {}, sharer)).status).toBe(200);
    // Nothing of a repository changes through it: as nothing outside its place (404) or the shared item's (403), never 200.
    for (const refused of [
      [{ op: 'write', path: 'site/new.md', text: 'x', expect: null }],
      [{ op: 'write', path: 'site/README.md', text: 'x', expect: null }],
      [{ op: 'mkdir', path: 'site/folder' }],
      [{ op: 'delete', path: 'site/README.md' }],
      [{ op: 'move', from: 'site/README.md', to: 'site/README2.md' }],
      [{ op: 'move', from: 'site/docs', to: 'site/docs2' }],
      [{ op: 'write', path: 'site-wiki/x.md', text: 'x', expect: null }],
      [{ op: 'write', path: 'notes/x.md', text: 'x', expect: null }],
      [{ op: 'move', from: 'top.txt', to: 'site/top.txt' }],
      [{ op: 'write', path: 'data/raw/x.txt', text: 'x', expect: null }],
    ]) expect([refused, [403, 404]]).toEqual([refused, expect.arrayContaining([(await f.change(f.bob, refused)).status])]);
    expect((await f.raw(f.maintainer, 'site/README.md')).text).toContain('# Site');
    for (const gone of ['site/new.md', 'site/folder', 'site/README2.md', 'site/docs2', 'site-wiki/x.md', 'notes/x.md', 'site/top.txt', 'data/raw/x.txt'])
      expect([gone, (await f.files(f.maintainer, gone)).status]).toEqual([gone, 404]);
    expect((await f.files(f.bob, 'site')).body.writable).toBe(false);
    // Its top-level data changes, as the sharer could change it.
    expect((await f.change(f.bob, [{ op: 'write', path: 'shared.txt', text: 'by bob\n', expect: null }])).status).toBe(200);
    expect((await f.raw(f.maintainer, 'shared.txt')).text).toBe('by bob\n');
    expect((await f.files(f.bob, '')).body.writable).toBe(true);
    // And one who may change the repository but not data may not share the root Can edit.
    const developer = await f.tokenFor(['repository:read', 'project:read', 'project:settings:read', 'merge-into:main', 'project:files:share']);
    expect((await f.share('', ['user:bob'], 'write', {}, developer)).status).toBe(403);
    expect((await f.share('site', ['user:bob'], 'write', {}, developer)).status).toBe(200);
  }, 180_000);
});

describe('a share lasts only while its sharer can read what it shares (review 4a)', () => {
  beforeEach(() => { backend = chosen; });
  it('answers Latest and Snapshot links and named shares as nothing once their creator cannot read the target; data only while they read data', async () => {
    const f = await fixture({ authorization: true });
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    // Dana maintains the project (a grant on it) and shares from it with her own token.
    await f.store.setOrganizationMembership(f.organizationId, 'dana', 'member');
    const grantDana = (capabilities?: string[]) => f.authorization!.grant('system:test', { principalId: 'user:dana', scopeKey: projectScope(f.project.id),
      profileId: 'maintainer', ...(capabilities ? { capabilities } : {}) });
    await grantDana();
    const danaSharer = (await f.tokens.mintPrincipal('user:dana', capsOf('maintainer') as string[], f.project.id, undefined, f.organizationId)).token;
    const latest = linkId((await f.link('site/docs', 'latest', {}, danaSharer)).body.links.find((link: any) => link.kind === 'latest').url);
    const snapshot = linkId((await f.link('site/README.md', 'snapshot', {}, danaSharer)).body.links.find((link: any) => link.kind === 'snapshot').url);
    const data = linkId((await f.link('site/data/raw', 'latest', {}, danaSharer)).body.links.find((link: any) => link.kind === 'latest').url);
    const site = linkId((await f.link('site', 'latest', {}, danaSharer)).body.links.find((link: any) => link.kind === 'latest').url);
    expect((await f.share('site/docs', ['user:bob'], 'read', {}, danaSharer)).status).toBe(200);
    expect((await f.share('site/data/raw', ['user:bob'], 'read', {}, danaSharer)).status).toBe(200);
    const sharedWithBob = async () => ((await f.call('GET', '/api/files/shared-with-me', f.bob)).body.shared ?? []).map((item: any) => item.path).sort();
    // While she can read them: all open.
    expect((await f.shared(latest, '/raw?path=guide.md')).text).toBe('## Guide\n');
    expect((await f.shared(snapshot, '/raw')).text).toContain('# Site');
    expect((await f.shared(data, '/raw?path=pages/a.txt')).text).toBe('alpha\n');
    expect((await f.shared(site, '/raw?path=data/raw/pages/a.txt')).text).toBe('alpha\n');
    expect((await f.raw(f.bob, 'site/docs/guide.md')).status).toBe(200);
    expect((await f.raw(f.bob, 'site/data/raw/pages/a.txt')).status).toBe(200);
    expect(await sharedWithBob()).toEqual(['site/data/raw', 'site/docs']);

    // She may read Git but no longer data: what she shared of data is as nothing, the rest opens.
    await f.authorization!.revoke('system:test', 'user:dana', projectScope(f.project.id));
    await grantDana(['repository:read', 'project:read']);
    const unknown = await f.shared('x'.repeat(43));
    expect((await f.shared(latest, '/raw?path=guide.md')).status).toBe(200);
    expect((await f.shared(data, '/raw?path=pages/a.txt'))).toEqual(expect.objectContaining({ status: 404, body: unknown.body }));
    expect((await f.shared(data))).toEqual(expect.objectContaining({ status: 404, body: unknown.body }));
    expect((await f.shared(site, '/raw?path=data/raw/pages/a.txt')).status).toBe(404);
    expect((await f.shared(site, '/raw?path=README.md')).status).toBe(200);
    expect((await f.raw(f.bob, 'site/docs/guide.md')).status).toBe(200);
    expect((await f.raw(f.bob, 'site/data/raw/pages/a.txt')).status).toBe(404);
    expect(await sharedWithBob()).toEqual(['site/docs']);

    // She can read nothing of the project now: every link answers as one that does not exist, and Bob holds nothing.
    await f.authorization!.revoke('system:test', 'user:dana', projectScope(f.project.id));
    for (const [id, query] of [[latest, ''], [latest, '/raw?path=guide.md'], [snapshot, '/raw'], [site, '']] as const)
      expect([id === latest ? 'latest' : id === snapshot ? 'snapshot' : 'site', query, await f.shared(id, query)])
        .toEqual([id === latest ? 'latest' : id === snapshot ? 'snapshot' : 'site', query, expect.objectContaining({ status: 404, body: unknown.body })]);
    const page = await f.call('GET', `/share/files/${latest}`, undefined);
    expect(page.status).toBe(404);
    expect((await f.files(f.bob, 'site/docs')).status).toBe(403);
    expect((await f.raw(f.bob, 'site/docs/guide.md')).status).toBe(403);
    expect(await sharedWithBob()).toEqual([]);

    // Her access back: they open again (nothing was ended).
    await grantDana();
    expect((await f.shared(latest, '/raw?path=guide.md')).status).toBe(200);
    expect((await f.shared(snapshot, '/raw')).status).toBe(200);
    expect((await f.raw(f.bob, 'site/docs/guide.md')).status).toBe(200);
  }, 180_000);

  /** Dana maintains the project and shares with her own token; `demote` leaves her `capabilities` there. */
  async function withDana() {
    const f = await fixture({ authorization: true });
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    await f.store.setOrganizationMembership(f.organizationId, 'dana', 'member');
    const grant = (capabilities?: string[]) => f.authorization!.grant('system:test', { principalId: 'user:dana', scopeKey: projectScope(f.project.id),
      profileId: 'maintainer', ...(capabilities ? { capabilities } : {}) });
    await grant();
    const token = (await f.tokens.mintPrincipal('user:dana', capsOf('maintainer') as string[], f.project.id, undefined, f.organizationId)).token;
    const demote = async (capabilities?: string[]) => {
      await f.authorization!.revoke('system:test', 'user:dana', projectScope(f.project.id));
      if (capabilities) await grant(capabilities);
    };
    return { ...f, danaToken: token, demote, restore: () => grant() };
  }
  const READS = ['repository:read', 'project:read', 'project:settings:read'];

  it('judges an agent\'s link by the person its task acts for, and opens nothing for a link with no recorded creator (CEO\'s re-review, item 3)', async () => {
    const f = await withDana();
    const task = (await f.store.createTask({ projectId: f.project.id, title: 'Dana\'s', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'dana' } })).id;
    const latest = linkId((await f.link('site/docs', 'latest')).body.links.find((link: any) => link.kind === 'latest').url);
    const snapshot = linkId((await f.link('site/README.md', 'snapshot')).body.links.find((link: any) => link.kind === 'snapshot').url);
    // Made by her task's agent (as an agent's token records it), and one from before links recorded who made them.
    await f.store.db.prepare('UPDATE file_links SET createdBy = ? WHERE id = ?').run(`task-agent:${task}:do`, latest);
    await f.store.db.prepare('UPDATE file_links SET createdBy = NULL WHERE id = ?').run(snapshot);
    const unknown = await f.shared('x'.repeat(43));
    expect((await f.shared(latest, '/raw?path=guide.md')).text).toBe('## Guide\n');
    expect(await f.shared(snapshot, '/raw')).toEqual(expect.objectContaining({ status: 404, body: unknown.body }));
    expect((await f.call('GET', `/share/files/${snapshot}`, undefined)).status).toBe(404);
    // The person the task acts for loses the project: the agent's link is as one that does not exist.
    await f.demote();
    expect(await f.shared(latest, '/raw?path=guide.md')).toEqual(expect.objectContaining({ status: 404, body: unknown.body }));
    expect(await f.shared(latest)).toEqual(expect.objectContaining({ status: 404, body: unknown.body }));
    expect((await f.call('GET', `/share/files/${latest}`, undefined)).status).toBe(404);
    await f.restore();
    expect((await f.shared(latest, '/raw?path=guide.md')).status).toBe(200);
  }, 180_000);

  it('lets an Upload-only link write only while its creator still writes the project\'s data, on every request (CEO\'s re-review, item 1)', async () => {
    const f = await withDana();
    const id = linkId((await f.link('site/data/raw/pages', 'upload', {}, f.danaToken)).body.links.find((link: any) => link.kind === 'upload').url);
    const drop = (name: string) => f.call('POST', `/api/shared-files/${id}/uploads?name=${name}`, undefined, 'dropped\n', { 'content-type': 'application/octet-stream' });
    const tus = { 'tus-resumable': '1.0.0' };
    const create = () => fetch(`${f.server.url}/api/shared-files/${id}/uploads`, { method: 'POST',
      headers: { ...tus, 'upload-length': '8', 'upload-metadata': `filename ${Buffer.from('big.bin').toString('base64')}` } });
    const part = (location: string, at: number, bytes: string) => fetch(`${f.server.url}${location}`, { method: 'PATCH',
      headers: { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) }, body: bytes });
    const head = (location: string) => fetch(`${f.server.url}${location}`, { method: 'HEAD', headers: tus });
    // While she may change data: drops land, an upload starts and takes its first part.
    expect((await drop('one.txt')).status).toBe(200);
    expect((await f.shared(id)).status).toBe(200);
    const made = await create();
    expect(made.status).toBe(201);
    const location = made.headers.get('location')!;
    expect((await part(location, 0, 'half')).status).toBe(204);
    // She may still read everything, data too, but no longer change data: nothing more goes in, by any request, as through a link that does not exist.
    await f.demote([...READS, 'merge-into:main']);
    const gone = await f.shared('x'.repeat(43));
    expect(await f.shared(id)).toEqual(expect.objectContaining({ status: 404, body: gone.body }));
    expect((await drop('two.txt')).status).toBe(404);
    expect((await create()).status).toBe(404);
    expect((await head(location)).status).toBe(404);
    expect((await part(location, 4, 'more')).status).toBe(404);
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/two.txt')).status).toBe(404);
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/big.bin')).status).toBe(404);
    // She loses the project: the same.
    await f.demote();
    expect((await drop('three.txt')).status).toBe(404);
    // Her access back: the upload goes on where it was (nothing was ended).
    await f.restore();
    expect((await head(location)).headers.get('upload-offset')).toBe('4');
    expect((await part(location, 4, 'more')).status).toBe(204);
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/big.bin')).text).toBe('halfmore');
    expect((await drop('four.txt')).status).toBe(200);
  }, 180_000);

  it('lets a Can edit share change a place only while its sharer could change it themselves', async () => {
    const f = await withDana();
    expect((await f.share('site/data/raw', ['user:bob'], 'write', {}, f.danaToken)).status).toBe(200);
    expect((await f.share('site/docs', ['user:bob'], 'write', {}, f.danaToken)).status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/data/raw/pages/bob.txt', text: 'b\n', expect: null }])).status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/docs/bob.md', text: 'b\n', expect: null }])).status).toBe(200);
    expect((await f.files(f.bob, 'site/data/raw')).body.writable).toBe(true);
    // Dana keeps reading but may change neither data nor the branch: Bob reads both, changes neither.
    await f.demote(READS);
    expect((await f.files(f.bob, 'site/data/raw')).body.writable).toBe(false);
    expect((await f.files(f.bob, 'site/docs')).body.writable).toBe(false);
    expect((await f.raw(f.bob, 'site/docs/bob.md')).text).toBe('b\n');
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/data/raw/pages/bob2.txt', text: 'x', expect: null }])).status).toBe(403);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/docs/bob2.md', text: 'x', expect: null }])).status).toBe(403);
    // She may change the branch again, not data: only the repository's share edits.
    await f.demote([...READS, 'merge-into:main']);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/docs/bob2.md', text: 'x', expect: null }])).status).toBe(200);
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/data/raw/pages/bob2.txt', text: 'x', expect: null }])).status).toBe(403);
    await f.restore();
    expect((await f.change(f.bob, [{ op: 'write', path: 'site/data/raw/pages/bob2.txt', text: 'x', expect: null }])).status).toBe(200);
  }, 180_000);

  it('answers 503, try again, when a Latest link\'s file can\'t be followed now: never the file at its old path (CEO\'s re-review, item 4)', async () => {
    const f = await withDana();
    const latest = linkId((await f.link('site/docs', 'latest', {}, f.danaToken)).body.links.find((link: any) => link.kind === 'latest').url);
    const snapshot = linkId((await f.link('site/README.md', 'snapshot', {}, f.danaToken)).body.links.find((link: any) => link.kind === 'snapshot').url);
    expect((await f.shared(latest, '/raw?path=guide.md')).status).toBe(200);
    const locate = vi.spyOn(FilesActivity.prototype, 'locate').mockRejectedValue(new Error('layout unreadable'));
    const answer = await fetch(`${f.server.url}/api/shared-files/${latest}/raw?path=guide.md`);
    expect([answer.status, answer.headers.get('retry-after'), await answer.text()]).toEqual([503, '5', expect.stringContaining('try again')]);
    expect((await f.shared(latest)).status).toBe(503);
    const page = await fetch(`${f.server.url}/share/files/${latest}`);
    expect([page.status, await page.text()]).toEqual([503, expect.stringContaining('Try again in a moment')]);
    // A snapshot doesn't follow anything: served as ever.
    expect((await f.shared(snapshot, '/raw')).text).toContain('# Site');
    // A link whose creator reads nothing says nothing more than one that does not exist.
    await f.demote();
    expect((await f.shared(latest)).status).toBe(404);
    locate.mockRestore();
    await f.restore();
    expect((await f.shared(latest, '/raw?path=guide.md')).text).toBe('## Guide\n');
  }, 180_000);

  it('answers 404, not 503, for a Latest data-folder link that can\'t be followed now when its creator reads Git but no longer data (CEO, 18 Dec)', async () => {
    const f = await withDana();
    const latest = linkId((await f.link('site/data/raw', 'latest', {}, f.danaToken)).body.links.find((link: any) => link.kind === 'latest').url);
    expect((await f.shared(latest, '/raw?path=pages/a.txt')).text).toBe('alpha\n');
    const locate = vi.spyOn(FilesActivity.prototype, 'locate').mockRejectedValue(new Error('layout unreadable'));
    try {
      expect((await f.shared(latest)).status).toBe(503);
      // Dana still reads the repository, not data: the link is as one that doesn't exist, whether or not its file can be followed.
      await f.demote(['repository:read', 'project:read']);
      expect((await f.shared(latest)).status).toBe(404);
      expect((await fetch(`${f.server.url}/share/files/${latest}`)).status).toBe(404);
    } finally { locate.mockRestore(); }
    expect((await f.shared(latest)).status).toBe(404);
    await f.restore();
    expect((await f.shared(latest, '/raw?path=pages/a.txt')).text).toBe('alpha\n');
  }, 180_000);
});

describe('Trash (C1): a restore brings back what its delete ended', () => {
  beforeEach(() => { backend = chosen; });
  it('opens again the shares and links a delete ended when that delete is restored, once; an older delete\'s, an expired one and Delete forever stay ended', async () => {
    const f = await fixture();
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    const trash = async () => (await f.call('GET', f.projectRoute('/files/trash'), f.maintainer)).body.items as Array<{ id: string; path: string }>;
    const restore = (id: string) => f.call('POST', f.projectRoute('/files/trash/restore'), f.maintainer, { ids: [id] });
    // Shared with Bob and by a Latest link, then deleted (D1): neither opens.
    expect((await f.share('site/docs', ['user:bob'])).status).toBe(200);
    const first = linkId((await f.link('site/docs', 'latest')).body.links.find((link: any) => link.kind === 'latest').url);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/docs' }])).status).toBe(200);
    const [d1] = await trash();
    expect(d1!.path).toBe('site/docs');
    // A new folder at that path, shared with Olga, Dana (whose share then expires) and a new link, deleted again (D2).
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/docs/new.md', text: 'new\n', expect: null }])).status).toBe(200);
    expect((await f.share('site/docs', ['olga@elsewhere.test'])).status).toBe(200);
    expect((await f.share('site/docs', ['dana@example.com'], 'read', { expiresAt: Date.now() + 3_600_000 })).status).toBe(200);
    const second = linkId((await f.link('site/docs', 'latest')).body.links.find((link: any) => link.kind === 'latest').url);
    expect((await f.files(f.olga, 'site/docs')).status).toBe(200);
    await f.store.db.prepare("UPDATE file_grants SET expiresAt = ? WHERE grantee = 'user:dana'").run(Date.now() - 1_000);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/docs' }])).status).toBe(200);
    expect([(await f.files(f.olga, 'site/docs')).status, (await f.shared(second)).status, (await f.files(f.bob, 'site/docs')).status, (await f.shared(first)).status])
      .toEqual([404, 404, 403, 404]); // Olga is outside the organization (404); Bob is a member (403)
    const d2 = (await trash()).find((item) => item.path === 'site/docs' && item.id !== d1!.id)!;
    // Restoring D2 opens what D2 ended — Olga's share and the second link — not Bob's or the first link (D1 ended them), nor Dana's expired one.
    const restored = await restore(d2.id);
    expect(restored.body.restored, JSON.stringify(restored.body)).toEqual([{ id: d2.id, path: 'site/docs' }]);
    expect((await f.files(f.olga, 'site/docs')).body.entries.map((entry: any) => entry.name)).toEqual(['new.md']);
    expect((await f.shared(second)).body.entries.map((entry: any) => entry.name)).toEqual(['new.md']);
    expect([(await f.files(f.bob, 'site/docs')).status, (await f.shared(first)).status, (await f.files(f.dana, 'site/docs')).status]).toEqual([403, 404, 404]); // Dana is outside the organization
    // Restoring it again changes nothing (one live share each).
    expect((await restore(d2.id)).body.restored).toEqual([{ id: d2.id, path: 'site/docs' }]);
    expect((await f.dialog('site/docs')).body.people.map((person: any) => person.grantee).sort()).toEqual(['user:dana', 'user:olga']);
    // D1 deleted forever: Bob's share and the first link stay ended for good.
    expect((await f.call('POST', f.projectRoute('/files/trash/delete'), f.maintainer, { ids: [d1!.id] })).body.deleted).toEqual([d1!.id]);
    expect([(await f.files(f.bob, 'site/docs')).status, (await f.shared(first)).status]).toEqual([403, 404]);
    // Data: a shared data folder deleted and restored is shared again.
    expect((await f.share('site/data/raw/pages', ['user:bob'])).status).toBe(200);
    expect((await f.files(f.bob, 'site/data/raw/pages')).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages' }])).status).toBe(200);
    expect((await f.files(f.bob, 'site/data/raw/pages')).status).toBe(403);
    const pages = (await trash()).find((item) => item.path === 'site/data/raw/pages')!;
    expect((await restore(pages.id)).body.restored).toEqual([{ id: pages.id, path: 'site/data/raw/pages' }]);
    expect((await f.files(f.bob, 'site/data/raw/pages')).status).toBe(200);
  }, 180_000);
});

});
});
