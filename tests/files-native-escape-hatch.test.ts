import { afterEach, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { davClient } from './helpers/dav-client.js';
import { projectFolder } from '../src/domain/dav.js';
import { forgetReads } from '../src/world/restic-engine.js';
import { RepositoryWriter } from '../src/world/restic-native/index.js';

// The escape hatch (KARMAX_RESTIC_NATIVE=0; the CEO's review of PR 1368, item
// 8; wiki planned/files-drive § The escape hatch): with it, no write of Files
// goes through tavya's restic writer — not /files/changes, WebDAV, upload
// links, camera backup's tus parts, a resumable upload begun before it was
// set, grafts (Versions, Trash) or imports (tests/helpers/files-imports-suite.ts).
// Each either goes through the restic binary (a whole restore, changed, saved)
// or is refused, saying so; nothing is half written. Real gateway, real data.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

function escapeHatch(value: '0' | '1') {
  const previous = process.env.KARMAX_RESTIC_NATIVE;
  process.env.KARMAX_RESTIC_NATIVE = value;
  forgetReads();
  cleanups.push(() => { if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE; else process.env.KARMAX_RESTIC_NATIVE = previous; forgetReads(); });
}

/** Every call into the native writer from now on (any pack, tree, index or snapshot it would store goes through one of these). */
function nativeWrites(): () => string[] {
  const calls: string[] = [];
  for (const method of ['saveFile', 'saveBlob', 'saveUnpacked', 'flush'] as const) {
    const original = RepositoryWriter.prototype[method] as (...args: unknown[]) => unknown;
    vi.spyOn(RepositoryWriter.prototype, method).mockImplementation(function (this: RepositoryWriter, ...args: unknown[]) {
      calls.push(method);
      return original.apply(this, args) as never;
    } as never);
  }
  return () => [...calls];
}

const metadata = (fields: Record<string, string>) => Object.entries(fields).map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');

it('writes nothing natively with KARMAX_RESTIC_NATIVE=0, through any of Files’ ways in; each works through restic or says it is off', async () => {
  const f = await projectFilesFixture(cleanups);
  const organizationId = f.project.organizationId!;
  await f.store.setOrganizationMembership(organizationId, 'alice', 'owner');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const admin = (await f.tokens.mintPrincipal('user:alice', capsOf('administrator') as string[], undefined, undefined, organizationId)).token;
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}, token: string | undefined = maintainer) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body: typeof body === 'string' || Buffer.isBuffer(body) ? body as string : JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json, headers: response.headers };
  };
  const files = (rest: string) => `/api/projects/${f.project.id}/files${rest}`;
  const change = (changes: unknown[]) => call('POST', files('/changes'), { changes });
  const upload = async (bytes: Buffer | string) => (await call('POST', files('/uploads'), bytes, { 'content-type': 'application/octet-stream' })).body.upload as string;
  const text = async (where: string) => { const got = await f.get(where, maintainer, true); return got.status === 200 ? got.text() : `#${got.status}`; };
  const tus = { 'tus-resumable': '1.0.0' };
  const tusCreate = (route: string, size: number, fields: Record<string, string>, token: string | undefined = maintainer) =>
    call('POST', route, undefined, { ...tus, 'upload-length': String(size), 'upload-metadata': metadata(fields) }, token);
  const tusPatch = (location: string, at: number, bytes: Buffer, headers: Record<string, string> = {}, token: string | undefined = maintainer) =>
    call(headers['x-http-method-override'] ? 'POST' : 'PATCH', location, bytes, { ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(at), ...headers }, token);

  // Made while native writes are on: a file with two versions, a Trash item, an upload link, and a resumable upload with its first part.
  escapeHatch('1');
  expect((await change([{ op: 'write', path: 'site/data/raw/versioned.txt', text: 'first\n' }])).status).toBe(200);
  expect((await change([{ op: 'write', path: 'site/data/raw/versioned.txt', text: 'second\n' }])).status).toBe(200);
  expect((await change([{ op: 'write', path: 'site/data/raw/binned.txt', text: 'binned\n' }])).status).toBe(200);
  expect((await change([{ op: 'delete', path: 'site/data/raw/binned.txt' }])).status).toBe(200);
  await call('PUT', `/api/organizations/${organizationId}/conversation-sharing`, { enabled: true }, {}, admin);
  const made = await call('POST', `/api/projects/${f.project.id}/file-shares?path=${encodeURIComponent('site/data/raw')}`, { kind: 'upload' });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const link = made.body.links.find((entry: any) => entry.kind === 'upload').url.split('/').pop() as string;
  const big = crypto.randomBytes(6 * 1024 * 1024);
  const begun = await tusCreate(files('/uploads'), big.length, { path: 'site/data/raw/begun.iso' });
  expect(begun.status).toBe(201);
  const location = begun.headers.get('location')!;
  expect((await tusPatch(location, 0, big.subarray(0, 3 * 1024 * 1024))).status).toBe(204);
  const before = (await call('HEAD', location, undefined, tus)).headers.get('upload-offset');
  // And one whose every byte arrived, not yet written into Files.
  const whole = crypto.randomBytes(2 * 1024 * 1024);
  const complete = (await tusCreate(files('/uploads'), whole.length, { path: 'site/data/raw/whole.iso' })).headers.get('location')!;
  expect((await tusPatch(complete, 0, whole)).status).toBe(204);
  const completeId = decodeURIComponent(complete.split('/').pop()!);

  escapeHatch('0');
  const writes = nativeWrites();

  // /files/changes: through restic (restored, changed, saved), every kind of change.
  const staged = await upload('staged upload\n');
  expect((await change([{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'changed\n' }, { op: 'write', path: 'site/data/raw/up.txt', upload: staged },
    { op: 'mkdir', path: 'site/data/raw/made' }, { op: 'move', from: 'site/data/raw/pages/b.csv', to: 'site/data/raw/made/b.csv' },
    { op: 'copy', from: 'site/data/raw/made', to: 'site/data/raw/made copy' }, { op: 'delete', path: 'site/data/raw/big.bin' }])).status).toBe(200);
  expect([await text('site/data/raw/pages/a.txt'), await text('site/data/raw/up.txt'), await text('site/data/raw/made copy/b.csv')])
    .toEqual(['changed\n', 'staged upload\n', 'x,y\n1,2\n']);

  // WebDAV: a small file, a large one (its resumable upload is off: it goes in one request), a move and a delete.
  const dav = davClient(f.server.url);
  const organization = (await call('GET', '/api/organizations')).body[0];
  const root = `/dav/${organization.slug}/${projectFolder((await call('GET', '/api/projects')).body[0].name)}`;
  expect((await dav.request(maintainer, 'PUT', `${root}/site/data/raw/dav.txt`, { body: 'over webdav\n' })).status).toBe(201);
  const large = crypto.randomBytes(17 * 1024 * 1024);
  expect((await dav.request(maintainer, 'PUT', `${root}/site/data/raw/dav-large.bin`, { body: large })).status).toBe(201);
  expect((await dav.request(maintainer, 'MOVE', `${root}/site/data/raw/dav.txt`, { headers: { destination: `${f.server.url}${root}/site/data/raw/moved.txt` } })).status).toBe(201);
  expect((await dav.request(maintainer, 'DELETE', `${root}/site/data/raw/moved.txt`)).status).toBe(204);
  expect(Buffer.from(await (await f.get('site/data/raw/dav-large.bin', maintainer, true)).arrayBuffer()).equals(large)).toBe(true);

  // Resumable uploads (tus) are off for now: a new one, camera backup's (a part as POST with X-HTTP-Method-Override),
  // and the next part of one begun before answer 503 (wait, and try again: never "no permission"); what it had stays.
  // An upload link's drop page is told 501 and sends the file in one request, which goes through restic.
  const off = /Resumable uploads are off on this server for now/;
  const fresh = await tusCreate(files('/uploads'), 1000, { path: 'site/data/raw/new.iso' });
  expect([fresh.status, off.test(fresh.body.error)], JSON.stringify(fresh.body)).toEqual([503, true]);
  const guest = await tusCreate(`/api/shared-files/${link}/uploads`, 1000, { filename: 'guest.bin' }, undefined);
  expect(guest.status, JSON.stringify(guest.body)).toBe(501);
  const dropped = await call('POST', `/api/shared-files/${link}/uploads?name=guest.txt`, 'from a guest\n', { 'content-type': 'application/octet-stream' }, undefined);
  expect(dropped.status, JSON.stringify(dropped.body)).toBeLessThan(300);
  expect(await text('site/data/raw/guest.txt')).toBe('from a guest\n');
  const next = await tusPatch(location, Number(before), big.subarray(Number(before)));
  expect([next.status, off.test(next.body.error)], JSON.stringify(next.body)).toEqual([503, true]);
  const camera = await tusPatch(location, Number(before), big.subarray(Number(before)), { 'x-http-method-override': 'PATCH' });
  expect([camera.status, off.test(camera.body.error)]).toEqual([503, true]);
  expect((await call('HEAD', location, undefined, tus)).headers.get('upload-offset')).toBe(before);
  const finish = await change([{ op: 'write', path: 'site/data/raw/whole.iso', upload: completeId }]);
  expect([finish.status, off.test(finish.body.error)], JSON.stringify(finish.body)).toEqual([503, true]);

  // Grafts need the native writer: Versions and Trash say to restore the whole version in Settings.
  const versions = (await call('GET', files(`/versions?path=${encodeURIComponent('site/data/raw/versioned.txt')}`))).body.versions;
  const restored = await call('POST', files('/versions/restore'), { path: 'site/data/raw/versioned.txt', id: versions.at(-1).id });
  expect([restored.status, restored.body.error]).toEqual([403, 'This data can’t be restored here: restore its whole version in Settings.']);
  const binned = (await call('GET', files('/trash'))).body.items.find((item: any) => item.path.endsWith('binned.txt'));
  const back = await call('POST', files('/trash/restore'), { ids: [binned.id] });
  expect(back.body.restored ?? []).toEqual([]);
  expect(JSON.stringify(back.body.failed)).toContain('restore its whole version in Settings');
  expect(await text('site/data/raw/versioned.txt')).toBe('second\n');

  expect(writes()).toEqual([]);

  // Back on: the upload goes on from where it was, and is written.
  escapeHatch('1');
  expect((await tusPatch(location, Number(before), big.subarray(Number(before)))).status).toBe(204);
  expect((await change([{ op: 'write', path: 'site/data/raw/begun.iso', upload: decodeURIComponent(location.split('/').pop()!) }])).status).toBe(200);
  expect(Buffer.from(await (await f.get('site/data/raw/begun.iso', maintainer, true)).arrayBuffer()).equals(big)).toBe(true);
  expect((await change([{ op: 'write', path: 'site/data/raw/whole.iso', upload: completeId }])).status).toBe(200);
  expect(Buffer.from(await (await f.get('site/data/raw/whole.iso', maintainer, true)).arrayBuffer()).equals(whole)).toBe(true);
}, 240_000);
