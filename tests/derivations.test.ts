import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { FILE_SHARE_REACH } from '../src/platform/authz/rules/file-shares.js';
import { Derivations } from '../src/platform/derivations.js';
import type { FilesActivity } from '../src/platform/files-activity.js';
import { Converters } from '../src/world/derive/converters.js';
import type { ProjectFiles } from '../src/world/project-files.js';
import { DERIVE_MAX_REFUSALS, DERIVE_PRIORITY, MEDIA_DERIVER, deriveBackoffMs, parseDerivedObjectKey } from '../src/domain/derivatives.js';
import { deriveQueueStats } from '../src/store/derivatives.js';

/**
 * Thumbnails and previews end to end (wiki planned/files-drive D10;
 * features/project-files § Thumbnails and previews): a file written through
 * Files is queued in the same transaction, derived once per content by the
 * worker through a real converter host (stand-in converters, so it runs
 * wherever the tests do; tests/derive-converters.test.ts runs the real
 * ones), listed with its state and served to whoever can read the file —
 * members, people it is shared with, a public link — and to nobody else.
 * Files nobody derived are queued when shown; without converters nothing
 * looks pending; a converter that hangs ends the job as "no preview"; the
 * objects go with the data that held them. SQLite, and PostgreSQL when
 * KARMAX_TEST_POSTGRES_URL is set.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const backends = [{ name: 'SQLite', postgres: false }, ...(postgresUrl ? [{ name: 'PostgreSQL', postgres: true }] : [])];

async function postgresStore(): Promise<string> {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  const url = new URL(postgresUrl!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

/** A WebP header and a few bytes: what the stand-in thumbnailer writes. */
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 stand-in')]);

/**
 * Stand-in converters: `vipsheader` reports a 640 × 480 photo taken
 * 2023-07-01 12:34:56 (orientation 6: shown 480 × 640), `vipsthumbnail`
 * writes a small WebP or JPEG; a file starting HANG makes either hang.
 */
function standIns(bin: string): void {
  fs.mkdirSync(bin, { recursive: true });
  const hang = 'for arg in "$@"; do case "$arg" in in.*) case "$(head -c 4 "$arg")" in HANG) exec sleep 600 ;; esac ;; esac; done';
  fs.writeFileSync(path.join(bin, 'vipsheader'), `#!/bin/sh\n${hang}\nprintf 'width: 640\\nheight: 480\\norientation: 6\\nexif-ifd2-DateTimeOriginal: 2023:07:01 12:34:56 (2023:07:01 12:34:56, ASCII, 20 components, 20 bytes)\\n'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'webp'), WEBP);
  fs.writeFileSync(path.join(bin, 'vipsthumbnail'), `#!/bin/sh
${hang}
out=""; next=0
for arg in "$@"; do if [ "$next" = 1 ]; then out="\${arg%%[*}"; next=0; fi; [ "$arg" = "-o" ] && next=1; done
case "$out" in *.webp) cat "${bin}/webp" > "$out" ;; *) printf '\\377\\330\\377stand-in jpeg' > "$out" ;; esac
`, { mode: 0o755 });
}

async function fixture(postgres: boolean, options: { converters?: 'host' | 'none' | 'down'; extract?: boolean } = {}) {
  const f = await projectFilesFixture(cleanups, postgres ? { store: await postgresStore() } : {});
  const organizationId = f.project.organizationId!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derivations-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  standIns(path.join(dir, 'bin'));
  // The worker's clock: now, moved on by `advance` (backoffs).
  let ahead = 0;
  const converters = options.converters === 'none' ? undefined
    : options.converters === 'down' ? new Converters({ socket: path.join(dir, 'nobody.sock') })
      : new Converters({ home: path.join(dir, 'home'), hostEnv: { KARMAX_DERIVE_BIN: path.join(dir, 'bin'), KARMAX_DERIVE_JOB_TIMEOUT_MS: '1500' } });
  if (converters) cleanups.push(() => converters.close());
  const gateway = f.gateway as unknown as { projectFiles(): ProjectFiles; filesActivity(): FilesActivity; derivationsService?: Derivations };
  const logs: string[] = [];
  // Thumbnails alone unless the test is about text for search (C5b): a picture is OCR's too.
  const derivations = new Derivations({ store: f.store, objects: f.objects, files: gateway.projectFiles(), activity: gateway.filesActivity(), converters,
    now: () => Date.now() + ahead, log: (line) => logs.push(line), ...(options.extract ? {} : { registry: [MEDIA_DERIVER] }) });
  gateway.derivationsService = derivations;
  f.resources.derivedFiles = derivations;
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const call = async (method: string, route: string, token: string | undefined, body?: unknown) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(Buffer.isBuffer(body) ? {} : { 'content-type': 'application/json' }) },
      ...(body !== undefined ? { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) } : {}) });
    const bytes = Buffer.from(await response.arrayBuffer());
    let json: any; try { json = JSON.parse(bytes.toString()); } catch { json = undefined; }
    return { status: response.status, body: json, bytes, type: response.headers.get('content-type'), cache: response.headers.get('cache-control') };
  };
  const route = (rest: string) => `/api/projects/${f.project.id}${rest}`;
  /** Write files through Files (uploads, then one change): as a person's upload does. */
  const write = async (files: Record<string, Buffer>, token = maintainer) => {
    const changes = [];
    for (const [filePath, bytes] of Object.entries(files)) {
      const staged = await call('POST', route('/files/uploads'), token, bytes);
      expect(staged.status, JSON.stringify(staged.body)).toBe(200);
      changes.push({ op: 'write', path: filePath, upload: staged.body.upload });
    }
    const changed = await call('POST', route('/files/changes'), token, { changes });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  };
  const listing = (folder: string, token = maintainer) => call('GET', route(`/files?path=${encodeURIComponent(folder)}&derived=1`), token);
  const derived = (filePath: string, variant: 'thumb' | 'preview', token: string | undefined = maintainer) =>
    call('GET', route(`/files/raw?path=${encodeURIComponent(filePath)}&derived=${variant}`), token);
  /** Run the queue until nothing is due. */
  const drain = async () => { let ran = 0; while (await derivations.runOnce()) ran++; return ran; };
  const jobs = async (deriver = 'media') => (await f.store.db.prepare('SELECT source, deriver, priority, state, attempts, refusals FROM derive_jobs WHERE deriver = ? ORDER BY source')
    .all(deriver)) as Array<Record<string, unknown>>;
  return { ...f, organizationId, maintainer, derivations, converters, call, route, write, listing, derived, drain, jobs, logs,
    advance: (ms: number) => { ahead += ms; } };
}

const photo = (seed: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.createHash('sha256').update(seed).digest(), crypto.randomBytes(2_000)]);

describe.each(backends)('thumbnails and previews ($name)', ({ postgres }) => {
  it('queues a picture when it is written, derives the same bytes in two places once, lists its state and serves its thumbnail and preview', async () => {
    const f = await fixture(postgres);
    const bytes = photo('beach');
    await f.write({ 'site/data/raw/photos/beach.jpg': bytes, 'site/data/raw/photos/copy of beach.jpg': bytes, 'site/data/raw/photos/notes.txt': Buffer.from('not a picture\n'),
      'site/data/raw/photos/phone.heic': photo('phone') });
    // In the transaction that recorded the write: one job per content, at write priority; nothing for the text file.
    const queued = await f.jobs();
    expect(queued.map((job) => [job.deriver, job.priority, job.state])).toEqual([['media', DERIVE_PRIORITY.write, 'queued'], ['media', DERIVE_PRIORITY.write, 'queued']]);
    let shown = await f.listing('site/data/raw/photos');
    expect(shown.status).toBe(200);
    expect(shown.body.thumbnails).toBe(true);
    const byName = (body: any) => Object.fromEntries(body.entries.map((entry: any) => [entry.name, entry.derived]));
    expect(byName(shown.body)).toEqual({ 'beach.jpg': { pending: true }, 'copy of beach.jpg': { pending: true }, 'notes.txt': undefined, 'phone.heic': { pending: true } });
    const pending = await f.derived('site/data/raw/photos/beach.jpg', 'thumb');
    expect([pending.status, pending.body.state]).toEqual([404, 'pending']);

    expect(await f.drain()).toBe(2);
    shown = await f.listing('site/data/raw/photos');
    const beach = byName(shown.body)['beach.jpg'];
    // Orientation 6: as shown, 480 wide; taken from EXIF (no offset: read as UTC).
    expect(beach).toMatchObject({ thumb: true, kind: 'image', width: 480, height: 640, taken: Date.UTC(2023, 6, 1, 12, 34, 56) });
    expect(byName(shown.body)['copy of beach.jpg']).toEqual(beach);
    expect(byName(shown.body)['phone.heic']).toMatchObject({ thumb: true, kind: 'heic', preview: 'jpeg' });
    const thumb = await f.derived('site/data/raw/photos/copy of beach.jpg', 'thumb');
    expect([thumb.status, thumb.type]).toEqual([200, 'image/webp']);
    expect(thumb.bytes.equals(WEBP)).toBe(true);
    // With the content's v, cacheable; the browser shows a JPEG itself, so it has no preview; a HEIC's is a JPEG.
    expect((await f.call('GET', f.route(`/files/raw?path=site/data/raw/photos/beach.jpg&derived=thumb&v=${beach.v}`), f.maintainer)).cache).toMatch(/max-age=604800/);
    expect((await f.derived('site/data/raw/photos/beach.jpg', 'preview')).body.state).toBe('none');
    const preview = await f.derived('site/data/raw/photos/phone.heic', 'preview');
    expect([preview.status, preview.type]).toEqual([200, 'image/jpeg']);
    expect((await f.derived('site/data/raw/photos/notes.txt', 'thumb')).body.state).toBe('none');
    // Kept under derived/<organization>/…, by content: two objects for the two contents, not three.
    const keys = fs.readdirSync(path.join(f.dir, 'objects'), { recursive: true }).map(String).filter((key) => key.startsWith('derived/') && parseDerivedObjectKey(key));
    expect(keys.map((key) => parseDerivedObjectKey(key)!.variant).sort()).toEqual(['preview-4096.jpg', 'thumb-512.webp', 'thumb-512.webp']);
    expect(keys.every((key) => key.startsWith(`derived/${f.organizationId}/`))).toBe(true);
    // Changed: the new content is queued; the old thumbnail is not served for it.
    await f.write({ 'site/data/raw/photos/beach.jpg': photo('beach, edited') });
    expect((await f.derived('site/data/raw/photos/beach.jpg', 'thumb')).body.state).toBe('pending');
    expect(await f.drain()).toBe(1);
    expect((await f.derived('site/data/raw/photos/beach.jpg', 'thumb')).status).toBe(200);
    // Bytes went to the converter host and back over sockets only: the directory shared with it holds its socket alone.
    expect(fs.readdirSync(f.converters!.root)).toEqual(['host.sock']);
  }, 60_000);

  it('serves a thumbnail to whoever can read the file — a share, a public link — and to nobody else, saying nothing about what they cannot read', async () => {
    const f = await fixture(postgres);
    await f.write({ 'site/data/raw/photos/a.jpg': photo('a'), 'site/data/raw/private/b.jpg': photo('b') });
    await f.drain();
    f.store.connectUserNames(() => [{ id: 'bob', name: 'Bob', email: 'bob@example.com', emailVerified: true }]);
    await f.store.setOrganizationMembership(f.organizationId, 'bob', 'member');
    const bob = (await f.tokens.mintPrincipal('user:bob', [], f.project.id, undefined, f.organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
    // Before a share: nothing, the same as for a path that is not there.
    const before = await f.derived('site/data/raw/photos/a.jpg', 'thumb', bob);
    const nowhere = await f.derived('site/data/raw/photos/nope.jpg', 'thumb', bob);
    expect([before.status, before.body]).toEqual([nowhere.status, nowhere.body]);
    const shared = await f.call('POST', f.route('/file-shares/people'), f.maintainer, { path: 'site/data/raw/photos', people: ['user:bob'], access: 'read' });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const shown = await f.listing('site/data/raw/photos', bob);
    expect(shown.body.entries[0]).toMatchObject({ name: 'a.jpg', derived: { thumb: true } });
    expect((await f.derived('site/data/raw/photos/a.jpg', 'thumb', bob)).status).toBe(200);
    // Outside the shared folder: as if not there, thumbnail or not.
    const outside = await f.derived('site/data/raw/private/b.jpg', 'thumb', bob);
    const absent = await f.derived('site/data/raw/private/nope.jpg', 'thumb', bob);
    expect([outside.status, outside.body]).toEqual([404, absent.body]);
    expect(outside.body.state).toBeUndefined();
    // A public link to the folder (Latest): its thumbnails by the path inside it.
    await f.store.kvSet(`conversation-sharing:organization:${f.organizationId}`, 'enabled');
    const link = await f.call('POST', f.route(`/file-shares?path=${encodeURIComponent('site/data/raw/photos')}`), f.maintainer, { kind: 'latest' });
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    const dialog = await f.call('GET', f.route(`/file-shares?path=${encodeURIComponent('site/data/raw/photos')}`), f.maintainer);
    const id = String(dialog.body.links[0].url).split('/').pop();
    const listed = await f.call('GET', `/api/shared-files/${id}?path=&derived=1`, undefined);
    expect(listed.body.entries[0]).toMatchObject({ name: 'a.jpg', derived: { thumb: true } });
    const viaLink = await f.call('GET', `/api/shared-files/${id}/raw?path=a.jpg&derived=thumb`, undefined);
    expect([viaLink.status, viaLink.type]).toEqual([200, 'image/webp']);
    expect((await f.call('GET', `/api/shared-files/${id}/raw?path=../private/b.jpg&derived=thumb`, undefined)).status).toBe(404);
    // A member without the data's read right: none of it.
    const repositoryOnly = await f.tokenFor(['repository:read']);
    const bytes = await f.call('GET', f.route('/files/raw?path=site/data/raw/photos/a.jpg'), repositoryOnly);
    const thumbnail = await f.derived('site/data/raw/photos/a.jpg', 'thumb', repositoryOnly);
    expect(bytes.status).toBeGreaterThanOrEqual(403);
    expect([thumbnail.status, thumbnail.body]).toEqual([bytes.status, bytes.body]);
  }, 60_000);

  it('queues a file nobody derived when a view shows it (low priority, bounded), and Git files by blob', async () => {
    const f = await fixture(postgres);
    // Data imported before derivations existed: no activity, so nothing was queued.
    await f.resources.importFiles(f.data.id, [{ path: 'old/1.jpg', data: photo('old 1') }, { path: 'old/2.png', data: photo('old 2') }]);
    expect(await f.jobs()).toEqual([]);
    const shown = await f.listing('site/data/raw/old');
    expect(shown.body.entries.map((entry: any) => entry.derived)).toEqual([undefined, undefined]);
    // The tile asks for its thumbnail: none yet, queued now.
    const asked = await f.derived('site/data/raw/old/1.jpg', 'thumb');
    expect([asked.status, asked.body.state]).toEqual([404, 'pending']);
    expect((await f.jobs()).map((job) => job.priority)).toEqual([DERIVE_PRIORITY.backfill]);
    // Asked again (another tile, a reload): still one job.
    await f.derived('site/data/raw/old/1.jpg', 'thumb');
    expect((await f.jobs()).length).toBe(1);
    expect(await f.drain()).toBe(1);
    expect((await f.derived('site/data/raw/old/1.jpg', 'thumb')).status).toBe(200);
    // A picture in Git, written through Files: queued by its blob id.
    await f.write({ 'site/docs/diagram.png': photo('diagram') });
    const git = (await f.jobs()).find((job) => String(job.source).startsWith('g-'));
    expect(git).toMatchObject({ deriver: 'media', priority: DERIVE_PRIORITY.write });
    expect(await f.drain()).toBe(1);
    expect((await f.listing('site/docs')).body.entries.find((entry: any) => entry.name === 'diagram.png').derived).toMatchObject({ thumb: true });
    expect((await f.derived('site/docs/diagram.png', 'thumb')).status).toBe(200);
  }, 60_000);

  it('a converter that hangs ends its job as no preview after its tries, and the next job still runs; the loading ends', async () => {
    const f = await fixture(postgres);
    await f.write({ 'site/data/raw/photos/stuck.jpg': Buffer.concat([Buffer.from('HANG'), crypto.randomBytes(500)]) });
    await f.write({ 'site/data/raw/photos/fine.jpg': photo('fine') });
    const started = Date.now();
    // The stuck one first (written first): the job's deadline ends it, then the next runs.
    expect(await f.drain()).toBe(2);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await f.derived('site/data/raw/photos/fine.jpg', 'thumb')).status).toBe(200);
    expect((await f.jobs()).map((job) => [job.state, job.refusals])).toEqual([['queued', 1]]);
    // Tried again after its backoff; refused again: given up. Listed as failed (the file keeps its icon), served as none.
    for (let attempt = 1; attempt < DERIVE_MAX_REFUSALS; attempt++) { f.advance(deriveBackoffMs(attempt)); expect(await f.drain()).toBe(1); }
    expect((await f.jobs()).map((job) => job.state)).toEqual(['failed']);
    expect((await f.listing('site/data/raw/photos')).body.entries.find((entry: any) => entry.name === 'stuck.jpg').derived).toEqual({ failed: true });
    expect((await f.derived('site/data/raw/photos/stuck.jpg', 'thumb')).body.state).toBe('failed');
    f.advance(24 * 3_600_000);
    expect(await f.drain()).toBe(0);
  }, 60_000);

  it('without converters nothing looks pending; with the converter host down, jobs wait without a try counted and run once it is back', async () => {
    const none = await fixture(postgres, { converters: 'none' });
    await none.write({ 'site/data/raw/photos/a.jpg': photo('a') });
    // Queued (a deriver added later makes it), but nothing says it is coming: the icon stays.
    expect((await none.jobs()).length).toBe(1);
    const plain = await none.listing('site/data/raw/photos');
    expect([plain.body.thumbnails, plain.body.entries[0].derived]).toEqual([undefined, undefined]);
    expect((await none.derived('site/data/raw/photos/a.jpg', 'thumb')).body.state).toBe('none');
    expect(none.derivations.runnable()).toEqual([]);
    expect(await none.drain()).toBe(0);

    const down = await fixture(postgres, { converters: 'down' });
    await down.write({ 'site/data/raw/photos/a.jpg': photo('a'), 'site/data/raw/photos/b.jpg': photo('b') });
    expect(await down.drain()).toBe(1);
    // One job tried, put back untouched; the rest not tried while it is down.
    expect((await down.jobs()).map((job) => [job.state, job.attempts, job.refusals])).toEqual([['queued', 0, 0], ['queued', 0, 0]]);
    expect(down.logs.join('\n')).toMatch(/converter host is not reachable/);
    expect(down.derivations.runnable()).toEqual([]);
    expect((await down.listing('site/data/raw/photos')).body.entries[0].derived).toEqual({ pending: true });
    expect(await deriveQueueStats(down.store.db, undefined, 'media')).toMatchObject({ queued: 2, running: 0, failed: 0 });
  }, 60_000);

  it('a resource deleted takes its derived objects with it; the same bytes in another place keep theirs', async () => {
    const f = await fixture(postgres);
    const bytes = photo('shared');
    await f.write({ 'site/data/raw/photos/a.jpg': bytes, 'site/docs/a.jpg': bytes });
    expect(await f.drain()).toBe(2);
    const objects = () => fs.readdirSync(path.join(f.dir, 'objects'), { recursive: true }).map(String).filter((key) => parseDerivedObjectKey(key)).length;
    expect(objects()).toBe(2);
    await f.resources.deleteAttachment(f.data.id);
    // The data's thumbnail is gone (its object awaits the delayed delete); Git's, a different source, stays.
    expect((await f.store.db.prepare('SELECT source FROM derived_files').all() as Array<{ source: string }>).map((row) => row.source[0])).toEqual(['g']);
    expect((await f.derived('site/docs/a.jpg', 'thumb')).status).toBe(200);
  }, 60_000);
});
