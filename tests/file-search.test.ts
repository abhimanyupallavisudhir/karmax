import crypto from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { FILE_SHARE_REACH } from '../src/platform/authz/rules/file-shares.js';
import { contentIndexing } from '../src/platform/files-search.js';

/**
 * Search in Files through the API (wiki planned/files-drive D10;
 * features/project-files § Search): every repository, the wiki and data,
 * walked once and then kept current by each write in its own transaction;
 * ranked; cut to a folder; across an organization; never answering about
 * what the caller may not read — data without project:settings:read, and
 * outside the folders shared with someone. Real bare "GitHub" remotes, real
 * restic data, a real gateway; SQLite, or PostgreSQL 16 with KARMAX_TEST_POSTGRES_URL.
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

async function fixture(postgres: boolean) {
  const f = await projectFilesFixture(cleanups, { ...(postgres ? { store: await postgresStore() } : {}), derive: 'drain' });
  const organizationId = f.project.organizationId!;
  f.store.connectUserNames(() => [{ id: 'alice', name: 'Alice', email: 'alice@example.com', emailVerified: true },
    { id: 'bob', name: 'Bob', email: 'bob@example.com', emailVerified: true }]);
  await f.store.setOrganizationMembership(organizationId, 'alice', 'owner');
  await f.store.setOrganizationMembership(organizationId, 'bob', 'member');
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const repositoryOnly = await f.tokenFor(['repository:read']);
  const organization = (await f.tokens.mintPrincipal('user:alice', capsOf('administrator') as string[], undefined, undefined, organizationId)).token;
  const bob = (await f.tokens.mintPrincipal('user:bob', [], f.project.id, undefined, organizationId, undefined, { shares: FILE_SHARE_REACH })).token;
  const call = async (method: string, route: string, token: string, body?: unknown) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json };
  };
  const projectRoute = (rest: string) => `/api/projects/${f.project.id}${rest}`;
  const search = (token: string, q: string, extra = '') => call('GET', projectRoute(`/files/search?q=${encodeURIComponent(q)}${extra}`), token);
  const change = (token: string, changes: unknown[]) => call('POST', projectRoute('/files/changes'), token, { changes });
  const indexer = (f.gateway as any).filesSearch().indexer as { runUntilIdle(): Promise<number> };
  /** The index, then the texts (C5b: read on the derivation queue), until both are idle. */
  const settle = async () => { await indexer.runUntilIdle(); while (await f.derivations!.runOnce()); await indexer.runUntilIdle(); while (await f.derivations!.runOnce()); };
  const paths = (answer: { body: { results: Array<{ path: string }> } }) => answer.body.results.map((result) => result.path);
  return { ...f, organizationId, developer, maintainer, repositoryOnly, organization, bob, call, projectRoute, search, change, indexer, settle, paths };
}

describe.each(backends)('search in Files ($name)', ({ postgres }) => {
  it('walks every repository, the wiki and data once, then follows each write, move, delete and restore without walking again', async () => {
    const f = await fixture(postgres);
    // The first search notes the places Files shows; the indexer walks them.
    const first = await f.search(f.maintainer, 'guide');
    expect(first.status).toBe(200);
    expect(first.body.indexing?.length).toBeGreaterThan(0);
    await f.settle();
    const guide = await f.search(f.maintainer, 'guide');
    expect(guide.body.indexing).toBeUndefined();
    expect(guide.body.results[0]).toMatchObject({ path: 'site/docs/guide.md', name: 'guide.md', folder: 'site/docs', kind: 'file', match: 'prefix', size: 9 });
    expect(f.paths(await f.search(f.maintainer, 'SPEC'))).toEqual([expect.stringMatching(/SPEC\.md$/)]);
    expect(f.paths(await f.search(f.maintainer, 'b.csv'))).toEqual(['site/data/raw/pages/b.csv']);
    // Ranked: the exact name first, then names starting so, then holding it, then by path.
    expect((await f.search(f.maintainer, 'pages')).body.results.map((r: any) => [r.match, r.path])).toEqual([
      ['exact', 'site/data/raw/pages'], ['path', expect.stringMatching(/^site\/data\/raw\/pages\/[ab]\./)], ['path', expect.stringMatching(/^site\/data\/raw\/pages\/[ab]\./)]]);

    // Writes through Files are in the index as soon as they answer: data in the version's transaction, Git after its push.
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/data/raw/pages/quarterly-report.md', text: '# Q3\n', expect: null }])).status).toBe(200);
    expect((await f.change(f.developer, [{ op: 'write', path: 'site/docs/annual-report.md', text: '# 2026\n', expect: null }])).status).toBe(200);
    const reports = await f.search(f.maintainer, 'report');
    expect(f.paths(reports).sort()).toEqual(['site/data/raw/pages/quarterly-report.md', 'site/docs/annual-report.md']);
    expect(reports.body.results.every((result: any) => result.modified > Date.now() - 120_000)).toBe(true);
    // A folder moved: everything in it answers at its new path.
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'site/data/raw/pages', to: 'site/data/raw/archive' }])).status).toBe(200);
    expect(f.paths(await f.search(f.maintainer, 'b.csv'))).toEqual(['site/data/raw/archive/b.csv']);
    // Deleted: gone from search at once. Restored from Trash: back.
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/archive' }])).status).toBe(200);
    expect(f.paths(await f.search(f.maintainer, 'b.csv'))).toEqual([]);
    const trash = await f.call('GET', f.projectRoute('/files/trash'), f.maintainer);
    const item = trash.body.items.find((entry: any) => entry.path === 'site/data/raw/archive');
    expect((await f.call('POST', f.projectRoute('/files/trash/restore'), f.maintainer, { ids: [item.id] })).status).toBe(200);
    // A restore grafts the folder whole (one row, no bytes read): its files are read from the tree, by the indexer, at once after.
    await f.settle();
    expect(f.paths(await f.search(f.maintainer, 'b.csv'))).toEqual(['site/data/raw/archive/b.csv']);
    // A Git rename.
    expect((await f.change(f.developer, [{ op: 'move', from: 'site/docs/guide.md', to: 'site/docs/handbook.md' }])).status).toBe(200);
    expect((await f.search(f.maintainer, 'guide.md')).body.results.map((r: any) => [r.match, r.path])).toEqual([['content', 'site/README.md']]);
    expect(f.paths(await f.search(f.maintainer, 'handbook'))).toEqual(['site/docs/handbook.md']);
    // Nothing above needed another walk: every place is still the one walk's, current.
    await f.settle();
    const places = (await f.call('GET', f.projectRoute('/files/search/settings'), f.maintainer)).body.places;
    expect(places.map((place: any) => place.state)).toEqual(places.map(() => 'ready'));
    expect(new Set(places.map((place: any) => place.startedAt)).size).toBeGreaterThan(0);
  }, 180_000);

  it('cuts results to a folder, pages them, and searches every project of the organization the caller may read', async () => {
    const f = await fixture(postgres);
    await f.search(f.maintainer, 'x');
    await f.settle();
    expect(f.paths(await f.search(f.maintainer, 'a', '&path=site/src'))).toEqual(expect.arrayContaining(['site/src/app.ts']));
    expect(f.paths(await f.search(f.maintainer, 'a', '&path=site/src')).every((p) => p.startsWith('site/src/'))).toBe(true);
    // Every result once across pages.
    const all = f.paths(await f.search(f.maintainer, 'a', '&limit=100'));
    const paged: string[] = [];
    let after = '';
    for (let i = 0; i < 20; i++) {
      const page = await f.search(f.maintainer, 'a', `&limit=2${after ? `&after=${after}` : ''}`);
      paged.push(...f.paths(page));
      if (!page.body.next) break;
      after = page.body.next;
    }
    expect(paged).toEqual(all);
    const org = await f.call('GET', `/api/organizations/${f.organizationId}/files/search?q=guide`, f.organization);
    expect(org.status).toBe(200);
    expect(org.body.results[0]).toEqual(expect.objectContaining({ projectId: f.project.id, path: 'site/docs/guide.md', match: 'prefix' }));
    // README.md links to the guide: a content match, after every name match.
    expect(org.body.results.slice(1)).toEqual([expect.objectContaining({ path: 'site/README.md', match: 'content' })]);
  }, 180_000);

  it('never answers about data without project:settings:read, nor outside a share, and its refusals say nothing', async () => {
    const f = await fixture(postgres);
    await f.search(f.maintainer, 'x');
    await f.settle();
    // Repository reading alone: the repositories, no data.
    const repository = await f.search(f.repositoryOnly, 'a');
    expect(f.paths(repository).some((p) => p.startsWith('site/data/'))).toBe(false);
    expect(f.paths(repository)).toEqual(expect.arrayContaining(['site/src/app.ts']));
    // Bob holds one share: site/docs. He finds what is in it, and nothing else, wherever he looks from.
    expect((await f.call('POST', f.projectRoute('/file-shares/people'), f.maintainer, { path: 'site/docs', people: ['user:bob'], access: 'read' })).status).toBe(200);
    expect(f.paths(await f.search(f.bob, 'guide'))).toEqual(['site/docs/guide.md']);
    expect(f.paths(await f.search(f.bob, 'a'))).toEqual(f.paths(await f.search(f.bob, 'a')).filter((p) => p.startsWith('site/docs/')));
    expect(f.paths(await f.search(f.bob, 'app'))).toEqual([]);
    expect(f.paths(await f.search(f.bob, 'guide', '&path=site'))).toEqual(['site/docs/guide.md']);
    // Outside the share, a folder that exists answers exactly as one that does not.
    const outside = await f.search(f.bob, 'app', '&path=site/src');
    const nowhere = await f.search(f.bob, 'app', '&path=site/no-such-folder');
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual(nowhere.body);
    expect(JSON.stringify(outside.body)).not.toMatch(/src|app/);
    // A file shared alone: itself only.
    expect((await f.call('POST', f.projectRoute('/file-shares/people'), f.maintainer, { path: 'site/data/raw/pages/a.txt', people: ['user:bob'], access: 'read' })).status).toBe(200);
    expect(f.paths(await f.search(f.bob, 'txt')).filter((p) => p.startsWith('site/data/'))).toEqual(['site/data/raw/pages/a.txt']);
    expect(f.paths(await f.search(f.bob, 'b.csv'))).toEqual([]);
    // The organization's search needs organization:read.
    expect((await f.call('GET', `/api/organizations/${f.organizationId}/files/search?q=guide`, f.bob)).status).toBe(403);
  }, 180_000);

  it('reads texts on the derivation queue: stops at once with texts still queued, and says once per batch what it could not read', async () => {
    // CI #4298: a fixture uploaded thousands of text files, then removed its
    // repositories; the reader read (and logged) every queued text before the
    // gateway could close, past the test's 180 s hook. C5b: the same holds of
    // the derivation worker that reads them now.
    const f = await fixture(postgres);
    await f.settle();
    const derivations = f.derivations as any;
    const writes = Array.from({ length: 60 }, (_, i) => ({ op: 'write', path: `site/data/raw/notes/n-${i}.txt`, text: `note ${i}\n`, expect: null }));
    expect((await f.change(f.maintainer, writes)).status).toBe(200);
    let reads = 0;
    const logs: string[] = [];
    derivations.deps.log = (line: string) => logs.push(line);
    derivations.deps.files = { ...derivations.deps.files, open: async () => { reads++; await new Promise((resolve) => setTimeout(resolve, 100)); throw new Error('Couldn’t read site'); } };
    // Batches the worker started before stop(): its two loops claim at once, and one can take a single job between the
    // other's claim and the rest of its batch, so there may be several. The log is once per batch, never once per file,
    // and no batch starts once stop() is called.
    let batches = 0;
    const runClaimed = derivations.runClaimed.bind(derivations);
    derivations.runClaimed = (job: unknown) => { batches++; return runClaimed(job); };
    derivations.start();
    while (reads < 3) await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    const stopping = derivations.stop();
    const batchesAtStop = batches;
    await stopping;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(reads).toBeLessThan(20);
    expect(batches).toBe(batchesAtStop);
    expect(batches).toBeGreaterThanOrEqual(1);
    expect(logs.length).toBeLessThanOrEqual(batches);
    // A claim in flight when stop() is called starts nothing: stop() lands while the worker asks what it can run, after its
    // first check, and the job it then claims goes back as it was.
    derivations.stopping = new AbortController();
    const now = derivations.deps.now;
    derivations.deps.now = () => { derivations.stopping.abort(); return Date.now(); };
    batches = 0;
    expect(await derivations.runOnce()).toBe(false);
    derivations.deps.now = now;
    expect(batches).toBe(0);
    const running = await f.store.db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE state = 'running'").get() as { n: unknown };
    expect(Number(running.n)).toBe(0);
    // What was not read stays queued, nothing counted against it, for the next start.
    const left = await f.store.db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'text' AND state = 'queued' AND attempts = 0").get() as { n: unknown };
    expect(Number(left.n)).toBeGreaterThan(40);
  }, 180_000);

  it('reads a batch of a repository\'s texts through one Git process, not one read per file, and a direct run stops between files too', async () => {
    // Lead's review of f3ab0abb: 2,100 files committed at once cost ~35 ms each
    // (a layout, a mirror and three Git processes per file), and a run awaited by
    // close() went on through the whole queue. C5b keeps both on C4's queue.
    const f = await fixture(postgres);
    await f.search(f.maintainer, 'x');
    await f.settle();
    const derivations = f.derivations as any;
    const original = derivations.deps.files;
    let perFile = 0, batches = 0;
    derivations.deps.files = { open: (...args: unknown[]) => { perFile++; return original.open(...args); },
      readBlobs: (...args: unknown[]) => { batches++; return original.readBlobs(...args); } };
    const notes = Array.from({ length: 45 }, (_, i) => ({ op: 'write', path: `site/docs/notes/note-${i}.md`, text: `quokka${i} lives here\n`, expect: null }));
    expect((await f.change(f.developer, notes)).status).toBe(200);
    const started = Date.now();
    await f.settle();
    const elapsed = Date.now() - started;
    expect([perFile, batches]).toEqual([0, 1]);
    expect(f.paths(await f.search(f.maintainer, 'quokka7'))).toEqual(['site/docs/notes/note-7.md']);
    expect(f.paths(await f.search(f.maintainer, 'quokka44'))).toEqual(['site/docs/notes/note-44.md']);
    console.log(`[file search] ${notes.length} Git texts read in ${elapsed} ms (${(elapsed / notes.length).toFixed(1)} ms a file)`);
    // Data's texts are read one by one with the native reader, in this process (no Git, no child process): measured, not batched.
    const texts = Array.from({ length: 45 }, (_, i) => ({ op: 'write', path: `site/data/raw/texts/t-${i}.txt`, text: `wombat${i}\n`, expect: null }));
    expect((await f.change(f.maintainer, texts)).status).toBe(200);
    const dataStarted = Date.now();
    await f.settle();
    const dataElapsed = Date.now() - dataStarted;
    expect(f.paths(await f.search(f.maintainer, 'wombat9'))).toEqual(['site/data/raw/texts/t-9.txt']);
    console.log(`[file search] ${texts.length} data texts read in ${dataElapsed} ms (${(dataElapsed / texts.length).toFixed(1)} ms a file)`);

    // A direct run (tests, the benchmark) ends after the file in hand once stopped; the rest stays queued.
    const writes = Array.from({ length: 60 }, (_, i) => ({ op: 'write', path: `site/data/raw/notes/n-${i}.txt`, text: `note ${i}\n`, expect: null }));
    expect((await f.change(f.maintainer, writes)).status).toBe(200);
    let reads = 0;
    derivations.deps.files = { ...original, open: async () => { reads++; await new Promise((resolve) => setTimeout(resolve, 100)); return undefined; } };
    const running = derivations.runOnce();
    while (reads < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    const stopping = Date.now();
    await derivations.stop();
    await running;
    expect(Date.now() - stopping).toBeLessThan(1_000);
    expect(reads).toBeLessThan(20);
    expect(await derivations.runOnce()).toBe(false);
  }, 180_000);

  it('reads a file\'s text when any project holding its repository searches contents, whichever project saw the push first (review of be45d230)', async () => {
    const f = await fixture(postgres);
    // One repository in two projects of the organization: P names only, Q automatic.
    const q = await f.store.createProject('Field Notes', {}, f.organizationId);
    const site = (await f.store.listProjectRepositories(f.project.id)).find((entry) => entry.repository.name === 'site')!;
    await f.store.attachProjectRepository({ projectId: q.id, repositoryId: site.repositoryId });
    const qToken = (await f.tokens.mintPrincipal('user:alice', capsOf('maintainer') as string[], q.id)).token;
    const searchQ = (text: string) => f.call('GET', `/api/projects/${q.id}/files/search?q=${encodeURIComponent(text)}`, qToken);
    expect((await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'off' })).status).toBe(200);
    (f.gateway as any).filesSearch().indexer.deps.tipCheckMs = 0;
    await f.search(f.maintainer, 'x');
    await searchQ('x');
    await f.settle();
    // Pushed through P's Files: P records it (and queues its text, as every write does); Q sees the new tip when it is next searched.
    expect((await f.change(f.developer, [{ op: 'write', path: 'site/docs/animals.md', text: 'The okapi lives in the forest.\n', expect: null }])).status).toBe(200);
    // Q's search looks at its tip (in the background) and catches up from the tree diff — before the text job P's write queued has run:
    // Q's catch-up finds that job already queued (one a content), so the job that runs is P's.
    await searchQ('x');
    const indexer = (f.gateway as any).filesSearch().indexer;
    const version = async (projectId: string) => (await f.store.db.prepare("SELECT version FROM file_index_places WHERE projectId = ? AND place = 'site'").get(projectId) as any)?.version;
    for (let waited = 0; (await version(q.id)) !== (await version(f.project.id)) && waited < 10_000; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await indexer.runUntilIdle();
    }
    expect(await version(q.id)).toBe(await version(f.project.id));
    await f.settle();
    const found = await searchQ('okapi');
    expect(found.body.results.map((result: any) => [result.path, result.match])).toEqual([['site/docs/animals.md', 'content']]);
    // P still searches names only.
    expect(f.paths(await f.search(f.maintainer, 'okapi'))).toEqual([]);
  }, 180_000);

  it('keeps no text read while Names only was chosen: the save asks again, under the lock Names only takes (review of be45d230)', async () => {
    const f = await fixture(postgres);
    await f.search(f.maintainer, 'x');
    await f.settle();
    expect((await f.change(f.developer, [{ op: 'write', path: 'site/docs/tapir.md', text: 'A tapir crossed the river.\n', expect: null }])).status).toBe(200);
    // The text job is running (its blobs being read) when the project picks Names only.
    const derivations = f.derivations as any;
    const original = derivations.deps.files;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { derivations.deps.files = { ...original, readBlobs: async (...args: unknown[]) => { resolve(); await new Promise<void>((go) => { release = go; }); return original.readBlobs(...args); } }; });
    const running = derivations.runOnce();
    await reading;
    expect((await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'off' })).status).toBe(200);
    release();
    await running;
    derivations.deps.files = original;
    const texts = async () => Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM file_texts WHERE text LIKE '%tapir%'").get() as any).n);
    expect(await texts()).toBe(0);
    expect(Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derived_files WHERE deriver = 'text'").get() as any).n)).toBe(0);
    expect(Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'text'").get() as any).n)).toBe(0);
    // On again: read then.
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'auto' });
    await f.settle();
    expect(await texts()).toBe(1);
    expect(f.paths(await f.search(f.maintainer, 'tapir'))).toEqual(['site/docs/tapir.md']);
  }, 180_000);

  it('feeds what the index already holds to the extractors when contents are turned on: a queue\'s worth at a time, from where it stopped', async () => {
    const f = await fixture(postgres);
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'off' });
    // Files that reached the data outside Files (an import: nothing queued at write time), indexed by name only.
    await f.resources.importFiles(f.data.id, Array.from({ length: 12 }, (_, i) => ({ path: `old/memo-${i}.md`, data: Buffer.from(`numbat${i} memo\n`) })));
    await f.search(f.maintainer, 'x');
    await f.settle();
    expect(f.paths(await f.search(f.maintainer, 'numbat3'))).toEqual([]);
    const indexer = (f.gateway as any).filesSearch().indexer;
    indexer.deps.feedQueuedMax = 5;
    const queued = async () => Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'text' AND state = 'queued' AND priority = 1").get() as any).n);
    const feed = async () => await f.store.db.prepare('SELECT done, fed FROM file_text_feeds WHERE projectId = ?').get(f.project.id) as any;
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'auto' });
    await indexer.runUntilIdle();
    // At backfill priority, no more than the queue's room for the organization; the feed waits for the deriver.
    expect(await queued()).toBe(5);
    expect(Number((await feed()).done)).toBe(0);
    // A new indexer (a restart) goes on from the feed's cursor.
    const { FilesIndexer } = await import('../src/platform/files-search.js');
    // Its clock passes each full queue's hold (a held extractor is looked at again after a back-off, not at once).
    let ahead = 0;
    const clock = () => Date.now() + ahead;
    const next = new FilesIndexer({ ...indexer.deps, feedQueuedMax: 5, now: clock });
    (f.derivations as any).deps.now = clock;
    for (let round = 0; round < 5 && Number((await feed()).done) !== 1; round++) { while (await f.derivations!.runOnce()); ahead += 61_000; await next.runUntilIdle(); }
    while (await f.derivations!.runOnce());
    expect(await feed()).toMatchObject({ done: expect.anything() });
    expect(Number((await feed()).done)).toBe(1);
    // Every one read once (the corpus's own texts too), none twice.
    expect(f.paths(await f.search(f.maintainer, 'numbat3'))).toEqual(['site/data/raw/old/memo-3.md']);
    expect(f.paths(await f.search(f.maintainer, 'numbat11'))).toEqual(['site/data/raw/old/memo-11.md']);
    expect(Number((await f.store.db.prepare("SELECT COUNT(*) AS n FROM derived_files WHERE deriver = 'text'").get() as any).n)).toBeGreaterThanOrEqual(12);
  }, 180_000);

  it('an extractor whose queue is full holds back only itself: the others go on, it keeps its place (through a restart and an older release), and reads what it missed once it has room, each file once', async () => {
    const f = await fixture(postgres);
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'off' });
    const memos = Array.from({ length: 6 }, (_, i) => ({ path: `inbox/memo-${i}.md`, data: Buffer.from(`quokka${i} memo\n`) }));
    const scans = Array.from({ length: 3 }, (_, i) => ({ path: `inbox/scan-${i}.png`, data: Buffer.from(`png ${i}`) }));
    const papers = Array.from({ length: 5 }, (_, i) => ({ path: `inbox/paper-${i}.pdf`, data: Buffer.from(`%PDF ${i}`) }));
    await f.resources.importFiles(f.data.id, [...memos, ...scans, ...papers, { path: 'inbox/deck.docx', data: Buffer.from('docx') }]);
    await f.search(f.maintainer, 'x');
    await f.settle();
    const db = f.store.db;
    const { DERIVER_IMPLEMENTATIONS } = await import('../src/world/derive/media.js');
    const { PDF_TEXT_DERIVER, OFFICE_TEXT_DERIVER, OCR_DERIVER, DERIVE_PRIORITY, derivedSource } = await import('../src/domain/derivatives.js');
    const { enqueueDerivations } = await import('../src/store/derivatives.js');
    const { FilesIndexer } = await import('../src/platform/files-search.js');
    // Every derive call counted by (deriver, source): "read once" is what ran, not what was kept.
    const calls = new Map<string, number>();
    const counted = (implementation: any) => ({ ...implementation, derive: (input: any) => {
      const key = `${implementation.name} ${input.source}`;
      calls.set(key, (calls.get(key) ?? 0) + 1);
      return implementation.derive(input);
    } });
    // Stand-ins for the converter host's extractors; OCR cannot run yet (no implementation: its jobs wait, untouched).
    const stand = (spec: any, word: string) => counted({ ...spec, converters: false, derive: async ({ name }: { name: string }) => ({ objects: [], text: { text: `${word} ${name}` } }) });
    const derivations = f.derivations as any;
    derivations.deps.implementations = { ...DERIVER_IMPLEMENTATIONS, text: counted(DERIVER_IMPLEMENTATIONS.text), pdf: stand(PDF_TEXT_DERIVER, 'layer'),
      office: stand(OFFICE_TEXT_DERIVER, 'slides') };
    delete derivations.deps.implementations.ocr;
    // One clock for the indexer and the deriver, ahead of real time by what the test says: it passes a full queue's hold.
    let ahead = 0;
    const clock = () => Date.now() + ahead;
    derivations.deps.now = clock;
    const indexer = (f.gateway as any).filesSearch().indexer;
    indexer.deps.feedQueuedMax = 3;
    indexer.deps.now = clock;
    // OCR's queue is full already: an organization's scanned backlog.
    await enqueueDerivations(db, f.organizationId, Array.from({ length: 3 }, (_, i) => ({ source: derivedSource('git', crypto.createHash('sha1').update(`seed${i}`).digest('hex'))!,
      projectId: f.project.id, place: f.data.id, path: `seed-${i}.png`, version: '', name: `seed-${i}.png`, size: 10 })), { priority: DERIVE_PRIORITY.backfill, registry: [OCR_DERIVER], now: clock() });
    const queued = async () => Object.fromEntries((await db.prepare(`SELECT deriver, COUNT(*) AS n FROM derive_jobs WHERE state = 'queued' AND priority = 1 GROUP BY deriver`).all() as any[])
      .map((row) => [row.deriver, Number(row.n)]));
    const jobsFor = async (path: string) => (await db.prepare('SELECT deriver FROM derive_jobs WHERE path = ? ORDER BY deriver').all(path) as any[]).map((row) => row.deriver);
    const sourceOf = async (path: string) => String((await db.prepare('SELECT e.source FROM file_index_entries e JOIN file_index_folders d ON d.id = e.folderId WHERE e.projectId = ? AND d.path = ? AND e.name = ?')
      .get(f.project.id, path.slice(0, path.lastIndexOf('/')), path.slice(path.lastIndexOf('/') + 1)) as any).source);
    const feed = async () => await db.prepare('SELECT * FROM file_text_feeds WHERE projectId = ?').get(f.project.id) as any;
    const placesOf = (row: any) => Object.fromEntries(Object.entries(JSON.parse(row.cursors ?? '{}')).filter(([name]) => name !== '@'));
    const drain = async () => { while (await f.derivations!.runOnce()); };

    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'auto' });
    await indexer.runUntilIdle();
    // OCR's backlog does not hold back plain text, PDF or Office, and each stops at its own room.
    expect(await queued()).toEqual({ text: 3, pdf: 3, office: 1, ocr: 3 });
    // A PDF is queued for its text layer only, while OCR has no room.
    const queuedPaper = String((await db.prepare("SELECT path FROM derive_jobs WHERE deriver = 'pdf' ORDER BY path LIMIT 1").get() as any).path);
    expect(await jobsFor(queuedPaper)).toEqual(['pdf']);
    expect(await jobsFor('inbox/scan-0.png')).toEqual([]);
    // Each carries the version its place was indexed at (a data place's revision, a repository's commit), so it opens
    // that snapshot or commit, never whatever is newest when it runs.
    const indexed = new Map((await db.prepare('SELECT place, version FROM file_index_places WHERE projectId = ?').all(f.project.id) as any[]).map((row) => [row.place, row.version]));
    const fed = await db.prepare("SELECT place, version FROM derive_jobs WHERE priority = 1 AND path NOT LIKE 'seed-%'").all() as any[];
    expect(fed.length).toBe(7);
    expect(fed.every((job) => job.version && job.version === indexed.get(job.place))).toBe(true);
    expect(indexed.get(f.data.id)).toMatch(/^revision_/);
    // Plain text and PDF each stopped at its own room, at different places; OCR is still at the start.
    const split = placesOf(await feed());
    expect(split.office).toBe('done');
    expect(Array.isArray(split.pdf) || Array.isArray(split.text)).toBe(true);
    expect(JSON.stringify(split.pdf ?? null)).not.toBe(JSON.stringify(split.text ?? null));
    expect(Number((await feed()).modified) === -1 || (split.ocr as any)?.[0] === -1).toBe(true);

    // A file plain text has passed, edited now: the write queues it at write priority, read before the backfill queued ahead of it.
    const passed = String((await db.prepare("SELECT path FROM derive_jobs WHERE deriver = 'text' AND priority = 1 ORDER BY path LIMIT 1").get() as any).path);
    expect((await f.change(f.maintainer, [{ op: 'write', path: `site/data/raw/${passed}`, text: 'echidna edited\n' }])).status).toBe(200);
    expect(Number((await db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'text' AND priority = 0 AND state = 'queued'").get() as any).n)).toBe(1);
    expect(await f.derivations!.runOnce()).toBe(true);
    expect(f.paths(await f.search(f.maintainer, 'echidna'))).toEqual([`site/data/raw/${passed}`]);
    expect((await queued()).text).toBe(3);
    // A scan OCR has not reached yet, edited now: queued at write priority (it runs once OCR can, and the feed does not queue it again).
    const scanBefore = await sourceOf('inbox/scan-1.png');
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/data/raw/inbox/scan-1.png', text: 'png edited' }])).status).toBe(200);
    const scanAfter = await sourceOf('inbox/scan-1.png');
    expect(scanAfter).not.toBe(scanBefore);
    expect(Number((await db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'ocr' AND priority = 0 AND source = ?").get(scanAfter) as any).n)).toBe(1);

    // Drained, plain text and PDF go on from their own places in one step: two places read, each up to its room.
    await drain();
    ahead += 61_000;
    expect(await indexer.step()).toBe(true);
    const oneStep = await queued();
    expect(oneStep.pdf).toBe(2);
    expect(oneStep.text).toBeGreaterThan(0);

    // The others run to the end, a queue's worth at a time; OCR stays at its place.
    for (let round = 0; round < 6 && placesOf(await feed()).text !== 'done'; round++) { await drain(); ahead += 61_000; await indexer.runUntilIdle(); }
    await drain();
    const held = await feed();
    expect(Number(held.done)).toBe(0);
    expect(placesOf(held)).toEqual({ text: 'done', pdf: 'done', office: 'done' });
    expect(Number(held.modified)).toBe(-1);
    for (const memo of [0, 1, 2, 3, 4, 5].filter((i) => `inbox/memo-${i}.md` !== passed))
      expect(f.paths(await f.search(f.maintainer, `quokka${memo}`))).toEqual([`site/data/raw/inbox/memo-${memo}.md`]);
    expect(f.paths(await f.search(f.maintainer, 'layer paper-4.pdf'))).toEqual(['site/data/raw/inbox/paper-4.pdf']);
    expect(await queued()).toEqual({ ocr: 3 });

    // Held by OCR alone, the feed is left as it is: no write while the hold lasts, nor at a look that finds OCR still full.
    ahead += 1_000;
    expect(await indexer.runUntilIdle()).toBe(0);
    ahead += 61_000;
    expect(await indexer.runUntilIdle()).toBe(0);
    expect(await feed()).toEqual(held);

    // A restart keeps every extractor's place.
    const restarted = new FilesIndexer({ ...indexer.deps });
    expect(await restarted.runUntilIdle()).toBe(0);
    expect(await feed()).toEqual(held);

    // A release that knows only the shared place (a deploy's drain, a rollback) restarts the feed, as turning contents on there does — leaving `cursors`
    // as they were: plain text reads from the start again, and queues a file whose text is not made (here: its record gone).
    const memo5 = await sourceOf('inbox/memo-5.md');
    await db.prepare("DELETE FROM derived_files WHERE source = ? AND deriver = 'text'").run(memo5);
    await db.prepare("UPDATE file_text_feeds SET modified = -1, entry = '', done = 0, fed = 0, read = 0, updatedAt = ? WHERE projectId = ?").run(clock(), f.project.id);
    ahead += 61_000;
    await restarted.runUntilIdle();
    expect(await jobsFor('inbox/memo-5.md')).toEqual(['text']);
    for (let round = 0; round < 6 && placesOf(await feed()).text !== 'done'; round++) { await drain(); ahead += 61_000; await restarted.runUntilIdle(); }
    await drain();
    expect(placesOf(await feed())).toEqual({ text: 'done', pdf: 'done', office: 'done' });
    // ... and then ends it (done, the shared place at the end) while OCR is still behind: the feed is still this release's to run, OCR from its place.
    const last = await db.prepare('SELECT modified, id FROM file_index_entries WHERE projectId = ? ORDER BY modified DESC, id DESC LIMIT 1').get(f.project.id) as any;
    await db.prepare('UPDATE file_text_feeds SET modified = ?, entry = ?, done = 1, updatedAt = ? WHERE projectId = ?').run(Number(last.modified), String(last.id), clock(), f.project.id);

    // OCR's backlog drains: OCR reads what it missed, a queue's worth at a time, the PDFs their text layer was read from too.
    await db.prepare("DELETE FROM derive_jobs WHERE path LIKE 'seed-%'").run();
    await db.prepare('UPDATE derive_queues SET queued = queued - 3 WHERE organizationId = ?').run(f.organizationId);
    derivations.deps.implementations = { ...derivations.deps.implementations, ocr: stand(OCR_DERIVER, 'wombat') };
    ahead += 61_000;
    await restarted.runUntilIdle();
    expect((await queued()).ocr).toBeLessThanOrEqual(3);
    for (let round = 0; round < 8 && !(Number((await feed()).done) === 1 && (await feed()).cursors === null); round++) { await drain(); ahead += 61_000; await restarted.runUntilIdle(); }
    await drain();
    expect(Number((await feed()).done)).toBe(1);
    expect((await feed()).cursors).toBeNull();
    expect(f.paths(await f.search(f.maintainer, 'wombat paper-0.pdf'))).toEqual(['site/data/raw/inbox/paper-0.pdf']);
    expect(f.paths(await f.search(f.maintainer, 'wombat scan-2.png'))).toEqual(['site/data/raw/inbox/scan-2.png']);
    // Each file read once by each extractor that wants it — the scan edited before OCR reached it once, in its new bytes only; the memo
    // whose record went, twice for plain text (it had to be).
    for (let i = 0; i < 5; i++) {
      const paper = await sourceOf(`inbox/paper-${i}.pdf`);
      expect([calls.get(`pdf ${paper}`), calls.get(`ocr ${paper}`)]).toEqual([1, 1]);
    }
    for (const scan of [0, 2]) expect(calls.get(`ocr ${await sourceOf(`inbox/scan-${scan}.png`)}`)).toBe(1);
    expect([calls.get(`ocr ${scanAfter}`), calls.get(`ocr ${scanBefore}`)]).toEqual([1, undefined]);
    expect(calls.get(`office ${await sourceOf('inbox/deck.docx')}`)).toBe(1);
    for (const memo of [0, 1, 2, 3, 4]) {
      const path = `inbox/memo-${memo}.md`;
      if (path !== passed) expect(calls.get(`text ${await sourceOf(path)}`)).toBe(1);
    }
    expect(calls.get(`text ${memo5}`)).toBe(`inbox/memo-5.md` === passed ? undefined : 2);
    expect([...calls.values()].every((n) => n <= 2)).toBe(true);
    expect([...calls.entries()].filter(([, n]) => n > 1).map(([key]) => key)).toEqual(`inbox/memo-5.md` === passed ? [] : [`text ${memo5}`]);
  }, 180_000);

  it('a feed held by its organization\'s full queue goes on in the organization its project moved to (the organization a held feed is counted against is read again within minutes)', async () => {
    const f = await fixture(postgres);
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'off' });
    await f.resources.importFiles(f.data.id, Array.from({ length: 2 }, (_, i) => ({ path: `moved/scan-${i}.png`, data: Buffer.from(`png ${i}`) })));
    await f.search(f.maintainer, 'x');
    await f.settle();
    const db = f.store.db;
    const { OCR_DERIVER, DERIVE_PRIORITY, derivedSource } = await import('../src/domain/derivatives.js');
    const { enqueueDerivations } = await import('../src/store/derivatives.js');
    let ahead = 0;
    const clock = () => Date.now() + ahead;
    const indexer = (f.gateway as any).filesSearch().indexer;
    indexer.deps.feedQueuedMax = 1;
    indexer.deps.now = clock;
    await enqueueDerivations(db, f.organizationId, [{ source: derivedSource('git', crypto.createHash('sha1').update('seed').digest('hex'))!, projectId: f.project.id,
      place: f.data.id, path: 'seed.png', version: '', name: 'seed.png', size: 10 }], { priority: DERIVE_PRIORITY.backfill, registry: [OCR_DERIVER], now: clock() });
    const ocrFor = async (organizationId: string) => Number((await db.prepare("SELECT COUNT(*) AS n FROM derive_jobs WHERE deriver = 'ocr' AND organizationId = ? AND path LIKE 'moved/%'")
      .get(organizationId) as any).n);
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'auto' });
    await indexer.runUntilIdle();
    expect(await ocrFor(f.organizationId)).toBe(0);
    // The project moves to an organization with room for OCR. Within the cache's minutes its held feed may still count against the old one...
    await db.prepare('UPDATE projects SET organizationId = ? WHERE id = ?').run('org_moved_to', f.project.id);
    ahead += 61_000;
    await indexer.runUntilIdle();
    expect(await ocrFor('org_moved_to')).toBe(0);
    // ... after them, it reads the project again and goes on there, a queue's worth at a time.
    ahead += 10 * 60_000;
    await indexer.runUntilIdle();
    expect(await ocrFor('org_moved_to')).toBe(1);
    expect(await ocrFor(f.organizationId)).toBe(0);
  }, 180_000);

  it('finds files by their text, with the match marked, as the project chooses (names only, automatic, everything)', async () => {
    const f = await fixture(postgres);
    await f.search(f.maintainer, 'x');
    await f.settle();
    const answer = await f.search(f.maintainer, 'answer');
    expect(answer.body.contents).toBe(true);
    expect(answer.body.results).toEqual([expect.objectContaining({ path: 'site/src/app.ts', match: 'content' })]);
    expect(answer.body.results[0].snippet.filter((part: any) => part.match).map((part: any) => part.text.toLowerCase())).toEqual(['answer']);
    // Data's text too (small data: automatic includes it).
    expect(f.paths(await f.search(f.maintainer, 'alpha'))).toEqual(['site/data/raw/pages/a.txt']);
    // A word still being typed matches as a prefix.
    expect(f.paths(await f.search(f.maintainer, 'alph'))).toEqual(['site/data/raw/pages/a.txt']);
    // A text written now is searchable once its text is read.
    await f.change(f.maintainer, [{ op: 'write', path: 'site/data/raw/notes.txt', text: 'zebra crossing\n', expect: null }]);
    await f.settle();
    expect(f.paths(await f.search(f.maintainer, 'zebra'))).toEqual(['site/data/raw/notes.txt']);
    // The setting: a project setting (project:settings:write), names only stops contents at once.
    expect((await f.call('PUT', f.projectRoute('/files/search/settings'), f.developer, { contents: 'off' })).status).toBe(403);
    const off = await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'off' });
    expect(off.status).toBe(200);
    expect(off.body.contents).toBe('off');
    expect(f.paths(await f.search(f.maintainer, 'answer'))).toEqual([]);
    expect((await f.search(f.maintainer, 'answer')).body.contents).toBe(false);
    // Automatic again: a data resource past the threshold is names only; repositories still have contents.
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'auto' });
    await f.settle();
    const revision = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId!;
    await f.store.db.prepare('UPDATE resource_revisions SET bytes = ? WHERE id = ?').run(11 * 1024 ** 3, revision);
    expect(await contentIndexing(f.store, f.project.id, f.data.id)).toBe(false);
    expect(f.paths(await f.search(f.maintainer, 'zebra'))).toEqual([]);
    expect(f.paths(await f.search(f.maintainer, 'answer'))).toEqual(['site/src/app.ts']);
    const status = await f.call('GET', f.projectRoute('/files/search/settings'), f.developer);
    expect(status.body.places.find((place: any) => place.place === f.data.id)).toMatchObject({ state: 'ready', contents: false });
    // Everything: on for big data too.
    await f.call('PUT', f.projectRoute('/files/search/settings'), f.maintainer, { contents: 'on' });
    expect(f.paths(await f.search(f.maintainer, 'zebra'))).toEqual(['site/data/raw/notes.txt']);
  }, 180_000);
});
