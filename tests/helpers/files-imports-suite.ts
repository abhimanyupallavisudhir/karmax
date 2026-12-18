import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownDatabase } from './own-database.js';
import crypto from 'node:crypto';
import { capsOf, projectFilesFixture } from './project-files-fixture.js';
import { fakeDropbox, fakeGoogleDrive, type FakeProvider } from './fake-drive-providers.js';
import { ImportRefusal, type ImportAccounts } from '../../src/platform/file-imports.js';
import { projectActivity } from '../../src/store/file-activity.js';
import type { ImportView } from '../../src/domain/file-imports.js';
import { RateLimiter, importHostAllowed } from '../../src/integrations/file-import-providers.js';
import { RepositoryWriter } from '../../src/world/restic-native/index.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// Imports into Files from Google Drive and Dropbox (wiki features/project-files
// § Imports; planned/files-drive Phase 3): a real gateway and a real restic
// repository, against fake provider servers (no live accounts). Each file is
// written through the per-file write path; the import's state is the
// database's, so a server stopped mid-way and another taking over finishes
// with every file there once.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const DOC = 'application/vnd.google-apps.document';
const SHEET = 'application/vnd.google-apps.spreadsheet';
const SLIDES = 'application/vnd.google-apps.presentation';
const FORM = 'application/vnd.google-apps.form';

/** Accounts as a test gives them: alice owns one of each; the token each is used with now (a reconnect changes it). */
function testAccounts(google: FakeProvider, dropbox: FakeProvider) {
  const tokens: Record<string, string> = { conn_drive: google.token, conn_dropbox: dropbox.token };
  /** An account refused from now on, as the connections service would (409: sign in again; 403/404: not yours, gone). */
  const refused = new Map<string, { status: number; message: string }>();
  /** Accounts whose connection service never answers from now on (a hung Composio call). */
  const hung = new Set<string>();
  const accounts: ImportAccounts = {
    list: async (_org, _project, principal) => principal === 'user:alice'
      ? [{ connectionId: 'conn_drive', provider: 'google-drive', label: 'Google Drive', status: 'active' },
        { connectionId: 'conn_dropbox', provider: 'dropbox', label: 'Dropbox', status: 'active' }] : [],
    open: async (_org, _project, principal, connectionId) => {
      if (principal !== 'user:alice' || !(connectionId in tokens)) throw new ImportRefusal('This account is not yours to use here', 403);
      const refuse = () => { const why = refused.get(connectionId); if (why) throw new ImportRefusal(why.message, why.status, why.status === 409 ? connectionId : undefined); };
      refuse();
      return { provider: connectionId === 'conn_drive' ? 'google-drive' : 'dropbox', label: connectionId === 'conn_drive' ? 'Google Drive' : 'Dropbox',
        token: async () => { if (hung.has(connectionId)) await new Promise(() => {}); refuse(); return tokens[connectionId]!; } };
    },
  };
  return { accounts, tokens, refused, hung };
}

async function fixture(options: { setupGoogle?: (p: FakeProvider) => void; setupDropbox?: (p: FakeProvider) => void; store?: string;
  limits?: Record<string, number>; run?: boolean; gateway?: Record<string, unknown>; limiter?: RateLimiter; alsoAllowed?: string[] } = {}) {
  const google = await fakeGoogleDrive(options.setupGoogle);
  const dropbox = await fakeDropbox(options.setupDropbox);
  cleanups.push(() => google.close(), () => dropbox.close());
  const { accounts, tokens, refused, hung } = testAccounts(google, dropbox);
  const endpoints = { google: google.url, dropboxApi: dropbox.url, dropboxContent: dropbox.url, ...(options.alsoAllowed ? { alsoAllowed: options.alsoAllowed } : {}) };
  const limits = { pollMs: 50, leaseMs: 3_000, quotaRecheckMs: 300, reconnectRecheckMs: 300, ...options.limits };
  // The test's own database: SQLite, or a PostgreSQL schema of its own (KARMAX_TEST_POSTGRES_URL).
  const f = await projectFilesFixture(cleanups, { store: options.store ?? await ownDatabase(backend, cleanups),
    gateway: { ...options.gateway, fileImports: { endpoints, accounts, limits, ...(options.limiter ? { limiter: options.limiter } : {}),
      ...(options.run === false ? { run: false } : {}) } } });
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const base = `${f.server.url}/api/projects/${f.project.id}/files/imports`;
  const call = async (method: string, path: string, body?: unknown, token = maintainer) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const start = async (body: Record<string, unknown>, token = maintainer) => {
    const started = await call('POST', '', body, token);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    return started.body as ImportView;
  };
  /** Wait until the import is in one of `states`. */
  const until = async (id: string, states: string[], ms = 60_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const got = await call('GET', `/${id}`);
      if (states.includes(got.body.import?.state)) return got.body as { import: ImportView; errors: Array<{ path: string; error: string }> };
      if (Date.now() > deadline) throw new Error(`import still ${JSON.stringify(got.body.import)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const read = async (path: string) => Buffer.from(await (await f.get(path, maintainer, true)).arrayBuffer());
  const stat = async (path: string) => (await f.get(path, maintainer)).json();
  return { ...f, google, dropbox, accountTokens: tokens, refused, hung, maintainer, call, start, until, read, stat, endpoints, accounts, limits };
}

/** A small Drive: folders, plain files, Google's own documents, an empty folder, two files of one name, a Form. */
function smallDrive(p: FakeProvider) {
  p.folder({ id: 'f-work', name: 'Work', parent: 'root' });
  p.folder({ id: 'f-photos', name: 'Photos', parent: 'f-work' });
  p.folder({ id: 'f-empty', name: 'Empty', parent: 'root' });
  p.folder({ id: 'f-slash', name: 'Q1/Q2 plans', parent: 'root' });
  p.add({ id: 'a', name: 'notes.txt', parent: 'root', bytes: Buffer.from('hello from drive\n'), modified: '2021-06-15T12:34:56.000Z' });
  p.add({ id: 'b', name: 'budget.csv', parent: 'f-work', bytes: Buffer.from('x,y\n1,2\n') });
  p.add({ id: 'c', name: 'cat.jpg', parent: 'f-photos', bytes: crypto.randomBytes(200_000) });
  p.add({ id: 'd', name: 'Plan', parent: 'f-work', mime: DOC });
  p.add({ id: 'e', name: 'Numbers', parent: 'f-work', mime: SHEET });
  p.add({ id: 'g', name: 'Deck', parent: 'f-work', mime: SLIDES });
  p.add({ id: 'h', name: 'Survey', parent: 'f-work', mime: FORM });
  p.add({ id: 'dup1', name: 'report.pdf', parent: 'f-work', bytes: Buffer.from('first report') });
  p.add({ id: 'dup2', name: 'report.pdf', parent: 'f-work', bytes: Buffer.from('second report') });
  p.add({ id: 'q', name: 'q.txt', parent: 'f-slash', bytes: Buffer.from('quarter') });
}

/** The database the suite runs on (importSuite's): SQLite in memory, or a PostgreSQL 16 URL. */
let backend = ':memory:';

/**
 * The suite, on one database. tests/files-imports.test.ts runs it on SQLite and
 * tests/files-imports-postgres.test.ts on PostgreSQL 16, as two files so CI's
 * shards can balance them (each takes about 2.5 min).
 */
export function importSuite(name: string, url: string) {
describe(`imports from Google Drive and Dropbox into Files (${name})`, () => {
  backend = url;
  it('imports a Drive folder tree through the per-file writes: folders kept, Google documents exported, modified times kept, what is left out listed', async () => {
    const f = await fixture({ setupGoogle: smallDrive });
    // The caller's accounts, and the picker's folders (My Drive's top).
    expect((await f.call('GET', '/accounts')).body.accounts.map((a: any) => a.provider)).toEqual(['google-drive', 'dropbox']);
    const top = await f.call('GET', '/folders?connection=conn_drive');
    expect(top.body).toMatchObject({ folder: { id: 'root', name: 'My Drive' } });
    expect(top.body.folders.map((one: any) => one.name)).toEqual(['Work', 'Empty', 'Q1/Q2 plans']);

    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    expect(started).toMatchObject({ provider: 'google-drive', destination: 'site/data/raw/My Drive', source: { id: 'root', name: 'My Drive' } });
    const { import: done, errors } = await f.until(started.id, ['done', 'failed', 'paused']);
    expect(done.state, JSON.stringify(done)).toBe('done');
    expect(done.files).toEqual({ found: 10, done: 9, skipped: 0, failed: 1 });
    expect(errors).toEqual([{ path: 'My Drive/Work/Survey', error: 'Google Forms can’t be exported as a file.' }]);

    const root = 'site/data/raw/My Drive';
    expect((await f.read(`${root}/notes.txt`)).toString()).toBe('hello from drive\n');
    expect((await f.read(`${root}/Work/budget.csv`)).toString()).toBe('x,y\n1,2\n');
    expect((await f.read(`${root}/Work/Photos/cat.jpg`)).equals(f.google.files.get('c')!.bytes!)).toBe(true);
    // Google's own documents, exported as Office files.
    expect((await f.read(`${root}/Work/Plan.docx`)).toString()).toBe('EXPORT d application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect((await f.read(`${root}/Work/Numbers.xlsx`)).toString()).toContain('spreadsheetml.sheet');
    expect((await f.read(`${root}/Work/Deck.pptx`)).toString()).toContain('presentationml.presentation');
    // Two files of one name both come over; a "/" in a name becomes "_"; an empty folder is kept.
    expect((await f.read(`${root}/Work/report.pdf`)).toString()).toBe('first report');
    expect((await f.read(`${root}/Work/report (2).pdf`)).toString()).toBe('second report');
    expect((await f.read(`${root}/Q1_Q2 plans/q.txt`)).toString()).toBe('quarter');
    const listing = await f.stat(root);
    expect(listing.entries.map((entry: any) => `${entry.kind}:${entry.name}`)).toEqual(['directory:Empty', 'directory:Q1_Q2 plans', 'directory:Work', 'file:notes.txt']);
    // The file's own modified time, not the import's.
    expect(listing.entries.find((entry: any) => entry.name === 'notes.txt').modified).toBe(Date.parse('2021-06-15T12:34:56.000Z'));
    // Written through the native per-file path, recorded as an import's, by its person, in a handful of versions.
    const { rows } = await projectActivity(f.store.db, f.project.id, { limit: 100 });
    const imported = rows.filter((row: any) => row.via === 'import');
    expect(imported.map((row: any) => row.path)).toEqual(expect.arrayContaining(['My Drive/notes.txt', 'My Drive/Work/Plan.docx']));
    expect(new Set(imported.map((row: any) => row.actor))).toEqual(new Set(['user:alice']));
    // Listed in the project's imports; nothing active any more.
    expect((await f.call('GET', '')).body.imports.map((one: any) => one.id)).toEqual([started.id]);
    expect((await f.call('GET', '?active=1')).body.imports).toEqual([]);
  }, 120_000);

  it('imports a Dropbox folder, exporting files Dropbox will not let be downloaded', async () => {
    const f = await fixture({ setupDropbox: (p) => {
      p.folder({ id: 'id:trips', name: 'Trips', parent: '' });
      p.add({ id: 'id:1', name: 'itinerary.txt', parent: 'id:trips', bytes: Buffer.from('Lisbon'), modified: '2019-02-03T04:05:06Z' });
      p.add({ id: 'id:2', name: 'Ideas.paper', parent: 'id:trips', bytes: Buffer.alloc(0), exportAs: 'markdown' });
      p.add({ id: 'id:3', name: 'top.bin', parent: '', bytes: crypto.randomBytes(5000) });
    } });
    const picked = await f.call('GET', '/folders?connection=conn_dropbox&folder=id:trips');
    expect(picked.body.folder).toEqual({ id: 'id:trips', name: 'Trips' });
    const started = await f.start({ connection: 'conn_dropbox', source: 'id:trips', to: 'site/data/raw' });
    expect(started.destination).toBe('site/data/raw/Trips');
    const { import: done } = await f.until(started.id, ['done', 'failed', 'paused']);
    expect(done).toMatchObject({ state: 'done', files: { found: 2, done: 2, failed: 0 } });
    expect((await f.read('site/data/raw/Trips/itinerary.txt')).toString()).toBe('Lisbon');
    expect((await f.read('site/data/raw/Trips/Ideas.markdown')).toString()).toBe('EXPORT id:2 markdown');
    const entries = (await f.stat('site/data/raw/Trips')).entries;
    expect(entries.find((entry: any) => entry.name === 'itinerary.txt').modified).toBe(Date.parse('2019-02-03T04:05:06Z'));
  }, 120_000);

  it('a re-run skips what is there by provider file id and revision, replaces what changed, and keeps what someone edited', async () => {
    const f = await fixture({ setupGoogle: smallDrive });
    const first = await f.start({ connection: 'conn_drive', source: 'f-work', to: 'site/data/raw' });
    expect((await f.until(first.id, ['done'])).import.files.done).toBe(7);
    const downloads = () => f.google.log.filter((entry) => /alt=media|\/export/.test(entry.path)).length;
    const before = downloads();
    // Nothing changed: nothing is downloaded again.
    const again = await f.start({ connection: 'conn_drive', source: 'f-work', to: 'site/data/raw' });
    const second = await f.until(again.id, ['done']);
    expect(second.import.files).toMatchObject({ found: 8, done: 7, skipped: 7, failed: 1 });
    expect(downloads()).toBe(before);
    // budget.csv changed at Drive (a new revision); someone edited report.pdf in tavya.
    f.google.files.get('b')!.bytes = Buffer.from('x,y\n3,4\n');
    const edit = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${f.maintainer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ op: 'write', path: 'site/data/raw/Work/report.pdf', text: 'edited here' }] }) });
    expect(edit.status).toBe(200);
    const third = await f.start({ connection: 'conn_drive', source: 'f-work', to: 'site/data/raw' });
    expect((await f.until(third.id, ['done'])).import.files).toMatchObject({ done: 7, skipped: 5 });
    expect((await f.read('site/data/raw/Work/budget.csv')).toString()).toBe('x,y\n3,4\n');
    expect((await f.read('site/data/raw/Work/report.pdf')).toString()).toBe('edited here');
    expect((await f.read('site/data/raw/Work/report (3).pdf')).toString()).toBe('first report');
    expect((await f.read('site/data/raw/Work/report (2).pdf')).toString()).toBe('second report');
  }, 180_000);

  it('goes on after the server running it stops mid-file: another takes over and resumes the big file at its offset; nothing is written twice', async () => {
    const big = 40 * 1024 * 1024 + 123;
    const f = await fixture({ run: false, limits: { leaseMs: 1_500, small: 1024 * 1024, part: 16 * 1024 * 1024 }, setupGoogle: (p) => {
      p.folder({ id: 'f-a', name: 'A', parent: 'root' });
      for (let i = 0; i < 30; i++) p.add({ id: `s${i}`, name: `small-${i}.txt`, parent: i % 2 ? 'f-a' : 'root', bytes: Buffer.from(`file ${i}\n`) });
      p.add({ id: 'big', name: 'video.mp4', parent: 'f-a', size: big, seed: 'video' });
      // The big file's download stops after 20 MiB until released.
      p.hold = { id: 'big', after: 20 * 1024 * 1024 + 7 };
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    // A first server runs it until the big file's bytes stop arriving, then dies.
    const { FileImports } = await import('../../src/platform/file-imports.js');
    const gateway = f.gateway as any;
    const deps = (gateway.fileImports() as any).deps;
    const first = new FileImports({ ...deps, limits: { ...f.limits, leaseMs: 1_500, small: 1024 * 1024, part: 16 * 1024 * 1024 } });
    first.run();
    const deadline = Date.now() + 60_000;
    while (f.google.sent < 20 * 1024 * 1024 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.google.sent).toBeGreaterThanOrEqual(20 * 1024 * 1024);
    await first.halt();
    // What the first server kept: how many of the bytes in flight when it stopped were stored is timing, not behaviour.
    const kept = Number((await f.store.db.prepare('SELECT received FROM resumable_uploads WHERE principal = ?').get(`import:${started.id}`) as any).received);
    f.google.hold = undefined;
    f.google.release();
    // Its lease lapses; a second server takes the import up where it was.
    const rangesBefore = f.google.log.filter((entry) => entry.path.includes('/files/big') && entry.range).length;
    const second = new FileImports({ ...deps, limits: { ...f.limits, leaseMs: 1_500, small: 1024 * 1024, part: 16 * 1024 * 1024 } });
    second.run();
    cleanups.push(() => second.stop());
    const { import: done } = await f.until(started.id, ['done', 'failed', 'paused'], 120_000);
    expect(done).toMatchObject({ state: 'done', files: { found: 31, done: 31, failed: 0 } });
    // The big file resumed exactly where its stored bytes end, not from byte 0; what arrived of the unfinished second part was kept.
    expect(kept).toBeGreaterThan(16 * 1024 * 1024);
    expect(kept).toBeLessThanOrEqual(20 * 1024 * 1024 + 7);
    const resumed = f.google.log.filter((entry) => entry.path.includes('/files/big') && entry.range).slice(rangesBefore).map((entry) => entry.range);
    expect(resumed[0]).toBe(`bytes=${kept}-${kept + 16 * 1024 * 1024 - 1}`);
    const hash = crypto.createHash('sha256');
    hash.update(await f.read('site/data/raw/My Drive/A/video.mp4'));
    const { generatedHash } = await import('./fake-drive-providers.js');
    expect(hash.digest('hex')).toBe(generatedHash('video', big));
    // Every file once: no "(2)" copies.
    const names = [...(await f.stat('site/data/raw/My Drive')).entries, ...(await f.stat('site/data/raw/My Drive/A')).entries].map((entry: any) => entry.name);
    expect(names.filter((name: string) => / \(\d+\)/.test(name))).toEqual([]);
    expect(names.length).toBe(16 + 16);
  }, 240_000);

  it('pauses when the organization’s storage is full, says so, and goes on by itself once there is room', async () => {
    const f = await fixture({ setupGoogle: (p) => {
      for (let i = 0; i < 6; i++) p.add({ id: `p${i}`, name: `photo-${i}.jpg`, parent: 'root', bytes: crypto.randomBytes(50_000) });
    }, limits: { batchFiles: 2 } });
    const usage = { retainedBytes: 1000, quotaBytes: 1_000_000_000 };
    vi.spyOn(f.store, 'storageLocationUsageForQuota').mockImplementation(async (_location, over) => {
      const value = { locationId: 'loc', ...usage, availableBytes: Math.max(0, usage.quotaBytes - usage.retainedBytes) };
      over(value);
      return value;
    });
    await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
      name: 'located', driver: 'volume@1', target: { kind: 'path', path: 'located' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review', storageLocationId: 'loc' });
    // Full: the first batch cannot be stored.
    usage.retainedBytes = usage.quotaBytes;
    const started = await f.start({ connection: 'conn_drive', to: 'site/located' });
    const paused = await f.until(started.id, ['paused', 'done', 'failed']);
    expect(paused.import).toMatchObject({ state: 'paused', reason: 'quota', message: expect.stringMatching(/storage is full/) });
    expect(paused.errors).toEqual([]);
    // Room again: it goes on by itself, and nothing is missing.
    usage.retainedBytes = 1000;
    const { import: done } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { found: 6, done: 6, failed: 0 } });
    for (let i = 0; i < 6; i++) expect((await f.read(`site/located/My Drive/photo-${i}.jpg`)).equals(f.google.files.get(`p${i}`)!.bytes!)).toBe(true);
  }, 120_000);

  it('with native writes off (KARMAX_RESTIC_NATIVE=0): none starts, and one under way waits, writing nothing natively, then goes on by itself', async () => {
    const big = 3 * 1024 * 1024 + 77;
    const limits = { small: 1024 * 1024, part: 2 * 1024 * 1024, offRecheckMs: 300 };
    const f = await fixture({ run: false, limits, setupGoogle: (p) => {
      for (let i = 0; i < 3; i++) p.add({ id: `s${i}`, name: `small-${i}.txt`, parent: 'root', bytes: Buffer.from(`small ${i}\n`) });
      p.add({ id: 'big', name: 'video.mp4', parent: 'root', size: big, seed: 'video' });
    } });
    const previous = process.env.KARMAX_RESTIC_NATIVE;
    cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE; else process.env.KARMAX_RESTIC_NATIVE = previous; });
    const native: string[] = [];
    for (const method of ['saveFile', 'saveBlob', 'saveUnpacked'] as const) {
      const original = RepositoryWriter.prototype[method] as (...args: unknown[]) => unknown;
      vi.spyOn(RepositoryWriter.prototype, method).mockImplementation(function (this: RepositoryWriter, ...args: unknown[]) {
        if (process.env.KARMAX_RESTIC_NATIVE === '0') native.push(method);
        return original.apply(this, args) as never;
      } as never);
    }
    process.env.KARMAX_RESTIC_NATIVE = '0';
    expect(await f.call('POST', '', { connection: 'conn_drive', to: 'site/data/raw' }))
      .toMatchObject({ status: 503, body: { error: 'Imports are off on this server for now: try again later.' } });
    // Started while they were on; they are off by the time it runs.
    process.env.KARMAX_RESTIC_NATIVE = '1';
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    process.env.KARMAX_RESTIC_NATIVE = '0';
    const { FileImports } = await import('../../src/platform/file-imports.js');
    const runner = new FileImports({ ...((f.gateway as any).fileImports() as any).deps, limits: { ...f.limits, ...limits } });
    runner.run();
    cleanups.push(() => runner.stop());
    const paused = await f.until(started.id, ['paused', 'done', 'failed']);
    expect(paused.import).toMatchObject({ state: 'paused', reason: 'unavailable', message: expect.stringMatching(/imports are off on this server/) });
    expect(paused.import.files.done).toBe(0);
    expect(native).toEqual([]);
    process.env.KARMAX_RESTIC_NATIVE = '1';
    const { import: done } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { found: 4, done: 4, failed: 0 } });
    expect((await f.read('site/data/raw/My Drive/small-2.txt')).toString()).toBe('small 2\n');
    expect((await f.read('site/data/raw/My Drive/video.mp4')).length).toBe(big);
  }, 120_000);

  it('pauses when the provider refuses the sign-in, asking to reconnect, and goes on after the account is signed in again', async () => {
    const f = await fixture({ setupGoogle: (p) => {
      for (let i = 0; i < 12; i++) p.add({ id: `t${i}`, name: `doc-${i}.txt`, parent: 'root', bytes: Buffer.from(`doc ${i}`) });
    }, limits: { batchFiles: 3, parallel: 1 } });
    // The token stops working a few requests in (it expired and could not be refreshed).
    f.google.expireAfter = 5;
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const paused = await f.until(started.id, ['paused', 'done', 'failed']);
    expect(paused.import).toMatchObject({ state: 'paused', reason: 'reconnect', message: expect.stringMatching(/Sign in again/) });
    // Signing in again (Reconnect) gives a working token: it goes on by itself.
    f.accountTokens.conn_drive = f.google.token;
    const { import: done } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { found: 12, done: 12 } });
    expect((await f.read('site/data/raw/My Drive/doc-11.txt')).toString()).toBe('doc 11');
    // A start with a refused token is answered at once, naming the account to reconnect.
    f.accountTokens.conn_drive = 'stale';
    expect(await f.call('POST', '', { connection: 'conn_drive', to: 'site/data/raw' })).toMatchObject({ status: 409, body: { reconnect: 'conn_drive', error: expect.stringMatching(/sign in again/) } });
  }, 120_000);

  it('keeps to the provider’s rate limit and waits out its 429s', async () => {
    const f = await fixture({ setupDropbox: (p) => {
      for (let i = 0; i < 40; i++) p.add({ id: `id:r${i}`, name: `r-${i}.txt`, parent: '', bytes: Buffer.from(`r ${i}`) });
      p.ratePerSecond = 6;
    } });
    const started = await f.start({ connection: 'conn_dropbox', to: 'site/data/raw' });
    const { import: done } = await f.until(started.id, ['done', 'failed', 'paused'], 120_000);
    expect(done).toMatchObject({ state: 'done', files: { found: 40, done: 40 } });
    const limited = f.dropbox.log.filter((entry) => entry.status === 429).length;
    // 8 a second with a burst of 16 against a server allowing 6: some 429s, waited out, and every file there.
    expect(limited).toBeGreaterThan(0);
    expect(limited).toBeLessThan(f.dropbox.log.length / 2);
  }, 180_000);

  it('only someone who may change the project’s data starts one, only from an account they may use; others see nothing of it', async () => {
    const f = await fixture({ setupGoogle: smallDrive });
    const viewer = f.viewer;
    expect((await f.call('POST', '', { connection: 'conn_drive' }, viewer)).status).toBe(403);
    expect((await f.call('GET', '/accounts', undefined, viewer)).status).toBe(403);
    // A maintainer who is not the account's owner.
    const bob = (await f.tokens.mintPrincipal('user:bob', capsOf('maintainer') as string[], f.project.id)).token;
    expect((await f.call('GET', '/accounts', undefined, bob)).body.accounts).toEqual([]);
    expect(await f.call('POST', '', { connection: 'conn_drive' }, bob)).toMatchObject({ status: 403, body: { error: 'This account is not yours to use here' } });
    // A repository's own folder takes the import as new data in it; a path out of the project is refused;
    // a top level that holds no files of its own (a one-repository project's) says to choose a folder.
    expect((await f.call('POST', '', { connection: 'conn_drive', to: '../x' })).status).toBe(404);
    expect(await f.call('POST', '', { connection: 'conn_drive' })).toMatchObject({ status: 403, body: { error: expect.stringMatching(/^Choose a folder/) } });
    const started = await f.start({ connection: 'conn_drive', source: 'f-photos', to: 'site/docs' });
    expect(started.destination).toBe('site/docs/Photos');
    await f.until(started.id, ['done']);
    expect((await f.read('site/docs/Photos/cat.jpg')).length).toBe(200_000);
    // Another project never sees it.
    const other = await f.store.createProject('Other');
    const otherToken = (await f.tokens.mintPrincipal('user:alice', capsOf('maintainer') as string[], other.id)).token;
    const elsewhere = await fetch(`${f.server.url}/api/projects/${other.id}/files/imports/${started.id}`, { headers: { authorization: `Bearer ${otherToken}` } });
    expect(elsewhere.status).toBe(404);
  }, 120_000);

  it('cancels: it stops, what it wrote stays, a big file’s upload is given up', async () => {
    const f = await fixture({ limits: { small: 1024 * 1024, part: 4 * 1024 * 1024 }, setupGoogle: (p) => {
      p.add({ id: 'one', name: 'one.txt', parent: 'root', bytes: Buffer.from('one') });
      p.add({ id: 'big', name: 'big.bin', parent: 'root', size: 30 * 1024 * 1024, seed: 'big' });
      p.hold = { id: 'big', after: 9 * 1024 * 1024 };
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 60_000;
    while (f.google.sent < 9 * 1024 * 1024 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    const cancelled = await f.call('POST', `/${started.id}/cancel`);
    expect(cancelled).toMatchObject({ status: 200, body: { state: 'cancelled' } });
    f.google.release();
    expect((await f.read('site/data/raw/My Drive/one.txt')).toString()).toBe('one');
    // Its upload goes once the part arriving is in: nothing of the big file is left open.
    const open = async () => Number((await f.store.db.prepare('SELECT COUNT(*) AS n FROM resumable_uploads WHERE principal = ?').get(`import:${started.id}`) as any).n);
    const until = Date.now() + 30_000;
    while (await open() > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await open()).toBe(0);
    expect(f.google.files.has('big')).toBe(true);
    expect((await f.call('GET', `/${started.id}`)).body.import.state).toBe('cancelled');
  }, 120_000);

  // ── what review round 1 asked (task #1453) ──

  it('is judged again as it runs: its starter losing the right to change the data stops it, saying why', async () => {
    const revoked = new Set<string>();
    const authorization = { capabilitiesAsync: async (principal: string) => revoked.has(principal) ? ['project:settings:read'] : ['project:settings:read', 'project:settings:write'],
      audit: async () => undefined };
    const f = await fixture({ gateway: { authorization }, limits: { recheckMs: 100, batchFiles: 1, parallel: 1 },
      limiter: new RateLimiter({ 'google-drive': { perSecond: 4, burst: 1 } }),
      setupGoogle: (p) => { for (let i = 0; i < 40; i++) p.add({ id: `r${i}`, name: `r-${i}.txt`, parent: 'root', bytes: Buffer.from(`r ${i}`) }); } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 30_000;
    while ((await f.call('GET', `/${started.id}`)).body.import.files.done < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    revoked.add('user:alice');
    const { import: stopped } = await f.until(started.id, ['failed', 'done']);
    expect(stopped).toMatchObject({ state: 'failed', message: 'Stopped: Whoever started it may no longer change this project’s data.' });
    expect(stopped.files.done).toBeLessThan(40);
    // Failed for good: nothing runs it again by itself.
    const downloads = f.google.log.filter((entry) => entry.path.includes('alt=media')).length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(f.google.log.filter((entry) => entry.path.includes('alt=media')).length).toBe(downloads);
  }, 120_000);

  it('stops, saying why, when the data folder it imports into was removed in Settings (and never writes into the detached data)', async () => {
    const f = await fixture({ run: false, setupGoogle: smallDrive });
    const started = await f.start({ connection: 'conn_drive', source: 'f-work', to: 'site/data/raw' });
    const before = Number((await f.store.db.prepare('SELECT COUNT(*) AS n FROM resource_revisions WHERE attachmentId = ?').get(f.data.id) as any).n);
    await f.store.deleteResourceAttachment(f.data.id);
    (f.gateway as any).fileImports().run();
    const { import: stopped } = await f.until(started.id, ['failed', 'done']);
    expect(stopped).toMatchObject({ state: 'failed', message: 'Stopped: The folder it imports into was removed or moved in Settings.' });
    expect(before).toBeGreaterThan(0);
    expect(f.google.log.filter((entry) => entry.path.includes('alt=media'))).toEqual([]);
  }, 120_000);

  it('is judged between a big file’s parts too: its data folder removed mid-file stops it there', async () => {
    const big = 3 * 1024 * 1024;
    const f = await fixture({ limits: { small: 1024 * 1024, part: 1024 * 1024, recheckMs: 1 }, setupGoogle: (p) => {
      p.add({ id: 'big', name: 'big.bin', parent: 'root', size: big, seed: 'v1' });
      p.hold = { id: 'big', after: 1024 * 1024 + 10 };
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 30_000;
    while (f.google.sent < 1024 * 1024 + 10 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    await f.store.deleteResourceAttachment(f.data.id);
    f.google.hold = undefined;
    f.google.release();
    const { import: stopped } = await f.until(started.id, ['failed', 'done']);
    expect(stopped).toMatchObject({ state: 'failed', message: 'Stopped: The folder it imports into was removed or moved in Settings.' });
    // The third part was never asked for.
    expect(f.google.log.filter((entry) => entry.range).map((entry) => entry.range)).toEqual(['bytes=0-1048575', 'bytes=1048576-2097151']);
  }, 120_000);

  it('only a refused sign-in pauses; an account no longer theirs, or gone, stops it with the reason', async () => {
    const f = await fixture({ run: false, setupGoogle: smallDrive, setupDropbox: (p) => { p.add({ id: 'id:x', name: 'x.txt', parent: '', bytes: Buffer.from('x') }); } });
    const drive = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const box = await f.start({ connection: 'conn_dropbox', to: 'site/data/raw' });
    f.refused.set('conn_drive', { status: 403, message: 'This account is not yours to use here' });
    f.refused.set('conn_dropbox', { status: 409, message: 'Reconnect Dropbox in Settings → Connected apps' });
    (f.gateway as any).fileImports().run();
    expect((await f.until(drive.id, ['failed', 'paused', 'done'])).import).toMatchObject({ state: 'failed', message: 'Stopped: This account is not yours to use here' });
    expect((await f.until(box.id, ['failed', 'paused', 'done'])).import).toMatchObject({ state: 'paused', reason: 'reconnect' });
    f.refused.delete('conn_dropbox');
    expect((await f.until(box.id, ['done', 'failed'])).import.state).toBe('done');
  }, 120_000);

  it('an account refused mid-run stops it with the reason (not “sign in again”); a connection service down pauses it, never fails it', async () => {
    const big = 3 * 1024 * 1024;
    const f = await fixture({ limits: { small: 1024 * 1024, part: 1024 * 1024, retries: 2 }, setupGoogle: (p) => {
      p.add({ id: 'big', name: 'big.bin', parent: 'root', size: big, seed: 'v1' });
      p.hold = { id: 'big', after: 1024 * 1024 + 10 };
    }, setupDropbox: (p) => {
      p.add({ id: 'id:big', name: 'big.bin', parent: '', size: big, seed: 'd1' });
      p.hold = { id: 'id:big', after: 1024 * 1024 + 10 };
    } });
    const drive = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 30_000;
    while (f.google.sent < 1024 * 1024 + 10 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // Its owner left the organization while the second part streamed: the next token read is refused for good.
    f.refused.set('conn_drive', { status: 403, message: 'This account is not yours to use here' });
    f.google.release();
    const stopped = (await f.until(drive.id, ['failed', 'paused', 'done'])).import;
    expect(stopped).toMatchObject({ state: 'failed', message: 'Stopped: This account is not yours to use here' });
    expect(stopped.reason).toBeUndefined();

    // The connection service answering 5xx: tried again, then paused saying so; it goes on by itself once it answers.
    const queued = await f.start({ connection: 'conn_dropbox', to: 'site/data/raw' });
    while (f.dropbox.sent < 1024 * 1024 + 10 && Date.now() < deadline + 30_000) await new Promise((resolve) => setTimeout(resolve, 50));
    f.refused.set('conn_dropbox', { status: 502, message: 'The connection service did not answer' });
    f.dropbox.hold = undefined;
    f.dropbox.release();
    const paused = (await f.until(queued.id, ['failed', 'paused', 'done'])).import;
    expect(paused).toMatchObject({ state: 'paused', reason: 'unavailable', message: expect.stringMatching(/^Paused: The connection service did not answer\. It goes on by itself\.$/) });
    f.refused.delete('conn_dropbox');
    expect((await f.until(queued.id, ['done', 'failed'])).import.state).toBe('done');
  }, 120_000);

  it('a file that changes while it is imported is left out alone (small or big; never a file of two revisions), and the rest lands', async () => {
    const big = 3 * 1024 * 1024;
    const f = await fixture({ limits: { small: 1024 * 1024, part: 1024 * 1024, exportMax: 8 }, setupGoogle: (p) => {
      p.add({ id: 'ok', name: 'ok.txt', parent: 'root', bytes: Buffer.from('fine') });
      p.add({ id: 'shrank', name: 'shrank.txt', parent: 'root', bytes: Buffer.from('short') });
      p.listedSize.set('shrank', 50);
      p.add({ id: 'grew', name: 'grew.txt', parent: 'root', bytes: Buffer.alloc(5_000, 1) });
      p.listedSize.set('grew', 10);
      p.add({ id: 'edited', name: 'edited.txt', parent: 'root', bytes: Buffer.from('new!') });
      p.listedMd5.set('edited', crypto.createHash('md5').update('old!').digest('hex'));
      p.add({ id: 'doc', name: 'Long', parent: 'root', mime: DOC });
      p.add({ id: 'big', name: 'big.bin', parent: 'root', size: big, seed: 'v1' });
      p.hold = { id: 'big', after: 1024 * 1024 + 10 };
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 30_000;
    while (f.google.sent < 1024 * 1024 + 10 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // Edited at Google while its second part streams: the third is asked of the revision listed, which is gone.
    f.google.files.get('big')!.seed = 'v2';
    f.google.release();
    const { import: done, errors } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { found: 6, failed: 5 } });
    expect(Object.fromEntries(errors.map((error) => [error.path, error.error]))).toEqual({
      'My Drive/shrank.txt': 'It changed while being imported: import it again.',
      'My Drive/grew.txt': 'It changed while being imported: import it again.',
      'My Drive/edited.txt': 'It changed while being imported: import it again.',
      'My Drive/Long.docx': 'Bigger than 0 MiB as a file.',
      'My Drive/big.bin': 'It changed while being imported: import it again.',
    });
    expect((await f.read('site/data/raw/My Drive/ok.txt')).toString()).toBe('fine');
    expect((await f.stat('site/data/raw/My Drive')).entries.map((entry: any) => entry.name)).toEqual(['ok.txt']);
    // Never through the revisions endpoint (refused to viewers): every part was asked while the file was at the revision listed.
    expect(f.google.log.some((entry) => entry.path.includes('/revisions'))).toBe(false);
  }, 120_000);

  it('a folder the account may not read is left out and named; the rest comes (Drive and Dropbox)', async () => {
    const f = await fixture({ setupGoogle: (p) => { smallDrive(p); p.forbidden.add('f-photos'); }, setupDropbox: (p) => {
      p.folder({ id: 'id:locked', name: 'Locked', parent: '' });
      p.add({ id: 'id:in', name: 'in.txt', parent: 'id:locked', bytes: Buffer.from('no') });
      p.add({ id: 'id:out', name: 'out.txt', parent: '', bytes: Buffer.from('yes') });
      p.forbidden.add('id:locked');
    } });
    const drive = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const box = await f.start({ connection: 'conn_dropbox', to: 'site/data/raw' });
    const fromDrive = await f.until(drive.id, ['done', 'failed']);
    expect(fromDrive.import.state).toBe('done');
    expect(fromDrive.errors).toContainEqual({ path: 'My Drive/Work/Photos', error: 'This folder can’t be read with this account.' });
    expect((await f.read('site/data/raw/My Drive/Work/budget.csv')).toString()).toBe('x,y\n1,2\n');
    const fromBox = await f.until(box.id, ['done', 'failed']);
    expect(fromBox.import.state).toBe('done');
    // Counted as a folder left out, not as a file found and failed.
    expect(fromBox.import).toMatchObject({ files: { found: 1, done: 1, failed: 0 }, folders: { failed: 1 } });
    expect(fromDrive.import.folders).toEqual({ failed: 1 });
    expect(fromBox.errors).toEqual([{ path: 'Dropbox/Locked', error: 'This folder can’t be read with this account.' }]);
    expect((await f.read('site/data/raw/Dropbox/out.txt')).toString()).toBe('yes');
  }, 120_000);

  it('never sends the account’s token to another site: redirects followed only to the provider’s hosts, without it; others not followed', async () => {
    const spy = async (answer: (url: string) => Buffer) => {
      const hits: string[] = [];
      const server = http.createServer((req, res) => { hits.push(`${req.url} ${req.headers.authorization ?? ''}`.trim()); res.end(answer(req.url ?? '')); });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
      return { hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    };
    let google!: FakeProvider;
    // The provider's content host (as googleusercontent.com is), where its exports and downloads redirect.
    const content = await spy((url) => {
      const exported = /^\/export\/([^?]+)\?mime=(.+)$/.exec(url);
      return exported ? Buffer.from(`EXPORT ${exported[1]} ${exported[2]}`) : google.files.get(url.slice(1))!.bytes!;
    });
    const elsewhere = await spy(() => Buffer.from('stolen'));
    const f = await fixture({ alsoAllowed: [content.url], setupGoogle: (p) => {
      google = p;
      smallDrive(p);
      p.redirect.add('a'); p.redirectTo = content.url;
      p.bigExports.add('d'); p.exportRedirectTo = content.url;
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const { import: done } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { failed: 1 } });
    expect((await f.read('site/data/raw/My Drive/notes.txt')).toString()).toBe('hello from drive\n');
    expect((await f.read('site/data/raw/My Drive/Work/Plan.docx')).toString()).toBe('EXPORT d docx');
    // Followed there without the token.
    expect(content.hits.sort()).toEqual(['/a', '/export/d?mime=docx']);

    // A redirect, or an export link, to a site that is not the provider's: not followed, not used, that file left out.
    google.redirectTo = elsewhere.url;
    google.files.get('b')!.revision = 'b2'; google.redirect.add('b');
    google.exportRedirectTo = undefined; google.exportLinkTo = elsewhere.url;
    google.files.get('d')!.revision = 'd2';
    const again = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const second = await f.until(again.id, ['done', 'failed']);
    expect(second.errors).toContainEqual({ path: 'My Drive/Work/budget.csv', error: 'Google Drive sent the download to a site it isn’t known to use; it was not followed.' });
    expect(second.errors).toContainEqual({ path: 'My Drive/Work/Plan.docx', error: 'Google Drive gave an export link to another site; it was not used.' });
    expect(elsewhere.hits).toEqual([]);
    expect(importHostAllowed('google-drive', 'https://doc-0s-1c-docs.googleusercontent.com/export/x')).toBe(true);
    expect(importHostAllowed('google-drive', 'https://evil.com/?googleusercontent.com')).toBe(false);
    expect(importHostAllowed('google-drive', 'http://docs.google.com/x')).toBe(false);
    expect(importHostAllowed('dropbox', 'https://uc123.dl.dropboxusercontent.com/cd/0/get/x')).toBe(true);
    expect(importHostAllowed('dropbox', 'https://www.googleapis.com/x')).toBe(false);
  }, 120_000);

  it('resuming is its starter’s; stopping its starter’s or a data manager’s; people who only read see it, not the account', async () => {
    const f = await fixture({ setupGoogle: smallDrive });
    f.refused.set('conn_drive', { status: 409, message: 'Reconnect Google Drive' });
    const started = await f.call('POST', '', { connection: 'conn_drive', to: 'site/data/raw' });
    expect(started.status).toBe(409);
    f.refused.delete('conn_drive');
    const mine = await f.start({ connection: 'conn_drive', to: 'site/data/raw', source: 'f-work' });
    f.refused.set('conn_drive', { status: 409, message: 'Reconnect Google Drive' });
    await f.until(mine.id, ['paused', 'done']);
    const bob = (await f.tokens.mintPrincipal('user:bob', capsOf('maintainer') as string[], f.project.id)).token;
    expect(await f.call('POST', `/${mine.id}/resume`, {}, bob)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/^Only whoever started an import can resume it/) } });
    // A viewer sees it and its errors, without the account's connection.
    const carol = (await f.tokens.mintPrincipal('user:carol', capsOf('viewer') as string[], f.project.id)).token;
    const seen = await f.call('GET', `/${mine.id}`, undefined, carol);
    expect(seen.status).toBe(200);
    expect(seen.body.import).toMatchObject({ connectionId: '', account: 'Google Drive', by: 'user:alice' });
    expect((await f.call('GET', '', undefined, carol)).body.imports[0]).toMatchObject({ id: mine.id, connectionId: '' });
    expect((await f.call('GET', `/${mine.id}`)).body.import.connectionId).toBe('conn_drive');
    // Stopping: neither a developer nor a viewer; its starter even after losing the right to change the data; whoever manages the data.
    const dave = (await f.tokens.mintPrincipal('user:dave', capsOf('developer') as string[], f.project.id)).token;
    for (const who of [dave, carol])
      expect(await f.call('POST', `/${mine.id}/cancel`, {}, who)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/^Only whoever started an import, or someone who manages/) } });
    const aliceReading = (await f.tokens.mintPrincipal('user:alice', capsOf('viewer') as string[], f.project.id)).token;
    expect(await f.call('POST', `/${mine.id}/cancel`, {}, aliceReading)).toMatchObject({ status: 200, body: { state: 'cancelled' } });
    f.refused.delete('conn_drive');
    const second = await f.start({ connection: 'conn_drive', to: 'site/data/raw', source: 'f-photos' });
    expect(await f.call('POST', `/${second.id}/cancel`, {}, bob)).toMatchObject({ status: 200, body: { state: expect.stringMatching(/^(cancelled|done)$/) } });
  }, 120_000);

  it('a connection service that never answers is given up (the run is not held): tried again, paused, and it goes on once it answers', async () => {
    const f = await fixture({ limits: { accountMs: 200, retries: 2, small: 1024 * 1024, part: 1024 * 1024 }, setupGoogle: (p) => {
      p.add({ id: 'big', name: 'big.bin', parent: 'root', size: 3 * 1024 * 1024, seed: 'hung' });
      p.hold = { id: 'big', after: 1024 * 1024 + 10 };
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 30_000;
    while (f.google.sent < 1024 * 1024 + 10 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // The token is read anew (as after a 401) while the account's service hangs: each read gives up after accountMs.
    f.hung.add('conn_drive');
    f.accountTokens.conn_drive = 'token-2'; f.google.token = 'token-2';
    f.google.hold = undefined;
    f.google.release();
    const { import: paused } = await f.until(started.id, ['paused', 'failed', 'done'], 30_000);
    expect(paused).toMatchObject({ state: 'paused', reason: 'unavailable', message: 'Paused: The account did not answer in 0.2 s. It goes on by itself.' });
    f.hung.delete('conn_drive');
    expect((await f.call('POST', `/${started.id}/resume`)).status).toBe(200);
    const { import: done } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { done: 1, failed: 0 } });
    const { generatedHash } = await import('./fake-drive-providers.js');
    expect(crypto.createHash('sha256').update(await f.read('site/data/raw/My Drive/big.bin')).digest('hex')).toBe(generatedHash('hung', 3 * 1024 * 1024));
  }, 120_000);

  it('unavailable for good (an account deleted at Composio answers 5xx): it fails after a day of it, saying why; its starter resumes it', async () => {
    const f = await fixture({ run: false, setupGoogle: smallDrive });
    const { id } = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    f.refused.set('conn_drive', { status: 502, message: 'The connection provider could not complete this request' });
    const { FileImports } = await import('../../src/platform/file-imports.js');
    const deps = ((f.gateway as any).fileImports() as any).deps;
    // The day shortened to 1.5 s; paused after each failed try, looking again 200 ms later.
    const runner = new FileImports({ ...deps, limits: { ...f.limits, retries: 1, quotaRecheckMs: 200, unavailableMaxMs: 1_500 } });
    runner.run();
    cleanups.push(() => runner.stop());
    expect((await f.until(id, ['paused', 'failed', 'done'], 30_000)).import).toMatchObject({ state: 'paused', reason: 'unavailable' });
    const { import: failed } = await f.until(id, ['failed', 'done'], 30_000);
    expect(failed).toMatchObject({ state: 'failed', message: expect.stringMatching(/^Stopped: The connection provider could not complete this request, for \d+ h\. Resume to try again\.$/) });
    expect((await f.store.db.prepare('SELECT unavailableSince FROM file_imports WHERE id = ?').get(id) as any).unavailableSince).toBeNull();
    f.refused.delete('conn_drive');
    expect((await f.call('POST', `/${id}/resume`)).status).toBe(200);
    expect((await f.until(id, ['done', 'failed'])).import).toMatchObject({ state: 'done', files: { found: 10, done: 9 } });
  }, 120_000);

  it('a big file gives up its turn between parts and is taken up again at the offset its upload reached (each range asked once)', async () => {
    const size = 4 * 1024 * 1024 + 5;
    const f = await fixture({ run: false, setupGoogle: (p) => { p.add({ id: 'big', name: 'big.bin', parent: 'root', size, seed: 'turns' }); } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const { FileImports } = await import('../../src/platform/file-imports.js');
    const deps = ((f.gateway as any).fileImports() as any).deps;
    const runner = new FileImports({ ...deps, limits: { ...f.limits, sliceMs: 1, small: 1024 * 1024, part: 1024 * 1024 } });
    const runs = vi.spyOn(runner, 'runOne');
    runner.run();
    cleanups.push(() => runner.stop());
    expect((await f.until(started.id, ['done', 'failed'])).import).toMatchObject({ state: 'done', files: { done: 1 } });
    const ranges = f.google.log.filter((entry) => entry.path.includes('/files/big') && entry.range).map((entry) => entry.range);
    expect(ranges).toEqual([0, 1, 2, 3, 4].map((part) => `bytes=${part * 1024 * 1024}-${Math.min(size, (part + 1) * 1024 * 1024) - 1}`));
    // A turn per part at least: the listing, then each part in a turn of its own.
    expect(runs.mock.calls.length).toBeGreaterThanOrEqual(5);
    const { generatedHash } = await import('./fake-drive-providers.js');
    expect(crypto.createHash('sha256').update(await f.read('site/data/raw/My Drive/big.bin')).digest('hex')).toBe(generatedHash('turns', size));
  }, 120_000);

  it('is judged once more before it is said to be done: a refusal then stops it, saying why (what it wrote stays)', async () => {
    const f = await fixture({ run: false, setupGoogle: smallDrive });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const { FileImports, ImportRefusal: Refusal } = await import('../../src/platform/file-imports.js');
    const deps = ((f.gateway as any).fileImports() as any).deps;
    let checks = 0;
    // recheckMs is 4 min: judged as it starts, then only before done (the second time).
    const runner = new FileImports({ ...deps, limits: f.limits, recheck: async (row: any) => {
      checks++;
      if (checks >= 2) throw new Refusal('The folder it imported into moved or is gone', 404);
      return deps.recheck(row);
    } });
    runner.run();
    cleanups.push(() => runner.stop());
    const { import: failed } = await f.until(started.id, ['done', 'failed']);
    expect(checks).toBe(2);
    expect(failed).toMatchObject({ state: 'failed', message: 'Stopped: The folder it imported into moved or is gone', files: { found: 10, done: 9, failed: 1 } });
    expect((await f.read('site/data/raw/My Drive/notes.txt')).toString()).toBe('hello from drive\n');
  }, 120_000);

  it('a Drive file listed with no MD5 is pinned by its size and modified time: a sharing change (its version) brings nothing again; an edit mid-file leaves it out', async () => {
    const f = await fixture({ limits: { small: 1024 * 1024, part: 1024 * 1024 }, setupGoogle: (p) => {
      p.add({ id: 'plain', name: 'plain.txt', parent: 'root', bytes: Buffer.from('no checksum') });
      p.noChecksum.add('plain');
      p.add({ id: 'big', name: 'big.bin', parent: 'root', size: 3 * 1024 * 1024, seed: 'v1' });
      p.noChecksum.add('big');
      p.hold = { id: 'big', after: 1024 * 1024 + 10 };
    } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const deadline = Date.now() + 30_000;
    while (f.google.sent < 1024 * 1024 + 10 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // Edited while its second part streams (a new modified time): the part after is refused, the file left out alone.
    f.google.files.get('big')!.seed = 'v2';
    f.google.release();
    const { import: done, errors } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { found: 2, done: 1, failed: 1 } });
    expect(errors).toEqual([{ path: 'My Drive/big.bin', error: 'It changed while being imported: import it again.' }]);
    expect((await f.read('site/data/raw/My Drive/plain.txt')).toString()).toBe('no checksum');
    // Shared with someone (Drive moves its version, not its bytes or modified time): imported again, it is skipped, not fetched.
    f.google.versions.set('plain', '9');
    f.google.files.delete('big');
    const fetched = f.google.log.filter((entry) => entry.path.includes('/files/plain?alt=media')).length;
    const again = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    expect((await f.until(again.id, ['done', 'failed'])).import).toMatchObject({ state: 'done', files: { found: 1, skipped: 1 } });
    expect(f.google.log.filter((entry) => entry.path.includes('/files/plain?alt=media')).length).toBe(fetched);
  }, 120_000);

  it('takes turns: a run lets go of its import after its time slice, and the import still finishes once', async () => {
    const f = await fixture({ limits: { sliceMs: 1, batchFiles: 2, parallel: 1 },
      setupGoogle: (p) => { for (let i = 0; i < 9; i++) p.add({ id: `t${i}`, name: `t-${i}.txt`, parent: 'root', bytes: Buffer.from(`t ${i}`) }); } });
    const started = await f.start({ connection: 'conn_drive', to: 'site/data/raw' });
    const { import: done } = await f.until(started.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', files: { found: 9, done: 9 } });
    expect(f.google.log.filter((entry) => entry.path.includes('alt=media')).length).toBe(9);
  }, 120_000);
});
}
