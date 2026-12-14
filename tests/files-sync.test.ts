import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { projectActivity } from '../src/store/file-activity.js';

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

describe.each(backends)('Files for sync clients ($name)', ({ store }) => {
  it('lists a folder in pages by name, each file with its version, only when asked', async () => {
    const f = await fixture(store);
    const names = ['b.txt', 'a.txt', 'C.txt', 'é.txt', 'd'];
    expect((await f.change({ changes: [...names.filter((name) => name.endsWith('.txt')).map((name) => ({ op: 'write', path: `site/data/raw/many/${name}`, text: name })),
      { op: 'mkdir', path: 'site/data/raw/many/d' }] })).status).toBe(200);
    // Unchanged without the new parameters: every entry, folders first, no versions, no cursor.
    const whole = (await f.list('site/data/raw/many')).body;
    expect(whole.entries.map((entry: any) => entry.name)).toEqual(['d', 'a.txt', 'b.txt', 'C.txt', 'é.txt']);
    expect(whole.entries.some((entry: any) => 'version' in entry)).toBe(false);
    expect(whole.next).toBeUndefined();
    // Pages: names in code-point order (stable whatever the locale), `next` = the last name while more remain.
    const first = (await f.list('site/data/raw/many', '&limit=2&versions=1')).body;
    expect(first.entries.map((entry: any) => entry.name)).toEqual(['C.txt', 'a.txt']);
    expect(first.next).toBe('a.txt');
    const second = (await f.list('site/data/raw/many', `&limit=2&versions=1&after=${encodeURIComponent(first.next)}`)).body;
    expect(second.entries.map((entry: any) => entry.name)).toEqual(['b.txt', 'd']);
    const last = (await f.list('site/data/raw/many', `&limit=2&versions=1&after=${encodeURIComponent(second.next)}`)).body;
    expect(last.entries.map((entry: any) => entry.name)).toEqual(['é.txt']);
    expect(last.next).toBeUndefined();
    // Each file's version is the one Files gives that file (its content identity); folders have none.
    for (const entry of [...first.entries, ...second.entries, ...last.entries]) {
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
    // Only `sync` is taken; anything else is Files' own.
    expect((await f.change({ via: 'offline', changes: [{ op: 'write', path: 'site/data/raw/pages/b.csv', text: 'z\n' }] })).status).toBe(200);
    expect((await f.rows()).find((row) => row.path === 'pages/b.csv')?.via).toBe('files');
    // A conflict still answers 409, and writes nothing.
    const stale = await f.change({ via: 'sync', changes: [{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'late\n', expect: before }] });
    expect(stale.status).toBe(409);
  });
});
