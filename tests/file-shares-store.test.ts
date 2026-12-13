import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import {
  claimEmailGrants, createFileLink, deleteFileGrant, deleteFileLink, fileGrantsAt, fileLinkAt, fileLinkById, fileLinksAt, granteeProjectGrants,
  migrateFileShares, projectFileLinks, putFileGrant, revertFileShares, sharedWith, updateFileGrant, updateFileLink,
} from '../src/store/file-shares.js';

/**
 * Sharing a project's files at the store (wiki planned/files-drive D11;
 * features/project-files § Sharing): people's grants, link kinds with expiry,
 * Shared with me, and the migration of the old public links both ways — on
 * SQLite and PostgreSQL alike.
 */

async function indexedColumns(store: Store, backend: string, table: string): Promise<string[][]> {
  const db = store.db;
  if (backend === 'PostgreSQL') {
    const rows = await db.prepare(`SELECT array_to_string(ARRAY(
        SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.n), ',') AS cols
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid WHERE c.relname = ? AND c.relnamespace = current_schema()::regnamespace`).all(table) as Array<{ cols: string }>;
    return rows.map((row) => row.cols.split(','));
  }
  const out: string[][] = [];
  for (const { name } of await db.prepare('SELECT name FROM pragma_index_list(?)').all(table) as Array<{ name: string }>)
    out.push((await db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name) as Array<{ name: string }>).map((col) => col.name));
  return out;
}

async function tables(store: Store, backend: string): Promise<string[]> {
  return (await store.db.prepare(backend === 'PostgreSQL'
    ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
    : "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
    .filter((name) => name === 'file_grants' || name === 'file_links').sort();
}

const grant = (over: Partial<Parameters<typeof putFileGrant>[1]> = {}) => ({ projectId: 'p1', organizationId: 'o1', path: 'site/docs', kind: 'folder' as const,
  grantee: 'user:bob', access: 'read' as const, data: true, createdBy: 'user:alice', at: 1_000, ...over });

describe.each(storeBackends)('file sharing store ($name)', ({ name, open }) => {
  it('makes its tables on boot, indexes only hashed paths, and goes back down (snapshot links into the old records) and up again', async () => {
    const store = await open();
    expect(await tables(store, name)).toEqual(['file_grants', 'file_links']);
    const grantIndexes = await indexedColumns(store, name, 'file_grants');
    expect(grantIndexes).toContainEqual(['grantee', 'projectId']);
    expect(grantIndexes).toContainEqual(['grantee', 'createdAt', 'id']);
    expect(grantIndexes).toContainEqual(['projectId', 'pathHash', 'grantee']);
    for (const columns of [...grantIndexes, ...await indexedColumns(store, name, 'file_links')]) expect(columns).not.toContain('path');
    // Links of each kind, one with an expiry passed, and a grant.
    const pins = { repositories: { 'git@github.com:acme/site.git': 'c'.repeat(40) }, data: { res_1: 'rev_1' } };
    const snapshot = (await createFileLink(store.db, { projectId: 'p1', path: 'site/docs', kind: 'snapshot', nodeKind: 'directory', pins, data: true, createdAt: 5, createdBy: 'user:alice' })).link;
    await createFileLink(store.db, { projectId: 'p1', path: 'site/old', kind: 'snapshot', nodeKind: 'directory', pins, data: true, createdAt: 6, expiresAt: 10 });
    await createFileLink(store.db, { projectId: 'p1', path: 'site/docs', kind: 'latest', nodeKind: 'directory', data: true, createdAt: 7 });
    await putFileGrant(store.db, grant());
    // Down: the previous release's records hold the snapshot link that has not expired (same id: its URL keeps working).
    await revertFileShares(store.db, store, 100);
    expect(await tables(store, name)).toEqual([]);
    expect(await store.kvGet(`file-share-index:p1:site/docs`)).toBe(snapshot.id);
    expect(JSON.parse((await store.kvGet(`file-share:${snapshot.id}`))!)).toEqual({ id: snapshot.id, projectId: 'p1', path: 'site/docs', kind: 'directory', pins,
      createdAt: 5, createdBy: 'user:alice' });
    expect(await store.kvGet('file-share-index:p1:site/old')).toBeUndefined();
    // Up again: the old records move into the table with their ids, and leave nothing behind.
    await migrateFileShares(store.db, store);
    expect(await tables(store, name)).toEqual(['file_grants', 'file_links']);
    expect(await fileLinkById(store.db, snapshot.id)).toEqual({ id: snapshot.id, projectId: 'p1', path: 'site/docs', kind: 'snapshot', nodeKind: 'directory', pins,
      data: true, createdAt: 5, createdBy: 'user:alice' });
    expect(await store.kvGet(`file-share-index:p1:site/docs`)).toBeUndefined();
    expect(await store.kvGet(`file-share:${snapshot.id}`)).toBeUndefined();
    // Running it again does nothing more.
    await migrateFileShares(store.db, store);
    expect((await projectFileLinks(store.db, 'p1')).map((link) => link.id)).toEqual([snapshot.id]);
    await store.close();
  });

  it('moves public links made before it into file_links on the first boot', async () => {
    const store = await open();
    await revertFileShares(store.db, store);
    const legacy = { id: 'L'.repeat(43), projectId: 'p9', path: 'a/b', kind: 'file', pins: { repositories: {}, data: {} }, createdAt: 42 };
    await store.kvSet(`file-share:${legacy.id}`, JSON.stringify(legacy));
    await store.kvSet('file-share-index:p9:a/b', legacy.id);
    await migrateFileShares(store.db, store);
    expect(await fileLinkAt(store.db, 'p9', 'a/b', 'snapshot')).toEqual(expect.objectContaining({ id: legacy.id, kind: 'snapshot', nodeKind: 'file', createdAt: 42 }));
    await store.close();
  });

  it('keeps one grant per path and person, decides expiry when read, and lists Shared with me newest first by pages', async () => {
    const store = await open();
    const first = await putFileGrant(store.db, grant());
    expect(first.created).toBe(true);
    // Sharing again with the same person changes how; it is still one grant.
    const again = await putFileGrant(store.db, grant({ access: 'write', expiresAt: 5_000, at: 2_000 }));
    expect(again).toEqual({ created: false, grant: expect.objectContaining({ id: first.grant.id, access: 'write', expiresAt: 5_000, createdAt: 1_000, updatedAt: 2_000 }) });
    await putFileGrant(store.db, grant({ path: 'site/src/app.ts', kind: 'file', at: 3_000 }));
    await putFileGrant(store.db, grant({ projectId: 'p2', path: 'x', at: 4_000 }));
    await putFileGrant(store.db, grant({ grantee: 'user:carol' }));
    // The hot path: Bob's grants in one project, the expired one gone once its time passes, without anything running.
    expect((await granteeProjectGrants(store.db, 'user:bob', 'p1', 4_999)).map((root) => [root.path, root.access]).sort())
      .toEqual([['site/docs', 'write'], ['site/src/app.ts', 'read']]);
    expect((await granteeProjectGrants(store.db, 'user:bob', 'p1', 5_000)).map((root) => root.path)).toEqual(['site/src/app.ts']);
    // Who a path is shared with (expired ones too: the dialog says so).
    expect((await fileGrantsAt(store.db, 'p1', 'site/docs')).map((row) => row.grantee)).toEqual(['user:bob', 'user:carol']);
    // Shared with me: newest first, a page at a time, expired ones left out.
    const page1 = await sharedWith(store.db, 'user:bob', 4_999, { limit: 2 });
    expect(page1.grants.map((row) => row.path)).toEqual(['x', 'site/src/app.ts']);
    const page2 = await sharedWith(store.db, 'user:bob', 4_999, { limit: 2, before: page1.next! });
    expect(page2.grants.map((row) => row.path)).toEqual(['site/docs']);
    expect(page2.next).toBeUndefined();
    expect((await sharedWith(store.db, 'user:bob', 6_000)).grants.map((row) => row.path)).toEqual(['x', 'site/src/app.ts']);
    // Changing and ending one.
    expect(await updateFileGrant(store.db, 'p1', first.grant.id, { access: 'read', expiresAt: null }, 7_000))
      .toEqual(expect.objectContaining({ access: 'read', updatedAt: 7_000 }));
    expect((await granteeProjectGrants(store.db, 'user:bob', 'p1', 9_000)).map((root) => root.path).sort()).toEqual(['site/docs', 'site/src/app.ts']);
    expect(await updateFileGrant(store.db, 'p2', first.grant.id, { access: 'write' }, 7_000)).toBeUndefined();
    expect((await deleteFileGrant(store.db, 'p1', first.grant.id))?.id).toBe(first.grant.id);
    expect((await granteeProjectGrants(store.db, 'user:bob', 'p1', 9_000)).map((root) => root.path)).toEqual(['site/src/app.ts']);
    await store.close();
  });

  it('keeps paths of any length and character, told apart by the full path not only its hash', async () => {
    const store = await open();
    const long = `deep/${'é#?% '.repeat(1_500)}/file.txt`;
    await putFileGrant(store.db, grant({ path: long, kind: 'file' }));
    expect((await granteeProjectGrants(store.db, 'user:bob', 'p1', 0)).map((root) => root.path)).toEqual([long]);
    expect((await fileGrantsAt(store.db, 'p1', long)).length).toBe(1);
    expect((await fileGrantsAt(store.db, 'p1', 'deep')).length).toBe(0);
    await store.close();
  });

  it('gives what was shared with an email address to the person who signs in with it, keeping the wider of two grants', async () => {
    const store = await open();
    await putFileGrant(store.db, grant({ grantee: 'email:Dana@Example.com', access: 'write', expiresAt: 9_000 }));
    await putFileGrant(store.db, grant({ grantee: 'email:dana@example.com', path: 'site/other' }));
    await putFileGrant(store.db, grant({ grantee: 'user:dana', access: 'read', expiresAt: 5_000 }));
    expect((await fileGrantsAt(store.db, 'p1', 'site/docs')).map((row) => row.grantee).sort()).toEqual(['email:dana@example.com', 'user:dana']);
    expect(await claimEmailGrants(store.db, 'DANA@example.com', 'dana', 10)).toBe(2);
    const held = await granteeProjectGrants(store.db, 'user:dana', 'p1', 0);
    expect(held.map((root) => [root.path, root.access, root.expiresAt ?? null]).sort()).toEqual([['site/docs', 'write', 9_000], ['site/other', 'read', null]]);
    expect(await granteeProjectGrants(store.db, 'email:dana@example.com', 'p1', 0)).toEqual([]);
    expect(await claimEmailGrants(store.db, 'dana@example.com', 'dana', 11)).toBe(0);
    await store.close();
  });

  it('keeps one link per path and kind; changes or ends one', async () => {
    const store = await open();
    const latest = await createFileLink(store.db, { projectId: 'p1', path: 'site', kind: 'latest', nodeKind: 'directory', data: false, createdAt: 1 });
    expect(latest.created).toBe(true);
    expect(latest.link.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await createFileLink(store.db, { projectId: 'p1', path: 'site', kind: 'latest', nodeKind: 'directory', data: true, createdAt: 2 })))
      .toEqual({ created: false, link: latest.link });
    await createFileLink(store.db, { projectId: 'p1', path: 'site', kind: 'upload', nodeKind: 'directory', data: true, createdAt: 3, expiresAt: 50 });
    expect((await fileLinksAt(store.db, 'p1', 'site')).map((link) => link.kind)).toEqual(['latest', 'upload']);
    expect((await updateFileLink(store.db, 'p1', 'site', 'upload', { expiresAt: 80 }))?.expiresAt).toBe(80);
    expect((await deleteFileLink(store.db, 'p1', 'site', 'latest'))?.id).toBe(latest.link.id);
    expect(await fileLinkById(store.db, latest.link.id)).toBeUndefined();
    expect(await fileLinkById(store.db, 'not a link')).toBeUndefined();
    await store.close();
  });

  it('removes a project\'s grants and links with the project', async () => {
    const store = await open();
    await store.claimPersonalOrganization('owner');
    const project = await store.createProject('Drive');
    await putFileGrant(store.db, grant({ projectId: project.id, organizationId: project.organizationId! }));
    await createFileLink(store.db, { projectId: project.id, path: 'a', kind: 'latest', nodeKind: 'file', data: true, createdAt: 1 });
    await store.deleteProject(project.id);
    expect(await granteeProjectGrants(store.db, 'user:bob', project.id, 0)).toEqual([]);
    expect(await projectFileLinks(store.db, project.id)).toEqual([]);
    await store.close();
  });
});
