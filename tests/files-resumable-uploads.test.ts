import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import crypto from 'node:crypto';
import http from 'node:http';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { Chunker, MIN_CHUNK } from '../src/world/restic-native/chunker.js';
import { forgetReads } from '../src/world/restic-engine.js';
import { projectActivity } from '../src/store/file-activity.js';
import { RESUMABLE_LIMITS } from '../src/world/resumable-uploads.js';

// Streamed, resumable uploads into project data (wiki planned/files-drive B1b,
// features/project-files § Resumable uploads): tus 1.0 (core, creation,
// termination, expiration) over POST/HEAD/PATCH/DELETE …/files/uploads. Each
// part is cut by restic's chunker as it arrives and stored in the data's own
// repository as blobs, so nothing is staged whole on the host; the database
// keeps which blobs a part made. Real gateway, real repository, real restic.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const metadata = (fields: Record<string, string>) => Object.entries(fields)
  .map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');

async function fixture(options: { store?: string } = {}) {
  const f = await projectFilesFixture(cleanups, options);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const base = `${f.server.url}/api/projects/${f.project.id}/files`;
  const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0' });
  const create = (size: number, fields: Record<string, string>, token = maintainer, query = '') =>
    fetch(`${base}/uploads${query}`, { method: 'POST', headers: { ...auth(token), 'upload-length': String(size), 'upload-metadata': metadata(fields) } });
  const created = async (size: number, fields: Record<string, string>) => {
    const response = await create(size, fields);
    expect(response.status, await response.clone().text()).toBe(201);
    return response.headers.get('location')!;
  };
  const head = (location: string, token = maintainer) => fetch(`${f.server.url}${location}`, { method: 'HEAD', headers: auth(token) });
  const offset = async (location: string) => Number((await head(location)).headers.get('upload-offset'));
  const patch = (location: string, at: number, bytes: Buffer, token = maintainer, type = 'application/offset+octet-stream') =>
    fetch(`${f.server.url}${location}`, { method: 'PATCH', headers: { ...auth(token), 'content-type': type, 'upload-offset': String(at) }, body: bytes });
  const terminate = (location: string, token = maintainer) => fetch(`${f.server.url}${location}`, { method: 'DELETE', headers: auth(token) });
  const change = async (changes: unknown[], token = maintainer) => {
    const response = await fetch(`${base}/changes`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    return { status: response.status, body: await response.json() as any };
  };
  const read = async (file: string) => Buffer.from(await (await f.get(file, maintainer, true)).arrayBuffer());
  const stat = async (file: string) => (await f.get(file, maintainer)).json();
  const idOf = (location: string) => decodeURIComponent(location.split('/').pop()!);
  /** The data's repository files of a kind. */
  const files = async (kind: string) => (await f.store.listRepositoryFiles(`${f.data.id}@default`, kind)).map((file) => file.name).sort();
  return { ...f, maintainer, base, create, created, head, offset, patch, terminate, change, read, stat, idOf, files };
}

/** Send `bytes` as one PATCH at `at`, then cut the connection after `keep` of them reached the socket. */
function patchThenDrop(url: string, token: string, at: number, bytes: Buffer, keep: number): Promise<void> {
  return new Promise((resolve) => {
    const target = new URL(url);
    const request = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream',
        'upload-offset': String(at), 'content-length': String(bytes.length) } });
    request.on('error', () => resolve());
    request.on('response', () => resolve());
    request.write(bytes.subarray(0, keep), () => setTimeout(() => { request.destroy(); resolve(); }, 300));
  });
}

async function eventually(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('restic chunker, resumed at a cut', () => {
  it('cuts the same chunks when a stream is fed in parts, each resumed from the bytes after its last cut', () => {
    const polynomial = '3DA3358B4DC173';
    const data = crypto.randomBytes(9 * 1024 * 1024 + 12_345);
    const whole = new Chunker(polynomial);
    const expected = [...whole.push(data), ...whole.end()].map((chunk) => chunk.toString('hex').slice(0, 16));
    const got: Buffer[] = [];
    let rest: Buffer = Buffer.alloc(0);
    // Parts of odd sizes, some smaller than a chunk can be.
    for (const [from, to] of [[0, 1_300_000], [1_300_000, 1_500_000], [1_500_000, 6_000_000], [6_000_000, data.length]] as const) {
      const chunker = new Chunker(polynomial);
      got.push(...chunker.push(rest), ...chunker.push(data.subarray(from, to)));
      if (to === data.length) got.push(...chunker.end());
      rest = chunker.rest();
      expect(rest.length).toBeLessThan(8 * 1024 * 1024);
    }
    expect(got.map((chunk) => chunk.toString('hex').slice(0, 16))).toEqual(expected);
    expect(Buffer.concat(got).equals(data)).toBe(true);
    expect(expected.length).toBeGreaterThanOrEqual(3);
  });
});

describe('resumable uploads (tus 1.0)', () => {
  it('says what it supports', async () => {
    const f = await fixture();
    const response = await fetch(`${f.base}/uploads`, { method: 'OPTIONS', headers: { authorization: `Bearer ${f.maintainer}` } });
    expect(response.status).toBe(204);
    expect(response.headers.get('tus-resumable')).toBe('1.0.0');
    expect(response.headers.get('tus-version')).toBe('1.0.0');
    expect(response.headers.get('tus-extension')?.split(',')).toEqual(expect.arrayContaining(['creation', 'termination', 'expiration']));
  }, 60_000);

  it('takes a file in parts at offsets, answers how much it has, and writes it into data whole, as one write would', async () => {
    const f = await fixture();
    const file = crypto.randomBytes(6 * 1024 * 1024 + 777);
    const location = await f.created(file.length, { path: 'site/data/raw/video/clip.mp4', filename: 'clip.mp4' });
    expect(location).toMatch(new RegExp(`^/api/projects/${f.project.id}/files/uploads/[A-Za-z0-9_-]{20,}$`));
    const head = await f.head(location);
    expect(head.status).toBe(200);
    expect(head.headers.get('upload-offset')).toBe('0');
    expect(head.headers.get('upload-length')).toBe(String(file.length));
    expect(head.headers.get('cache-control')).toBe('no-store');
    expect(Date.parse(head.headers.get('upload-expires')!)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    // Nothing of it is a host file: each part becomes blobs of the data's repository as it arrives.
    const packsBefore = (await f.files('data')).length;
    let at = 0;
    for (const end of [1_300_000, 1_500_000, 4_000_000]) {
      const response = await f.patch(location, at, file.subarray(at, end));
      expect(response.status).toBe(204);
      expect(response.headers.get('upload-offset')).toBe(String(end));
      at = end;
      expect(await f.offset(location)).toBe(end);
    }
    expect((await f.files('data')).length).toBeGreaterThan(packsBefore);
    // An offset that is not the server's is refused, saying where it is.
    const wrong = await f.patch(location, 10, file.subarray(10, 20));
    expect(wrong.status).toBe(409);
    expect(wrong.headers.get('upload-offset')).toBe(String(at));
    expect((await f.patch(location, at, Buffer.from('x'), f.maintainer, 'application/octet-stream')).status).toBe(415);
    // More than it declared is refused, and nothing of it is kept.
    expect((await f.patch(location, at, Buffer.alloc(file.length - at + 1))).status).toBe(413);
    expect(await f.offset(location)).toBe(at);
    // Not complete: it can't be written yet.
    const early = await f.change([{ op: 'write', path: 'site/data/raw/video/clip.mp4', upload: f.idOf(location) }]);
    expect(early).toMatchObject({ status: 409, body: { error: expect.stringContaining('4,000,000 of') } });
    expect((await f.patch(location, at, file.subarray(at))).status).toBe(204);
    expect(await f.offset(location)).toBe(file.length);
    // Complete: one change writes it, as any upload; the version and its log rows come together.
    const result = await f.change([{ op: 'write', path: 'site/data/raw/video/clip.mp4', upload: f.idOf(location) }]);
    expect(result).toMatchObject({ status: 200, body: { data: [{ name: 'raw_data' }] } });
    expect((await f.read('site/data/raw/video/clip.mp4')).equals(file)).toBe(true);
    const rows = (await projectActivity(f.store.db, f.project.id, { place: f.data.id, limit: 10 })).rows;
    const current = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId;
    expect(rows.find((row) => row.path === 'video/clip.mp4')).toMatchObject({ op: 'add', version: current, size: file.length, actor: 'user:alice' });
    // The upload is used up.
    expect((await f.head(location)).status).toBe(404);
    // The same bytes in one request become the same blobs: restic's cuts, whatever the parts were (so they deduplicate).
    const staged = (await (await fetch(`${f.base}/uploads`, { method: 'POST', headers: { authorization: `Bearer ${f.maintainer}`,
      'content-type': 'application/octet-stream' }, body: file })).json() as any).upload;
    const before = (await f.files('data')).length;
    expect((await f.change([{ op: 'write', path: 'site/data/raw/video/again.mp4', upload: staged }])).status).toBe(200);
    expect((await f.stat('site/data/raw/video/again.mp4')).version).toBe((await f.stat('site/data/raw/video/clip.mp4')).version);
    // Only trees were new: one pack of them.
    expect((await f.files('data')).length - before).toBeLessThanOrEqual(1);
  }, 120_000);

  it('keeps what arrived when the connection drops, and resumes from there, also after the server lost its memory', async () => {
    const f = await fixture();
    const file = crypto.randomBytes(5 * 1024 * 1024 + 99);
    const location = await f.created(file.length, { path: 'site/data/raw/big.iso' });
    await patchThenDrop(`${f.server.url}${location}`, f.maintainer, 0, file, 3 * 1024 * 1024);
    // What reached the server is kept (the bytes after the last cut too), once it noticed.
    let kept = 0;
    await eventually(async () => (kept = await f.offset(location)) > 0 && (await f.patch(location, kept, Buffer.alloc(0))).status === 204);
    expect(kept).toBeGreaterThan(1024 * 1024);
    expect(kept).toBeLessThanOrEqual(3 * 1024 * 1024);
    // A restart: nothing of the upload lives in this process.
    (f.gateway as any).resumable = undefined;
    forgetReads();
    expect(await f.offset(location)).toBe(kept);
    expect((await f.patch(location, kept, file.subarray(kept))).status).toBe(204);
    expect((await f.change([{ op: 'write', path: 'site/data/raw/big.iso', upload: f.idOf(location) }])).status).toBe(200);
    expect((await f.read('site/data/raw/big.iso')).equals(file)).toBe(true);
    expect(await f.store.listRepositoryFiles(`${f.data.id}@default`, 'locks')).toEqual([]);
  }, 120_000);

  it('takes one part at a time', async () => {
    const f = await fixture();
    const file = crypto.randomBytes(4 * 1024 * 1024);
    const location = await f.created(file.length, { path: 'site/data/raw/one.bin' });
    const [a, b] = await Promise.all([f.patch(location, 0, file.subarray(0, 2 * 1024 * 1024)), f.patch(location, 0, file.subarray(0, 2 * 1024 * 1024))]);
    expect([a.status, b.status].filter((status) => status === 204)).toHaveLength(1);
    expect([a.status, b.status].find((status) => status !== 204)).toSatisfy((status: number) => status === 409 || status === 423);
    expect(await f.offset(location)).toBe(2 * 1024 * 1024);
  }, 120_000);

  it('is its uploader’s alone; refuses who may not change data, and Git, saying large files belong in data', async () => {
    const f = await fixture();
    const location = await f.created(100, { path: 'site/data/raw/mine.bin' });
    const other = (await f.tokens.mintPrincipal('user:bob', capsOf('maintainer') as string[], f.project.id)).token;
    expect((await f.head(location, other)).status).toBe(404);
    expect((await f.patch(location, 0, Buffer.alloc(100), other)).status).toBe(404);
    expect((await f.terminate(location, other)).status).toBe(204);
    expect((await f.head(location)).status).toBe(200);
    // A viewer can't change data.
    expect((await f.create(100, { path: 'site/data/raw/x.bin' }, f.viewer)).status).toBe(403);
    // A repository keeps its one-request limit: large files belong in data.
    const git = await f.create(100, { path: 'site/src/huge.bin' });
    expect(git.status).toBe(403);
    expect((await git.json() as any).error).toMatch(/data/);
    expect((await f.create(100, {})).status).toBe(400);
    expect((await fetch(`${f.base}/uploads`, { method: 'POST', headers: { authorization: `Bearer ${f.maintainer}`, 'tus-resumable': '1.0.0',
      'upload-metadata': metadata({ path: 'site/data/raw/x' }) } })).status).toBe(400);
    // Its uploader lists their open uploads (a reload resumes from them).
    const listed = await (await fetch(`${f.base}/uploads`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any;
    expect(listed.uploads).toEqual([expect.objectContaining({ upload: f.idOf(location), path: 'site/data/raw/mine.bin', size: 100, offset: 0 })]);
    expect((await (await fetch(`${f.base}/uploads`, { headers: { authorization: `Bearer ${other}` } })).json() as any).uploads).toEqual([]);
    // Written elsewhere than the data it was made for: refused.
    expect((await f.patch(location, 0, Buffer.alloc(100, 1))).status).toBe(204);
    expect((await f.change([{ op: 'write', path: 'site/src/mine.bin', upload: f.idOf(location) }])).status).toBe(403);
  }, 120_000);

  it('makes the new data a large file in a repository is kept as, and removes it if the upload is cancelled', async () => {
    const f = await fixture();
    const file = crypto.randomBytes(MIN_CHUNK * 3);
    const location = await f.created(file.length, { path: 'site/models/weights.bin', keep: 'data' });
    const made = (await f.store.listResourceAttachments(f.project.id, true)).find((resource) => resource.target.kind === 'path' && resource.target.path === 'models/weights.bin');
    expect(made).toMatchObject({ source: expect.objectContaining({ shape: 'file' }) });
    expect((await f.patch(location, 0, file)).status).toBe(204);
    expect((await f.change([{ op: 'write', path: 'site/models/weights.bin', upload: f.idOf(location), keep: 'data' }])).status).toBe(200);
    expect((await f.read('site/models/weights.bin')).equals(file)).toBe(true);
    // Cancelled before it was written: the data it made goes with it (it never held a version).
    const second = await f.created(10, { path: 'site/models/other.bin', keep: 'data' });
    const other = (await f.store.listResourceAttachments(f.project.id, true)).find((resource) => resource.target.kind === 'path' && resource.target.path === 'models/other.bin')!;
    expect((await f.patch(second, 0, Buffer.alloc(5))).status).toBe(204);
    expect((await f.terminate(second)).status).toBe(204);
    expect(await f.store.getResourceAttachment(other.id)).toBeUndefined();
    expect(await f.store.getResourceAttachment(made!.id)).toBeDefined();
  }, 120_000);

  it('checks the storage quota when it is made (its declared size, beside other uploads in flight) and when it is written', async () => {
    const f = await fixture();
    const usage = { retainedBytes: 1000, quotaBytes: 20_000 };
    vi.spyOn(f.store, 'storageLocationUsageForQuota').mockImplementation(async (_location, over) => {
      const value = { locationId: 'loc', ...usage, availableBytes: Math.max(0, usage.quotaBytes - usage.retainedBytes) };
      over(value);
      return value;
    });
    await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
      name: 'located', driver: 'volume@1', target: { kind: 'path', path: 'located' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review', storageLocationId: 'loc' });
    const tooBig = await f.create(19_001, { path: 'site/located/a.bin' });
    expect(tooBig.status).toBe(507);
    expect((await tooBig.json() as any).error).toMatch(/storage/i);
    const first = await f.created(12_000, { path: 'site/located/a.bin' });
    // 12,000 not yet sent are spoken for.
    expect((await f.create(8_000, { path: 'site/located/b.bin' })).status).toBe(507);
    expect((await f.patch(first, 0, crypto.randomBytes(12_000))).status).toBe(204);
    usage.retainedBytes = 21_000;
    expect(await f.change([{ op: 'write', path: 'site/located/a.bin', upload: f.idOf(first) }]))
      .toMatchObject({ status: 507, body: { error: 'Not enough storage: the organization’s storage quota is used up.' } });
    // Still there to write once there is room.
    expect((await f.head(first)).status).toBe(200);
  }, 120_000);

  it('ends when the data it goes into is removed', async () => {
    const f = await fixture();
    const location = await f.created(100, { path: 'site/data/raw/gone.bin' });
    await f.resources.deleteAttachment(f.data.id);
    expect((await f.patch(location, 0, Buffer.alloc(100))).status).toBe(410);
    // Upkeep removes it once it expires, with nothing left to reclaim.
    await f.store.db.prepare('UPDATE resumable_uploads SET expiresAt = ? WHERE id = ?').run(Date.now() - 1, f.idOf(location));
    expect(await f.resources.expireUploads()).toBe(1);
    expect((await f.head(location)).status).toBe(404);
  }, 60_000);

  it('limits how many uploads one person has open', async () => {
    const f = await fixture();
    const limit = RESUMABLE_LIMITS.open;
    RESUMABLE_LIMITS.open = 2;
    cleanups.push(() => { RESUMABLE_LIMITS.open = limit; });
    await f.created(10, { path: 'site/data/raw/1' });
    await f.created(10, { path: 'site/data/raw/2' });
    expect((await f.create(10, { path: 'site/data/raw/3' })).status).toBe(429);
  }, 60_000);

  it('anchors its parts: a prune between parts keeps them (restic check passes); given up or expired, its bytes are reclaimed', async () => {
    const f = await fixture();
    const before = await f.files('data');
    const repository = f.resources.restic.repository((await f.store.getResourceAttachment(f.data.id))!, undefined);
    const check = async () => ((await (f.resources.restic as any).onHost(repository, 'admin', false, ['check', '--read-data'], { key: 'host' })) as { code: number; stderr: string });
    const anchorOf = async (location: string) => (await f.store.db.prepare('SELECT anchor FROM resumable_uploads WHERE id = ?').get(f.idOf(location)) as any)?.anchor as string;
    const file = crypto.randomBytes(6 * 1024 * 1024 + 5);
    const kept = await f.created(file.length, { path: 'site/data/raw/kept.bin' });
    expect((await f.patch(kept, 0, file.subarray(0, 3 * 1024 * 1024))).status).toBe(204);
    const first = await anchorOf(kept);
    expect((await f.files('snapshots'))).toContain(first);
    expect((await f.patch(kept, 3 * 1024 * 1024, file.subarray(3 * 1024 * 1024, 4_500_000))).status).toBe(204);
    const second = await anchorOf(kept);
    expect(second).not.toBe(first);
    // Upkeep forgets the anchor the second part replaced, never the current one, and a prune runs at once: no waiting for uploads.
    expect(await f.resources.restic.forget(repository, [second])).toBe(0);
    await f.resources.maintainRepositories();
    // A replaced anchor counts as no garbage (the new one holds its blobs); a prune asked for now runs.
    expect(await f.store.repositoryPruneStates([repository.name])).toEqual([]);
    await f.store.markRepositoryGarbage(repository.name, { unestimated: 1 });
    expect(await f.resources.pruneResources([f.data.id])).toBe(1);
    const snapshots = await f.files('snapshots');
    expect(snapshots).not.toContain(first);
    expect(snapshots).toContain(second);
    // restic itself finds the repository whole, with the anchor in it.
    const checked = await check();
    expect(checked.code, checked.stderr).toBe(0);
    // The upload goes on from where it was, and lands byte for byte.
    expect(await f.offset(kept)).toBe(4_500_000);
    expect((await f.patch(kept, 4_500_000, file.subarray(4_500_000))).status).toBe(204);
    expect((await f.change([{ op: 'write', path: 'site/data/raw/kept.bin', upload: f.idOf(kept) }])).status).toBe(200);
    expect((await f.read('site/data/raw/kept.bin')).equals(file)).toBe(true);
    // Written, its anchor goes at the next upkeep (the version names the blobs now).
    await f.resources.maintainRepositories();
    expect(await f.files('snapshots')).not.toContain(second);
    expect((await f.read('site/data/raw/kept.bin')).equals(file)).toBe(true);
    // Given up on: its anchor is forgotten and its bytes go at the next upkeep.
    const dropped = await f.created(4 * 1024 * 1024, { path: 'site/data/raw/dropped.bin' });
    expect((await f.patch(dropped, 0, crypto.randomBytes(3 * 1024 * 1024))).status).toBe(204);
    const withDropped = await f.files('data');
    expect((await f.terminate(dropped)).status).toBe(204);
    expect((await f.head(dropped)).status).toBe(404);
    // Counted as the bytes it received: too little to prune today, so the week's bound reclaims it.
    expect((await f.store.repositoryPruneStates([repository.name]))[0]!.estimateBytes).toBe(3 * 1024 * 1024);
    expect((await f.resources.maintainRepositories()).pruned).toBe(0);
    expect(await f.resources.pruneRepositories({ now: Date.now() + 8 * 86_400_000 })).toBe(1);
    expect((await f.files('data')).length).toBeLessThan(withDropped.length);
    // Left alone past its expiry: upkeep reclaims it the same way.
    const left = await f.created(4 * 1024 * 1024, { path: 'site/data/raw/left.bin' });
    expect((await f.patch(left, 0, crypto.randomBytes(3 * 1024 * 1024))).status).toBe(204);
    const withLeft = await f.files('data');
    await f.store.db.prepare('UPDATE resumable_uploads SET expiresAt = ? WHERE id = ?').run(Date.now() - 1, f.idOf(left));
    expect((await f.patch(left, 3 * 1024 * 1024, Buffer.alloc(10))).status).toBe(410);
    await f.resources.maintainRepositories();
    expect((await f.head(left)).status).toBe(404);
    expect(await f.resources.pruneRepositories({ now: Date.now() + 8 * 86_400_000 })).toBe(1);
    expect((await f.files('data')).length).toBeLessThan(withLeft.length);
    expect((await f.files('data')).length).toBeGreaterThanOrEqual(before.length);
    expect(await f.read('site/data/raw/kept.bin')).toEqual(file);
    expect((await check()).code).toBe(0);
  }, 240_000);

  it('refuses the parts of someone who may no longer change the data, as it refuses a stranger', async () => {
    const f = await fixture();
    const location = await f.created(100, { path: 'site/data/raw/mine.bin' });
    expect((await f.patch(location, 0, Buffer.alloc(40))).status).toBe(204);
    // The same person, now without project settings access (removed from the project, say).
    const demoted = await f.tokenFor(capsOf('viewer') as string[]);
    expect((await f.patch(location, 40, Buffer.alloc(60), demoted)).status).toBe(404);
    expect(await f.offset(location)).toBe(40);
  }, 60_000);

  it('takes a part sent as POST with X-HTTP-Method-Override: PATCH (tus 1.0 core), for HTTP stacks that cannot send PATCH', async () => {
    // The phone apps' camera backup engine runs on HttpURLConnection, which refuses PATCH on the JVM.
    const f = await fixture();
    const file = crypto.randomBytes(3_000);
    const location = await f.created(file.length, { path: 'site/data/raw/override.bin' });
    const post = (at: number, bytes: Buffer, override = 'PATCH') => fetch(`${f.server.url}${location}`, { method: 'POST',
      headers: { authorization: `Bearer ${f.maintainer}`, 'tus-resumable': '1.0.0', 'x-http-method-override': override,
        'content-type': 'application/offset+octet-stream', 'upload-offset': String(at) }, body: bytes });
    const first = await post(0, file.subarray(0, 1_000));
    expect(first.status).toBe(204);
    expect(first.headers.get('upload-offset')).toBe('1000');
    // A stale offset is answered as PATCH's is, with the server's.
    const stale = await post(0, file.subarray(0, 10));
    expect(stale.status).toBe(409);
    expect(stale.headers.get('upload-offset')).toBe('1000');
    // Only PATCH may be overridden: a POST naming anything else is not a tus request.
    expect((await post(1_000, file.subarray(1_000), 'DELETE')).status).toBe(405);
    expect(await f.offset(location)).toBe(1_000);
    expect((await post(1_000, file.subarray(1_000))).status).toBe(204);
    expect(await f.change([{ op: 'write', path: 'site/data/raw/override.bin', upload: f.idOf(location) }])).toMatchObject({ status: 200 });
    expect(await f.read('site/data/raw/override.bin')).toEqual(file);
  }, 60_000);
});

// The upload tables' SQL (the lease, the parts, expiry, the quota's
// reservation) on PostgreSQL 16, as on tavya.io.
const postgres = process.env.KARMAX_TEST_POSTGRES_URL;
(postgres ? describe : describe.skip)('on PostgreSQL', () => {
  it('uploads in parts, resumes after a drop, writes, and expires', async () => {
    const admin = new Pool({ connectionString: postgres });
    try { await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); } finally { await admin.end(); }
    const f = await fixture({ store: postgres! });
    const file = crypto.randomBytes(5 * 1024 * 1024 + 3);
    const location = await f.created(file.length, { path: 'site/data/raw/pg.bin' });
    expect((await f.patch(location, 0, file.subarray(0, 1_000_000))).status).toBe(204);
    // A real prune between parts: the anchor keeps what the first part stored.
    await f.store.markRepositoryGarbage(`${f.data.id}@default`, { unestimated: 1 });
    expect(await f.resources.pruneResources([f.data.id])).toBe(1);
    await patchThenDrop(`${f.server.url}${location}`, f.maintainer, 1_000_000, file.subarray(1_000_000), 2 * 1024 * 1024);
    let kept = 0;
    await eventually(async () => (kept = await f.offset(location)) > 1_000_000 && (await f.patch(location, kept, Buffer.alloc(0))).status === 204);
    const [a, b] = await Promise.all([f.patch(location, kept, file.subarray(kept)), f.patch(location, kept, file.subarray(kept))]);
    expect([a.status, b.status].filter((status) => status === 204)).toHaveLength(1);
    expect((await f.change([{ op: 'write', path: 'site/data/raw/pg.bin', upload: f.idOf(location) }])).status).toBe(200);
    expect((await f.read('site/data/raw/pg.bin')).equals(file)).toBe(true);
    const left = await f.created(100, { path: 'site/data/raw/left.bin' });
    expect((await (await fetch(`${f.base}/uploads`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any).uploads).toHaveLength(1);
    await f.store.db.prepare('UPDATE resumable_uploads SET expiresAt = ? WHERE id = ?').run(Date.now() - 1, f.idOf(left));
    await f.resources.maintainRepositories();
    expect((await f.head(left)).status).toBe(404);
  }, 180_000);
});
