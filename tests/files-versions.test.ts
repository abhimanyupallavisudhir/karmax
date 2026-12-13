import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { insertFileActivity } from '../src/store/file-activity.js';

/**
 * Versions and Trash through the API (wiki planned/files-drive D3, D4;
 * features/project-files § Versions and Trash): real bare "GitHub" remotes,
 * real restic data, a real gateway. PostgreSQL too when
 * KARMAX_TEST_POSTGRES_URL is set (the SQL they add sits on Files' paths).
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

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
    const holders = JSON.parse(Buffer.from(oldest.id, 'base64url').toString()).r as string[];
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
  }, 180_000);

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
    expect((await f.call('POST', '/files/trash/restore', f.viewer, { ids: [pages.id] })).body.failed[0].error).toMatch(/project:settings:write/);

    // Restore the folder: back where it was, whole, in one new version; out of Trash.
    const restored = await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [pages.id] });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toEqual({ restored: [{ id: pages.id, path: 'site/data/raw/pages' }], failed: [] });
    expect(await f.text('site/data/raw/pages/a.txt')).toBe('alpha\n');
    expect(await f.text('site/data/raw/pages/b.csv')).toBe('x,y\n1,2\n');
    expect((await f.trash(f.maintainer)).body.items.map((item: any) => item.name)).toEqual(['big.bin']);
    // Restoring it again: it is not in Trash any more.
    expect((await f.call('POST', '/files/trash/restore', f.maintainer, { ids: [pages.id] })).body.failed).toEqual([{ id: pages.id, error: 'Not in Trash.' }]);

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

    // A folder deleted in Files: one Trash item, restored from the commit before, every file with it.
    expect((await f.change(f.developer, [{ op: 'delete', path: 'site/src' }])).status).toBe(200);
    const items = (await f.trash(f.developer)).body.items;
    expect(items.map((item: any) => [item.name, item.kind, item.git ?? false, item.mayChange])).toEqual([['src', 'folder', true, true]]);
    const back = await f.call('POST', '/files/trash/restore', f.developer, { ids: [items[0].id] });
    expect(back.body, JSON.stringify(back.body)).toEqual({ restored: [{ id: items[0].id, path: 'site/src' }], failed: [] });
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
