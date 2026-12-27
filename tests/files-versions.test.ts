import { afterEach, describe, expect, it, vi } from 'vitest';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { insertFileActivity } from '../src/store/file-activity.js';
import { RepositoryQuotaExceeded } from '../src/world/restic-native/index.js';
import { FILE_ACTIVITY_ROWS_MAX } from '../src/domain/file-activity.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Versions and Trash through the API (wiki planned/files-drive D3, D4;
 * features/project-files § Versions and Trash): real bare "GitHub" remotes,
 * real restic data, a real gateway. PostgreSQL too when
 * KARMAX_TEST_POSTGRES_URL is set (the SQL they add sits on Files' paths).
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const sizes = (versions: any[]) => versions.map((version: any) => [version.size, version.current ?? false]);

const databases = [{ name: 'SQLite', url: undefined as string | undefined },
  ...(process.env.KARMAX_TEST_POSTGRES_URL ? [{ name: 'PostgreSQL', url: process.env.KARMAX_TEST_POSTGRES_URL }] : [])];

async function fixture(database?: string) {
  const f = await projectFilesFixture(cleanups, database ? { store: await freshSchema(database) } : {});
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const bare = `${f.remotes}/${f.owner}/site.git`;
  const call = async (method: string, route: string, token: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json, headers: response.headers };
  };
  const change = (token: string, changes: unknown[]) => call('POST', '/files/changes', token, { changes });
  const write = async (token: string, path: string, text: string) => {
    const answer = await change(token, [{ op: 'write', path, text }]);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer;
  };
  const versions = (token: string, path: string, query = '') => call('GET', `/files/versions?path=${encodeURIComponent(path)}${query}`, token);
  const raw = (token: string, path: string, id: string, headers: Record<string, string> = {}) =>
    call('GET', `/files/versions/raw?path=${encodeURIComponent(path)}&id=${encodeURIComponent(id)}`, token, undefined, headers);
  const text = async (path: string, token = maintainer) => { const got = await f.get(path, token, true); return got.status === 200 ? got.text() : `#${got.status}`; };
  const trash = (token: string, query = '') => call('GET', `/files/trash?${query}`, token);
  return { ...f, developer, maintainer, bare, call, change, write, versions, raw, text, trash };
}

/** A PostgreSQL URL with a schema of its own (as tests/helpers/store-backends does). */
async function freshSchema(url: string): Promise<string> {
  const { default: pg } = await import('pg');
  const crypto = await import('node:crypto');
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}

describe.each(databases)('Versions and Trash through Files ($name)', ({ url }) => {
  it('lists a data file\'s versions newest first, reads one by range, restores it as a new version, follows a rename, and drops what expired', async () => {
    const f = await fixture(url);
    const file = 'site/data/raw/pages/v.txt';
    await f.write(f.maintainer, file, 'one\n');
    await f.write(f.maintainer, file, 'two two\n');
    await f.write(f.maintainer, file, 'three three three\n');
    const listed = await f.versions(f.maintainer, file);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.versions.map((version: any) => [version.size, version.current ?? false, version.mine ?? false, version.via, version.path]))
      .toEqual([[18, true, true, 'files', file], [8, false, true, 'files', file], [4, false, true, 'files', file]]);
    expect(listed.body.next).toBeUndefined();
    const [, second, first] = listed.body.versions;
    // Its bytes, whole and by range, from the version that keeps them.
    const whole = await f.raw(f.maintainer, file, first.id);
    expect([whole.status, whole.body]).toEqual([200, 'one\n']);
    const part = await f.raw(f.maintainer, file, second.id, { range: 'bytes=4-6' });
    expect([part.status, part.body, part.headers.get('content-range')]).toEqual([206, 'two', 'bytes 4-6/8']);

    // Restore: written back as the newest version, logged as a change made in Files.
    const restored = await f.call('POST', '/files/versions/restore', f.maintainer, { path: file, id: first.id });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.path).toBe(file);
    expect(await f.text(file)).toBe('one\n');
    const after = (await f.versions(f.maintainer, file)).body.versions;
    expect(after.map((version: any) => [version.size, version.current ?? false])).toEqual([[4, true], [18, false], [8, false], [4, false]]);
    expect(after[0].version).toBe(restored.body.version);
    expect((await f.store.getResourceAttachment(f.data.id))!.currentRevisionId).toBe(restored.body.version);

    // Renamed: its versions follow it (older ones under the old name).
    expect((await f.change(f.maintainer, [{ op: 'move', from: file, to: 'site/data/raw/renamed.txt' }])).status).toBe(200);
    const renamed = (await f.versions(f.maintainer, 'site/data/raw/renamed.txt')).body.versions;
    expect(renamed.map((version: any) => [version.size, version.current ?? false, version.path])).toEqual([
      [4, true, 'site/data/raw/renamed.txt'], [18, false, file], [8, false, file], [4, false, file]]);
    expect((await f.raw(f.maintainer, 'site/data/raw/renamed.txt', renamed[2].id)).body).toBe('two two\n');
    // Paged: the cursor goes on where the page ended.
    const page = await f.versions(f.maintainer, 'site/data/raw/renamed.txt', '&limit=2');
    expect(page.body.versions.length).toBe(2);
    const rest = await f.versions(f.maintainer, 'site/data/raw/renamed.txt', `&limit=10&cursor=${page.body.next}`);
    expect(rest.body.versions.map((version: any) => version.size)).toEqual([8, 4]);

    // Versions tavya no longer keeps (retention deleted them) are not listed, and can't be read or restored.
    const oldest = renamed[3];
    const kept = (await f.store.listResourceRevisions(f.data.id)).map((revision) => revision.id);
    const holders = JSON.parse(Buffer.from(oldest.id.split('.')[0], 'base64url').toString()).r as string[];
    for (const id of holders) await f.store.db.prepare('DELETE FROM resource_revisions WHERE id = ?').run(id);
    expect(kept.length).toBeGreaterThan(holders.length);
    const pruned = (await f.versions(f.maintainer, 'site/data/raw/renamed.txt')).body.versions;
    expect(pruned.map((version: any) => version.size)).toEqual([4, 18, 8]);
    expect((await f.raw(f.maintainer, 'site/data/raw/renamed.txt', oldest.id)).status).toBe(404);

    // Who may: reading needs the data's read right (else: nothing there); restoring needs the right to change it.
    const repositoryOnly = await f.tokenFor(['repository:read']);
    expect((await f.versions(repositoryOnly, 'site/data/raw/renamed.txt')).status).toBe(404);
    expect((await f.raw(repositoryOnly, 'site/data/raw/renamed.txt', renamed[1].id)).status).toBe(404);
    expect((await f.versions(f.viewer, 'site/data/raw/renamed.txt')).status).toBe(200);
    expect((await f.call('POST', '/files/versions/restore', f.viewer, { path: 'site/data/raw/renamed.txt', id: renamed[1].id })).status).toBe(403);
    // A version id of another file's place, or made up: as if never kept.
    expect((await f.raw(f.maintainer, 'site/README.md', renamed[1].id)).status).toBe(404);
    expect((await f.raw(f.maintainer, 'site/data/raw/renamed.txt', 'bm90IGEgdG9rZW4')).status).toBe(404);
    // Ids are signed: one edited to name another path of the place, or one listed for another file of it, is refused (404), read or restore.
    const [body, mac] = renamed[1].id.split('.');
    const token = JSON.parse(Buffer.from(body, 'base64url').toString());
    const edited = `${Buffer.from(JSON.stringify({ ...token, p: 'pages/b.csv' })).toString('base64url')}.${mac}`;
    expect((await f.raw(f.maintainer, 'site/data/raw/renamed.txt', edited)).status).toBe(404);
    expect((await f.call('POST', '/files/versions/restore', f.maintainer, { path: 'site/data/raw/renamed.txt', id: edited })).status).toBe(404);
    await f.write(f.maintainer, 'site/data/raw/pages/b.csv', 'b,c\n');
    const other = (await f.versions(f.maintainer, 'site/data/raw/pages/b.csv')).body.versions[0];
    expect((await f.raw(f.maintainer, 'site/data/raw/pages/b.csv', other.id)).body).toBe('b,c\n');
    expect((await f.raw(f.maintainer, 'site/data/raw/renamed.txt', other.id)).status).toBe(404);
    expect((await f.call('POST', '/files/versions/restore', f.maintainer, { path: 'site/data/raw/renamed.txt', id: other.id })).status).toBe(404);
    // The organization's storage full (the writer refuses with RepositoryQuotaExceeded): 507, as every refusal for room; Trash's too.
    const full = vi.spyOn(f.resources, 'restoreFiles').mockImplementation(async (_id, items) => items.map(() => ({ ok: false as const, error: new RepositoryQuotaExceeded(1000, 1000) })));
    const refused = await f.call('POST', '/files/versions/restore', f.maintainer, { path: 'site/data/raw/renamed.txt', id: renamed[1].id });
    expect([refused.status, refused.body.error]).toEqual([507, 'Not enough storage: the organization’s storage quota is used up.']);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages/b.csv' }])).status).toBe(200);
    const [deletedNow] = (await f.trash(f.maintainer)).body.items;
    const trashFull = await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [deletedNow.id] });
    expect([trashFull.status, trashFull.body.failed[0].storageFull]).toEqual([507, true]);
    full.mockRestore();
    // Restoring a version is audited.
    expect((await f.store.auditRecentByActionPrefix('files.versions.restore')).map((entry: any) => entry.detail?.path ?? JSON.parse(entry.detail ?? '{}').path))
      .toContain(file);
  }, 180_000);

  it('(a) lists the original of a file older than the log: listed, read and restored byte for byte after an edit in Files', async () => {
    const f = await fixture(url);
    // The fixture's corpus was imported with no log rows: a file never changed since lists what it holds now.
    const b = 'site/data/raw/pages/b.csv';
    const untouched = (await f.versions(f.maintainer, b)).body.versions;
    expect(sizes(untouched)).toEqual([[8, true]]);
    expect((await f.raw(f.maintainer, b, untouched[0].id)).body).toBe('x,y\n1,2\n');

    // (a) Older than the log, then edited in Files: its oldest row is a change, and what it replaced is listed, read and restored byte for byte.
    const a = 'site/data/raw/pages/a.txt';
    await f.write(f.maintainer, a, 'edited\n');
    const listed = (await f.versions(f.maintainer, a)).body.versions;
    expect(sizes(listed)).toEqual([[7, true], [6, false]]);
    expect(listed[1].path).toBe(a);
    expect((await f.raw(f.maintainer, a, listed[1].id)).body).toBe('alpha\n');
    // Paged: the original comes last, on the page the log ends on.
    const page = await f.versions(f.maintainer, a, '&limit=1');
    expect(sizes(page.body.versions)).toEqual([[7, true]]);
    const rest = await f.versions(f.maintainer, a, `&limit=1&cursor=${page.body.next}`);
    expect(sizes(rest.body.versions)).toEqual([[6, false]]);
    expect(rest.body.next).toBeUndefined();
    const restored = await f.call('POST', '/files/versions/restore', f.maintainer, { path: a, id: listed[1].id });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(await f.text(a)).toBe('alpha\n');
    expect(sizes((await f.versions(f.maintainer, a)).body.versions)).toEqual([[6, true], [7, false], [6, false]]);

  }, 180_000);

  it('follows only a cursor it gave: one edited to name another file\'s version is refused (400) and lists nothing of it', async () => {
    const f = await fixture(url);
    const a = 'site/data/raw/pages/a.txt', b = 'site/data/raw/pages/b.csv';
    await f.write(f.maintainer, a, 'edited\n');
    const listed = (await f.versions(f.maintainer, a)).body.versions;
    expect(sizes(listed)).toEqual([[7, true], [6, false]]);
    // The version a.txt's edit replaced, taken from its version id (whose body is plain JSON).
    const replaced = JSON.parse(Buffer.from(listed[1].id.split('.')[0], 'base64url').toString()).r[0] as string;
    // A cursor for b.csv's Versions, made by the caller: "go on at pages/a.txt, in that version, whose row replaced content".
    const forged = Buffer.from(JSON.stringify({ p: 'pages/a.txt', b: 0, h: replaced, o: 1 })).toString('base64url');
    const answer = await f.versions(f.maintainer, b, `&cursor=${forged}`);
    expect(answer.status, JSON.stringify(answer.body)).toBe(400);
    expect(JSON.stringify(answer.body)).not.toContain('a.txt');
    // A cursor it gave still pages.
    const page = await f.versions(f.maintainer, a, '&limit=1');
    expect(page.body.next).toBeTruthy();
    expect(sizes((await f.versions(f.maintainer, a, `&limit=1&cursor=${encodeURIComponent(page.body.next)}`)).body.versions)).toEqual([[6, false]]);
    // One given for another file is refused too.
    expect((await f.versions(f.maintainer, b, `&limit=1&cursor=${encodeURIComponent(page.body.next)}`)).status).toBe(400);
  }, 180_000);

  it('(c) lists nothing before a file\'s first row when it is an add', async () => {
    const f = await fixture(url);
    const added = 'site/data/raw/new.txt';
    await f.write(f.maintainer, added, 'one\n');
    await f.write(f.maintainer, added, 'two two\n');
    expect(sizes((await f.versions(f.maintainer, added)).body.versions)).toEqual([[8, true], [4, false]]);

  }, 180_000);

  it('(b) lists the original of a file saved in a publication of more than 20,000 changes (logged folded into its folder), after an edit in Files', async () => {
    const f = await fixture(url);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'karmax-folded-'));
    cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true }));
    await fs.promises.mkdir(path.join(dir, 'bulk'));
    for (let n = 0; n <= FILE_ACTIVITY_ROWS_MAX; n++) await fs.promises.writeFile(path.join(dir, 'bulk', `f${String(n).padStart(5, '0')}.txt`), `file ${n}\n`);
    await f.resources.importDirectory(f.data.id, dir, { actor: 'user:alice', via: 'import' });
    const logged = await f.store.db.prepare('SELECT path, kind, op FROM file_activity WHERE projectId = ? AND place = ? AND path LIKE ?').all(f.project.id, f.data.id, 'bulk%') as any[];
    expect(logged.map((row) => [row.path, row.kind, row.op])).toEqual([['bulk', 'folder', 'add']]);
    const folded = 'site/data/raw/bulk/f00007.txt';
    expect(sizes((await f.versions(f.maintainer, folded)).body.versions)).toEqual([[7, true]]);
    await f.write(f.maintainer, folded, 'changed\n');
    const foldedVersions = (await f.versions(f.maintainer, folded)).body.versions;
    expect(sizes(foldedVersions)).toEqual([[8, true], [7, false]]);
    expect((await f.raw(f.maintainer, folded, foldedVersions[1].id)).body).toBe('file 7\n');
    expect((await f.call('POST', '/files/versions/restore', f.maintainer, { path: folded, id: foldedVersions[1].id })).status).toBe(200);
    expect(await f.text(folded)).toBe('file 7\n');
  }, 300_000);

  it('keeps a deleted folder as one Trash item and restores it whole; a taken name gets "(restored)"; Delete forever and Empty are undone by their records', async () => {
    const f = await fixture(url);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/big.bin' }])).status).toBe(200);
    const listed = await f.trash(f.maintainer);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.items.map((item: any) => [item.name, item.path, item.folder, item.kind, item.size, item.mine ?? false, item.mayChange, item.git ?? false]))
      .toEqual([['big.bin', 'site/data/raw/big.bin', 'site/data/raw', 'file', 300_000, true, true, false],
        ['pages', 'site/data/raw/pages', 'site/data/raw', 'folder', 14, true, true, false]]);
    const [big, pages] = listed.body.items;
    expect(pages.by).toBe('user:alice');
    // By place, as a Files path.
    expect((await f.trash(f.maintainer, 'place=site/data/raw')).body.items.length).toBe(2);
    expect((await f.trash(f.maintainer, 'place=site')).body.items.length).toBe(0);
    // Who may: data needs its read right to be seen; a reader who may not change it can't restore it.
    const repositoryOnly = await f.tokenFor(['repository:read']);
    expect((await f.trash(repositoryOnly)).body.items).toEqual([]);
    expect((await f.call('POST', '/files/trash/restore', repositoryOnly, { ids: [pages.id] })).body.failed).toEqual([{ id: pages.id, error: 'Not in Trash.' }]);
    const viewer = await f.trash(f.viewer);
    expect(viewer.body.items.map((item: any) => item.mayChange)).toEqual([false, false]);
    expect((await f.call('POST', '/files/trash/restore', f.viewer, { ids: [pages.id] })).body.failed[0].error).toMatch(/needs permission to change the project’s data/);

    // Restore the folder: back where it was, whole, in one new version; out of Trash.
    const restored = await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [pages.id] });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toEqual({ restored: [{ id: pages.id, path: 'site/data/raw/pages' }], failed: [] });
    expect(await f.text('site/data/raw/pages/a.txt')).toBe('alpha\n');
    expect(await f.text('site/data/raw/pages/b.csv')).toBe('x,y\n1,2\n');
    expect((await f.trash(f.maintainer)).body.items.map((item: any) => item.name)).toEqual(['big.bin']);
    // Restoring it again (a retry): answered where it landed, nothing written again.
    const versionNow = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId;
    expect((await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [pages.id] })).body).toEqual({ restored: [{ id: pages.id, path: 'site/data/raw/pages' }], failed: [] });
    expect((await f.store.getResourceAttachment(f.data.id))!.currentRevisionId).toBe(versionNow);

    // Asked twice at once (a double-click, two tabs): one item comes back; both answers say where.
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages/b.csv' }])).status).toBe(200);
    const [twice] = (await f.trash(f.maintainer)).body.items.filter((item: any) => item.name === 'b.csv');
    const both = await Promise.all([1, 2].map(() => f.call('POST', '/files/trash/restore', f.maintainer, { ids: [twice.id] })));
    expect(both.map((answer) => answer.body)).toEqual([1, 2].map(() => ({ restored: [{ id: twice.id, path: 'site/data/raw/pages/b.csv' }], failed: [] })));
    expect((await (await f.get('site/data/raw/pages', f.maintainer)).json()).entries.map((entry: any) => entry.name).sort()).toEqual(['a.txt', 'b.csv']);

    // Its name taken meanwhile: put beside it, "(restored)".
    await f.write(f.maintainer, 'site/data/raw/big.bin', 'a new file\n');
    const beside = await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [big.id] });
    expect(beside.body.restored).toEqual([{ id: big.id, path: 'site/data/raw/big (restored).bin' }]);
    expect((await f.get('site/data/raw/big (restored).bin', f.maintainer)).status).toBe(200);
    expect(await f.text('site/data/raw/big.bin')).toBe('a new file\n');

    // Delete forever: gone from Trash now, back with the undo (the bytes never went: the version keeps them).
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages/a.txt' }])).status).toBe(200);
    const [a] = (await f.trash(f.maintainer)).body.items;
    expect(a.name).toBe('a.txt');
    const forever = await f.call('POST', '/files/trash/delete', f.viewer, { ids: [a.id] });
    expect(forever.body.deleted).toEqual([]);
    expect((await f.call('POST', '/files/trash/delete', f.maintainer, { ids: [a.id] })).body).toEqual({ deleted: [a.id], failed: [] });
    expect((await f.trash(f.maintainer)).body.items).toEqual([]);
    expect((await f.call('POST', '/files/trash/undelete', f.maintainer, { ids: [a.id] })).body).toEqual({ returned: 1 });
    expect((await f.trash(f.maintainer)).body.items.map((item: any) => item.name)).toEqual(['a.txt']);

    // Empty trash: everything out, with an undo.
    const emptied = await f.call('POST', '/files/trash/empty', f.maintainer, {});
    expect(emptied.body.emptied).toBeGreaterThan(0);
    expect((await f.trash(f.maintainer)).body.items).toEqual([]);
    expect((await f.call('POST', '/files/trash/empty/undo', f.maintainer, { undo: emptied.body.undo })).body.undone).toBeGreaterThan(0);
    expect((await f.trash(f.maintainer)).body.items.map((item: any) => item.name)).toEqual(['a.txt']);
    // A viewer's Empty empties nothing.
    expect((await f.call('POST', '/files/trash/empty', f.viewer, {})).body).toEqual({ emptied: 0 });

    // The version before the delete expires: no longer in Trash, and can't be restored.
    await f.store.db.prepare('DELETE FROM resource_revisions WHERE id = ?').run((await f.store.getResourceRevision(
      (await f.store.db.prepare('SELECT previousVersion FROM file_activity WHERE id = ?').get(a.id) as any).previousVersion))!.id);
    expect((await f.trash(f.maintainer)).body.items).toEqual([]);
    expect((await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [a.id] })).body.failed[0].error).toMatch(/no longer kept|Not in Trash/);
  }, 180_000);

  it('restores versions and Trash items of a resource kept in parts (deep inside a part, a whole part); restic checks it and reads are byte for byte', async () => {
    const f = await fixture(url);
    await f.store.updateResourceAttachment(f.data.id, { onDemand: true });
    const deep = 'site/data/raw/photos/2026/trip/a.txt';
    await f.write(f.maintainer, deep, 'first\n');
    await f.write(f.maintainer, deep, 'second, longer\n');
    await f.write(f.maintainer, 'site/data/raw/photos/2026/trip/b.txt', 'bee\n');
    const parts = () => f.store.getResourceAttachment(f.data.id).then(async (attachment) => Object.keys(JSON.parse((await f.store.getResourceRevision(attachment!.currentRevisionId!))!.sealedRef).parts ?? {}).sort());
    expect(await parts()).toEqual(['.', 'pages', 'photos']);
    // A version deep inside a part.
    const listed = (await f.versions(f.maintainer, deep)).body.versions;
    expect(listed.map((version: any) => version.size)).toEqual([15, 6]);
    expect((await f.call('POST', '/files/versions/restore', f.maintainer, { path: deep, id: listed[1].id })).status).toBe(200);
    expect(await f.text(deep)).toBe('first\n');
    // Trash: a file deep inside a part, a whole part (top-level folder), and a file of the root part (random bytes).
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/photos/2026/trip/b.txt' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/big.bin' }])).status).toBe(200);
    // big.bin was the root part's one file: that part went with it.
    expect(await parts()).toEqual(['photos']);
    const items = (await f.trash(f.maintainer)).body.items;
    expect(items.map((item: any) => item.name).sort()).toEqual(['b.txt', 'big.bin', 'pages']);
    const back = await f.call('POST', '/files/trash/restore', f.maintainer, { ids: items.map((item: any) => item.id) });
    expect(back.body.failed, JSON.stringify(back.body)).toEqual([]);
    expect(await parts()).toEqual(['.', 'pages', 'photos']);
    expect(await f.text('site/data/raw/photos/2026/trip/b.txt')).toBe('bee\n');
    expect(await f.text('site/data/raw/pages/a.txt')).toBe('alpha\n');
    expect(await f.text('site/data/raw/pages/b.csv')).toBe('x,y\n1,2\n');
    const big = Buffer.from(await (await f.get('site/data/raw/big.bin', f.maintainer, true)).arrayBuffer());
    expect(big.equals(f.corpus.find((entry) => entry.path === 'big.bin')!.data as Buffer)).toBe(true);
    // One Trash item asked twice in one round of the write queue: grafted once, both asks answered with its landing.
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages/a.txt' }])).status).toBe(200);
    const [a] = (await f.trash(f.maintainer)).body.items;
    const row = await f.store.db.prepare('SELECT previousVersion FROM file_activity WHERE id = ?').get(a.id) as { previousVersion: string };
    const item = { revisionId: row.previousVersion, path: 'pages/a.txt', to: 'pages/a.txt', free: true, restores: a.id };
    const twice = await f.resources.restoreFiles(f.data.id, [item, item], { actor: 'user:alice', via: 'files' });
    expect(twice.map((result) => result.ok && result.path)).toEqual(['pages/a.txt', 'pages/a.txt']);
    expect((await (await f.get('site/data/raw/pages', f.maintainer)).json()).entries.map((entry: any) => entry.name).sort()).toEqual(['a.txt', 'b.csv']);
    // restic itself: every pack read and verified.
    const repository = await f.resources.restic.current((await f.store.getResourceAttachment(f.data.id))!);
    const check = await (f.resources.restic as any).onHost(repository, 'read', false, ['check', '--read-data', '--no-lock'], { key: 'host' });
    expect(check.code, `${check.stdout}\n${check.stderr}`).toBe(0);
    expect(check.stdout).toMatch(/no errors were found/);
  }, 180_000);

  it('lists a Git file\'s commits, reads and restores one, and restores a deleted Git folder from the commit before', async () => {
    const f = await fixture(url);
    await f.write(f.developer, 'site/docs/guide.md', '## Guide\n\nMore.\n');
    const listed = await f.versions(f.developer, 'site/docs/guide.md');
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.versions.map((version: any) => [version.size, version.current ?? false, version.path])).toEqual([
      [16, true, 'site/docs/guide.md'], [9, false, 'site/docs/guide.md']]);
    expect(listed.body.versions[1].note).toBeTruthy();
    expect(listed.body.versions[0].version).toBe(sh(f.bare, 'rev-parse', 'main').trim());
    const old = listed.body.versions[1];
    expect((await f.raw(f.developer, 'site/docs/guide.md', old.id)).body).toBe('## Guide\n');
    const restored = await f.call('POST', '/files/versions/restore', f.developer, { path: 'site/docs/guide.md', id: old.id });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(sh(f.bare, 'show', 'main:docs/guide.md')).toBe('## Guide\n');
    expect(sh(f.bare, 'log', '-1', '--format=%s', 'main').trim()).toBe('Restore guide.md');
    expect((await f.call('POST', '/files/versions/restore', f.viewer, { path: 'site/docs/guide.md', id: old.id })).status).toBe(403);
    // Signed: another file's path, or an edited path, is refused.
    expect((await f.raw(f.developer, 'site/README.md', old.id)).status).toBe(404);
    const [gitBody, gitMac] = old.id.split('.');
    const gitEdited = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(gitBody, 'base64url').toString()), p: 'README.md' })).toString('base64url')}.${gitMac}`;
    expect((await f.raw(f.developer, 'site/docs/guide.md', gitEdited)).status).toBe(404);
    expect((await f.store.auditRecentByActionPrefix('files.versions.restore')).length).toBe(1);

    // A folder deleted in Files: one Trash item, restored from the commit before, every file with it.
    expect((await f.change(f.developer, [{ op: 'delete', path: 'site/src' }])).status).toBe(200);
    const items = (await f.trash(f.developer)).body.items;
    expect(items.map((item: any) => [item.name, item.kind, item.git ?? false, item.mayChange])).toEqual([['src', 'folder', true, true]]);
    // Asked twice at once: one commit brings it back; both answers say where.
    const tip = sh(f.bare, 'rev-parse', 'main').trim();
    const answers = await Promise.all([1, 2].map(() => f.call('POST', '/files/trash/restore', f.developer, { ids: [items[0].id] })));
    for (const back of answers) expect(back.body, JSON.stringify(back.body)).toEqual({ restored: [{ id: items[0].id, path: 'site/src' }], failed: [] });
    expect(sh(f.bare, 'rev-list', '--count', `${tip}..main`).trim()).toBe('1');
    expect(sh(f.bare, 'ls-tree', '--name-only', 'main').split('\n')).not.toContain('src (restored)');
    expect(sh(f.bare, 'show', 'main:src/weird name #1.txt')).toBe('spaces and a hash\n');
    expect(sh(f.bare, 'show', 'main:src/app.ts')).toBe('export const answer = 42;\n');
    expect((await f.trash(f.developer)).body.items).toEqual([]);
    // Recorded in the log as Files' own commits are.
    const activity = (await f.call('GET', '/files/activity?path=site/src', f.developer)).body.activity;
    expect(activity.find((row: any) => row.filesPath === 'site/src')).toEqual(expect.objectContaining({ op: 'add', kind: 'folder', via: 'files' }));

    // A Git deletion older than 30 days is not in Trash.
    await insertFileActivity(f.store.db, { projectId: f.project.id, place: 'site', version: 'c'.repeat(40), previousVersion: 'd'.repeat(40),
      at: Date.now() - 31 * 24 * 60 * 60 * 1000, actor: 'user:alice', via: 'files', changes: [{ path: 'ancient.md', op: 'delete' }] });
    expect((await f.trash(f.developer)).body.items).toEqual([]);
  }, 180_000);
});
