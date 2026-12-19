import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { insertFileActivity } from '../src/store/file-activity.js';
import {
  CANDIDATES_MAX, SCAN_MAX, FILE_SEARCH_DOWN, Folders, applyChanges, explainSearch, countPlace, indexedPlace, migrateFileSearch, migrateTextQueue, notePlace,
  putEntries, putFileText, putFolderListing, revertTextQueue, searchIndex, deriveFeed, feedPlaces, feedsToRun, restartFeed, updateFeed, sharedTrigrams, sweepGone, trigramsOn, updatePlace, type IndexHit, type SearchArea, type SearchCursor,
} from '../src/store/file-search.js';
import { deriveJobs, deriveQueueStats, derivedRecords } from '../src/store/derivatives.js';
import { EXTRACTORS } from '../src/domain/derivatives.js';
import { normalQuery, snippetParts, textIndexable, textOf, tierOf, subtreeRange, prefixRange, comparePaths } from '../src/domain/file-search.js';
import type { FileActivityChange } from '../src/domain/types.js';

/**
 * Search's name index and texts at the store (wiki planned/files-drive D10;
 * features/project-files § Search), on SQLite and PostgreSQL alike: the
 * write-time hook beside the activity log, moves and deletes, the ranking,
 * paging, areas (what a share may see), contents and their snippets.
 */

const HEX = (n: number) => n.toString(16).padStart(40, '0');

async function project(store: Store, name = 'Drive') {
  await store.claimPersonalOrganization('owner');
  const made = await store.createProject(name);
  return { projectId: made.id, organizationId: made.organizationId ?? 'org_personal' };
}

/** A version of `place` through the activity log, as a Files write records it. */
async function write(store: Store, projectId: string, place: string, version: string, previous: string | undefined, changes: FileActivityChange[],
  options: { at?: number; branch?: string; folded?: boolean } = {}) {
  await store.db.transaction(() => insertFileActivity(store.db, { projectId, place, version, ...(previous ? { previousVersion: previous } : {}),
    at: options.at ?? Date.now(), actor: 'user:owner', via: 'files', ...(options.branch ? { branch: options.branch } : {}),
    ...(options.folded ? { folded: true } : {}), changes }));
}

const all = (place = 'resource_data'): SearchArea[] => [{ place, folder: '' }];
async function find(store: Store, projectId: string, query: string, options: { areas?: SearchArea[]; limit?: number; after?: SearchCursor; contents?: boolean; organizationId?: string } = {}) {
  return searchIndex(store.db, { projectId, organizationId: options.organizationId ?? 'org_personal', areas: options.areas ?? all(), query: normalQuery(query),
    limit: options.limit ?? 50, ...(options.after ? { after: options.after } : {}), ...(options.contents ? { contents: true } : {}) });
}
const paths = (hits: IndexHit[]) => hits.map((hit) => [hit.folder, hit.name].filter(Boolean).join('/'));

describe('file search: pure rules', () => {
  it('ranks a name exact, then prefix, then substring, then by path', () => {
    expect(tierOf('report', 'Report', 'a/Report')).toBe('exact');
    expect(tierOf('report', 'report-2024.pdf', 'a/report-2024.pdf')).toBe('prefix');
    expect(tierOf('report', 'Q3 report.pdf', 'a/Q3 report.pdf')).toBe('substring');
    expect(tierOf('report', 'q3.pdf', 'reports/q3.pdf')).toBe('path');
    expect(tierOf('report', 'q3.pdf', 'x/q3.pdf')).toBeUndefined();
  });
  it('keys subtrees and prefixes in byte order', () => {
    expect(subtreeRange('')).toBeUndefined();
    expect(subtreeRange('a/b')).toEqual({ from: 'a/b/', to: 'a/b0' });
    expect(prefixRange('ab')).toEqual({ from: 'ab', to: 'ac' });
    expect(prefixRange('a😀')).toEqual({ from: 'a😀', to: 'a😁' });
    expect(comparePaths('a/b', 'a.b')).toBeLessThan(0);
    expect(comparePaths('a', 'a/b')).toBeLessThan(0);
  });
  it('tells text by name and bytes, and splits marked snippets', () => {
    expect(textIndexable('notes.md', 100)).toBe(true);
    expect(textIndexable('Makefile', 100)).toBe(true);
    expect(textIndexable('photo.jpg', 100)).toBe(false);
    expect(textIndexable('huge.csv', 50 * 1024 * 1024)).toBe(false);
    expect(textOf(new TextEncoder().encode('héllo'))?.text).toBe('héllo');
    expect(textOf(new Uint8Array([104, 0, 105]))).toBeUndefined();
    expect(textOf(new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0x41]))).toBeUndefined();
    expect(snippetParts('a \u0002quick\u0003 fox')).toEqual([{ text: 'a ' }, { text: 'quick', match: true }, { text: ' fox' }]);
    expect(normalQuery('  My   Thesis ')).toBe('my thesis');
  });
});

describe.each(storeBackends)('file search store ($name)', ({ name, open }) => {
  it('makes its tables on boot, never keys a whole path, and goes down and up again', async () => {
    const store = await open();
    const tables = async () => (await store.db.prepare(name === 'PostgreSQL'
      ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
      : "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name).filter((table) => /^file_(index|text)/.test(table)).sort();
    expect(await tables()).toEqual(expect.arrayContaining(['file_index_entries', 'file_index_folders', 'file_index_gone', 'file_index_places', 'file_texts']));
    // One queue (C5b): texts are read on the derivation queue; C5's own is gone.
    expect(await tables()).not.toContain('file_text_jobs');
    if (name === 'PostgreSQL') {
      const indexes = await store.db.prepare(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename LIKE 'file_index%'`).all() as Array<{ indexdef: string }>;
      for (const { indexdef } of indexes) expect(indexdef).not.toMatch(/\(.*\bpath\b[,)]/);
      expect(trigramsOn(store.db)).toBe(true);
      expect(indexes.some((row) => /gin_trgm_ops/.test(row.indexdef))).toBe(true);
    }
    await store.db.exec(FILE_SEARCH_DOWN);
    expect(await tables()).toEqual([]);
    await migrateFileSearch(store.db);
    expect(await tables()).toEqual(expect.arrayContaining(['file_index_entries', 'file_index_folders', 'file_texts']));
    await store.close();
  });

  it('moves C5\'s own text queue onto the derivation queue once, and back again (file_text_jobs recreated, nothing lost)', async () => {
    const store = await open();
    const { projectId, organizationId } = await project(store);
    const extractors = EXTRACTORS.map((extractor) => extractor.name);
    const source = (c: string) => `g-${c.repeat(40)}`;
    const textJobs = async () => (await store.db.prepare('SELECT source, path, version FROM file_text_jobs ORDER BY source').all() as Array<Record<string, unknown>>)
      .map((row) => [row.source, row.path, row.version]);
    // As C5 left a database: its queue holding two files, a third already read.
    await revertTextQueue(store.db, extractors);
    await store.db.prepare(`INSERT INTO file_text_jobs (organizationId, source, projectId, place, path, version, size, at) VALUES (?, ?, ?, 'site', 'docs/a.md', 'c1', 10, 1),
      (?, ?, ?, 'site', 'b.txt', '', NULL, 2)`).run(organizationId, source('a'), projectId, organizationId, source('b'), projectId);
    await putFileText(store.db, { organizationId, source: source('c'), extractor: 'text', text: 'already read' });
    await migrateTextQueue(store.db);
    const jobs = await deriveJobs(store.db, organizationId, [source('a'), source('b')], 'text');
    expect([...jobs.values()].map((job) => [job.source, job.name, job.path, job.version, job.priority, job.state]).sort()).toEqual([
      [source('a'), 'a.md', 'docs/a.md', 'c1', 1, 'queued'], [source('b'), 'b.txt', 'b.txt', '', 1, 'queued']]);
    expect((await deriveQueueStats(store.db, organizationId)).queued).toBe(2);
    // What C5 had read is the text deriver's already: never read again.
    expect([...(await derivedRecords(store.db, organizationId, [source('c')], 'text')).keys()]).toEqual([source('c')]);
    const exists = async (table: string) => !!(await store.db.prepare(name === 'PostgreSQL'
      ? 'SELECT 1 AS found FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?'
      : "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    expect(await exists('file_text_jobs')).toBe(false);
    expect(await exists('file_text_feeds')).toBe(true);
    // Down: C5's table again with the text jobs still to do; the extractors leave the derivation queue; every text stays.
    await revertTextQueue(store.db, extractors);
    expect(await textJobs()).toEqual([[source('a'), 'docs/a.md', 'c1'], [source('b'), 'b.txt', '']]);
    expect((await deriveQueueStats(store.db, organizationId)).queued).toBe(0);
    expect((await derivedRecords(store.db, organizationId, [source('c')], 'text')).size).toBe(0);
    expect(await store.db.prepare('SELECT text FROM file_texts WHERE source = ?').get(source('c'))).toMatchObject({ text: 'already read' });
    // And up again.
    await migrateTextQueue(store.db);
    expect((await deriveJobs(store.db, organizationId, [source('a'), source('b')], 'text')).size).toBe(2);
    await store.close();
  });

  it('indexes a new resource from its first version, follows the versions after it, and leaves a skipped one to the indexer', async () => {
    const store = await open();
    const { projectId } = await project(store);
    await write(store, projectId, 'resource_data', 'r1', undefined, [
      { path: 'Reports', op: 'add', kind: 'folder' }, { path: 'Reports/q3.pdf', op: 'add', contentId: 'a'.repeat(64), size: 10 },
      { path: 'notes.md', op: 'add', contentId: 'b'.repeat(64), size: 5 }]);
    expect((await indexedPlace(store.db, projectId, 'resource_data'))).toMatchObject({ state: 'ready', version: 'r1', kind: 'data' });
    expect(paths((await find(store, projectId, 'q3')).hits)).toEqual(['Reports/q3.pdf']);
    await write(store, projectId, 'resource_data', 'r2', 'r1', [{ path: 'Reports/q4.pdf', op: 'add', size: 3 }]);
    expect(paths((await find(store, projectId, 'q4')).hits)).toEqual(['Reports/q4.pdf']);
    expect((await indexedPlace(store.db, projectId, 'resource_data'))?.version).toBe('r2');
    // A version that does not continue r2 (written without its changes in between): the indexer's to catch up.
    await write(store, projectId, 'resource_data', 'r4', 'r3', [{ path: 'q5.pdf', op: 'add' }]);
    expect(await indexedPlace(store.db, projectId, 'resource_data')).toMatchObject({ state: 'stale', version: 'r2' });
    expect((await find(store, projectId, 'q5')).hits).toEqual([]);
    // A resource that existed before the index: walked, not guessed.
    await write(store, projectId, 'resource_old', 'o9', 'o8', [{ path: 'x.txt', op: 'add' }]);
    expect(await indexedPlace(store.db, projectId, 'resource_old')).toMatchObject({ state: 'backfill' });
    // Folded by the log (too many changes): caught up from the tree.
    await updatePlace(store.db, projectId, 'resource_data', { state: 'ready', version: 'r4' });
    await write(store, projectId, 'resource_data', 'r5', 'r4', [{ path: 'Reports', op: 'change', kind: 'folder' }], { folded: true });
    expect((await indexedPlace(store.db, projectId, 'resource_data'))?.state).toBe('stale');
    await store.close();
  });

  it('follows only the branch Files shows of a repository', async () => {
    const store = await open();
    const { projectId } = await project(store);
    await notePlace(store.db, { projectId, place: 'app', kind: 'git', branch: 'main' });
    await updatePlace(store.db, projectId, 'app', { state: 'ready', version: HEX(1) });
    await write(store, projectId, 'app', HEX(2), HEX(1), [{ path: 'src/side.ts', op: 'add', contentId: 'c'.repeat(40) }], { branch: 'feature' });
    expect((await find(store, projectId, 'side', { areas: all('app') })).hits).toEqual([]);
    expect((await indexedPlace(store.db, projectId, 'app'))?.version).toBe(HEX(1));
    await write(store, projectId, 'app', HEX(3), HEX(1), [{ path: 'src/main.ts', op: 'add', contentId: 'c'.repeat(40) }], { branch: 'main' });
    expect(paths((await find(store, projectId, 'main.ts', { areas: all('app') })).hits)).toEqual(['src/main.ts']);
    expect(await indexedPlace(store.db, projectId, 'app')).toMatchObject({ state: 'ready', version: HEX(3) });
    await store.close();
  });

  it('renames a folder by its folders alone, moves and deletes files, and sweeps what a deleted folder held', async () => {
    const store = await open();
    const { projectId } = await project(store);
    const changes: FileActivityChange[] = [{ path: 'Photos', op: 'add', kind: 'folder' }, { path: 'Photos/2024', op: 'add', kind: 'folder' }];
    for (let i = 0; i < 30; i++) changes.push({ path: `Photos/2024/img${i}.jpg`, op: 'add', size: i });
    await write(store, projectId, 'resource_data', 'r1', undefined, changes);
    const before = (await find(store, projectId, 'img1', { limit: 100 })).hits.map((hit) => hit.id).sort();
    await write(store, projectId, 'resource_data', 'r2', 'r1', [{ path: 'Pictures', op: 'move', fromPath: 'Photos', kind: 'folder' }]);
    const moved = await find(store, projectId, 'img1', { limit: 100 });
    expect(moved.hits.map((hit) => hit.id).sort()).toEqual(before);
    expect(new Set(moved.hits.map((hit) => hit.folder))).toEqual(new Set(['Pictures/2024']));
    expect((await find(store, projectId, 'photos')).hits).toEqual([]);
    const pictures = (await find(store, projectId, 'pictures', { limit: 100 })).hits;
    expect(pictures[0]).toMatchObject({ tier: 'exact', kind: 'folder', name: 'Pictures' });
    expect(new Set(pictures.slice(1).map((hit) => hit.tier))).toEqual(new Set(['path']));
    // A file renamed keeps its size and modified time.
    await write(store, projectId, 'resource_data', 'r3', 'r2', [{ path: 'Pictures/cover.jpg', op: 'move', fromPath: 'Pictures/2024/img3.jpg' }], { at: Date.now() + 5_000 });
    const cover = (await find(store, projectId, 'cover')).hits[0]!;
    expect(cover).toMatchObject({ folder: 'Pictures', name: 'cover.jpg', size: 3 });
    expect((await find(store, projectId, 'img3.jpg')).hits).toEqual([]);
    // Delete the folder: nothing under it answers at once; its files are swept later.
    await write(store, projectId, 'resource_data', 'r4', 'r3', [{ path: 'Pictures/2024', op: 'delete', kind: 'folder' }]);
    expect((await find(store, projectId, 'img')).hits).toEqual([]);
    expect(paths((await find(store, projectId, 'cover')).hits)).toEqual(['Pictures/cover.jpg']);
    const counted = async () => Number((await store.db.prepare('SELECT COUNT(*) AS n FROM file_index_entries').get() as { n: number }).n);
    expect(await counted()).toBe(30);
    expect(await sweepGone(store.db)).toBe(29);
    expect(await counted()).toBe(1);
    expect(await sweepGone(store.db)).toBe(0);
    // A folder re-made at the old path is a new folder: nothing of the old one comes back.
    await write(store, projectId, 'resource_data', 'r5', 'r4', [{ path: 'Pictures/2024/new.jpg', op: 'add' }]);
    expect(paths((await find(store, projectId, 'jpg')).hits).sort()).toEqual(['Pictures/2024/new.jpg', 'Pictures/cover.jpg']);
    // Applying the same changes twice changes nothing.
    await applyChanges(store.db, projectId, 'resource_data', [{ path: 'Pictures/2024/new.jpg', op: 'add' }], Date.now());
    expect(await countPlace(store.db, projectId, 'resource_data')).toEqual({ files: 2, folders: 3 });
    await store.close();
  });

  it('ranks exact, prefix, substring and path matches, recent first within each, and pages without losing or repeating one', async () => {
    const store = await open();
    const { projectId } = await project(store);
    const base = 1_700_000_000_000;
    await write(store, projectId, 'resource_data', 'r1', undefined, [
      { path: 'budget', op: 'add', size: 1 },
      { path: 'old/budget.xlsx', op: 'add', size: 2 },
      { path: 'Budget 2025.xlsx', op: 'add', size: 3 },
      { path: 'team-budget.csv', op: 'add', size: 4 },
      { path: 'Budgets', op: 'add', kind: 'folder' },
      { path: 'Budgets/jan.csv', op: 'add', size: 5 },
      { path: 'unrelated.txt', op: 'add', size: 6 },
    ], { at: base });
    await write(store, projectId, 'resource_data', 'r2', 'r1', [{ path: 'new/budget.xlsx', op: 'change', size: 7 }], { at: base + 10 });
    const { hits } = await find(store, projectId, 'Budget');
    const shown = hits.map((hit) => [hit.tier, [hit.folder, hit.name].filter(Boolean).join('/')]);
    expect(shown.map(([tier]) => tier)).toEqual(['exact', 'prefix', 'prefix', 'prefix', 'prefix', 'substring', 'path']);
    expect(shown[0]![1]).toBe('budget');
    // The newest first within a tier; the rest of that moment in a fixed order.
    expect(shown[1]![1]).toBe('new/budget.xlsx');
    expect(shown.slice(2, 5).map(([, path]) => path).sort()).toEqual(['Budget 2025.xlsx', 'Budgets', 'old/budget.xlsx']);
    expect(shown.slice(5).map(([, path]) => path)).toEqual(['team-budget.csv', 'Budgets/jan.csv']);
    // Page by two: every row once, in the same order.
    const seen: string[] = [];
    let after: SearchCursor | undefined;
    for (let page = 0; page < 10; page++) {
      const answer = await find(store, projectId, 'budget', { limit: 2, ...(after ? { after } : {}) });
      seen.push(...answer.hits.map((hit) => hit.id));
      if (!answer.next) break;
      after = answer.next;
    }
    expect(seen).toEqual(hits.map((hit) => hit.id));
    // A path query: folder part and name.
    expect(paths((await find(store, projectId, 'budgets/ja')).hits)).toEqual(['Budgets/jan.csv']);
    await store.close();
  });

  it('answers only inside the areas it is given: a share sees its subtree, a shared file itself, and nothing else', async () => {
    const store = await open();
    const { projectId } = await project(store);
    await write(store, projectId, 'resource_data', 'r1', undefined, [
      { path: 'Shared/plan.md', op: 'add' }, { path: 'Shared/deep/plan-b.md', op: 'add' }, { path: 'Shared2/plan-c.md', op: 'add' },
      { path: 'Private/plan-d.md', op: 'add' }, { path: 'one.md', op: 'add' }]);
    await write(store, projectId, 'app', HEX(1), undefined, [{ path: 'plan-e.md', op: 'add' }], { branch: 'main' });
    const shared = await find(store, projectId, 'plan', { areas: [{ place: 'resource_data', folder: 'Shared' }] });
    expect(paths(shared.hits).sort()).toEqual(['Shared/deep/plan-b.md', 'Shared/plan.md']);
    const file = await find(store, projectId, 'one', { areas: [{ place: 'resource_data', folder: '', name: 'one.md' }] });
    expect(paths(file.hits)).toEqual(['one.md']);
    expect((await find(store, projectId, 'plan', { areas: [{ place: 'resource_data', folder: '', name: 'one.md' }] })).hits).toEqual([]);
    expect(paths((await find(store, projectId, 'plan', { areas: [{ place: 'app', folder: '' }] })).hits)).toEqual(['plan-e.md']);
    expect((await find(store, projectId, 'plan', { areas: [] })).hits).toEqual([]);
    // Another project's rows never answer.
    const other = await store.createProject('Other');
    expect((await find(store, other.id, 'plan')).hits).toEqual([]);
    await store.close();
  });

  it('walks a project newest first when a tier has more candidates than are sorted, and finds the same rows a sort would', async () => {
    const store = await open();
    const { projectId } = await project(store);
    const folders = new Folders(store.db, projectId, 'resource_data');
    await notePlace(store.db, { projectId, place: 'resource_data', kind: 'data' });
    const count = CANDIDATES_MAX * 2 + 50;
    const id = await folders.ensure('frames');
    await putEntries(store.db, projectId, id, Array.from({ length: count }, (_, i) => ({ name: `frame_${String(i).padStart(6, '0')}.png`, kind: 'file' as const, size: i, modified: 1_000 + (i * 7919) % count })));
    const page = await find(store, projectId, 'rame_', { limit: 20 });
    expect(page.hits).toHaveLength(20);
    expect(page.hits.map((hit) => hit.modified)).toEqual([...Array(20).keys()].map((i) => 1_000 + count - 1 - i));
    const prefix = await find(store, projectId, 'frame_', { limit: 5 });
    expect(prefix.hits.map((hit) => hit.tier)).toEqual(Array(5).fill('prefix'));
    expect(prefix.hits[0]!.modified).toBe(1_000 + count - 1);
    // Short queries walk too (no trigram for two characters).
    expect((await find(store, projectId, 'e_', { limit: 3 })).hits).toHaveLength(3);
    await store.close();
  });

  it('reads the walk by recency, and reads a small project\'s names itself rather than every project\'s trigrams', async () => {
    // Measured at pramana's size (benchmarks/results/files-search-*.json): SQLite took the name index for a
    // walk (2.3 s for a prefix 1.5M names share) and asked FTS5's index, which holds every project, from a
    // project of 20,000 files (150 ms each, 7.5 s across an organization).
    const store = await open();
    const { projectId } = await project(store);
    const small = await project(store, 'Small');
    for (const [id, count] of [[projectId, SCAN_MAX + 10], [small.projectId, 50]] as const) {
      const folders = new Folders(store.db, id, 'resource_data');
      const folder = await folders.ensure('frames');
      await putEntries(store.db, id, folder, Array.from({ length: count }, (_, i) => ({ name: `frame_${String(i).padStart(6, '0')}.png`, kind: 'file' as const, modified: 1_000 + i })));
    }
    if (store.db.dialect === 'sqlite') {
      expect(await explainSearch(store.db, projectId, 'frame_', 'walk')).toContain('idx_file_index_entries_recent');
      expect(await explainSearch(store.db, projectId, 'rame_0', 'candidates')).toContain('file_index_entries_fts');
      expect(await explainSearch(store.db, small.projectId, 'rame_0', 'candidates')).not.toContain('file_index_entries_fts');
    }
    // Either way the same rows, newest first.
    expect(paths((await find(store, small.projectId, 'rame_00004', { limit: 5 })).hits)).toEqual([...Array(5).keys()].map((i) => `frames/frame_0000${49 - i}.png`));
    const big = await find(store, projectId, 'rame_0', { limit: 3 });
    expect(big.hits.map((hit) => hit.modified)).toEqual([0, 1, 2].map((i) => 1_000 + SCAN_MAX + 9 - i));
    await store.close();
  });

  it('reads FTS5\'s index once for a search of many projects, each project then only its own rows of it', async () => {
    // Measured: an organization of 51 projects took 3.4 s on SQLite, each small project reading its 20,000 names through.
    const store = await open();
    const projects = [await project(store, 'A'), await project(store, 'B'), await project(store, 'C')];
    for (const [n, { projectId }] of projects.entries()) {
      const folder = await new Folders(store.db, projectId, 'resource_data').ensure(`reports/${n}`);
      await putEntries(store.db, projectId, folder, Array.from({ length: 30 }, (_, i) => ({ name: n === 2 ? `photo_${i}.jpg` : `q${i}-report.md`, kind: 'file' as const, modified: 1_000 + i })));
    }
    const shared = sharedTrigrams(store.db);
    const each = async (query: string, withShared: boolean) => Promise.all(projects.map(async ({ projectId }) => paths((await searchIndex(store.db, {
      projectId, organizationId: 'org_personal', areas: [{ place: 'resource_data', folder: '' }], query: normalQuery(query), limit: 50,
      ...(withShared && shared ? { shared } : {}) })).hits)));
    // The same answers either way: by name (substring) and by path.
    for (const query of ['eport.md', 'reports/1', 'zebra']) expect(await each(query, true)).toEqual(await each(query, false));
    expect((await each('eport.md', true)).map((found) => found.length)).toEqual([30, 30, 0]);
    if (store.db.dialect === 'sqlite') {
      expect(shared).toBeDefined();
      const byProject = await shared!.rows('file_index_entries', 'eport.md');
      expect([...byProject!.keys()].sort()).toEqual([projects[0]!.projectId, projects[1]!.projectId].sort());
      // A project reads only the rows the one read found for it, never its names through.
      const plan = await explainSearch(store.db, projects[2]!.projectId, 'eport.md', 'candidates', shared);
      expect(plan).toContain('json_each');
      expect(plan).not.toMatch(/SCAN e\b/);
    } else {
      expect(shared).toBeUndefined();
    }
    await store.close();
  });

  it('keeps long and odd paths, and a folder walk replaces what was there', async () => {
    const store = await open();
    const { projectId } = await project(store);
    const long = `${'deep/'.repeat(1400)}end`;
    await write(store, projectId, 'resource_data', 'r1', undefined, [{ path: `${long}/needle %_\\.txt`, op: 'add' }, { path: 'ünïcode Fïle.md', op: 'add' }]);
    expect(paths((await find(store, projectId, 'needle %_\\')).hits)).toEqual([`${long}/needle %_\\.txt`]);
    expect(paths((await find(store, projectId, 'needle', { areas: [{ place: 'resource_data', folder: long }] })).hits)).toHaveLength(1);
    expect(paths((await find(store, projectId, 'ÜNÏCODE')).hits)).toEqual(['ünïcode Fïle.md']);
    const folders = new Folders(store.db, projectId, 'resource_data');
    await putFolderListing(store.db, folders, '', { files: [{ name: 'fresh.md', kind: 'file' }], folders: [{ name: 'sub' }] });
    expect((await find(store, projectId, 'nicode')).hits).toEqual([]);
    expect(paths((await find(store, projectId, 'fresh')).hits)).toEqual(['fresh.md']);
    await store.close();
  });

  it('searches texts by their words within an organization, with the match marked, and queues text files at write time', async () => {
    const store = await open();
    const { projectId, organizationId } = await project(store);
    const source = (c: string) => `d-${c.repeat(64)}`;
    await write(store, projectId, 'resource_data', 'r1', undefined, [
      { path: 'docs/guide.md', op: 'add', contentId: 'a'.repeat(64), size: 100 },
      { path: 'docs/copy-of-guide.md', op: 'add', contentId: 'a'.repeat(64), size: 100 },
      { path: 'photo.jpg', op: 'add', contentId: 'b'.repeat(64), size: 100 }]);
    // Texts are read on the derivation queue, queued with the write at its priority: plain text's once for both copies of a file; a photo is OCR's.
    const blob = (c: string) => `g-${c.repeat(40)}`;
    await write(store, projectId, 'site', 'c1', undefined, [{ path: 'docs/guide.md', op: 'add', contentId: 'c'.repeat(40), size: 100 },
      { path: 'copy.md', op: 'add', contentId: 'c'.repeat(40), size: 100 }, { path: 'scan.png', op: 'add', contentId: 'e'.repeat(40), size: 100 }], { branch: 'main' });
    const texts = await deriveJobs(store.db, organizationId, [blob('c'), blob('e')], 'text');
    expect([...texts.keys()]).toEqual([blob('c')]);
    expect(texts.get(blob('c'))).toMatchObject({ organizationId, projectId, place: 'site', version: 'c1', priority: 0, state: 'queued' });
    expect([...(await deriveJobs(store.db, organizationId, [blob('c'), blob('e')], 'ocr')).keys()]).toEqual([blob('e')]);
    await putFileText(store.db, { organizationId, source: source('a'), extractor: 'text', text: 'How to configure the quantum flux capacitor safely.' });
    // Another organization's text with the same words is never searched.
    await putFileText(store.db, { organizationId: 'org_else', source: source('b'), extractor: 'text', text: 'quantum flux everywhere' });
    const found = await find(store, projectId, 'quantum flu', { contents: true, organizationId });
    expect(found.hits.map((hit) => [hit.tier, hit.name]).sort()).toEqual([['content', 'copy-of-guide.md'], ['content', 'guide.md']]);
    const parts = snippetParts(found.hits[0]!.snippet ?? '');
    expect(parts.filter((part) => part.match).map((part) => part.text.toLowerCase())).toEqual(expect.arrayContaining(['quantum']));
    // A file whose name matches is a name result, once.
    expect((await find(store, projectId, 'guide', { contents: true, organizationId })).hits.map((hit) => hit.tier)).toEqual(['prefix', 'substring']);
    expect((await find(store, projectId, 'quantum', { organizationId })).hits).toEqual([]);
    await store.close();
  });
  it('keeps each extractor\'s place in a feed, stamped with its row: what a release that knows only the shared place does to the row never makes an extractor skip a file', async () => {
    const store = await open();
    const db = store.db;
    const { projectId } = await project(store);
    const names = ['text', 'pdf', 'office', 'ocr'];
    const at = (modified: number, entry: string) => ({ modified, entry });
    const places = async () => { const feed = (await deriveFeed(db, projectId))!; return { state: feed.cursorsState, places: Object.fromEntries(await feedPlaces(db, feed, names)) }; };
    const write = async (fields: any) => { const read = (await deriveFeed(db, projectId))!; expect(await updateFeed(db, projectId, { fed: 1, read: 1, done: false, ...fields }, read)).toBe(true); };
    // What a release before the column does (src/store/file-search.ts before #1600): its restartFeed, noteFeeds and updateFeed leave `cursors` alone.
    const older = {
      restart: (now: number) => db.prepare("UPDATE file_text_feeds SET modified = -1, entry = '', done = 0, fed = 0, read = 0, updatedAt = ? WHERE projectId = ?").run(now, projectId),
      move: (modified: number, entry: string, done: boolean, now: number) =>
        db.prepare('UPDATE file_text_feeds SET modified = ?, entry = ?, done = ?, read = read + 1, updatedAt = ? WHERE projectId = ?').run(modified, entry, done ? 1 : 0, now, projectId),
    };
    await restartFeed(db, projectId, 'sig', 1);

    // This release: plain text, PDF and Office through, OCR held at the start (the shared place).
    await write({ modified: -1, entry: '', cursors: { text: 'done', pdf: 'done', office: 'done' }, updatedAt: 2 });
    expect(await places()).toEqual({ state: 'current', places: { text: 'done', pdf: 'done', office: 'done', ocr: at(-1, '') } });
    // A step that read the row before something changed it writes nothing (restarted meanwhile, or moved by another server).
    const before = (await deriveFeed(db, projectId))!;
    await restartFeed(db, projectId, 'sig', 3);
    expect(await updateFeed(db, projectId, { modified: 9, entry: 'fe_9', done: false, fed: 5, read: 5, updatedAt: 4 }, before)).toBe(false);
    expect((await deriveFeed(db, projectId))!).toMatchObject({ modified: -1, entry: '', fed: 0, updatedAt: 3 });

    // The older release restarts it (contents turned on again): every extractor from the start.
    await write({ modified: -1, entry: '', cursors: { text: 'done', pdf: 'done', office: 'done' }, updatedAt: 5 });
    await older.restart(6);
    expect(await places()).toEqual({ state: 'stale', places: { text: at(-1, ''), pdf: at(-1, ''), office: at(-1, ''), ocr: at(-1, '') } });

    // It moves the shared place on (it queued that range for every extractor): each extractor goes to the earlier of its own place and the new one;
    // OCR, at the old shared place (not named in `cursors`), keeps it; one ahead comes back.
    await write({ modified: 100, entry: 'fe_m', cursors: { text: 'done', pdf: at(300, 'fe_q') }, updatedAt: 7 });
    await older.move(200, 'fe_a', false, 8);
    expect(await places()).toEqual({ state: 'stale', places: { text: at(200, 'fe_a'), pdf: at(200, 'fe_a'), office: at(100, 'fe_m'), ocr: at(100, 'fe_m') } });
    // Same time, entries ordered as the index orders them.
    await write({ modified: 100, entry: 'fe_b', cursors: { ocr: at(100, 'fe_a') }, updatedAt: 9 });
    await older.move(100, 'fe_c', false, 10);
    expect((await places()).places).toEqual({ text: at(100, 'fe_b'), pdf: at(100, 'fe_b'), office: at(100, 'fe_b'), ocr: at(100, 'fe_a') });

    // It ends the feed while OCR is behind: still to run (this release never ends one with `cursors`), OCR from its own place, the others done.
    await write({ modified: 100, entry: 'fe_m', cursors: { text: 'done', pdf: 'done', office: 'done' }, updatedAt: 11 });
    await older.move(999, 'fe_z', true, 12);
    expect((await feedsToRun(db)).map((feed) => feed.projectId)).toEqual([projectId]);
    expect(await places()).toEqual({ state: 'stale', places: { text: 'done', pdf: 'done', office: 'done', ocr: at(100, 'fe_m') } });

    // Unreadable (cut short, a value of the wrong shape, no stamp): every extractor from the start; what was made is not queued again.
    for (const bad of ['{"ocr": [5, "fe_a"', '{"@": [1, "", 0, 1, 1, 1], "ocr": 7}', '{"ocr": [5, "fe_a"]}']) {
      await db.prepare('UPDATE file_text_feeds SET cursors = ? WHERE projectId = ?').run(bad, projectId);
      expect(await places()).toEqual({ state: 'unreadable', places: { text: at(-1, ''), pdf: at(-1, ''), office: at(-1, ''), ocr: at(-1, '') } });
      expect((await feedsToRun(db)).map((feed) => feed.projectId)).toEqual([projectId]);
    }

    // Ended by this release: no `cursors`, nothing more to run.
    const read = (await deriveFeed(db, projectId))!;
    expect(await updateFeed(db, projectId, { modified: 999, entry: 'fe_z', done: true, fed: 1, read: 1, updatedAt: 13 }, read)).toBe(true);
    expect((await deriveFeed(db, projectId))!.cursors).toBeUndefined();
    expect(await feedsToRun(db)).toEqual([]);
    await store.close();
  });
});

describe('the indexer\'s walk rate', () => {
  it('binds below what a walk reaches unthrottled, and holds a walk to it', async () => {
    const { DEFAULT_INDEX_RATE, FilesIndexer } = await import('../src/platform/files-search.js');
    // The default must be a limit a walk meets, else a backfill takes the database's whole share (the measured rates).
    const fs = await import('node:fs');
    const results = fs.readdirSync('benchmarks/results').filter((name) => /^files-search-backfill-.*\.json$/.test(name)).sort();
    const measured = JSON.parse(fs.readFileSync(`benchmarks/results/${results.at(-1)}`, 'utf8'));
    expect(DEFAULT_INDEX_RATE).toBeLessThan(Math.min(measured.postgres.filesPerSecond, measured.sqlite.filesPerSecond));
    // 120 rows at 50 a second: the third 50 waits for the next second.
    const indexer = new FilesIndexer({ rate: 50 } as any) as unknown as { pace(written: number): Promise<void> };
    const started = Date.now();
    for (let i = 0; i < 3; i++) await indexer.pace(40);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
});
