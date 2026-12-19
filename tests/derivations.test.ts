import crypto from 'node:crypto';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { FILE_SHARE_REACH } from '../src/platform/authz/rules/file-shares.js';
import { Derivations, PDF_FIRST_MS } from '../src/platform/derivations.js';
import { DeriveMetrics } from '../src/platform/derive-metrics.js';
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

async function fixture(postgres: boolean, options: { converters?: 'host' | 'real' | 'none' | 'down'; socket?: string; extract?: boolean } = {}) {
  const f = await projectFilesFixture(cleanups, postgres ? { store: await postgresStore() } : {});
  const organizationId = f.project.organizationId!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derivations-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  standIns(path.join(dir, 'bin'));
  // The worker's clock: now, moved on by `advance` (backoffs).
  let ahead = 0;
  const converters = options.socket ? new Converters({ socket: options.socket, requestTimeoutMs: 5_000 }) : options.converters === 'none' ? undefined
    : options.converters === 'down' ? new Converters({ socket: path.join(dir, 'nobody.sock') })
      // The real tools (text for search: pdftotext, tesseract, LibreOffice), as the deriver container has them.
      : options.converters === 'real' ? new Converters({ home: path.join(dir, 'home') })
        : new Converters({ home: path.join(dir, 'home'), hostEnv: { KARMAX_DERIVE_BIN: path.join(dir, 'bin'), KARMAX_DERIVE_JOB_TIMEOUT_MS: '1500' } });
  if (converters) cleanups.push(() => converters.close());
  const gateway = f.gateway as unknown as { projectFiles(): ProjectFiles; filesActivity(): FilesActivity; derivationsService?: Derivations };
  const logs: string[] = [];
  // Thumbnails alone unless the test is about text for search (C5b): a picture is OCR's too.
  const metrics = new DeriveMetrics();
  const derivations = new Derivations({ store: f.store, objects: f.objects, files: gateway.projectFiles(), activity: gateway.filesActivity(), converters,
    now: () => Date.now() + ahead, log: (line) => logs.push(line), metrics, ...(options.extract ? {} : { registry: [MEDIA_DERIVER] }) });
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
  return { ...f, organizationId, maintainer, derivations, metrics, converters, call, route, write, listing, derived, drain, jobs, logs,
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
    // Where each job's time went: opening its file, the converter, writing back; for /api/metrics and the deriver's summary line.
    expect(f.derivations.timings.map((timing) => Object.keys(timing.steps))).toEqual([['open', 'extract', 'write'], ['open', 'extract', 'write']]);
    expect(f.derivations.timings.every((timing) => Object.values(timing.steps).every((ms) => ms >= 0) && timing.ok)).toBe(true);
    for (const step of ['open', 'extract', 'write']) expect(f.metrics.prometheus()).toContain(`karmax_derive_step_seconds_count{deriver="media",step="${step}"} 2`);
    expect(f.metrics.prometheus()).toContain('karmax_derive_jobs_total{deriver="media",outcome="ok"} 2');
    expect(f.metrics.summary()).toMatch(/^jobs and p50\/p95 s per step: media 2: open [\d.]+\/[\d.]+, extract [\d.]+\/[\d.]+, write [\d.]+\/[\d.]+; git mirrors: /);
    expect(f.metrics.summary()).toBeUndefined();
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

const tool = (name: string) => ['/usr/local/bin', '/usr/bin', '/bin'].some((dir) => fs.existsSync(path.join(dir, name)));
const extractTools = ['pdftotext', 'pdftoppm', 'tesseract', 'soffice', 'vips'].every(tool);

/** Documents for search, made by the real tools: a typed PDF, a Word file, and a scan (a PDF of one grayscale JPEG, no text layer). */
function documents(dir: string): { pdf: Buffer; docx: Buffer; scan: Buffer } {
  const make = (name: string) => path.join(dir, name);
  const env = { ...process.env, HOME: dir };
  fs.writeFileSync(make('report.txt'), 'Quarterly zebra report\n\nRevenue grew in every region.\n');
  execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, make('report.txt')], { env, stdio: 'ignore' });
  fs.writeFileSync(make('letter.txt'), 'Dear zebra keeper,\n\nThe flux capacitor arrived.\n');
  execFileSync('soffice', ['--headless', '--convert-to', 'docx', '--outdir', dir, make('letter.txt')], { env, stdio: 'ignore' });
  fs.writeFileSync(make('receipt.txt'), 'Receipt\n\nZebra crossing paint, invoice 4711\n');
  execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, make('receipt.txt')], { env, stdio: 'ignore' });
  execFileSync('pdftoppm', ['-r', '150', '-gray', '-singlefile', '-png', make('receipt.pdf'), make('receipt')]);
  execFileSync('vips', ['colourspace', make('receipt.png'), make('receipt.v'), 'b-w']);
  execFileSync('vips', ['jpegsave', make('receipt.v'), make('receipt.jpg'), '--Q', '85']);
  const width = Number(execFileSync('vipsheader', ['-f', 'width', make('receipt.png')]).toString()), height = Number(execFileSync('vipsheader', ['-f', 'height', make('receipt.png')]).toString());
  const jpeg = fs.readFileSync(make('receipt.jpg'));
  const w = (width * 72) / 150, h = (height * 72) / 150, draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`), jpeg, Buffer.from('\nendstream')]),
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 3 0 R >> >> /Contents 5 0 R >>`, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((object, index) => {
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.isBuffer(object) ? object : Buffer.from(object), Buffer.from('\nendobj\n')]);
    offsets.push(at); parts.push(chunk); at += chunk.length;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return { pdf: fs.readFileSync(make('report.pdf')), docx: fs.readFileSync(make('letter.docx')), scan: Buffer.concat(parts) };
}

/**
 * Text for search (C5b; features/project-files § Search), end to end: files
 * written through Files are queued for their extractors with the write, read
 * by the real converter host (a PDF's text layer, a Word file, OCR of a scan)
 * or, plain text, by the app; found by their words through search — by the
 * people who may read them, and by a share only inside it; and the project's
 * *Search inside files* decides whether any of it runs.
 */
describe.skipIf(!extractTools).each(backends)('text for search ($name)', ({ postgres }) => {
  it('finds a PDF, a Word file, a scan and a Markdown file by their words; a share sees only its own; Names only reads nothing, and turning it back on reads what is there', async () => {
    const f = await fixture(postgres, { converters: 'real', extract: true });
    const docs = documents(fs.mkdtempSync(path.join(os.tmpdir(), 'derive-docs-')));
    f.store.connectUserNames(() => [{ id: 'bob', name: 'Bob', email: 'bob@example.com', emailVerified: true }]);
    await f.store.setOrganizationMembership(f.organizationId, 'bob', 'member');
    const bob = (await f.tokens.mintPrincipal('user:bob', [], f.project.id, undefined, f.organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
    const indexer = (f.gateway as any).filesSearch().indexer as { runUntilIdle(): Promise<number> };
    const search = (q: string, token = f.maintainer) => f.call('GET', f.route(`/files/search?q=${encodeURIComponent(q)}`), token);
    const settle = async () => { await indexer.runUntilIdle(); await f.drain(); await indexer.runUntilIdle(); await f.drain(); };
    await search('x');
    await settle();
    await f.write({ 'site/data/raw/papers/report.pdf': docs.pdf, 'site/data/raw/papers/letter.docx': docs.docx, 'site/data/raw/scans/receipt.pdf': docs.scan,
      'site/docs/zebra-notes.md': Buffer.from('Notes on the zebra herd\n') });
    // Queued with the write: each file for the extractors that take it.
    const queued = await f.store.db.prepare("SELECT deriver, name FROM derive_jobs WHERE deriver <> 'media' ORDER BY deriver, name").all();
    expect(queued).toEqual([{ deriver: 'ocr', name: 'receipt.pdf' }, { deriver: 'ocr', name: 'report.pdf' }, { deriver: 'office', name: 'letter.docx' },
      { deriver: 'pdf', name: 'receipt.pdf' }, { deriver: 'pdf', name: 'report.pdf' }, { deriver: 'text', name: 'zebra-notes.md' }]);
    await settle();
    const found = await search('zebra');
    const byPath = Object.fromEntries(found.body.results.map((result: any) => [result.path, result]));
    expect(Object.keys(byPath).sort()).toEqual(['site/data/raw/papers/letter.docx', 'site/data/raw/papers/report.pdf', 'site/data/raw/scans/receipt.pdf', 'site/docs/zebra-notes.md']);
    expect(byPath['site/data/raw/papers/report.pdf']).toMatchObject({ match: 'content' });
    expect(byPath['site/data/raw/papers/report.pdf'].snippet.filter((part: any) => part.match).map((part: any) => part.text)).toEqual(['zebra']);
    expect(byPath['site/data/raw/papers/letter.docx']).toMatchObject({ match: 'content' });
    // The scan's words were read by OCR: said (a tooltip), its text layer had none.
    expect(byPath['site/data/raw/scans/receipt.pdf']).toMatchObject({ match: 'content', recognized: true });
    expect(byPath['site/data/raw/papers/report.pdf'].recognized).toBeUndefined();
    expect((await search('4711')).body.results.map((result: any) => result.path)).toEqual(['site/data/raw/scans/receipt.pdf']);
    // What each made: the typed PDF's layer has text on its page, so OCR never read it (its job dropped, no record); the scan's has none, and was OCR'd.
    const records = (await f.store.db.prepare("SELECT deriver, meta FROM derived_files WHERE deriver IN ('pdf', 'ocr', 'office')").all() as Array<{ deriver: string; meta: string }>)
      .map((record) => [record.deriver, JSON.parse(record.meta)] as const);
    expect(records.filter(([deriver]) => deriver === 'ocr').map(([, meta]) => meta)).toEqual([expect.objectContaining({ pages: 1, ocrPages: 1 })]);
    expect(records.filter(([deriver]) => deriver === 'pdf').map(([, meta]) => meta.textless).sort()).toEqual([0, 1]);
    expect(records.filter(([deriver]) => deriver === 'office')).toEqual([['office', expect.objectContaining({ chars: expect.any(Number) })]]);
    // Bob holds a share of papers/ only: the scan's words are not his to find, nor the repository's.
    expect((await f.call('POST', f.route('/file-shares/people'), f.maintainer, { path: 'site/data/raw/papers', people: ['user:bob'], access: 'read' })).status).toBe(200);
    expect((await search('zebra', bob)).body.results.map((result: any) => result.path).sort()).toEqual(['site/data/raw/papers/letter.docx', 'site/data/raw/papers/report.pdf']);
    expect((await search('4711', bob)).body.results).toEqual([]);

    // Names only: nothing is searched, the organization's texts and records go, and a new file is not read (its jobs dropped, nothing recorded).
    expect((await f.call('PUT', f.route('/files/search/settings'), f.maintainer, { contents: 'off' })).status).toBe(200);
    expect((await search('4711')).body.results).toEqual([]);
    expect(Number((await f.store.db.prepare('SELECT COUNT(*) AS n FROM file_texts').get() as any).n)).toBe(0);
    await f.write({ 'site/data/raw/papers/later.pdf': docs.pdf });
    await settle();
    expect(Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derived_files WHERE deriver IN ('text', 'pdf', 'office', 'ocr')").get() as any).n)).toBe(0);
    expect(Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver <> 'media'").get() as any).n)).toBe(0);
    // On again: what the index holds is fed to the extractors (no walk), and found again.
    expect((await f.call('PUT', f.route('/files/search/settings'), f.maintainer, { contents: 'auto' })).status).toBe(200);
    await settle();
    expect((await search('4711')).body.results.map((result: any) => result.path)).toEqual(['site/data/raw/scans/receipt.pdf']);
    expect((await search('revenue')).body.results.map((result: any) => result.path).sort()).toEqual(['site/data/raw/papers/later.pdf', 'site/data/raw/papers/report.pdf']);
  }, 300_000);
});

/**
 * The app updated before the deriver container (review of be45d230): a host
 * that does not know an extractor yet — its tools say nothing of it, or it
 * answers "unknown op" — is outdated, not the file's fault. The jobs wait,
 * nothing counted, the host is asked again later, and they run once it knows.
 */
describe.each(backends)('an outdated deriver ($name)', ({ postgres }) => {
  it('keeps text jobs queued without a try counted while the deriver does not know them, and runs them once it does', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-outdated-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const socket = path.join(dir, 'host.sock');
    // The deriver as C4 built it: thumbnails only. Then one that knows the ops but not yet the tools' flags (nor pages with text), then today's.
    let generation: 'c4' | 'protocol' | 'current' = 'c4';
    const asked: string[] = [];
    const server = net.createServer((connection) => {
      let line = '';
      connection.on('error', () => {});
      connection.on('data', (chunk) => {
        line += chunk.toString();
        if (!line.includes('\n')) return;
        connection.removeAllListeners('data');
        const request = JSON.parse(line.slice(0, line.indexOf('\n')));
        const answer = (header: unknown, body?: Buffer) => { connection.write(`${JSON.stringify(header)}\n`); if (body) connection.write(body); connection.end(); };
        if (request.op === 'ping') {
          answer({ ok: true, meta: { tools: { vips: true, pdf: true, office: true, video: true, ...(generation === 'c4' ? {} : { text: true, ocr: true }), ...(generation === 'current' ? { textPages: true } : {}) } }, outputs: [] });
          return;
        }
        asked.push(request.op);
        if (['image', 'heic', 'pdf', 'office', 'video'].includes(request.op)) { answer({ ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: WEBP.length }] }, WEBP); return; }
        if (generation !== 'current') { answer({ ok: false, error: `unknown op ${request.op}` }); return; }
        const text = Buffer.from(request.op === 'ocr' ? '' : 'Quarterly okapi census');
        answer({ ok: true, meta: { pages: 1, chars: text.length }, outputs: text.length ? [{ variant: 'text', bytes: text.length }] : [] }, text);
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const f = await fixture(postgres, { socket, extract: true });
    await f.write({ 'site/data/raw/papers/census.pdf': Buffer.from('%PDF-1.4 census') });
    const textJobs = async () => (await f.store.db.prepare("SELECT deriver, state, attempts, runAfter FROM derive_jobs WHERE deriver IN ('pdf', 'ocr') ORDER BY deriver").all()) as Array<Record<string, unknown>>;
    await f.drain();
    // C4's deriver: its tools say nothing of text or OCR. Waiting, nothing counted, not asked; the thumbnail is made.
    expect((await textJobs()).map((job) => [job.deriver, job.state, Number(job.attempts)])).toEqual([['ocr', 'queued', 0], ['pdf', 'queued', 0]]);
    expect(asked).toEqual(['pdf']);
    expect(f.derivations.runnable()).not.toContain('pdf');
    // Said once per deriver, not once per file.
    expect(f.logs.filter((line) => /deriver does not know/.test(line)).map((line) => /know (\w+) yet/.exec(line)?.[1]).sort()).toEqual(['ocr', 'pdf']);
    // Updated, but answering an op it does not know (the old protocol): still waiting, nothing counted.
    generation = 'protocol';
    f.advance(6 * 60_000);
    await f.drain();
    expect((await textJobs()).map((job) => [job.deriver, job.state, Number(job.attempts)])).toEqual([['ocr', 'queued', 0], ['pdf', 'queued', 0]]);
    // Today's deriver: they run, the PDF is found by its words.
    generation = 'current';
    f.advance(6 * 60_000);
    await f.drain();
    expect(await textJobs()).toEqual([]);
    expect((await f.store.db.prepare("SELECT extractor, text FROM file_texts WHERE extractor <> 'text'").all())).toEqual([{ extractor: 'pdf', text: 'Quarterly okapi census' }]);
  }, 120_000);
});

/**
 * OCR never holds every slot (review of be45d230: two big scans could hold
 * both for minutes): with 2 slots it takes one, and a photo uploaded behind
 * the scans gets its thumbnail meanwhile.
 */
describe.each(backends)('OCR and the slots ($name)', ({ postgres }) => {
  it('runs one OCR job at a time of two slots: a thumbnail is made while scans are being read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-slots-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const socket = path.join(dir, 'host.sock');
    let reading = 0, mostAtOnce = 0;
    const waiting: Array<() => void> = [];
    const server = net.createServer((connection) => {
      let line = '';
      connection.on('error', () => {});
      connection.on('data', (chunk) => {
        line += chunk.toString();
        if (!line.includes('\n')) return;
        connection.removeAllListeners('data');
        const request = JSON.parse(line.slice(0, line.indexOf('\n')));
        const answer = (header: unknown, body?: Buffer) => { connection.write(`${JSON.stringify(header)}\n`); if (body) connection.write(body); connection.end(); };
        if (request.op === 'ping') { answer({ ok: true, meta: { tools: { vips: true, pdf: true, office: true, video: true, text: true, textPages: true, ocr: true } }, outputs: [] }); return; }
        if (request.op === 'ocr') {
          reading++; mostAtOnce = Math.max(mostAtOnce, reading);
          waiting.push(() => { reading--; answer({ ok: true, meta: { pages: 1, ocrPages: 1 }, outputs: [] }); });
          return;
        }
        if (request.op === 'pdf-text') { answer({ ok: true, meta: { pages: 1, textless: 1 }, outputs: [] }); return; }
        answer({ ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: WEBP.length }] }, WEBP);
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { for (const go of waiting.splice(0)) go(); server.close(() => resolve()); }));
    const f = await fixture(postgres, { socket, extract: true });
    await f.write({ 'site/data/raw/scans/one.pdf': Buffer.from('%PDF-1.4 scan one'), 'site/data/raw/scans/two.pdf': Buffer.from('%PDF-1.4 scan two'),
      'site/data/raw/scans/three.pdf': Buffer.from('%PDF-1.4 scan three') });
    // The scans' thumbnails and text layers first (OCR runs behind them), then OCR takes one slot and hangs there.
    f.derivations.start();
    for (let waited = 0; reading < 1 && waited < 20_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(reading).toBe(1);
    // A photo uploaded now gets the other slot.
    await f.write({ 'site/data/raw/photos/beach.jpg': photo('beach-slots') });
    const thumbnail = async () => (await f.listing('site/data/raw/photos')).body.entries.find((entry: any) => entry.name === 'beach.jpg')?.derived;
    for (let waited = 0; !(await thumbnail())?.thumb && waited < 20_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await thumbnail()).toMatchObject({ thumb: true });
    expect(reading).toBe(1);
    // Each scan read in turn, never two at once.
    for (let waited = 0; waited < 20_000 && Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derived_files WHERE deriver = 'ocr'").get() as any).n) < 3; waited += 50) {
      waiting.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(mostAtOnce).toBe(1);
    await f.derivations.stop();
  }, 120_000);
});

/**
 * OCR skips what a PDF's text layer already holds (ocrmypdf's --skip-text):
 * the PDF extractor counts, per file, the pages without text; a PDF with text
 * on every page is never opened by OCR — its job, queued with the write, waits
 * for that count and is then dropped — while a mixed PDF and a scan are OCR'd
 * (the host OCRs only their pages without text).
 */
describe.each(backends)('OCR after the text layer ($name)', ({ postgres }) => {
  it('drops the OCR job of a PDF with text on every page once its layer is read, waiting for that read, and OCRs the mixed PDF and the scan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-skip-text-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const socket = path.join(dir, 'host.sock');
    // Pages, and pages without text, of each PDF's layer (as pdftotext counts them).
    const layers: Record<string, { pages: number; textless: number }> = { 'typed.pdf': { pages: 2, textless: 0 }, 'mixed.pdf': { pages: 3, textless: 1 }, 'scan.pdf': { pages: 1, textless: 1 } };
    const asked: Array<[string, string]> = [];
    const server = net.createServer((connection) => {
      let line = '';
      connection.on('error', () => {});
      connection.on('data', (chunk) => {
        line += chunk.toString();
        if (!line.includes('\n')) return;
        connection.removeAllListeners('data');
        const request = JSON.parse(line.slice(0, line.indexOf('\n')));
        const answer = (header: unknown, body?: Buffer) => { connection.write(`${JSON.stringify(header)}\n`); if (body) connection.write(body); connection.end(); };
        if (request.op === 'ping') { answer({ ok: true, meta: { tools: { vips: true, pdf: true, office: true, video: true, text: true, textPages: true, ocr: true } }, outputs: [] }); return; }
        asked.push([request.op, String(request.name)]);
        const layer = layers[String(request.name)]!;
        if (request.op === 'pdf-text') {
          const text = Buffer.from(`layer of ${request.name}`);
          answer({ ok: true, meta: { ...layer, chars: text.length }, outputs: [{ variant: 'text', bytes: text.length }] }, text);
          return;
        }
        if (request.op === 'ocr') {
          const text = Buffer.from(`recognized in ${request.name}`);
          answer({ ok: true, meta: { pages: layer.pages, ocrPages: layer.textless }, outputs: [{ variant: 'text', bytes: text.length }] }, text);
          return;
        }
        answer({ ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: WEBP.length }] }, WEBP);
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const f = await fixture(postgres, { socket, extract: true });
    await f.write({ 'site/data/raw/papers/typed.pdf': Buffer.from('%PDF-1.4 typed'), 'site/data/raw/papers/mixed.pdf': Buffer.from('%PDF-1.4 mixed'),
      'site/data/raw/scans/scan.pdf': Buffer.from('%PDF-1.4 scan') });
    const queued = async (deriver: string) => ((await f.store.db.prepare('SELECT name FROM derive_jobs WHERE deriver = ? ORDER BY name').all(deriver)) as Array<{ name: string }>)
      .map((job) => job.name);
    // Queued with the write, each PDF for both: OCR cannot know yet what the layer holds.
    expect(await queued('pdf')).toEqual(['mixed.pdf', 'scan.pdf', 'typed.pdf']);
    expect(await queued('ocr')).toEqual(['mixed.pdf', 'scan.pdf', 'typed.pdf']);
    // OCR comes up before the layers are read (its own slot can): it waits for them, opening nothing, counting nothing.
    const now = Date.now();
    await f.store.db.prepare("UPDATE derive_jobs SET runAfter = ? WHERE deriver = 'pdf'").run(now + 30_000);
    await f.drain();
    expect(asked.filter(([op]) => op === 'ocr' || op === 'pdf-text')).toEqual([]);
    const ocrJobs = (await f.store.db.prepare("SELECT state, attempts, refusals, runAfter FROM derive_jobs WHERE deriver = 'ocr'").all()) as Array<Record<string, unknown>>;
    expect(ocrJobs.map((job) => [job.state, Number(job.attempts), Number(job.refusals)])).toEqual([['queued', 0, 0], ['queued', 0, 0], ['queued', 0, 0]]);
    expect(ocrJobs.every((job) => Number(job.runAfter) >= now + PDF_FIRST_MS)).toBe(true);
    // The layers are read: the typed PDF has text on both pages, so its OCR job goes; the others' stay.
    f.advance(31_000);
    await f.drain();
    expect(asked.filter(([op]) => op === 'pdf-text').map(([, name]) => name).sort()).toEqual(['mixed.pdf', 'scan.pdf', 'typed.pdf']);
    expect(await queued('ocr')).toEqual(['mixed.pdf', 'scan.pdf']);
    // OCR then reads the mixed PDF and the scan, never the typed one.
    f.advance(PDF_FIRST_MS);
    await f.drain();
    expect(asked.filter(([op]) => op === 'ocr').map(([, name]) => name).sort()).toEqual(['mixed.pdf', 'scan.pdf']);
    expect(await queued('ocr')).toEqual([]);
    const records = (await f.store.db.prepare("SELECT deriver, meta FROM derived_files WHERE deriver IN ('pdf', 'ocr')").all()) as Array<{ deriver: string; meta: string }>;
    expect(records.filter((record) => record.deriver === 'ocr').map((record) => JSON.parse(record.meta).ocrPages).sort()).toEqual([1, 1]);
    expect(records.filter((record) => record.deriver === 'pdf').map((record) => JSON.parse(record.meta).textless).sort()).toEqual([0, 1, 1]);
    // Found by its layer's words; the scan by what OCR read.
    expect((await f.store.db.prepare("SELECT extractor FROM file_texts WHERE text LIKE '%typed.pdf'").all()).map((row: any) => row.extractor)).toEqual(['pdf']);
    expect((await f.store.db.prepare("SELECT extractor FROM file_texts WHERE text = 'recognized in scan.pdf'").all()).map((row: any) => row.extractor)).toEqual(['ocr']);
  }, 120_000);
});
