import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { projectActivity } from '../src/store/file-activity.js';
import { codePointOrder, pageListing, treePage, type FileNode } from '../src/world/project-files.js';

// What a sync client (the desktop apps' sync engine, wiki planned/files-drive
// § Phase 4 design, P4-2; WebDAV, P4-1) reads and writes through Files' own
// routes: paged listings that name each file's version, writes logged
// `via: sync` that answer with the versions they wrote, and the activity log
// read forward from a cursor. Real gateway, real Git remotes, real restic data
// (tests/helpers/project-files-fixture.ts: data mounted at site/data/raw), on
// SQLite and, when KARMAX_TEST_POSTGRES_URL names one, PostgreSQL.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const backends = [{ name: 'SQLite', store: undefined as string | undefined },
  ...(process.env.KARMAX_TEST_POSTGRES_URL ? [{ name: 'PostgreSQL', store: process.env.KARMAX_TEST_POSTGRES_URL }] : [])];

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

async function fixture(store: string | undefined) {
  const f = await projectFilesFixture(cleanups, { store: store && await freshSchema(store) });
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const api = (route: string, init: RequestInit = {}) => fetch(`${f.server.url}/api/projects/${f.project.id}/files${route}`,
    { ...init, headers: { authorization: `Bearer ${maintainer}`, 'content-type': 'application/json', ...init.headers as Record<string, string> } });
  const list = async (folder: string, query = '') => {
    const response = await api(`?path=${encodeURIComponent(folder)}${query}`);
    return { status: response.status, body: await response.json() as any };
  };
  const change = async (body: unknown) => {
    const response = await api('/changes', { method: 'POST', body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const version = async (file: string) => (await list(file)).body.version as string;
  const rows = async () => (await projectActivity(f.store.db, f.project.id, { place: f.data.id, limit: 500 })).rows;
  return { ...f, maintainer, api, list, change, version, rows };
}

describe('a page of a big folder', () => {
  const names = ['b', 'a', 'C', 'é', '\uFF21', '\u{1F600}', 'a.txt', 'a b', 'z', 'Z0'];
  it('orders names by code point (as Rust, Swift and restic do), not by UTF-16 unit', () => {
    // U+FF21 < U+1F600 by code point; in UTF-16 the emoji's lead surrogate (D83D) sorts first.
    expect(['\u{1F600}', '\uFF21'].sort(codePointOrder)).toEqual(['\uFF21', '\u{1F600}']);
    expect(['b', 'a', 'C', 'é'].sort(codePointOrder)).toEqual(['C', 'a', 'b', 'é']);
  });

  it('reads only the page it gives, and gives what paging the whole folder gives', () => {
    const sorted = [...names].sort(codePointOrder).map((name) => ({ name, kind: 'file' as const }));
    for (const limit of [1, 2, 3, 9, 10, 50]) {
      for (const after of [undefined, ...names, '', 'a0', '\uFFFF']) {
        const window = treePage(sorted, { limit, after });
        // At most one more than the page (so the caller knows more remain): never the folder.
        expect(window.length).toBeLessThanOrEqual(limit + 1);
        const folder = (entries: typeof sorted): FileNode => ({ path: 'x', kind: 'directory', source: { kind: 'project' }, entries });
        const fromWindow = pageListing(folder(window), { limit, after });
        const fromWhole = pageListing(folder(sorted), { limit, after });
        expect(fromWindow.entries).toEqual(fromWhole.entries);
        expect(fromWindow.next).toEqual(fromWhole.next);
      }
    }
    expect(treePage(sorted, { after: 'Z0' }).map((entry) => entry.name)).toEqual(sorted.slice(sorted.findIndex((e) => e.name === 'Z0') + 1).map((e) => e.name));
  });
});

describe.each(backends)('Files for sync clients ($name)', ({ store }) => {
  it('lists a folder in pages by name, each file with its version, only when asked', async () => {
    const f = await fixture(store);
    const names = ['b.txt', 'a.txt', 'C.txt', 'é.txt', '\u{1F600}.txt', '\uFF21.txt', 'd'];
    expect((await f.change({ changes: [...names.filter((name) => name.endsWith('.txt')).map((name) => ({ op: 'write', path: `site/data/raw/many/${name}`, text: name })),
      { op: 'mkdir', path: 'site/data/raw/many/d' }] })).status).toBe(200);
    // Unchanged without the new parameters: every entry, folders first, no versions, no cursor.
    const whole = (await f.list('site/data/raw/many')).body;
    expect(whole.entries[0].name).toBe('d');
    expect(whole.entries.map((entry: any) => entry.name).sort()).toEqual([...names].sort());
    expect(whole.entries.some((entry: any) => 'version' in entry)).toBe(false);
    expect(whole.next).toBeUndefined();
    // Pages: names in code-point order (stable whatever the locale), `next` = the last name while more remain.
    const first = (await f.list('site/data/raw/many', '&limit=2&versions=1')).body;
    expect(first.entries.map((entry: any) => entry.name)).toEqual(['C.txt', 'a.txt']);
    expect(first.next).toBe('a.txt');
    const second = (await f.list('site/data/raw/many', `&limit=2&versions=1&after=${encodeURIComponent(first.next)}`)).body;
    expect(second.entries.map((entry: any) => entry.name)).toEqual(['b.txt', 'd']);
    const third = (await f.list('site/data/raw/many', `&limit=2&versions=1&after=${encodeURIComponent(second.next)}`)).body;
    expect(third.entries.map((entry: any) => entry.name)).toEqual(['é.txt', '\uFF21.txt']);
    const last = (await f.list('site/data/raw/many', `&limit=2&versions=1&after=${encodeURIComponent(third.next)}`)).body;
    expect(last.entries.map((entry: any) => entry.name)).toEqual(['\u{1F600}.txt']);
    expect(last.next).toBeUndefined();
    // Each file's version is the one Files gives that file (its content identity); folders have none.
    for (const entry of [...first.entries, ...second.entries, ...third.entries, ...last.entries]) {
      if (entry.kind === 'directory') expect(entry.version).toBeUndefined();
      else expect(entry.version).toBe(await f.version(`site/data/raw/many/${entry.name}`));
    }
    // Git files: their blob id, as Files gives it.
    const src = (await f.list('site/src', '&versions=1')).body;
    const app = src.entries.find((entry: any) => entry.name === 'app.ts');
    expect(app.version).toMatch(/^[0-9a-f]{40}$/);
    expect(app.version).toBe(await f.version('site/src/app.ts'));
    // Nonsense paging is refused, not guessed.
    expect((await f.list('site/data/raw/many', '&limit=0')).status).toBe(400);
    expect((await f.list('site/data/raw/many', '&limit=abc')).status).toBe(400);
  });

  it('logs writes made `via: sync` as such and answers with the versions written', async () => {
    const f = await fixture(store);
    const before = await f.version('site/data/raw/pages/a.txt');
    const synced = await f.change({ via: 'sync', changes: [
      { op: 'write', path: 'site/data/raw/pages/a.txt', text: 'alpha, from a Mac\n', expect: before },
      { op: 'write', path: 'site/data/raw/new/n.txt', text: 'new\n', expect: null },
      { op: 'delete', path: 'site/data/raw/big.bin' }] });
    expect(synced.status).toBe(200);
    expect(synced.body.versions).toEqual({
      'site/data/raw/pages/a.txt': await f.version('site/data/raw/pages/a.txt'),
      'site/data/raw/new/n.txt': await f.version('site/data/raw/new/n.txt'),
    });
    expect(synced.body.versions['site/data/raw/pages/a.txt']).not.toBe(before);
    expect(new Set((await f.rows()).map((row) => row.via))).toEqual(new Set(['sync']));
    // And the data version it made, by place: the version its log rows carry, so a sync client knows them for its own.
    const made = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId;
    expect(synced.body.revisions).toEqual({ [f.data.id]: made });
    expect(new Set((await f.rows()).map((row) => row.version))).toEqual(new Set([made]));
    // Only `sync` is taken; anything else is Files' own.
    expect((await f.change({ via: 'offline', changes: [{ op: 'write', path: 'site/data/raw/pages/b.csv', text: 'z\n' }] })).status).toBe(200);
    expect((await f.rows()).find((row) => row.path === 'pages/b.csv')?.via).toBe('files');
    // A conflict still answers 409, and writes nothing.
    const stale = await f.change({ via: 'sync', changes: [{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'late\n', expect: before }] });
    expect(stale.status).toBe(409);
  });

  it('deletes a file only as the version a sync client saw (`expect`), into Trash', async () => {
    const f = await fixture(store);
    const seen = await f.version('site/data/raw/pages/a.txt');
    expect((await f.change({ changes: [{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'changed elsewhere\n', expect: seen }] })).status).toBe(200);
    // What the client saw is no longer the file: refused, nothing deleted.
    const stale = await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/pages/a.txt', expect: seen }] });
    expect(stale.status).toBe(409);
    expect((await f.list('site/data/raw/pages/a.txt')).status).toBe(200);
    // The version it has now: deleted.
    const now = await f.version('site/data/raw/pages/a.txt');
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/pages/a.txt', expect: now }] })).status).toBe(200);
    expect((await f.list('site/data/raw/pages/a.txt')).status).toBe(404);
    // A folder has no version to name; a version that isn't a string is refused, not ignored.
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/pages', expect: 'x' }] })).status).toBe(409);
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/pages', expect: 42 }] })).status).toBe(400);
    expect((await f.list('site/data/raw/pages')).status).toBe(200);
  });

  it('deletes a folder only as a sync client saw it (`seen`: nothing logged inside since the cursor it read to)', async () => {
    const f = await fixture(store);
    const cursor = async () => (await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/sync`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any).cursor as string;
    expect((await f.change({ changes: [{ op: 'write', path: 'site/data/raw/keep/a.txt', text: 'a\n' }, { op: 'write', path: 'site/data/raw/gone/b.txt', text: 'b\n' },
      { op: 'write', path: 'site/data/raw/deep/x/y.txt', text: 'y\n' }] })).status).toBe(200);
    const seen = await cursor();
    // Someone adds a file inside after the client read the log: refused, nothing deleted.
    expect((await f.change({ changes: [{ op: 'write', path: 'site/data/raw/keep/new.txt', text: 'new\n' }] })).status).toBe(200);
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/keep', seen }] })).status).toBe(409);
    expect((await f.list('site/data/raw/keep/new.txt')).status).toBe(200);
    // Deeper down, or moved in, counts too; a move out does not (nothing the folder holds is lost).
    expect((await f.change({ changes: [{ op: 'move', from: 'site/data/raw/keep/new.txt', to: 'site/data/raw/deep/x/new.txt' }] })).status).toBe(200);
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/deep', seen }] })).status).toBe(409);
    // Nothing logged inside since: deleted, into Trash, even though other folders changed.
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/gone', seen }] })).status).toBe(200);
    expect((await f.list('site/data/raw/gone')).status).toBe(404);
    expect((await f.rows()).find((row) => row.path === 'gone' && row.op === 'delete')).toBeTruthy();
    // From the cursor after the changes: deleted.
    const later = await cursor();
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/keep', seen: later }] })).status).toBe(200);
    // A cursor it never gave is refused, not ignored; `seen` is only for data.
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/data/raw/deep', seen: 'nonsense' }] })).status).toBe(400);
    expect((await f.change({ via: 'sync', changes: [{ op: 'delete', path: 'site/docs', seen: later }] })).status).toBe(403);
    expect((await f.list('site/data/raw/deep')).status).toBe(200);
  });

  it('says where its change sits in the log (`seqs`), as each row read forward does (`seq`)', async () => {
    const f = await fixture(store);
    const sync = async (query = '') => (await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/sync${query}`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any);
    const start = (await sync()).cursor as string;
    expect((await f.change({ changes: [{ op: 'write', path: 'site/data/raw/one.txt', text: '1' }] })).status).toBe(200);
    const mine = await f.change({ via: 'sync', changes: [{ op: 'write', path: 'site/data/raw/two.txt', text: '2' }] });
    expect((await f.change({ changes: [{ op: 'write', path: 'site/data/raw/three.txt', text: '3' }] })).status).toBe(200);
    const rows = (await sync(`?cursor=${encodeURIComponent(start)}`)).changes as any[];
    const seqOf = (name: string) => rows.find((row) => row.path === `site/data/raw/${name}`)!.seq as number;
    expect(mine.body.seqs).toEqual({ [f.data.id]: seqOf('two.txt') });
    expect(seqOf('one.txt')).toBeLessThan(seqOf('two.txt'));
    expect(seqOf('three.txt')).toBeGreaterThan(seqOf('two.txt'));
  });

  it('reads the log forward from a cursor: Files paths, moves, the places and whether each may be written', async () => {
    const f = await fixture(store);
    const sync = async (query: string, token = f.maintainer) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/sync${query}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() as any };
    };
    // No cursor: where the log stands, and the places.
    const start = (await sync('')).body;
    expect(start.changes).toEqual([]);
    expect(typeof start.cursor).toBe('string');
    const data = start.places.find((place: any) => place.kind === 'data');
    expect(data).toMatchObject({ place: f.data.id, path: 'site/data/raw', shape: 'directory', writable: true });
    expect(start.places).toEqual(expect.arrayContaining([expect.objectContaining({ place: 'site', path: 'site', kind: 'repository', branch: 'main' }),
      expect.objectContaining({ kind: 'wiki' })]));

    expect((await f.change({ via: 'sync', changes: [{ op: 'write', path: 'site/data/raw/pages/c.txt', text: 'c\n' }] })).status).toBe(200);
    expect((await f.change({ changes: [{ op: 'move', from: 'site/data/raw/pages/c.txt', to: 'site/data/raw/moved/c.txt' }] })).status).toBe(200);
    expect((await f.change({ changes: [{ op: 'delete', path: 'site/data/raw/big.bin' }] })).status).toBe(200);

    // Everything since, in the order it was committed, by Files path.
    const after = (await sync(`?cursor=${encodeURIComponent(start.cursor)}`)).body;
    const files = after.changes.filter((row: any) => row.kind === 'file');
    expect(files.map((row: any) => [row.op, row.path, row.fromPath])).toEqual([
      ['add', 'site/data/raw/pages/c.txt', undefined], ['move', 'site/data/raw/moved/c.txt', 'site/data/raw/pages/c.txt'], ['delete', 'site/data/raw/big.bin', undefined]]);
    expect(files[0]).toMatchObject({ place: f.data.id, via: 'sync', actor: 'user:alice', size: 2 });
    expect(files[1].contentId).toBe(await f.version('site/data/raw/moved/c.txt'));
    expect(after.more).toBe(false);
    // The data's current version is the one the log ended on: nothing to re-list.
    expect(after.places.find((place: any) => place.kind === 'data')).toMatchObject({ version: (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId, logged: true });
    // Nothing new: none, and the same cursor.
    const again = (await sync(`?cursor=${encodeURIComponent(after.cursor)}`)).body;
    expect(again.changes).toEqual([]);
    expect(again.cursor).toBe(after.cursor);
    // In pages of one: the same rows.
    const paged: string[] = [];
    let cursor = start.cursor;
    for (let n = 0; n < 20; n++) {
      const page = (await sync(`?cursor=${encodeURIComponent(cursor)}&limit=1`)).body;
      paged.push(...page.changes.map((row: any) => `${row.op} ${row.path}`));
      cursor = page.cursor;
      if (!page.more) break;
    }
    expect(paged).toEqual(after.changes.map((row: any) => `${row.op} ${row.path}`));

    // A viewer reads it all and may write nothing.
    const viewer = (await sync(`?cursor=${encodeURIComponent(start.cursor)}`, f.viewer)).body;
    expect(viewer.changes).toEqual(after.changes);
    expect(viewer.places.every((place: any) => place.writable === false)).toBe(true);
    // Someone who may not read the data sees neither its place nor its rows.
    const reader = await f.tokenFor(['repository:read', 'project:read']);
    const outside = (await sync(`?cursor=${encodeURIComponent(start.cursor)}`, reader)).body;
    expect(outside.changes).toEqual([]);
    expect(outside.places.some((place: any) => place.kind === 'data')).toBe(false);
    expect(outside.places.find((place: any) => place.place === 'site')).toMatchObject({ writable: false });
    // A cursor it never gave: 400; one past its log: 410 (list again).
    expect((await sync('?cursor=nonsense')).status).toBe(400);
    expect(await sync('?cursor=999999999')).toMatchObject({ status: 410, body: { code: 'cursor_expired' } });
    expect((await sync('?limit=0')).status).toBe(400);
  });

  it('says when the data has a version the log has no rows for, so a client re-lists it', async () => {
    const f = await fixture(store);
    const sync = async () => (await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/sync`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any);
    // The fixture's data was imported straight into storage (as a world's save the log could not name).
    expect((await sync()).places.find((place: any) => place.kind === 'data')).toMatchObject({ logged: false });
    expect((await f.change({ changes: [{ op: 'write', path: 'site/data/raw/x.txt', text: 'x' }] })).status).toBe(200);
    expect((await sync()).places.find((place: any) => place.kind === 'data')).toMatchObject({ logged: true });
  });
});
