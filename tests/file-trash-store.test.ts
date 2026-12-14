import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { fileHistory, insertFileActivity } from '../src/store/file-activity.js';
import {
  FILE_TRASH_DOWN, FILE_TRASH_TABLES, TRASH_MS, emptyTrash, fileHistoryAfter, existingRevisions, leaveTrash, returnToTrash, trashCandidates, trashRows, undoEmptyTrash,
} from '../src/store/file-trash.js';
import { changesFromDiff } from '../src/domain/file-activity.js';

/**
 * Trash and Versions at the store (wiki planned/files-drive D3, D4): the
 * deletions Trash lists, what takes one out of it (restore, Delete forever,
 * Empty) and how each is undone — on SQLite and PostgreSQL alike.
 */

async function tables(store: Store, backend: string): Promise<string[]> {
  return (await store.db.prepare(backend === 'PostgreSQL'
    ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
    : "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name).filter((name) => name.startsWith('file_trash'));
}

const DAY = 24 * 60 * 60 * 1000;

async function withData(store: Store) {
  await store.claimPersonalOrganization('owner');
  const project = await store.createProject('Drive');
  const attachment = await store.createResourceAttachment({ id: 'resource_photos', organizationId: project.organizationId!, projectId: project.id,
    name: 'photos', driver: 'volume@1', target: { kind: 'path', path: 'photos' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
    publish: 'review' });
  let n = 0;
  const revision = (base: string | undefined) => ({ attachmentId: attachment.id, parentRevisionId: base, engine: 'restic@1',
    sealedRef: JSON.stringify({ snapshot: `${String(++n).padStart(2, '0')}${'a'.repeat(62)}` }), rootDigest: `digest-${n}`, bytes: n, files: n });
  return { project, attachment, revision };
}

describe.each(storeBackends)('file trash store ($name)', ({ name, open }) => {
  it('makes its tables on boot, and goes back down and up again', async () => {
    const store = await open();
    expect((await tables(store, name)).sort()).toEqual(['file_trash_emptied', 'file_trash_exits']);
    await store.db.exec(FILE_TRASH_DOWN);
    expect(await tables(store, name)).toEqual([]);
    await store.db.exec(FILE_TRASH_TABLES);
    expect((await tables(store, name)).sort()).toEqual(['file_trash_emptied', 'file_trash_exits']);
    await store.close();
  });

  it('lists deletions newest first while their previous version exists, and leaves Trash with the version that restores it', async () => {
    const store = await open();
    const { project, attachment, revision } = await withData(store);
    const v1 = await store.saveAndPromoteResourceRevision(revision(undefined), undefined,
      { actor: 'user:owner', changes: [{ path: 'a.jpg', op: 'add', contentId: 'c1', size: 10 }, { path: 'trip/b.jpg', op: 'add', contentId: 'c2', size: 20 }] });
    const v2 = await store.saveAndPromoteResourceRevision(revision(v1.id), v1.id,
      { actor: 'user:owner', changes: [{ path: 'a.jpg', op: 'delete', kind: 'file', size: 10 }, { path: 'trip', op: 'delete', kind: 'folder', size: 20 }] });
    const places = { data: [attachment.id], git: [] };
    const listed = await trashRows(store.db, project.id, { places, since: 0, limit: 10 });
    // One version's deletions share its moment (their order within it is by id: stable, not meaningful).
    expect(listed.rows.map((row) => [row.path, row.kind, row.size, row.previousVersion]).sort()).toEqual([['a.jpg', 'file', 10, v1.id], ['trip', 'folder', 20, v1.id]]);
    expect(listed.rows.every((row) => row.at === v2.createdAt)).toBe(true);
    // A deletion keeps its size but names no content.
    expect(listed.rows[0]!.contentId).toBeUndefined();
    // Another place's, or a reader who may see none: nothing.
    expect((await trashRows(store.db, project.id, { places: { data: ['resource_other'], git: [] }, since: 0, limit: 10 })).rows).toEqual([]);
    expect((await trashRows(store.db, project.id, { places: { data: [], git: [] }, since: 0, limit: 10 })).rows).toEqual([]);
    // Older than the 30 days: gone from Trash.
    expect((await trashRows(store.db, project.id, { places, since: v2.createdAt + 1, limit: 10 })).rows).toEqual([]);

    // Restored: out of Trash in the transaction of the version that restores it; a failed swap restores nothing.
    const trip = listed.rows.find((row) => row.path === 'trip'), a = listed.rows.find((row) => row.path === 'a.jpg');
    await expect(store.saveAndPromoteResourceRevision(revision(v1.id), v1.id,
      { actor: 'user:owner', changes: [{ path: 'trip', op: 'add', kind: 'folder' }], restores: [{ id: trip!.id, path: 'trip' }] })).rejects.toThrow(/baseline changed/);
    expect((await trashRows(store.db, project.id, { places, since: 0, limit: 10 })).rows.length).toBe(2);
    const v3 = await store.saveAndPromoteResourceRevision(revision(v2.id), v2.id,
      { actor: 'user:owner', changes: [{ path: 'trip', op: 'add', kind: 'folder' }], restores: [{ id: trip!.id, path: 'trip' }] });
    expect((await trashRows(store.db, project.id, { places, since: 0, limit: 10 })).rows.map((row) => row.path)).toEqual(['a.jpg']);
    expect((await trashCandidates(store.db, project.id, [trip!.id, a!.id])).map((one) => [one.row.path, one.out ?? 'in']).sort())
      .toEqual([['a.jpg', 'in'], ['trip', 'restored']]);
    // Undo of Delete forever never brings back what was restored.
    expect(await returnToTrash(store.db, project.id, [trip!.id])).toBe(0);

    // Delete forever: out now, back with the undo; recorded once.
    const exit = { activityId: a!.id, projectId: project.id, place: attachment.id, how: 'deleted' as const, at: Date.now(), actor: 'user:owner' };
    expect(await leaveTrash(store.db, [exit, exit])).toBe(1);
    expect((await trashRows(store.db, project.id, { places, since: 0, limit: 10 })).rows).toEqual([]);
    expect(await returnToTrash(store.db, project.id, [a!.id])).toBe(1);
    expect((await trashRows(store.db, project.id, { places, since: 0, limit: 10 })).rows.map((row) => row.path)).toEqual(['a.jpg']);

    // The version before the delete expires (retention deletes its row): the item is no longer in Trash, and no version holds it.
    expect(await existingRevisions(store.db, [v1.id, v2.id, v3.id, 'nope'])).toEqual(new Set([v1.id, v2.id, v3.id]));
    await store.db.prepare('DELETE FROM resource_revisions WHERE id = ?').run(v1.id);
    expect((await trashRows(store.db, project.id, { places, since: 0, limit: 10 })).rows).toEqual([]);
    expect(await existingRevisions(store.db, [v1.id])).toEqual(new Set());
    await store.close();
  });

  it('keeps Git deletions for 30 days, pages through one moment of many deletions, and empties per place with an undo', async () => {
    const store = await open();
    const now = Date.now();
    // 30 files deleted by one commit (one moment), one by an older commit, one 40 days ago.
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c2', previousVersion: 'c1', at: now - 1000, actor: 'user:a', via: 'files',
      changes: Array.from({ length: 30 }, (_, i) => ({ path: `docs/f${String(i).padStart(2, '0')}.md`, op: 'delete' as const, size: i })) });
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c1', previousVersion: 'c0', at: now - 2000, actor: 'user:a', via: 'files',
      changes: [{ path: 'old.md', op: 'delete' }, { path: 'kept.md', op: 'change', contentId: 'x' }] });
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c0', at: now - 40 * DAY, actor: 'user:a', via: 'files', changes: [{ path: 'ancient.md', op: 'delete' }] });
    await insertFileActivity(store.db, { projectId: 'p1', place: 'wiki', version: 'w1', previousVersion: 'w0', at: now - 500, actor: 'user:a', via: 'files', changes: [{ path: 'page.md', op: 'delete' }] });
    const places = { data: [], git: ['repo', 'wiki'] };
    const seen: string[] = [];
    let after;
    for (let page = 0; page < 10; page++) {
      const answer = await trashRows(store.db, 'p1', { places, since: now - TRASH_MS, limit: 7, ...(after ? { after } : {}) });
      seen.push(...answer.rows.map((row) => row.path));
      if (!answer.next) break;
      after = answer.next;
    }
    expect(seen.length).toBe(32);
    expect(new Set(seen).size).toBe(32);
    expect(seen[0]).toBe('page.md');
    expect(seen.at(-1)).toBe('old.md');
    expect(seen).not.toContain('ancient.md');
    expect((await trashRows(store.db, 'p1', { places: { data: [], git: ['repo'] }, since: now - TRASH_MS, limit: 50 })).rows.length).toBe(31);

    // Empty one place: its deletions up to then are out; the other's stay; the undo puts them back.
    const emptied = await emptyTrash(store.db, 'p1', ['repo'], now, 'user:a', now);
    expect((await trashRows(store.db, 'p1', { places, since: now - TRASH_MS, limit: 50 })).rows.map((row) => row.path)).toEqual(['page.md']);
    expect((await trashCandidates(store.db, 'p1', [(await trashRows(store.db, 'p1', { places, since: 0, limit: 1 })).rows[0]!.id])).map((one) => one.out)).toEqual([undefined]);
    // A deletion after the Empty shows.
    await insertFileActivity(store.db, { projectId: 'p1', place: 'repo', version: 'c3', previousVersion: 'c2', at: now + 10, actor: 'user:a', via: 'files', changes: [{ path: 'new.md', op: 'delete' }] });
    expect((await trashRows(store.db, 'p1', { places, since: now - TRASH_MS, limit: 50 })).rows.map((row) => row.path)).toEqual(['new.md', 'page.md']);
    // Emptied twice, undone twice: as before either.
    const again = await emptyTrash(store.db, 'p1', ['repo'], now + 20, 'user:a', now + 20);
    expect((await trashRows(store.db, 'p1', { places, since: now - TRASH_MS, limit: 50 })).rows.map((row) => row.path)).toEqual(['page.md']);
    expect(await undoEmptyTrash(store.db, 'p1', again)).toBe(1);
    expect((await trashRows(store.db, 'p1', { places, since: now - TRASH_MS, limit: 50 })).rows.map((row) => row.path)).toEqual(['new.md', 'page.md']);
    expect(await undoEmptyTrash(store.db, 'p1', emptied)).toBe(1);
    expect((await trashRows(store.db, 'p1', { places, since: now - TRASH_MS, limit: 50 })).rows.length).toBe(33);
    // An undo of an Empty already undone does nothing.
    expect(await undoEmptyTrash(store.db, 'p1', emptied)).toBe(0);
    await store.close();
  });

  it('pages a file\'s versions by (moment, id): versions of one millisecond are never lost between pages', async () => {
    const store = await open();
    for (let i = 0; i < 30; i++)
      await insertFileActivity(store.db, { projectId: 'p1', place: 'data', version: `v${i}`, at: 1_000 + Math.floor(i / 10), actor: 'user:a', via: 'files',
        changes: [{ path: 'report.xlsx', op: 'change', contentId: `c${i}`, size: i }] });
    const seen: string[] = [];
    let below: { at: number; id?: string } = { at: Number.MAX_SAFE_INTEGER };
    for (let page = 0; page < 10; page++) {
      const rows = await fileHistoryAfter(store.db, 'p1', 'data', 'report.xlsx', below, 7);
      seen.push(...rows.map((row) => row.version));
      if (rows.length < 7) break;
      below = { at: rows.at(-1)!.at, id: rows.at(-1)!.id };
    }
    expect(seen.length).toBe(30);
    expect(new Set(seen).size).toBe(30);
    await store.close();
  });

  it('takes its records with the project and with the place', async () => {
    const store = await open();
    const { project, attachment, revision } = await withData(store);
    const v1 = await store.saveAndPromoteResourceRevision(revision(undefined), undefined, { actor: 'user:owner', changes: [{ path: 'a', op: 'add', contentId: 'c' }] });
    await store.saveAndPromoteResourceRevision(revision(v1.id), v1.id, { actor: 'user:owner', changes: [{ path: 'a', op: 'delete' }] });
    const [row] = (await trashRows(store.db, project.id, { places: { data: [attachment.id], git: [] }, since: 0, limit: 5 })).rows;
    await leaveTrash(store.db, [{ activityId: row!.id, projectId: project.id, place: attachment.id, how: 'deleted', at: 1, actor: 'user:owner' }]);
    await emptyTrash(store.db, project.id, [attachment.id], 5, 'user:owner', 5);
    await store.deleteResourceAttachment(attachment.id);
    for (const table of ['file_trash_exits', 'file_trash_emptied'])
      expect(Number((await store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)).toBe(0);
    await store.close();
  });
});

describe('a deletion\'s size', () => {
  it('is kept from the tree diff for a deleted file', () => {
    expect(changesFromDiff([{ path: 'a.txt', op: 'delete', before: { type: 'file', size: 42, identity: 'x' } }]))
      .toEqual([{ path: 'a.txt', op: 'delete', kind: 'file', size: 42 }]);
  });
  void fileHistory;
});
