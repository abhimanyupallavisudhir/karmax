import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Store } from '../src/store/db.js';
import { ManagedStorageService, STORAGE_POLICY } from '../src/world/managed-storage.js';
import { createFileLink, deleteFileLink } from '../src/store/file-shares.js';

// Pins exactly what the hourly cleanup selects and deletes (wiki
// features/managed-storage § Retention). Everything protected has exactly one
// protection, and removing it must select exactly that item. Uses only the
// Store's own methods, so the same file runs against another version of them.
const DAY = 24 * 60 * 60 * 1000;
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const stores: Store[] = [];
afterEach(async () => { for (const store of stores.splice(0)) await store.close(); });
afterAll(async () => { await admin?.end(); });

describe.each(['sqlite', ...(postgresUrl ? ['postgres'] : [])])('the live cleanup selects the same data (%s)', (backend) => {
  let store: Store, now: number, data: string, projectId: string, open: string;
  /** Names of versions, captures and checkpoints, by id. */
  let names: Map<string, string>;
  /** Removes the only protection of the item it is named after. */
  let unprotect: Map<string, () => Promise<unknown>>;

  beforeEach(async () => {
    if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    store = await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:', { hosted: true });
    stores.push(store);
    now = Date.now();
    names = new Map();
    unprotect = new Map();
    const project = await store.createProject('Data');
    const organizationId = project.organizationId!;
    projectId = project.id;
    for (const [id, kind] of [['managed', 'managed'], ['own', 's3']] as const)
      await store.saveStorageLocation({ id, organizationId, name: id, kind, config: kind === 's3' ? { bucket: 'own' } : {}, isDefault: kind === 'managed', status: 'ready' } as any);
    data = (await store.createResourceAttachment({ organizationId, projectId, name: 'data', driver: 'volume@1',
      target: { kind: 'path', path: 'data' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [],
      storageLocationId: 'managed', publish: 'review' })).id;
    let saved = 0;
    const save = async (name: string, daysAgo: number, metadata: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
      const digest = (++saved).toString(16).padStart(64, '0');
      const revision = await store.saveResourceRevision({ attachmentId: data, engine: 'restic@1', rootDigest: digest, bytes: 64, files: 1,
        sealedRef: JSON.stringify({ snapshot: digest, storageLocationId: 'managed' }), storageLocationId: 'managed', metadata,
        createdAt: now - daysAgo * DAY, ...extra } as any);
      names.set(revision.id, name);
      return revision.id;
    };
    const task = async (status: string, endedDaysAgo?: number) => {
      const created = await store.createTask({ projectId, title: status, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: status } as any });
      const ended = endedDaysAgo === undefined ? null : now - endedDaysAgo * DAY;
      await store.db.prepare('UPDATE tasks SET lastView=?, completedAt=?, statusChangedAt=? WHERE id=?')
        .run(JSON.stringify({ status }), status === 'done' ? ended : null, ended, created.id);
      return created.id;
    };
    const checkpoint = async (name: string, worldId: string, daysAgo: number, extra: Record<string, unknown> = {}) => {
      const id = `checkpoint-${name}`;
      await store.saveWorldCheckpoint({ id, worldId, generation: 1, projectId, repos: [],
        filesystemDelta: { objectKey: `checkpoints/${id}.bin`, sha256: 'x', bytes: 1 }, createdAt: now - daysAgo * DAY, ...extra } as any);
      names.set(id, name);
      return id;
    };
    const world = async (worldId: string, state: string) =>
      store.setWorldState(await store.registerWorld({ id: worldId, kind: 'e2b', generation: 1 } as any, projectId), state as any);
    const kv = (key: string) => async () => store.kvDelete(key);

    open = await task('active');
    const done = await task('done', 90), cancelled = await task('cancelled', 90);
    await world(done, 'released');
    await world(cancelled, 'hibernated');

    let leases = 0; // a task has one lease of a resource per world generation
    /** Each protection, for an old version and for a task's data copy. */
    const protections: Array<[name: string, protect: (id: string, kind: string) => Promise<() => Promise<unknown>>]> = [
      ...([['open task', open, 'active'], ['task being set up', open, 'preparing'], ['done task', done, 'active'],
        ['cancelled task', cancelled, 'active'], ['failed setup', open, 'failed']] as const).map(([who, taskId, state]) =>
        [`lease of ${who}`, async (id: string) => {
          const lease = await store.createResourceLease({ attachmentId: data, revisionId: id, taskId, worldId: taskId, worldGeneration: ++leases, access: 'write' } as any);
          await store.updateResourceLease(lease.id, state);
          return () => store.updateResourceLease(lease.id, 'released');
        }] as [string, (id: string) => Promise<() => Promise<unknown>>]),
      ...([['open task', open], ['done task', done]] as const).map(([who, taskId]) => [`baseline of ${who}`, async (id: string, kind: string) => {
        const key = `resource-checkpoint:${taskId}:${kind}`;
        await store.kvSet(key, JSON.stringify({ leaseId: 'lease', revisionId: id }));
        return kv(key);
      }] as [string, (id: string, kind: string) => Promise<() => Promise<unknown>>]),
      ...(['revisionId', 'baseRevisionId'] as const).flatMap((field) => [
        [`pending pull request (${field})`, async (id: string, kind: string) => {
          const key = `resource-pull-request:${kind}:${field}`;
          await store.kvSet(key, JSON.stringify([{ [field]: id }]));
          return kv(key);
        }],
        [`waiting delivery (${field})`, async (id: string, kind: string) => {
          const key = `resource-delivery:${open}:${kind}-${field}:child`;
          await store.kvSet(key, JSON.stringify({ kind: 'fork', [field]: id }));
          return kv(key);
        }]] as Array<[string, (id: string, kind: string) => Promise<() => Promise<unknown>>]>),
      // Share this version (wiki features/project-files § Sharing): a Snapshot link keeps the data version it pinned until it
      // is deleted or expires.
      ...([['snapshot link', undefined], ['snapshot link with an expiry', 30]] as const).map(([label, days]) => [label, async (id: string, kind: string) => {
        const link = (await createFileLink(store.db, { projectId, path: `data/${label} ${kind}`, kind: 'snapshot', nodeKind: 'directory',
          pins: { repositories: {}, data: { [data]: id } }, data: true, createdAt: now, ...(days ? { expiresAt: now + days * DAY } : {}), createdBy: 'user:ada' })).link;
        return days ? () => store.db.prepare('UPDATE file_links SET expiresAt=? WHERE id=?').run(now - 1, link.id)
          : () => deleteFileLink(store.db, projectId, link.path, 'snapshot');
      }] as [string, (id: string, kind: string) => Promise<() => Promise<unknown>>]),
      ['saved workspace of a failed task', async (id, kind) => {
        const saved = await checkpoint(`failed task's workspace (${kind})`, await task('failed', 90), 90, { resources: [{ attachmentId: data, revisionId: id }] });
        return () => store.db.prepare('DELETE FROM world_checkpoints WHERE id=?').run(saved);
      }],
    ];
    // Oldest first; every gap is a replacement published long ago.
    let age = 200;
    await save('free version', age--);
    for (const [label, protect] of protections) {
      const name = `version: ${label}`;
      unprotect.set(name, await protect(await save(name, age--), 'version'));
    }
    const delivered = 'version: delivery record', deliveredId = await save(delivered, age--, { deliveredTo: 'parent' });
    await store.kvSet(`resource-delivered:${done}:${data}:${cancelled}`, deliveredId);
    unprotect.set(delivered, kv(`resource-delivered:${done}:${data}:${cancelled}`));
    await save('superseded delivery', age--, { deliveredTo: 'parent' });
    // A world's kept capture keeps the published version it started from.
    const forkPoint = await save('version: fork point', age--);
    const forkCapture = await save('capture: fork', age--, { checkpoint: true }, { parentRevisionId: forkPoint });
    await store.kvSet(`resource-checkpoint:${open}:fork`, JSON.stringify({ revisionId: forkCapture }));
    await save('version in own bucket', age--, {}, { storageLocationId: 'own' });
    await save('free capture', age--, { checkpoint: true });
    // Only versions are kept by a delivery record, not captures.
    await store.kvSet(`resource-delivered:${open}:${data}:capture`, await save('capture named only by a delivery record', age--, { checkpoint: true }));
    for (const [label, protect] of protections) {
      const name = `capture: ${label}`;
      unprotect.set(name, await protect(await save(name, age--, { checkpoint: true }), 'capture'));
    }
    await save('last old version', 100);
    await save('version replaced recently', 60); // by the current one, 5 days ago
    await save('capture under a day old', 0.5, { checkpoint: true });
    const current = await save('current version', 5);
    await store.db.prepare('UPDATE resource_attachments SET currentRevisionId=? WHERE id=?').run(current, data);
    // Damaged records protect nothing and stop nothing.
    for (const prefix of ['resource-checkpoint:', 'resource-pull-request:', 'resource-delivery:'])
      for (const [i, value] of ['{', 'null', '"text"', '{}', '[null]'].entries()) await store.kvSet(`${prefix}damaged:${i}`, value);

    // Saved workspaces.
    for (const [name, status, ended, saved, state] of [
      ['done workspace', 'done', 80, 80, 'released'], ['cancelled workspace', 'cancelled', 70, 70, 'hibernated'],
      ['failed workspace', 'failed', 80, 80, 'released'], ['waiting workspace', 'waiting', undefined, 80, 'hibernated'],
      ['recently done workspace', 'done', 10, 80, 'released'], ['recently saved workspace', 'cancelled', 80, 10, 'released'],
      ['workspace in a parked world', 'done', 80, 80, 'parked'], ['workspace in a live world', 'done', 80, 80, 'ready'],
    ] as const) {
      const id = await task(status, ended);
      await world(id, state);
      await checkpoint(name, id, saved);
    }
    const forked = await task('done', 60);
    await world(forked, 'released');
    const pin = await checkpoint('workspace a fork needs', forked, 60);
    await checkpoint('other workspace of the forked task', forked, 61);
    await store.kvSet(`fork-checkpoint:${open}`, pin);
    unprotect.set('workspace a fork needs', kv(`fork-checkpoint:${open}`));
  });

  const named = (ids: Iterable<string>) => [...ids].map((id) => names.get(id) ?? `unknown ${id}`);
  const versions = async () => named((await store.expiredResourceVersions(now - STORAGE_POLICY.olderVersionMs)).map(({ id }) => id));
  const captures = async () => named((await store.unreferencedCheckpointRevisions(now - STORAGE_POLICY.unreferencedCheckpointRevisionMs)).map(({ id }) => id));
  /** Queues them for deletion, so ask once per fixture. */
  const workspaces = async () => {
    await store.expireFinishedWorldCheckpoints(now - STORAGE_POLICY.finishedTaskCheckpointMs);
    return named((await store.kvEntries('checkpoint-gc:')).map(({ key }) => key.slice('checkpoint-gc:'.length))).sort();
  };
  const VERSIONS = ['free version', 'superseded delivery', 'last old version'];
  const CAPTURES = ['free capture', 'capture named only by a delivery record'];
  const WORKSPACES = ['cancelled workspace', 'done workspace', 'other workspace of the forked task'];

  it('selects exactly these, in this order', async () => {
    expect(await versions()).toEqual(VERSIONS);
    expect(await captures()).toEqual(CAPTURES);
    expect(await workspaces()).toEqual(WORKSPACES);
    expect(named((await store.expiredResourceVersions(now - 30 * DAY, 2)).map(({ id }) => id))).toEqual(VERSIONS.slice(0, 2));
    expect(named((await store.unreferencedCheckpointRevisions(now - DAY, 2)).map(({ id }) => id))).toEqual(CAPTURES.slice(0, 2));
  });

  it('selects an item as soon as its one protection is gone, and nothing else', async () => {
    const expected = { versions: new Set(VERSIONS), captures: new Set(CAPTURES) };
    for (const [name, remove] of unprotect) {
      if (name === 'workspace a fork needs') continue;
      await remove();
      expected[name.startsWith('version') ? 'versions' : 'captures'].add(name);
      expect(new Set(await versions()), name).toEqual(expected.versions);
      expect(new Set(await captures()), name).toEqual(expected.captures);
    }
    // The fork's copy, and through it the version it started from.
    await store.kvDelete(`resource-checkpoint:${open}:fork`);
    expect(new Set(await versions())).toEqual(expected.versions.add('version: fork point'));
    expect(new Set(await captures())).toEqual(expected.captures.add('capture: fork'));
    await unprotect.get('workspace a fork needs')!();
    expect(await workspaces()).toEqual([...WORKSPACES, 'workspace a fork needs'].sort());
  });

  it('deletes exactly what it selects when it runs', async () => {
    const before = new Set((await store.listResourceRevisions(data)).map(({ id }) => id));
    const resources = { deleteRevision: (id: string) => store.deleteResourceRevisionIfUnreferenced(id), maintainRepositories: async () => ({}) };
    const result = await new ManagedStorageService({ store, resources: resources as any }).run(now);
    expect(result).toMatchObject({ expiredVersions: VERSIONS.length, deletedRevisions: CAPTURES.length, expiredCheckpoints: WORKSPACES.length });
    const after = new Set((await store.listResourceRevisions(data)).map(({ id }) => id));
    expect(named([...before].filter((id) => !after.has(id))).sort()).toEqual([...VERSIONS, ...CAPTURES].sort());
    expect(named((await store.kvEntries('checkpoint-gc:')).map(({ key }) => key.slice('checkpoint-gc:'.length))).sort()).toEqual(WORKSPACES);
  });

  // Was a known gap (wiki reviews/2026-12-01-r2-storage): the capture between
  // a world's copy and its fork point was deleted first when nothing named it
  // itself, and the fork point, then unprotected, went in the same run. Every
  // capture on a kept capture's chain is kept with it now.
  it('keeps the captures that lead a kept capture to its fork point, and the fork point', async () => {
    const id = (name: string) => [...names].find(([, each]) => each === name)![0];
    const between = await store.saveResourceRevision({ attachmentId: data, engine: 'restic@1', rootDigest: 'f'.repeat(64), bytes: 64, files: 1,
      sealedRef: JSON.stringify({ snapshot: 'f'.repeat(64), storageLocationId: 'managed' }), storageLocationId: 'managed',
      metadata: { checkpoint: true }, parentRevisionId: id('version: fork point'), createdAt: now - 150 * DAY } as any);
    names.set(between.id, 'capture: between');
    await store.db.prepare('UPDATE resource_revisions SET parentRevisionId=? WHERE id=?').run(between.id, id('capture: fork'));
    expect(await versions()).toEqual(VERSIONS);
    expect(await captures()).toEqual(CAPTURES);
    const resources = { deleteRevision: (each: string) => store.deleteResourceRevisionIfUnreferenced(each), maintainRepositories: async () => ({}) };
    await new ManagedStorageService({ store, resources: resources as any }).run(now);
    for (const kept of ['capture: fork', 'capture: between', 'version: fork point'])
      expect(await store.getResourceRevision(id(kept)), kept).toBeDefined();
    // Once the copy is not kept, the whole chain goes.
    await store.kvDelete(`resource-checkpoint:${open}:fork`);
    expect(new Set(await captures())).toEqual(new Set(['capture: between', 'capture: fork']));
  });

  it('leaves the holds finished tasks had before the rule first ran for the approved run', async () => {
    const resources = { deleteRevision: (each: string) => store.deleteResourceRevisionIfUnreferenced(each), maintainRepositories: async () => ({}) };
    const service = new ManagedStorageService({ store, resources: resources as any });
    for (let i = 0; i < 2; i++) expect((await service.run(now)).releasedHolds).toBe(0);
    expect(await versions()).toEqual([]);
    expect(await captures()).toEqual([]);
    // The done and cancelled tasks' holds are listed, with what they keep.
    const listed = await service.previewEarlierHolds(now);
    expect(new Set(named(listed.items.map((item) => item.revisionId)))).toEqual(new Set(['version: lease of done task',
      'version: lease of cancelled task', 'version: baseline of done task', 'version: delivery record',
      'capture: lease of done task', 'capture: lease of cancelled task', 'capture: baseline of done task']));
  });
});
