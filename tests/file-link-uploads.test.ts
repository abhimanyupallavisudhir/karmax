import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { LINK_UPLOAD_LIMITS, LINK_UPLOAD_RESERVE_MS, LinkUploads } from '../src/gateway/link-uploads.js';
import { ProjectFileChanges, StorageQuotaError } from '../src/world/project-file-changes.js';
import { locationRepositoryBytes } from '../src/store/repository-usage.js';

/**
 * Upload-only links take resumable uploads (wiki features/project-files §
 * Sharing, planned/files-drive C3b): tus 1.0 under
 * /api/shared-files/<link>/uploads, with the link as the only authority —
 * no session. Its expiry, revocation and the organization's Public links
 * setting are checked on every request; a file lands only in the link's
 * folder, under a name nobody has there yet; the quota guard answers 507; the
 * guest reads nothing back, and an upload is reachable only through the link
 * that made it. Anonymous uploads are rate-limited per link and per address.
 * Real gateway, real restic data; SQLite, and PostgreSQL with KARMAX_TEST_POSTGRES_URL.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const backends = [{ name: 'SQLite', postgres: false }, ...(postgresUrl ? [{ name: 'PostgreSQL', postgres: true }] : [])];
let backend = backends[0]!;

async function postgresStore(): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  const url = new URL(postgresUrl!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

const MiB = 1024 * 1024;
const LINK_GONE = { error: 'This link expired or was revoked, or sharing was turned off.' };
const metadata = (fields: Record<string, string>) => Object.entries(fields).map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');

async function fixture() {
  const f = await projectFilesFixture(cleanups, backend.postgres ? { store: await postgresStore() } : {});
  const organizationId = f.project.organizationId!;
  await f.store.setOrganizationMembership(organizationId, 'alice', 'owner');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const admin = (await f.tokens.mintPrincipal('user:alice', capsOf('administrator') as string[], undefined, undefined, organizationId)).token;
  const call = async (method: string, route: string, token: string | undefined, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json, text, headers: response.headers };
  };
  const projectRoute = (rest: string) => `/api/projects/${f.project.id}${rest}`;
  await call('PUT', `/api/organizations/${organizationId}/conversation-sharing`, admin, { enabled: true });
  /** An upload link of `folder` (made now, or the one it has), by id. */
  const link = async (folder: string, extra: Record<string, unknown> = {}) => {
    const made = await call('POST', projectRoute(`/file-shares?path=${encodeURIComponent(folder)}`), maintainer, { kind: 'upload', ...extra });
    expect(made.status, made.text).toBe(200);
    return made.body.links.find((entry: any) => entry.kind === 'upload').url.split('/').pop() as string;
  };
  const tus = { 'tus-resumable': '1.0.0' };
  const create = (id: string, size: number, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    call('POST', `/api/shared-files/${id}/uploads`, undefined, undefined, { ...tus, 'upload-length': String(size), 'upload-metadata': metadata(fields), ...headers });
  const created = async (id: string, size: number, name: string) => {
    const answer = await create(id, size, { filename: name });
    expect(answer.status, answer.text).toBe(201);
    return answer.headers.get('location')!;
  };
  const head = (location: string) => call('HEAD', location, undefined, undefined, tus);
  const patch = (location: string, at: number, bytes: Buffer) =>
    call('PATCH', location, undefined, bytes, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) });
  const terminate = (location: string) => call('DELETE', location, undefined, undefined, tus);
  /** Whether the drop box answered that it took the file (Upload-Received), never naming what it was saved as. */
  const received = (answer: { headers: Headers }) => { expect(answer.headers.get('upload-saved-as')).toBeNull(); return answer.headers.get('upload-received') === '1'; };
  const raw = (where: string) => call('GET', projectRoute(`/files/raw?path=${encodeURIComponent(where)}`), maintainer);
  const names = async (folder: string) => (await call('GET', projectRoute(`/files?path=${encodeURIComponent(folder)}`), maintainer)).body.entries.map((entry: any) => entry.name).sort();
  /** One request through link `id` announcing 400 MiB, cut after `sent` bytes; resolves once the gateway counted what it read. */
  const cutDrop = async (id: string, sent: number) => {
    const announced = 400 * 1024 ** 2;
    await new Promise<void>((resolve) => {
      const target = new URL(`${f.server.url}/api/shared-files/${id}/uploads?name=cut.bin`);
      const request = http.request({ hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(announced) } });
      request.on('error', () => resolve());
      request.write(crypto.randomBytes(sent), () => setTimeout(() => { request.destroy(); resolve(); }, 300));
    });
    const count = async (size: number) => Number((await f.store.db.prepare('SELECT COUNT(*) AS n FROM file_link_uploads WHERE size = ?').get(size) as { n: unknown }).n);
    await vi.waitFor(async () => expect(await count(announced)).toBe(0), { timeout: 10_000, interval: 100 });
    expect(await count(sent)).toBe(1);
  };
  const relocate = (location: string, to: string) => location.replace(/\/api\/shared-files\/[^/]+\//, `/api/shared-files/${to}/`);
  return { ...f, organizationId, maintainer, admin, call, projectRoute, link, create, created, head, patch, terminate, received, raw, names, relocate, cutDrop };
}

/** Send `bytes` as one PATCH at `at`, then cut the connection after `keep` of them reached the socket. */
function patchThenDrop(url: string, at: number, bytes: Buffer, keep: number): Promise<void> {
  return new Promise((resolve) => {
    const target = new URL(url);
    const request = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'PATCH',
      headers: { 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at), 'content-length': String(bytes.length) } });
    request.on('error', () => resolve());
    request.on('response', () => resolve());
    request.write(bytes.subarray(0, keep), () => setTimeout(() => { request.destroy(); resolve(); }, 300));
  });
}

describe.each(backends)('upload links take resumable uploads ($name)', (chosen) => {
  backend = chosen;
  // Files share one process (isolate: false): the limits a test changes are put back for the next test and the next file.
  const limits = structuredClone(LINK_UPLOAD_LIMITS);
  beforeEach(() => { backend = chosen; });
  afterEach(() => { Object.assign(LINK_UPLOAD_LIMITS, structuredClone(limits)); });

  it('takes a file in parts, through a dropped connection, into the link\'s folder under a name nobody has there, once', async () => {
    const f = await fixture();
    const id = await f.link('site/data/raw/pages');
    // tus is advertised; the creation answers where the upload lives, under the link.
    const options = await f.call('OPTIONS', `/api/shared-files/${id}/uploads`, undefined);
    expect([options.status, options.headers.get('tus-version'), options.headers.get('tus-extension')]).toEqual([204, '1.0.0', 'creation,termination,expiration']);
    const bytes = crypto.randomBytes(3 * 1024 * 1024 + 77);
    const made = await f.create(id, bytes.length, { filename: 'a.txt' });
    expect(made.status, made.text).toBe(201);
    const location = made.headers.get('location')!;
    expect(location).toMatch(new RegExp(`^/api/shared-files/${id}/uploads/[A-Za-z0-9_-]{24,}$`));
    expect(made.headers.get('upload-expires')).toBeTruthy();
    // Nothing about the project: no data resource's name, no path.
    expect(made.body).toEqual({ upload: location.split('/').pop(), offset: 0, size: bytes.length, expiresAt: expect.any(Number) });
    // A part, then one whose connection drops: what arrived is kept, and HEAD says where to go on.
    expect((await f.patch(location, 0, bytes.subarray(0, 1024 * 1024))).status).toBe(204);
    await patchThenDrop(`${f.server.url}${location}`, 1024 * 1024, bytes.subarray(1024 * 1024), 1024 * 1024);
    let offset = 0;
    for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 50))) {
      const answer = await f.head(location);
      if (answer.status === 200 && Number(answer.headers.get('upload-offset')) > 1024 * 1024) { offset = Number(answer.headers.get('upload-offset')); break; }
    }
    expect(offset).toBeGreaterThan(1024 * 1024);
    expect(f.received(await f.head(location))).toBe(false);
    // The last part saves it: a.txt is taken (the guest can't see it), so it lands as "a (1).txt", never replacing it.
    const last = await f.patch(location, offset, bytes.subarray(offset));
    expect(last.status, last.text).toBe(204);
    expect([last.headers.get('upload-offset'), f.received(last)]).toEqual([String(bytes.length), true]);
    expect((await f.raw('site/data/raw/pages/a.txt')).text).toBe('alpha\n');
    const stored = await fetch(`${f.server.url}${f.projectRoute('/files/raw?path=site/data/raw/pages/a%20(1).txt')}`, { headers: { authorization: `Bearer ${f.maintainer}` } });
    expect(Buffer.from(await stored.arrayBuffer()).equals(bytes)).toBe(true);
    // Done is remembered: an answer lost on the way is asked again (HEAD, or the last PATCH again), and nothing is saved twice.
    const again = await f.head(location);
    expect([again.status, again.headers.get('upload-offset'), f.received(again)]).toEqual([200, String(bytes.length), true]);
    const repeat = await f.patch(location, bytes.length, Buffer.alloc(0));
    expect([repeat.status, f.received(repeat)]).toEqual([204, true]);
    expect(await f.names('site/data/raw/pages')).toEqual(['a (1).txt', 'a.txt', 'b.csv']);
    // Recorded as the link's, as one-request drops are.
    const log = await f.call('GET', f.projectRoute(`/files/activity?path=${encodeURIComponent('site/data/raw/pages/a (1).txt')}`), f.maintainer);
    expect(log.body.activity[0]).toEqual(expect.objectContaining({ op: 'add' }));
    expect(log.text).toMatch(/Upload link|link:/);
    // The upload itself is used up: its row went, only the record that it was saved stays.
    expect(await f.store.db.prepare('SELECT COUNT(*) AS n FROM resumable_uploads').get()).toEqual({ n: 0 });
  }, 180_000);

  it('tells the guest only that a file was received, never the name it got; members see that name in the activity log', async () => {
    const f = await fixture();
    const id = await f.link('site/data/raw/pages');
    // a.txt is taken: the guest's a.txt lands as "a (1).txt", which would say a.txt exists if it were told.
    const once = await f.call('POST', `/api/shared-files/${id}/uploads?name=a.txt`, undefined, 'dropped\n', { 'content-type': 'application/octet-stream' });
    expect([once.status, once.body]).toEqual([200, { received: true, size: 8 }]);
    expect(once.text).not.toMatch(/\(1\)/);
    const location = await f.created(id, 6, 'a.txt');
    const done = await f.patch(location, 0, Buffer.from('parts\n'));
    expect([done.status, f.received(done), done.text]).toEqual([204, true, '']);
    expect([...done.headers.keys()].join(' ')).not.toMatch(/name|saved-as/);
    const asked = await f.head(location);
    expect([asked.status, f.received(asked)]).toEqual([200, true]);
    expect(await f.names('site/data/raw/pages')).toEqual(['a (1).txt', 'a (2).txt', 'a.txt', 'b.csv']);
    // Members see each file under the name it got, as the link's.
    const log = await f.call('GET', f.projectRoute(`/files/activity?path=${encodeURIComponent('site/data/raw/pages')}`), f.maintainer);
    expect(log.status, log.text).toBe(200);
    const added = log.body.activity.filter((row: any) => row.op === 'add');
    expect(added.map((row: any) => row.path.split('/').pop()).sort()).toEqual(['a (1).txt', 'a (2).txt']);
    expect(JSON.stringify(added)).toMatch(/Upload link|link:/);
  }, 180_000);

  it('writes only under the link\'s path: a name keeps its last part, and nothing the guest sends names another place', async () => {
    const f = await fixture();
    const id = await f.link('site/data/raw/pages');
    for (const [name, expected] of [['../../evil.sh', 'evil.sh'], ['..\\..\\win.txt', 'win.txt'], ['nested/deeper/x.bin', 'x.bin']] as const) {
      // `path` (the signed-in route's field) is ignored here: the link decides where.
      const location = (await f.create(id, 3, { filename: name, path: 'site/src/app.ts', keep: 'data', dataFolder: 'site/src' })).headers.get('location')!;
      const done = await f.patch(location, 0, Buffer.from('abc'));
      expect([name, done.status, f.received(done)]).toEqual([name, 204, true]);
      expect(await f.names('site/data/raw/pages')).toContain(expected);
    }
    expect(await f.names('site/data/raw/pages')).toEqual(['a.txt', 'b.csv', 'evil.sh', 'win.txt', 'x.bin']);
    expect((await f.raw('site/src/app.ts')).text).not.toBe('abc');
    // A name that is no name, or none: refused before anything is made.
    for (const name of ['', '..', '.', '/']) expect([name, (await f.create(id, 3, { filename: name })).status]).toEqual([name, 400]);
    expect((await f.create(id, 3, {})).status).toBe(400);
    expect(await f.store.db.prepare('SELECT COUNT(*) AS n FROM resumable_uploads').get()).toEqual({ n: 0 });
  }, 180_000);

  it('stops at the link\'s expiry, its revocation or Public links turned off, with the answer an unknown link gets', async () => {
    const f = await fixture();
    const unknown = await f.create('x'.repeat(43), 5, { filename: 'a.bin' });
    expect([unknown.status, unknown.body]).toEqual([404, LINK_GONE]);
    // Expiry, at creation and at every part.
    const expiring = await f.link('site/data/raw/pages', { expiresAt: Date.now() + 2_500 });
    const location = await f.created(expiring, 10, 'late.bin');
    expect((await f.patch(location, 0, Buffer.alloc(4))).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    for (const answer of [await f.patch(location, 4, Buffer.alloc(6)), await f.create(expiring, 5, { filename: 'b.bin' }), await f.terminate(location)])
      expect([answer.status, answer.body]).toEqual([404, LINK_GONE]);
    expect((await f.head(location)).status).toBe(404);
    // Revoked: the same.
    await f.call('DELETE', f.projectRoute('/file-shares?path=site/data/raw/pages&kind=upload'), f.maintainer);
    const id = await f.link('site/data/raw/pages');
    const second = await f.created(id, 10, 'b.bin');
    expect((await f.patch(second, 0, Buffer.alloc(4))).status).toBe(204);
    await f.call('DELETE', f.projectRoute('/file-shares?path=site/data/raw/pages&kind=upload'), f.maintainer);
    expect([(await f.patch(second, 4, Buffer.alloc(6))).body, (await f.head(second)).status]).toEqual([LINK_GONE, 404]);
    // A new link for the same folder reaches nothing of the old one's.
    const fresh = await f.link('site/data/raw/pages');
    expect((await f.head(f.relocate(second, fresh))).status).toBe(404);
    // Public links turned off: the same; back on, the upload goes on.
    const third = await f.created(fresh, 10, 'c.bin');
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: false });
    expect([(await f.patch(third, 0, Buffer.alloc(10))).body, (await f.create(fresh, 5, { filename: 'd.bin' })).body]).toEqual([LINK_GONE, LINK_GONE]);
    await f.call('PUT', `/api/organizations/${f.organizationId}/conversation-sharing`, f.admin, { enabled: true });
    const done = await f.patch(third, 0, Buffer.alloc(10));
    expect([done.status, f.received(done)]).toEqual([204, true]);
    expect(await f.names('site/data/raw/pages')).toEqual(['a.txt', 'b.csv', 'c.bin']);
  }, 180_000);

  it('binds an upload to its link: another link, a session or a made-up id reach nothing, and the guest reads nothing back', async () => {
    const f = await fixture();
    const pages = await f.link('site/data/raw/pages');
    const other = await f.link('site/data/raw');
    const mine = await f.created(pages, 10, 'mine.bin');
    expect((await f.patch(mine, 0, Buffer.alloc(4))).status).toBe(204);
    const missing = await f.head(f.relocate(mine, pages).replace(/[^/]+$/, 'A'.repeat(24)));
    expect(missing.status).toBe(404);
    // Through another link: as an upload that doesn't exist (HEAD, PATCH, DELETE).
    const elsewhere = f.relocate(mine, other);
    const patched = await f.patch(elsewhere, 4, Buffer.alloc(6));
    const madeUp = await f.patch(f.relocate(mine, pages).replace(/[^/]+$/, 'A'.repeat(24)), 4, Buffer.alloc(6));
    expect([patched.status, patched.body]).toEqual([404, madeUp.body]);
    expect([(await f.head(elsewhere)).status, (await f.terminate(elsewhere)).status]).toEqual([404, 404]);
    expect(Number((await f.head(mine)).headers.get('upload-offset'))).toBe(4);
    // A signed-in person's upload is not the link's, nor the link's theirs.
    const session = await fetch(`${f.server.url}${f.projectRoute('/files/uploads')}`, { method: 'POST', headers: { authorization: `Bearer ${f.maintainer}`,
      'tus-resumable': '1.0.0', 'upload-length': '10', 'upload-metadata': metadata({ path: 'site/data/raw/s.bin' }) } });
    expect(session.status).toBe(201);
    const theirs = session.headers.get('location')!.split('/').pop()!;
    expect((await f.head(`/api/shared-files/${pages}/uploads/${theirs}`)).status).toBe(404);
    expect((await f.call('HEAD', f.projectRoute(`/files/uploads/${mine.split('/').pop()}`), f.maintainer, undefined, { 'tus-resumable': '1.0.0' })).status).toBe(404);
    const listed = await f.call('GET', f.projectRoute('/files/uploads'), f.maintainer);
    expect(listed.body.uploads.map((upload: any) => upload.upload)).toEqual([theirs]);
    // No listing, no reading back: the collection and each upload answer nothing to GET; the link reads nothing.
    for (const route of [`/api/shared-files/${pages}/uploads`, mine, `/api/shared-files/${pages}?path=mine.bin`, `/api/shared-files/${pages}/raw?path=a.txt`])
      expect([route, (await f.call('GET', route, undefined)).status]).toEqual([route, route.endsWith('/uploads') ? 405 : 404]);
    // The guest may give its own upload up.
    expect((await f.terminate(mine)).status).toBe(204);
    expect((await f.head(mine)).status).toBe(404);
  }, 180_000);

  it('answers 507 when the organization is out of storage, at creation and at saving, and saves once there is room', async () => {
    const f = await fixture();
    const usage = { retainedBytes: 1000, quotaBytes: 20_000 };
    vi.spyOn(f.store, 'storageLocationUsageForQuota').mockImplementation(async (_location, over) => {
      const value = { locationId: 'loc', ...usage, availableBytes: Math.max(0, usage.quotaBytes - usage.retainedBytes) };
      over(value);
      return value;
    });
    await f.store.createResourceAttachment({ organizationId: f.organizationId, projectId: f.project.id,
      name: 'located', driver: 'volume@1', target: { kind: 'path', path: 'located' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review', storageLocationId: 'loc' });
    const id = await f.link('site/located');
    const tooBig = await f.create(id, 19_001, { filename: 'big.bin' });
    expect([tooBig.status, tooBig.body]).toEqual([507, { error: 'Not enough storage: the organization’s storage quota is used up.' }]);
    const location = await f.created(id, 12_000, 'big.bin');
    // A guest's 12,000 not yet sent speak for nothing (only what arrives counts): another guest upload is made.
    expect((await f.create(id, 8_000, { filename: 'other.bin' })).status).toBe(201);
    // No room for the part itself: refused, nothing kept.
    usage.retainedBytes = 21_000;
    const refused = await f.patch(location, 0, crypto.randomBytes(12_000));
    expect([refused.status, refused.headers.get('upload-offset'), refused.body]).toEqual([507, '0', { error: 'Not enough storage: the organization’s storage quota is used up.' }]);
    // Every byte arrives, but there is no room to save it by then: 507, and the bytes wait.
    usage.retainedBytes = 1000;
    const save = vi.spyOn(ProjectFileChanges.prototype, 'apply').mockRejectedValueOnce(new StorageQuotaError());
    const full = await f.patch(location, 0, crypto.randomBytes(12_000));
    expect([full.status, full.headers.get('upload-offset'), full.body]).toEqual([507, '12000', { error: 'Not enough storage: the organization’s storage quota is used up.' }]);
    save.mockRestore();
    const waiting = await f.head(location);
    expect([waiting.status, waiting.headers.get('upload-offset'), f.received(waiting)]).toEqual([200, '12000', false]);
    // Room again: the last PATCH, empty, saves it.
    const saved = await f.patch(location, 12_000, Buffer.alloc(0));
    expect([saved.status, f.received(saved)]).toEqual([204, true]);
  }, 180_000);

  /**
   * The organization's quota as the real meter counts it, for data at site/located: what its repository stores
   * (resource_repository_usage, as bytes arrive) on top of `base`. Returns the room left beside members' open uploads.
   */
  async function quotaOf(f: Awaited<ReturnType<typeof fixture>>, quotaBytes: number, base = 1000) {
    vi.spyOn(f.store, 'storageLocationUsageForQuota').mockImplementation(async (_location, over) => {
      const retainedBytes = base + await locationRepositoryBytes(f.store.db, f.organizationId, 'loc', false);
      const value = { locationId: 'loc', retainedBytes, quotaBytes, availableBytes: Math.max(0, quotaBytes - retainedBytes) };
      over(value);
      return value;
    });
    await f.store.createResourceAttachment({ organizationId: f.organizationId, projectId: f.project.id,
      name: 'located', driver: 'volume@1', target: { kind: 'path', path: 'located' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review', storageLocationId: 'loc' });
    const member = (size: number, name: string) => fetch(`${f.server.url}${f.projectRoute('/files/uploads')}`, { method: 'POST', headers: { authorization: `Bearer ${f.maintainer}`,
      'tus-resumable': '1.0.0', 'upload-length': String(size), 'upload-metadata': metadata({ path: `site/located/${name}` }) } });
    const memberPatch = (location: string, at: number, bytes: Buffer) => f.call('PATCH', location, f.maintainer, bytes,
      { 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) });
    const stored = async () => base + await locationRepositoryBytes(f.store.db, f.organizationId, 'loc', false);
    return { member, memberPatch, stored, room: async () => quotaBytes - await stored() };
  }

  it('lets no guest hold members\' room: a link upload declaring all of it and sending nothing never makes a member\'s write fail', async () => {
    const f = await fixture();
    const q = await quotaOf(f, 2_000_000);
    const id = await f.link('site/located');
    // The guest declares every byte left, twice over through two uploads, and sends nothing.
    const room = await q.room();
    await f.created(id, room, 'hog.bin');
    await f.created(id, room, 'hog2.bin');
    // A member's resumable upload of all of it is made, sent and written; so is a one-request write.
    const made = await q.member(room - 200_000, 'member.bin');
    expect(made.status, await made.text()).toBe(201);
    const location = made.headers.get('location')!;
    const bytes = crypto.randomBytes(room - 200_000);
    expect((await q.memberPatch(location, 0, bytes)).status).toBe(204);
    const written = await f.call('POST', f.projectRoute('/files/changes'), f.maintainer, { changes: [{ op: 'write', path: 'site/located/member.bin', upload: location.split('/').pop() }] });
    expect(written.status, written.text).toBe(200);
    const small = await f.call('POST', f.projectRoute('/files/changes'), f.maintainer, { changes: [{ op: 'write', path: 'site/located/note.txt', text: 'still room\n' }] });
    expect(small.status, small.text).toBe(200);
  }, 180_000);

  it('keeps guests inside the quota and out of members\' open uploads, however many uploads they spread it over', async () => {
    const f = await fixture();
    const q = await quotaOf(f, 3_000_000);
    const id = await f.link('site/located');
    // A member's upload speaks for 1,000,000 bytes not yet sent.
    const made = await q.member(1_000_000, 'member.bin');
    expect(made.status).toBe(201);
    const room = await q.room() - 1_000_000;
    // Declaring more than the room beside it is refused at once; declaring it over many uploads is not (declarations hold nothing)…
    expect((await f.create(id, room + 1, { filename: 'too-big.bin' })).status).toBe(507);
    const uploads = [];
    for (let n = 0; n < 4; n++) uploads.push(await f.created(id, Math.floor(room * 0.6), `part-${n}.bin`));
    // …but what arrives counts. Two sent at once: never both (each counts the other's part arriving).
    const size = Math.floor(room * 0.6);
    const together = await Promise.all(uploads.slice(0, 2).map((location) => f.patch(location, 0, crypto.randomBytes(size))));
    expect(together.filter((answer) => answer.status === 204).length).toBeLessThanOrEqual(1);
    for (const answer of together.filter((answer) => answer.status !== 204))
      expect([answer.status, answer.headers.get('upload-offset'), answer.body]).toEqual([507, '0', { error: 'Not enough storage: the organization’s storage quota is used up.' }]);
    // One after another: one fits in all, the rest are refused (507, nothing of them kept).
    const statuses = together.map((answer) => answer.status);
    for (const [at, location] of uploads.entries()) if (statuses[at] !== 204) statuses[at] = (await f.patch(location, 0, crypto.randomBytes(size))).status;
    expect(statuses.filter((status) => status === 204)).toHaveLength(1);
    expect(statuses.filter((status) => status === 507)).toHaveLength(3);
    expect(await q.stored()).toBeLessThanOrEqual(3_000_000 - 1_000_000);
    // The member's upload goes in whole, and is written.
    const location = made.headers.get('location')!;
    expect((await q.memberPatch(location, 0, crypto.randomBytes(1_000_000))).status).toBe(204);
    const written = await f.call('POST', f.projectRoute('/files/changes'), f.maintainer, { changes: [{ op: 'write', path: 'site/located/member.bin', upload: location.split('/').pop() }] });
    expect(written.status, written.text).toBe(200);
  }, 180_000);

  it('resumes a guest\'s half-done upload under the quota: through a dropped connection and a pause, every byte once', async () => {
    const f = await fixture();
    const q = await quotaOf(f, 40 * MiB);
    const id = await f.link('site/located');
    const bytes = crypto.randomBytes(20 * MiB + 11);
    const location = await f.created(id, bytes.length, 'big.bin');
    // A member's upload takes all but 9.5 MiB of the room the guest's file leaves: what the guest sent is counted once
    // (as stored; a resumed part stores its last uncut chunk again, ≤ 8 MiB, until a prune), never again as declared.
    expect((await q.member(await q.room() - bytes.length - 9.5 * MiB, 'member.bin')).status).toBe(201);
    expect((await f.patch(location, 0, bytes.subarray(0, 6 * MiB))).status).toBe(204);
    await patchThenDrop(`${f.server.url}${location}`, 6 * MiB, bytes.subarray(6 * MiB), 6 * MiB);
    let offset = 0;
    for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 50))) {
      const answer = await f.head(location);
      if (answer.status === 200 && Number(answer.headers.get('upload-offset')) > 10 * MiB) { offset = Number(answer.headers.get('upload-offset')); break; }
    }
    expect(offset).toBeGreaterThan(10 * MiB);
    // Left a while (past the link's reservation): it goes on from where it stopped.
    await f.store.db.prepare('UPDATE resumable_uploads SET updatedAt = updatedAt - ? WHERE id = ?').run(LINK_UPLOAD_RESERVE_MS + 1_000, location.split('/').pop()!);
    const last = await f.patch(location, offset, bytes.subarray(offset));
    expect([last.status, f.received(last)], last.text).toEqual([204, true]);
    const read = await fetch(`${f.server.url}${f.projectRoute('/files/raw?path=site/located/big.bin')}`, { headers: { authorization: `Bearer ${f.maintainer}` } });
    expect(Buffer.from(await read.arrayBuffer()).equals(bytes)).toBe(true);
  }, 180_000);

  it('saves exactly once when the record of a save was lost (a crash between the version and the record)', async () => {
    const f = await fixture();
    const id = await f.link('site/data/raw/pages');
    const location = await f.created(id, 6, 'once.txt');
    const record = vi.spyOn(LinkUploads.prototype, 'markSaved').mockRejectedValueOnce(new Error('the process died here'));
    expect((await f.patch(location, 0, Buffer.from('once!\n'))).status).toBe(502);
    record.mockRestore();
    const retried = await f.patch(location, 6, Buffer.alloc(0));
    expect([retried.status, f.received(retried)]).toEqual([204, true]);
    expect(await f.names('site/data/raw/pages')).toEqual(['a.txt', 'b.csv', 'once.txt']);
  }, 180_000);

  it('limits anonymous uploads per link and per address (both paths), saying when to try again', async () => {
    const f = await fixture();
    LINK_UPLOAD_LIMITS.link = { files: 3, bytes: 1_000_000, windowMs: 3_600_000 };
    LINK_UPLOAD_LIMITS.client = { files: 4, bytes: 1_000_000, windowMs: 600_000 };
    const pages = await f.link('site/data/raw/pages');
    const raw = await f.link('site/data/raw');
    // Files: three through one link (one in one request), then the link waits.
    expect((await f.create(pages, 10, { filename: 'one.bin' })).status).toBe(201);
    expect((await f.call('POST', `/api/shared-files/${pages}/uploads?name=two.txt`, undefined, 'two', { 'content-type': 'application/octet-stream' })).status).toBe(200);
    expect((await f.create(pages, 10, { filename: 'three.bin' })).status).toBe(201);
    const linkFull = await f.create(pages, 10, { filename: 'four.bin' });
    expect(linkFull.status).toBe(429);
    expect(Number(linkFull.headers.get('retry-after'))).toBeGreaterThan(3_000);
    expect(Number(linkFull.headers.get('retry-after'))).toBeLessThanOrEqual(3_600);
    expect(linkFull.body.error).toMatch(/link/i);
    expect((await f.call('POST', `/api/shared-files/${pages}/uploads?name=five.txt`, undefined, 'five', { 'content-type': 'application/octet-stream' })).status).toBe(429);
    // The same address through another link: its fourth file is its last this window.
    expect((await f.create(raw, 10, { filename: 'six.bin' })).status).toBe(201);
    const addressFull = await f.create(raw, 10, { filename: 'seven.bin' });
    expect(addressFull.status).toBe(429);
    expect(Number(addressFull.headers.get('retry-after'))).toBeLessThanOrEqual(600);
    // Bytes: an upload is let in while the link is under its bytes (so a file of any size can go), then the link waits.
    LINK_UPLOAD_LIMITS.client = { files: 100, bytes: 100_000_000, windowMs: 600_000 };
    LINK_UPLOAD_LIMITS.link = { files: 100, bytes: 1_000, windowMs: 3_600_000 };
    expect((await f.create(raw, 50_000, { filename: 'huge.bin' })).status).toBe(201);
    expect((await f.create(raw, 10, { filename: 'after.bin' })).status).toBe(429);
    // What a part sends is never refused for the limits: it was let in at creation.
  }, 180_000);

  it('counts what arrived, not what was declared: a huge upload left unfinished or given up stops blocking its link, a cut-off one counts what it sent', async () => {
    const f = await fixture();
    LINK_UPLOAD_LIMITS.link = { files: 100, bytes: 1_000_000, windowMs: 24 * 3_600_000 };
    LINK_UPLOAD_LIMITS.client = { files: 100, bytes: 100_000_000, windowMs: 3_600_000 };
    const raw = await f.link('site/data/raw');
    const stall = (location: string) => f.store.db.prepare('UPDATE resumable_uploads SET updatedAt = updatedAt - ? WHERE id = ?')
      .run(LINK_UPLOAD_RESERVE_MS + 1_000, location.split('/').pop()!);
    // Declared far past the link's bytes, a little sent: while it goes on, it holds what it declared…
    const huge = await f.created(raw, 50_000_000, 'huge.bin');
    expect((await f.patch(huge, 0, crypto.randomBytes(300_000))).status).toBe(204);
    const held = await f.create(raw, 10, { filename: 'next.bin' });
    expect(held.status).toBe(429);
    // …and says to try again once it could have stopped, not a day later.
    expect(Number(held.headers.get('retry-after'))).toBeLessThanOrEqual(LINK_UPLOAD_RESERVE_MS / 1000);
    // Left (nothing arrives for a while): only what arrived counts, and the link takes files again.
    await stall(huge);
    expect((await f.create(raw, 10, { filename: 'next.bin' })).status).toBe(201);
    // Given up (DELETE): what it declared is let go at once.
    const dropped = await f.created(raw, 50_000_000, 'dropped.bin');
    expect((await f.create(raw, 10, { filename: 'blocked.bin' })).status).toBe(429);
    expect((await f.terminate(dropped)).status).toBe(204);
    expect((await f.create(raw, 10, { filename: 'after.bin' })).status).toBe(201);
    // One request announcing a huge body and cut off counts what it sent, not what it announced: a little lets the next file in…
    await f.cutDrop(raw, 1_000);
    expect((await f.create(raw, 10, { filename: 'later.bin' })).status).toBe(201);
    // What did arrive counts: the unfinished upload goes on, and once it stops again its bytes keep the link at its limit.
    expect((await f.patch(huge, 300_000, crypto.randomBytes(800_000))).status).toBe(204);
    await stall(huge);
    const full = await f.create(raw, 10, { filename: 'full.bin' });
    expect(full.status).toBe(429);
    expect(Number(full.headers.get('retry-after'))).toBeGreaterThan(LINK_UPLOAD_RESERVE_MS / 1000);
    // …and past the link's bytes, it holds the link for the window, as a file that arrived whole would.
    const pages = await f.link('site/data/raw/pages');
    await f.cutDrop(pages, 1_200_000);
    const cut = await f.create(pages, 10, { filename: 'after-cut.bin' });
    expect(cut.status).toBe(429);
    expect(Number(cut.headers.get('retry-after'))).toBeGreaterThan(LINK_UPLOAD_RESERVE_MS / 1000);
  }, 180_000);
});
