import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import {
  FILE_ACTIVITY_DOWN, FILE_ACTIVITY_TABLES, OPENS_PER_PERSON, addFileBookmark, fileBookmarks, fileHistory, insertFileActivity,
  projectActivity, projectDeletions, recentFiles, recordOpen, removeFileBookmark, FileBookmarkLimitError,
} from '../src/store/file-activity.js';
import { changesFromDiff, foldChanges, pathHash } from '../src/domain/file-activity.js';

/**
 * The file activity log, opened files and file bookmarks at the store (wiki
 * planned/files-drive D2, D7, D8): on SQLite and PostgreSQL alike.
 */

async function indexedColumns(store: Store, backend: string, table: string): Promise<Record<string, string[]>> {
  const db = store.db;
  const out: Record<string, string[]> = {};
  if (backend === 'PostgreSQL') {
    const rows = await db.prepare(`SELECT ic.relname AS name, i.indexprs IS NOT NULL AS expr, array_to_string(ARRAY(
        SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.n), ',') AS cols
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE c.relname = ? AND c.relnamespace = current_schema()::regnamespace`).all(table) as Array<{ name: string; expr: boolean; cols: string }>;
    for (const row of rows) out[row.name] = [...(row.cols ? row.cols.split(',') : []), ...(row.expr ? ['(expression)'] : [])];
  } else {
    const indexes = await db.prepare('SELECT name FROM pragma_index_list(?)').all(table) as Array<{ name: string }>;
    for (const { name } of indexes) {
      const cols = await db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name) as Array<{ name: string | null }>;
      out[name] = cols.map((col) => col.name ?? '(expression)');
    }
  }
  return out;
}

async function tables(store: Store, backend: string): Promise<string[]> {
  return (await store.db.prepare(backend === 'PostgreSQL'
    ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
    : "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
    // Trash's own tables come and go with their own migration (file-trash-store.test.ts).
    .filter((name) => name.startsWith('file_') && !name.startsWith('file_trash'));
}

async function withData(store: Store) {
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Drive');
  const attachment = await store.createResourceAttachment({ id: 'resource_photos', organizationId: project.organizationId!, projectId: project.id,
    name: 'photos', driver: 'volume@1', target: { kind: 'path', path: 'photos' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
    publish: 'review' });
  const revision = (base: string | undefined, n: number) => ({ attachmentId: attachment.id, parentRevisionId: base, engine: 'restic@1',
    sealedRef: JSON.stringify({ snapshot: `${String(n).padStart(2, '0')}${'a'.repeat(62)}` }), rootDigest: `digest-${n}`, bytes: n, files: n });
  return { project, attachment, revision };
}

describe.each(storeBackends)('file activity store ($name)', ({ name, open }) => {
  it('makes its tables on boot, indexes only hashed paths, and goes back down and up again', async () => {
    const store = await open();
    expect((await tables(store, name)).sort()).toEqual(['file_activity', 'file_bookmarks', 'file_opens']);
    const activity = await indexedColumns(store, name, 'file_activity');
    const columns = Object.values(activity);
    expect(columns).toContainEqual(['projectId', 'place', 'pathHash', 'at']);
    expect(columns).toContainEqual(['actor', 'at']);
    expect(columns).toContainEqual(['projectId', 'op', 'at', 'id']);
    for (const indexed of [...columns, ...Object.values(await indexedColumns(store, name, 'file_opens')), ...Object.values(await indexedColumns(store, name, 'file_bookmarks'))])
      expect(indexed).not.toContain('path');
    // Down: everything it made is gone; up again: as before, and usable.
    await store.db.exec(FILE_ACTIVITY_DOWN);
    expect(await tables(store, name)).toEqual([]);
    await store.db.exec(FILE_ACTIVITY_TABLES);
    expect((await tables(store, name)).sort()).toEqual(['file_activity', 'file_bookmarks', 'file_opens']);
    expect(await insertFileActivity(store.db, { projectId: 'p', place: 'repo', version: 'c1', at: 1, actor: 'user:a', via: 'files',
      changes: [{ path: 'a.txt', op: 'add', contentId: 'blob', size: 3 }] })).toBe(1);
    await store.close();
  });

  it('writes a data version\'s rows in the transaction that makes it current, and none when the swap fails', async () => {
    const store = await open();
    const { attachment, revision } = await withData(store);
    const first = await store.saveAndPromoteResourceRevision(revision(undefined, 1), undefined,
      { actor: 'user:owner', via: 'files', changes: [{ path: 'a.jpg', op: 'add', contentId: 'c1', size: 10 }, { path: 'trip', op: 'add', kind: 'folder' }] });
    const rows = await fileHistory(store.db, attachment.projectId, attachment.id, 'a.jpg', { limit: 10 });
    expect(rows).toEqual([expect.objectContaining({ place: 'resource_photos', path: 'a.jpg', op: 'add', kind: 'file', version: first.id, contentId: 'c1', size: 10,
      actor: 'user:owner', via: 'files', at: first.createdAt })]);
    expect(rows[0]!.previousVersion).toBeUndefined();
    // A save against a version that is no longer current: neither the revision nor its rows.
    await expect(store.saveAndPromoteResourceRevision(revision('stale', 2), 'stale',
      { actor: 'user:owner', via: 'files', changes: [{ path: 'b.jpg', op: 'add', contentId: 'c2', size: 1 }] })).rejects.toThrow(/baseline changed/);
    expect(await fileHistory(store.db, attachment.projectId, attachment.id, 'b.jpg', { limit: 10 })).toEqual([]);
    expect((await store.listResourceRevisions(attachment.id)).length).toBe(1);
    // A publication's promote carries them too; a retried one adds nothing twice.
    const second = await store.saveResourceRevision(revision(first.id, 3));
    const activity = { actor: 'task:t1', via: 'task' as const, changes: [{ path: 'a.jpg', op: 'move' as const, fromPath: 'old/a.jpg' }, { path: 'trip', op: 'delete' as const, kind: 'folder' as const }] };
    await store.promoteResourceRevision(attachment.id, second.id, first.id, activity);
    expect(await insertFileActivity(store.db, { projectId: attachment.projectId, place: attachment.id, version: second.id, at: 5, actor: 'task:t1', via: 'task', changes: activity.changes })).toBe(0);
    const history = await fileHistory(store.db, attachment.projectId, attachment.id, 'a.jpg', { limit: 10 });
    expect(history.map((row) => [row.op, row.fromPath ?? '', row.previousVersion ?? ''])).toEqual([['move', 'old/a.jpg', first.id], ['add', '', '']]);
    expect((await projectDeletions(store.db, attachment.projectId, { limit: 10 })).map((row) => [row.path, row.kind])).toEqual([['trip', 'folder']]);
    // Deleting the resource takes its history with it.
    await store.deleteResourceAttachment(attachment.id);
    expect((await projectActivity(store.db, attachment.projectId, { limit: 10 })).rows).toEqual([]);
    await store.close();
  });

  it('refuses a change with no author and paths that leave the place', async () => {
    const store = await open();
    const { attachment, revision } = await withData(store);
    await expect(store.saveAndPromoteResourceRevision(revision(undefined, 1), undefined, { changes: [{ path: 'a', op: 'add' }] })).rejects.toThrow(/who made the change/);
    expect(await store.listResourceRevisions(attachment.id)).toEqual([]);
    await store.saveAndPromoteResourceRevision(revision(undefined, 1), undefined,
      { actor: 'user:owner', changes: [{ path: '../escape', op: 'add' }, { path: '/./ok//x', op: 'add' }] });
    expect((await projectActivity(store.db, attachment.projectId, { limit: 10 })).rows.map((row) => row.path)).toEqual(['ok/x']);
    await store.close();
  });

  it('keeps any path, however long or strange, and finds a file\'s and a folder\'s history', async () => {
    const store = await open();
    const long = `${'深'.repeat(1500)}/${'x'.repeat(3000)}.txt`; // ~7.5 KB of UTF-8: past any B-tree key
    const odd = 'a b/%_\\[x]\'"/é́.txt';
    for (const [i, path] of [long, odd, 'docs/a.md', 'docs/sub/b.md', 'other/c.md'].entries())
      await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: `c${i}`, at: 100 + i, actor: 'user:a', via: 'files', changes: [{ path, op: 'add' }] });
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c9', at: 200, actor: 'user:b', via: 'files', changes: [{ path: 'elsewhere/a.md', op: 'move', fromPath: 'docs/a.md' }] });
    expect((await fileHistory(store.db, 'p1', 'repo', long, { limit: 5 }))[0]!.path).toBe(long);
    expect((await fileHistory(store.db, 'p1', 'repo', odd, { limit: 5 }))[0]!.path).toBe(odd);
    const docs = await projectActivity(store.db, 'p1', { limit: 10, place: 'repo', folder: 'docs' });
    // Inside it, and what moved out of it.
    expect(docs.rows.map((row) => row.path)).toEqual(['elsewhere/a.md', 'docs/sub/b.md', 'docs/a.md']);
    const paged = await projectActivity(store.db, 'p1', { limit: 2 });
    expect(paged.rows.length).toBe(2);
    expect((await projectActivity(store.db, 'p1', { limit: 10, before: paged.next })).rows.length).toBe(4);
    await store.close();
  });

  it(`keeps each person's newest ${OPENS_PER_PERSON} opened files, one row per file`, async () => {
    const store = await open();
    for (let i = 0; i < OPENS_PER_PERSON + 20; i++) await recordOpen(store.db, { personId: 'user:a', projectId: 'p', place: 'repo', path: `f${i}`, at: 1_000 + i });
    await recordOpen(store.db, { personId: 'user:a', projectId: 'p', place: 'repo', path: 'f519', at: 9_999 });
    await recordOpen(store.db, { personId: 'user:b', projectId: 'p', place: 'repo', path: 'f0', at: 1 });
    const counts = await store.db.prepare('SELECT personId, COUNT(*) AS n, MIN(at) AS oldest FROM file_opens GROUP BY personId ORDER BY personId').all() as Array<{ personId: string; n: number; oldest: number }>;
    expect(counts.map((row) => [row.personId, Number(row.n), Number(row.oldest)])).toEqual([['user:a', OPENS_PER_PERSON, 1_020], ['user:b', 1, 1]]);
    await store.close();
  });

  it('pages Recent newest first, each file once at its newest touch, never splitting a batch of one moment', async () => {
    const store = await open();
    // A batch of 30 files uploaded at one moment.
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c1', at: 1_000, actor: 'user:a', via: 'files',
      changes: Array.from({ length: 30 }, (_, i) => ({ path: `batch/${String(i).padStart(2, '0')}.jpg`, op: 'add' as const, size: i })) });
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c1', at: 1_000, actor: 'user:a', via: 'files', changes: [{ path: 'batch', op: 'add', kind: 'folder' }] });
    // Opened later: shown once, as opened, at the open.
    await recordOpen(store.db, { personId: 'user:a', projectId: 'p1', place: 'repo', path: 'batch/05.jpg', at: 2_000 });
    // Someone else changed it afterwards: Recent says who last changed it.
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c2', at: 2_500, actor: 'task:t9', via: 'task', changes: [{ path: 'batch/05.jpg', op: 'change', size: 99 }] });
    // Deleted by someone: not in Recent any more.
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c3', at: 3_000, actor: 'user:b', via: 'files', changes: [{ path: 'batch/07.jpg', op: 'delete' }] });
    // Another project the reader cannot read, and another person's opens.
    await recordOpen(store.db, { personId: 'user:a', projectId: 'secret', place: 'repo', path: 'x', at: 5_000 });
    await recordOpen(store.db, { personId: 'user:b', projectId: 'p1', place: 'repo', path: 'theirs', at: 5_000 });
    const seen: string[] = [];
    let after;
    let pages = 0;
    do {
      const page = await recentFiles(store.db, 'user:a', { projects: ['p1'], limit: 7, ...(after ? { after } : {}) });
      seen.push(...page.rows.map((row) => `${row.path}:${row.did}`));
      if (page.rows[0]?.path === 'batch/05.jpg') expect(page.rows[0].last).toEqual(expect.objectContaining({ actor: 'task:t9', op: 'change', size: 99 }));
      after = page.next;
      expect(++pages).toBeLessThan(10);
    } while (after);
    expect(seen[0]).toBe('batch/05.jpg:opened');
    expect(seen.length).toBe(29);
    expect(new Set(seen).size).toBe(29);
    expect(seen).not.toContain('batch/07.jpg:changed');
    expect(seen.filter((row) => row.startsWith('batch/05'))).toEqual(['batch/05.jpg:opened']);
    // The readable filter drops a place without saying anything about it.
    const filtered = await recentFiles(store.db, 'user:a', { projects: ['p1'], limit: 50, readable: (_project, place) => place !== 'repo' });
    expect(filtered.rows).toEqual([]);
    await store.close();
  });

  it('stops at the bookmark limit and keeps one per path', async () => {
    const store = await open();
    const max = 5;
    for (let i = 0; i < max; i++) expect((await addFileBookmark(store.db, { projectId: 'p', place: 'repo', path: `f${i}`, kind: 'file', createdBy: 'user:a', createdAt: i }, max)).created).toBe(true);
    expect((await addFileBookmark(store.db, { projectId: 'p', place: 'repo', path: 'f1', kind: 'file', createdBy: 'user:b', createdAt: 99 }, max)).row.createdBy).toBe('user:a');
    await expect(addFileBookmark(store.db, { projectId: 'p', place: 'repo', path: 'f9', kind: 'file', createdBy: 'user:a', createdAt: 9 }, max)).rejects.toBeInstanceOf(FileBookmarkLimitError);
    expect((await removeFileBookmark(store.db, 'p', 'repo', 'f0'))?.path).toBe('f0');
    expect(await removeFileBookmark(store.db, 'p', 'repo', 'f0')).toBeUndefined();
    expect((await fileBookmarks(store.db, 'p')).map((row) => row.path)).toEqual(['f4', 'f3', 'f2', 'f1']);
    await store.close();
  });

  it('deletes a project\'s rows with the project', async () => {
    const store = await open();
    await store.claimPersonalOrganization('owner');
    const project = await store.createProject('Gone');
    await insertFileActivity(store.db, { projectId: project.id, place: 'repo', version: 'c', at: 1, actor: 'user:a', via: 'files', changes: [{ path: 'a', op: 'add' }] });
    await recordOpen(store.db, { personId: 'user:a', projectId: project.id, place: 'repo', path: 'a', at: 1 });
    await addFileBookmark(store.db, { projectId: project.id, place: 'repo', path: 'a', kind: 'file', createdBy: 'user:a', createdAt: 1 });
    await store.deleteProject(project.id);
    for (const table of ['file_activity', 'file_opens', 'file_bookmarks'])
      expect(Number((await store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)).toBe(0);
    await store.close();
  });
});

describe('the changes a version made, from its tree diff', () => {
  const file = (identity: string, size = 1) => ({ type: 'file' as const, identity, size });
  const dir = (tree: string) => ({ type: 'dir' as const, tree });
  it('is one row for a deleted folder, one move for a renamed file or folder, and every file of a new folder', () => {
    const changes = changesFromDiff([
      { path: 'gone', op: 'delete', before: dir('t1') }, { path: 'gone/a', op: 'delete', before: file('x') },
      { path: 'new', op: 'add', after: dir('t2') }, { path: 'new/b', op: 'add', after: file('y', 5) },
      { path: 'old-name.txt', op: 'delete', before: file('z') }, { path: 'renamed.txt', op: 'add', after: file('z', 3) },
      { path: 'photos', op: 'delete', before: dir('t3') }, { path: 'photos/p.jpg', op: 'delete', before: file('p') },
      { path: 'trips/photos', op: 'add', after: dir('t3') }, { path: 'trips/photos/p.jpg', op: 'add', after: file('p') },
      { path: 'edited', op: 'change', before: file('e1'), after: file('e2', 9) },
      { path: 'link', op: 'add', after: { type: 'symlink' } },
    ].sort((a, b) => (a.path < b.path ? -1 : 1)) as any);
    expect(changes).toEqual([
      { path: 'edited', op: 'change', kind: 'file', contentId: 'e2', size: 9 },
      { path: 'gone', op: 'delete', kind: 'folder' },
      { path: 'link', op: 'add', kind: 'link' },
      { path: 'new', op: 'add', kind: 'folder' },
      { path: 'new/b', op: 'add', kind: 'file', contentId: 'y', size: 5 },
      { path: 'renamed.txt', op: 'move', fromPath: 'old-name.txt', kind: 'file', contentId: 'z', size: 3 },
      { path: 'trips/photos', op: 'move', fromPath: 'photos', kind: 'folder' },
    ]);
  });

  it('leaves two copies of one file and one deletion as what they are', () => {
    const changes = changesFromDiff([{ path: 'a', op: 'delete', before: file('same') }, { path: 'b', op: 'add', after: file('same') }, { path: 'c', op: 'add', after: file('same') }] as any);
    expect(changes.map((change) => change.op)).toEqual(['delete', 'add', 'add']);
  });

  it('folds a change too large to list into its folders', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ path: `big/${i % 5}/f${i}`, op: 'add' as const }));
    const folded = foldChanges([...many, { path: 'top.txt', op: 'change' as const }], 10);
    expect(folded).toEqual([...[0, 1, 2, 3, 4].map((i) => ({ path: `big/${i}`, op: 'add', kind: 'folder' })), { path: 'top.txt', op: 'change' }]);
    expect(foldChanges(many, 3)).toEqual([{ path: 'big', op: 'add', kind: 'folder' }]);
  });

  it('hashes paths to a fixed, small key', () => {
    expect(pathHash('x'.repeat(10_000))).toMatch(/^[0-9a-f]{32}$/);
  });
});
