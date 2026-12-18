import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRepositoryUsage, REPOSITORY_USAGE_MARKER } from '../src/store/repository-usage.js';
import { ObjectReconciler } from '../src/store/object-reconciliation.js';
import { LocalObjectStore } from '../src/store/objects.js';

// The running total of what resource repositories store (wiki
// features/managed-storage § Usage totals): kept with every file row added or
// removed, equal to the sum of the rows at every step, and what the quota, the
// storage page and the Files meter read.

async function setup(store: Store) {
  const organizationId = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' })).id;
  const project = await store.createProject('Data', {}, organizationId);
  const other = await store.createProject('Other', {}, organizationId);
  const attachment = async (projectId: string, name: string) => (await store.createResourceAttachment({ organizationId, projectId, name,
    driver: 'volume@1', target: { kind: 'path', path: name }, access: 'write', isolation: 'fork', source: {},
    credentialHandles: [], publish: 'review' })).id;
  return { project, other, organizationId, attachment };
}

/** The sum the quota used to compute by scanning every file row. */
async function scanned(store: Store, organizationId: string, attachmentId?: string) {
  const row = await store.db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_files
    WHERE organizationId=? AND kind<>'locks' ${attachmentId ? 'AND attachmentId=?' : ''}`).get(...[organizationId, ...(attachmentId ? [attachmentId] : [])]) as { bytes: number };
  return Number(row.bytes);
}
async function totals(store: Store, organizationId: string) {
  const row = await store.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_usage WHERE organizationId=?').get(organizationId) as { bytes: number };
  return Number(row.bytes);
}

describe.each(storeBackends)('resource repository usage totals ($name)', ({ open }) => {
  it('equals the sum of the file rows after adds, repeated adds, deletes and lock churn', async () => {
    const store = await open();
    const { project, other, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a'), b = await attachment(other.id, 'b');
    const managed = (await store.listStorageLocations(organizationId)).find((l) => l.kind === 'managed');
    const file = (attachmentId: string, kind: string, name: string, bytes: number, storageLocationId?: string) =>
      store.recordRepositoryFile({ repository: `res-${attachmentId}`, attachmentId, organizationId, kind, name, bytes, ...(storageLocationId ? { storageLocationId } : {}) });
    await file(a, 'config', 'config', 155);
    await file(a, 'data', 'p1', 1_000_000);
    await file(a, 'data', 'p2', 2_500_000, managed?.id);
    await file(a, 'data', 'p2', 2_500_000, managed?.id); // a retried upload: one row, counted once
    await file(a, 'locks', 'l1', 400); // locks never count
    await file(b, 'data', 'q1', 7_000);
    await file(b, 'index', 'i1', 300);
    expect(await totals(store, organizationId)).toBe(await scanned(store, organizationId));
    expect(await totals(store, organizationId)).toBe(155 + 1_000_000 + 2_500_000 + 7_000 + 300);
    expect(await store.resourceStoredBytes(a)).toBe(await scanned(store, organizationId, a));

    expect(await store.deleteRepositoryFile(`res-${a}`, 'data', 'p1')).toBe(true);
    expect(await store.deleteRepositoryFile(`res-${a}`, 'data', 'p1')).toBe(false); // gone already: nothing taken twice
    expect(await store.expireRepositoryLocks(`res-${a}`, Date.now() + 1)).toBe(1);
    await store.deleteRepositoryFile(`res-${b}`, 'index', 'i1');
    expect(await totals(store, organizationId)).toBe(await scanned(store, organizationId));
    expect(await totals(store, organizationId)).toBe(155 + 2_500_000 + 7_000);
    expect(await checkRepositoryUsage(store.db)).toEqual([]);

    // Per project, from the same totals.
    expect(Object.fromEntries(await store.managedRepositoryBytesByProject(organizationId)))
      .toEqual({ [project.id]: 155 + 2_500_000, [other.id]: 7_000 });
  });

  it('adds and removes inside the transaction that records the file: a rollback leaves both untouched', async () => {
    const store = await open();
    const { project, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a');
    await expect(store.transaction(async () => {
      await store.recordRepositoryFile({ repository: 'r', attachmentId: a, organizationId, kind: 'data', name: 'x', bytes: 10 });
      throw new Error('upload failed after recording');
    })).rejects.toThrow('upload failed');
    expect(await totals(store, organizationId)).toBe(0);
    expect(await scanned(store, organizationId)).toBe(0);
  });

  it('is what the quota counts: storageLocationUsage matches the scan it replaces', async () => {
    const store = await open({ hosted: true });
    const { project, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a');
    const id = `loc_managed_${organizationId}`;
    await store.saveStorageLocation({ id, organizationId, name: 'Managed storage', kind: 'managed', config: {}, isDefault: true,
      status: 'ready', quotaBytes: 5_000, createdAt: Date.now(), updatedAt: Date.now() });
    await store.recordRepositoryFile({ repository: 'r', attachmentId: a, organizationId, kind: 'data', name: 'x', bytes: 1_200 });
    await store.recordRepositoryFile({ repository: 'r', attachmentId: a, organizationId, kind: 'data', name: 'y', bytes: 800, storageLocationId: id });
    // A file in another location of the organization is not managed storage.
    await store.recordRepositoryFile({ repository: 'r2', attachmentId: a, organizationId, kind: 'data', name: 'z', bytes: 99, storageLocationId: 'loc_s3' });
    expect((await store.storageLocationUsage(id)).retainedBytes).toBe(2_000);
    expect((await store.organizationStorageContents(organizationId)).repositoryBytes.get(a)).toBe(2_000);
  });

  it('migrates reversibly: up computes the totals once from existing rows, down drops them, up again recomputes', async () => {
    const store = await open();
    const { project, other, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a'), b = await attachment(other.id, 'b');
    // Rows written before the totals existed (or by a release without them).
    for (const [att, name, bytes, kind] of [[a, 'p1', 5, 'data'], [a, 'p2', 7, 'data'], [b, 'q', 11, 'data'], [b, 'l', 3, 'locks']] as const)
      await store.db.prepare(`INSERT INTO resource_repository_files (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt)
        VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?)`).run(`res-${att}`, att, organizationId, kind, name, bytes, Date.now());
    await store.revertRepositoryUsage();
    expect(await store.kvGet(REPOSITORY_USAGE_MARKER)).toBeUndefined();
    await expect(store.db.prepare('SELECT 1 FROM resource_repository_usage').get()).rejects.toThrow();
    await store.migrateRepositoryUsage();
    expect(await store.kvGet(REPOSITORY_USAGE_MARKER)).toBeTruthy();
    expect(await totals(store, organizationId)).toBe(23);
    expect(await store.resourceStoredBytes(b)).toBe(11);
    // Once: a second up leaves live totals alone.
    await store.recordRepositoryFile({ repository: `res-${a}`, attachmentId: a, organizationId, kind: 'data', name: 'p3', bytes: 100 });
    await store.migrateRepositoryUsage();
    expect(await totals(store, organizationId)).toBe(123);
  });

  it('the daily check finds drift and repairs it to the sum of the rows', async () => {
    const store = await open();
    const { project, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a');
    await store.recordRepositoryFile({ repository: 'r', attachmentId: a, organizationId, kind: 'data', name: 'x', bytes: 10 });
    // A release that did not keep the totals (a rollback) wrote a row.
    await store.db.prepare(`INSERT INTO resource_repository_files (repository, attachmentId, organizationId, storageLocationId, kind, name, bytes, content, createdAt)
      VALUES ('r', ?, ?, NULL, 'data', 'y', 32, NULL, ?)`).run(a, organizationId, Date.now());
    expect(await checkRepositoryUsage(store.db)).toEqual([{ attachmentId: a, storageLocationId: '', recorded: 10, actual: 42, recordedFiles: 1, actualFiles: 2 }]);
    await checkRepositoryUsage(store.db, { repair: true });
    expect(await checkRepositoryUsage(store.db)).toEqual([]);
    expect(await totals(store, organizationId)).toBe(42);
  });

  it('the daily reconciliation repairs drift (and only reports it on a dry run)', async () => {
    const store = await open();
    const { project, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a');
    await store.recordRepositoryFile({ repository: 'r', attachmentId: a, organizationId, kind: 'data', name: 'x', bytes: 10 });
    await store.db.prepare('UPDATE resource_repository_usage SET bytes=bytes+5').run();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-usage-reconcile-'));
    try {
      const lines: string[] = [];
      const reconciler = new ObjectReconciler({ store, objects: new LocalObjectStore(dir), log: (line) => lines.push(line) });
      expect((await reconciler.reconcile({ dryRun: true })).usageDrift).toEqual({ count: 1, bytes: 5 });
      expect(await totals(store, organizationId)).toBe(15);
      expect((await reconciler.reconcile()).usageDrift).toEqual({ count: 1, bytes: 5 });
      expect(await totals(store, organizationId)).toBe(10);
      expect(lines.join('\n')).toContain('repaired 1 resource usage total off by 5 B');
      expect((await reconciler.reconcile()).usageDrift).toEqual({ count: 0, bytes: 0 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('goes with its organization', async () => {
    const store = await open();
    const { project, organizationId, attachment } = await setup(store);
    const a = await attachment(project.id, 'a');
    await store.recordRepositoryFile({ repository: 'r', attachmentId: a, organizationId, kind: 'data', name: 'x', bytes: 10 });
    await store.deleteOrganization(organizationId);
    expect(await totals(store, organizationId)).toBe(0);
    expect(await store.db.prepare('SELECT COUNT(*) AS n FROM resource_repository_usage').get()).toMatchObject({ n: 0 });
  });
});
