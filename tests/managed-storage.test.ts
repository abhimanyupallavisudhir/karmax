import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resourceRevisionRow, Store } from '../src/store/db.js';
import { holdKey, previewDataRetention } from '../src/store/data-retention.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorldLifecycleManager } from '../src/world/runners.js';
import { ManagedStorageService, STORAGE_POLICY, type StorageNotice } from '../src/world/managed-storage.js';
import { storageNotifier } from '../src/world/storage-notices.js';
import crypto from 'node:crypto';
import { repositoryName } from '../src/world/resource-repository.js';

const DAY = 24 * 60 * 60 * 1000;
/** Above two 40 kB versions and restic's metadata, below three. */
const QUOTA = 100_000;
const dirs: string[] = [];
const stores: Store[] = [];
// The same suite runs on PostgreSQL (production's database) when
// KARMAX_TEST_POSTGRES_URL points at a disposable database.
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
const BACKENDS = ['sqlite', ...(postgresUrl ? ['postgres'] : [])];
let backend = 'sqlite';
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => { await admin?.end(); });

async function fixture(options: { hosted?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-managed-storage-')); dirs.push(dir);
  if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const store = (await Store.create(backend === 'postgres' ? postgresUrl! : ':memory:', { hosted: options.hosted ?? false }));
  stores.push(store);
  const project = (await store.createProject('Data'));
  const organizationId = project.organizationId!;
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objectsDir = path.join(dir, 'objects');
  const objects = new LocalObjectStore(objectsDir);
  const locations = new StorageLocationService(store, objects, broker);
  const engine = new ObjectSnapshotEngine(objects, broker, locations);
  const resources = new ProjectResourceService(store, new WorldRegistry(), engine, broker, undefined, locations);
  const managed = (await locations.ensureManaged(organizationId));
  const checkpoints = { async collectGarbage() {
    for (const entry of (await store.kvEntries('checkpoint-gc:'))) {
      await objects.delete(JSON.parse(entry.value).objectKey);
      (await store.completeCheckpointDeletion(entry.key.slice('checkpoint-gc:'.length)));
    }
  } };
  const notices: StorageNotice[] = [];
  const service = new ManagedStorageService({ store, resources, checkpoints, objects, notify: async (notice) => { notices.push(notice); } });
  const attachment = (name: string) => store.createResourceAttachment({ organizationId, projectId: project.id, name,
    driver: 'volume@1', target: { kind: 'path', path: name }, access: 'write', isolation: 'fork', source: {},
    credentialHandles: [], storageLocationId: managed.id, publish: 'review' });
  /** A park-time capture of a task's private copy, as ProjectResourceService.checkpoint saves it. */
  const checkpointRevision = async (attachmentId: string, data: Buffer, createdAt: number) => {
    const source = fs.mkdtempSync(path.join(dir, 'capture-'));
    fs.writeFileSync(path.join(source, 'file.bin'), data);
    const repository = await resources.restic.current((await store.getResourceAttachment(attachmentId))!);
    const capture = await resources.restic.backupDirectory(source, repository, { quota: false });
    return store.saveResourceRevision({ attachmentId, ...resources.restic.revisionFields(capture, repository),
      metadata: { checkpoint: true }, createdAt });
  };
  const task = async (status: string, completedAt?: number) => {
    const created = (await store.createTask({ projectId: project.id, title: status, workflow: 'just-do',
      workflowVersion: '1.0.0', params: { prompt: status } as any }));
    (await store.db.prepare('UPDATE tasks SET lastView=?, completedAt=? WHERE id=?')
      .run(JSON.stringify({ status }), completedAt ?? null, created.id));
    return created;
  };
  const worldCheckpoint = async (worldId: string, createdAt: number, extra: Record<string, unknown> = {}) => {
    const id = `checkpoint-${worldId}-${createdAt}`;
    const objectKey = `checkpoints/${organizationId}/${project.id}/${worldId}/${id}.bin`;
    await objects.put(objectKey, Buffer.alloc(100, 1));
    (await store.saveWorldCheckpoint({ id, worldId, generation: 1, projectId: project.id, repos: [],
      filesystemDelta: { objectKey, sha256: 'x', bytes: 100 }, createdAt, ...extra } as any));
    return { id, objectKey: path.join(objectsDir, objectKey) };
  };
  const world = async (worldId: string, state: 'ready' | 'parked' | 'hibernated' | 'released') => {
    const handle = (await store.registerWorld({ id: worldId, kind: 'e2b', generation: 1 } as any, project.id));
    (await store.setWorldState(handle, state));
  };
  const usage = async () => (await store.storageLocationUsage(managed.id));
  const snapshots = async (attachmentId: string) => (await store.listRepositoryFiles(repositoryName(attachmentId, managed.id), 'snapshots')).map((file) => file.name);
  return { store, project, organizationId, managed, resources, service, notices, attachment, checkpointRevision, snapshots,
    task, worldCheckpoint, world, usage, objects };
}

describe.each(BACKENDS)('%s', (name) => {
  beforeEach(() => { backend = name; });

  describe('managed storage retention', () => {
    it('deletes checkpoint revisions nothing references once they are a day old', async () => {
      const f = (await fixture());
      const now = Date.now();
      const old = now - 2 * DAY;
      const data = (await f.attachment('data'));
      (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(64, 1) }]));
      const leaked = (await f.checkpointRevision(data.id, Buffer.alloc(64, 2), old));
      const byCheckpoint = (await f.checkpointRevision(data.id, Buffer.alloc(64, 3), old));
      const byBaseline = (await f.checkpointRevision(data.id, Buffer.alloc(64, 4), old));
      const recent = (await f.checkpointRevision(data.id, Buffer.alloc(64, 5), now - 60_000));
      const doing = (await f.task('waiting'));
      (await f.worldCheckpoint(doing.id, now, { resources: [{ attachmentId: data.id, revisionId: byCheckpoint.id }] }));
      (await f.store.kvSet(`resource-checkpoint:${doing.id}:${data.id}`, JSON.stringify({ leaseId: 'lease', revisionId: byBaseline.id })));
      expect(await f.snapshots(data.id)).toHaveLength(5);

      const result = (await f.service.run(now));

      expect(result.deletedRevisions).toBe(1);
      expect((await f.store.getResourceRevision(leaked.id))).toBeUndefined();
      for (const kept of [byCheckpoint, byBaseline, recent]) expect((await f.store.getResourceRevision(kept.id))).toBeDefined();
      expect((await f.store.listResourceRevisions(data.id))).toHaveLength(4);
      // Its snapshot is forgotten, and what it stored left for a prune when worth one.
      expect(await f.snapshots(data.id)).not.toContain(leaked.rootDigest);
      expect(await f.snapshots(data.id)).toHaveLength(4);
      expect((await f.store.repositoryPruneStates([repositoryName(data.id, f.managed.id)]))[0]?.markedAt).toBeDefined();
    });

    it('expires the saved workspaces of done and cancelled tasks after 30 days, and nothing else', async () => {
      const f = (await fixture());
      const now = Date.now();
      const old = now - STORAGE_POLICY.finishedTaskCheckpointMs - DAY;
      const done = (await f.task('done', old));
      const cancelled = (await f.task('cancelled'));
      const recentlyDone = (await f.task('done', now - DAY));
      const failed = (await f.task('failed', old));
      const waiting = (await f.task('waiting'));
      const doneButParked = (await f.task('done', old));
      const forked = (await f.task('done', old));
      const expired = [(await f.worldCheckpoint(done.id, old)), (await f.worldCheckpoint(done.id, old - 1)),
        (await f.worldCheckpoint(cancelled.id, old))];
      const kept = [(await f.worldCheckpoint(recentlyDone.id, now - DAY)), (await f.worldCheckpoint(failed.id, old)),
        (await f.worldCheckpoint(waiting.id, old)), (await f.worldCheckpoint(doneButParked.id, old)),
        (await f.worldCheckpoint(forked.id, old))];
      (await f.world(doneButParked.id, 'parked'));
      (await f.world(done.id, 'released'));
      (await f.store.pinWorldCheckpointForFork('fork-task', kept[4]!.id));

      const result = (await f.service.run(now));

      expect(result.expiredCheckpoints).toBe(3);
      for (const checkpoint of expired) {
        expect((await f.store.getWorldCheckpoint(checkpoint.id))).toBeUndefined();
        expect(fs.existsSync(checkpoint.objectKey)).toBe(false);
      }
      for (const checkpoint of kept) expect((await f.store.getWorldCheckpoint(checkpoint.id))).toBeDefined();
    });

    it('deletes older data versions 30 days after they were replaced, keeping any a task still uses', async () => {
      const f = (await fixture({ hosted: true }));
      const now = Date.now();
      const data = (await f.attachment('data'));
      const version = async (fill: number, daysAgo: number) => {
        const revision = (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(64, fill) }]));
        (await f.store.db.prepare('UPDATE resource_revisions SET createdAt=? WHERE id=?').run(now - daysAgo * DAY, revision.id));
        return revision;
      };
      const replacedLongAgo = (await version(1, 90));
      const forkedByParkedTask = (await version(2, 80));
      const leased = (await version(3, 70));
      const replacedRecently = (await version(4, 20));
      const current = (await version(5, 5));
      // A task's world forked `forkedByParkedTask` and was restored from a park: its
      // copy now starts from the park capture, which names the published version as its parent.
      const capture = (await f.checkpointRevision(data.id, Buffer.alloc(64, 6), now - 60 * DAY));
      (await f.store.db.prepare('UPDATE resource_revisions SET parentRevisionId=? WHERE id=?').run(forkedByParkedTask.id, capture.id));
      const parked = (await f.task('waiting'));
      (await f.worldCheckpoint(parked.id, now, { resources: [{ attachmentId: data.id, revisionId: capture.id }] }));
      (await f.store.createResourceLease({ attachmentId: data.id, revisionId: leased.id, taskId: 'working', worldId: 'working-world',
        worldGeneration: 1, access: 'write', state: 'active' } as any));
      // A sub-task's delivered version, superseded long ago, and one a later delivery builds on.
      const delivered = (await f.store.saveResourceRevision({ attachmentId: data.id, ...JSON.parse(JSON.stringify({
        engine: replacedLongAgo.engine, sealedRef: replacedLongAgo.sealedRef, rootDigest: replacedLongAgo.rootDigest,
        bytes: 64, files: 1, storageLocationId: f.managed.id })), metadata: { deliveredTo: 'parent' }, createdAt: now - 85 * DAY }));
      const deliveredLast = (await f.store.saveResourceRevision({ attachmentId: data.id, ...JSON.parse(JSON.stringify({
        engine: replacedLongAgo.engine, sealedRef: replacedLongAgo.sealedRef, rootDigest: replacedLongAgo.rootDigest,
        bytes: 64, files: 1, storageLocationId: f.managed.id })), metadata: { deliveredTo: 'parent' }, createdAt: now - 75 * DAY }));
      (await f.store.kvSet(`resource-delivered:parent:${data.id}:child`, deliveredLast.id));
      // Versions in a bucket the organization connected itself are its own to keep.
      const own = (await f.store.saveStorageLocation({ id: 'own-bucket', organizationId: f.organizationId, name: 'Own', kind: 's3',
        config: { bucket: 'own' }, isDefault: false, status: 'ready' }));
      const inOwnBucket = (await f.store.saveResourceRevision({ attachmentId: data.id, engine: 'restic@1',
        sealedRef: JSON.stringify({ snapshot: 'f'.repeat(64), storageLocationId: own.id }), rootDigest: 'f'.repeat(64), bytes: 64, files: 1,
        storageLocationId: own.id, metadata: { summary: {} }, createdAt: now - 95 * DAY }));

      const result = (await f.service.run(now));

      expect(result.expiredVersions).toBe(2);
      for (const gone of [replacedLongAgo, delivered]) expect((await f.store.getResourceRevision(gone.id))).toBeUndefined();
      for (const kept of [forkedByParkedTask, leased, replacedRecently, current, capture, deliveredLast, inOwnBucket])
        expect((await f.store.getResourceRevision(kept.id))).toBeDefined();
      expect((await f.service.contents(f.organizationId)).policy.olderVersionDays).toBe(30);

      // Its replacement (the current version) is 5 days old: 30 days after that, it goes too.
      expect((await f.service.run(now + 24 * DAY)).expiredVersions).toBe(0);
      expect((await f.service.run(now + 26 * DAY)).expiredVersions).toBe(1);
      expect((await f.store.getResourceRevision(replacedRecently.id))).toBeUndefined();
      // Its snapshot is forgotten; its garbage, a week old by this clock, is pruned in the same run.
      expect(await f.snapshots(data.id)).not.toContain(replacedRecently.rootDigest);
      const prunes = (await f.store.repositoryPruneStates([repositoryName(data.id, f.managed.id)]))[0]!;
      expect(prunes.markedAt).toBeUndefined();
      expect(prunes.outcome).toBeDefined();
    });

    describe("finished tasks' data holds", () => {
      /** Two old versions, a replacement, and a recent current one; a finished task holds the first (a lease) and a capture (its baseline). */
      async function held(status = 'done', endedDaysAgo: number | null = 60, state: 'released' | 'hibernated' | 'parked' | 'ready' = 'released',
        options: { firstRunBefore?: boolean; kind?: string } = {}) {
        const f = (await fixture({ hosted: true }));
        const now = Date.now();
        // The rule's first run, before this task held anything: its holds are not earlier ones.
        if (options.firstRunBefore ?? true) (await f.service.releaseFinishedHolds(now));
        const data = (await f.attachment('data'));
        const version = async (fill: number, daysAgo: number) => {
          const revision = (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(64, fill) }]));
          (await f.store.db.prepare('UPDATE resource_revisions SET createdAt=? WHERE id=?').run(now - daysAgo * DAY, revision.id));
          return revision;
        };
        const old = (await version(1, 90));
        (await version(2, 80));
        const capture = (await f.checkpointRevision(data.id, Buffer.alloc(64, 9), now - 70 * DAY));
        (await version(3, 2));
        const at = endedDaysAgo === null ? null : now - endedDaysAgo * DAY;
        const task = (await f.task(status, status === 'done' ? at ?? undefined : undefined));
        (await f.store.db.prepare('UPDATE tasks SET statusChangedAt=? WHERE id=?').run(at, task.id));
        const handle = (await f.store.registerWorld({ id: task.id, kind: options.kind ?? 'e2b', generation: 1, root: '/w', branch: 'main', base: 'main' } as any, f.project.id));
        (await f.store.setWorldState(handle, state));
        const lease = (await f.store.createResourceLease({ attachmentId: data.id, revisionId: old.id, taskId: task.id, worldId: task.id,
          worldGeneration: 1, access: 'write', state: 'active' } as any));
        const baseline = `resource-checkpoint:${task.id}:${data.id}`;
        (await f.store.kvSet(baseline, JSON.stringify({ leaseId: lease.id, revisionId: capture.id })));
        const preview = () => previewDataRetention(async (sql) => (await f.store.db.prepare(sql).all()) as any[], resourceRevisionRow,
          { now, endedBefore: now - DAY, replacedBefore: now - 30 * DAY, capturesBefore: now - DAY });
        const leaseState = async () => ((await f.store.db.prepare('SELECT state FROM resource_leases WHERE id=?').get(lease.id)) as { state: string }).state;
        const exists = async (revision: { id: string }) => !!(await f.store.getResourceRevision(revision.id));
        return { ...f, now, data, old, capture, finished: task, handle, lease, baseline, preview, leaseState, exists };
      }
      const nothing = { versions: 0, captures: 0 };

      it("ends a finished task's holds once the sweep has deleted its computer, and the retention then deletes what they kept", async () => {
        const f = (await held('done', 2, 'ready', { kind: 'memory' }));
        const worlds = new WorldRegistry();
        const destroy = async () => {};
        worlds.register({ kind: 'memory', open: async () => ({ handle: f.handle, destroy }), probe: async () => undefined } as any);
        const lifecycle = new WorldLifecycleManager(f.store, worlds, { checkpoint: async () => undefined } as any);
        // The task finished normally: the sweep deletes its leftover computer without a checkpoint ...
        expect(await lifecycle.sweep(Date.now() + 31 * 60_000)).toBe(1);
        expect(await f.store.worldState(f.finished.id)).toBe('released');
        // ... and marks it released, so the task's own teardown skips releasing its data (#1151).
        expect(await f.leaseState()).toBe('active');
        expect(await f.store.kvGet(f.baseline)).toBeDefined();
        const ran = (await f.service.run(f.now));
        expect(ran.releasedHolds).toBe(2);
        expect(await f.leaseState()).toBe('released');
        expect(await f.store.kvGet(f.baseline)).toBeUndefined();
        expect({ versions: ran.expiredVersions, captures: ran.deletedRevisions }).toEqual({ versions: 1, captures: 1 });
        expect([await f.exists(f.old), await f.exists(f.capture)]).toEqual([false, false]);
      });

      it.each([['done', 'released'], ['cancelled', 'hibernated']] as const)(
        "ends the holds of a %s task whose %s world has nothing left to restore, the day after it ended", async (status, state) => {
          const f = (await held(status, 1.5, state));
          expect((await f.preview()).stale).toEqual({ tasks: 1, leases: 1, baselines: 1, deliveries: 0 });
          expect((await f.service.run(f.now)).releasedHolds).toBe(2);
          expect([await f.exists(f.old), await f.exists(f.capture)]).toEqual([false, false]);
        });

      it.each([
        ['a task that still waits', 'waiting', 60, 'released'],
        ['a failed task (its workspace is kept for recovery)', 'failed', 60, 'released'],
        ['a task that ended less than a day ago', 'done', 0.5, 'released'],
        ['a cancelled task with no recorded date', 'cancelled', null, 'released'],
        ['a parked world', 'done', 60, 'parked'],
        ['a live world', 'cancelled', 60, 'ready'],
      ] as const)('keeps what %s holds', async (_label, status, endedDaysAgo, state) => {
        const f = (await held(status, endedDaysAgo, state));
        expect((await f.preview()).stale).toEqual({ tasks: 0, leases: 0, baselines: 0, deliveries: 0 });
        expect((await f.service.run(f.now)).releasedHolds).toBe(0);
        expect([await f.leaseState(), await f.exists(f.old), await f.exists(f.capture)]).toEqual(['active', true, true]);
      });

      it('keeps what a finished task holds while its workspace can be restored (also for a fork) or its world is unknown', async () => {
        const f = (await held());
        const saved = (await f.worldCheckpoint(f.finished.id, f.now - 10 * DAY));
        // A fork of the task pins that checkpoint; the retention keeps it, and so the holds.
        (await f.store.kvSet(`fork-checkpoint:${(await f.task('active')).id}`, saved.id));
        expect((await f.service.run(f.now)).releasedHolds).toBe(0);
        expect((await f.preview()).released).toEqual(nothing);
        (await f.store.db.prepare('DELETE FROM world_checkpoints').run());
        (await f.store.db.prepare('DELETE FROM world_instances').run());
        expect((await f.preview()).released).toEqual(nothing);
        expect((await f.service.run(f.now)).releasedHolds).toBe(0);
        expect([await f.leaseState(), await f.exists(f.old), await f.exists(f.capture)]).toEqual(['active', true, true]);
      });

      it('releases a delivery record only when the sub-task and its parent are both finished', async () => {
        const f = (await held());
        (await f.store.db.prepare("UPDATE resource_leases SET state='released'").run());
        (await f.store.kvDelete(f.baseline));
        const parent = (await f.task('waiting'));
        (await f.world(parent.id, 'released'));
        const record = `resource-delivered:${parent.id}:${f.data.id}:${f.finished.id}`;
        (await f.store.kvSet(record, f.old.id));
        expect((await f.preview())).toMatchObject({ stale: { deliveries: 0 }, released: { versions: 0 } });
        expect((await f.service.run(f.now)).releasedHolds).toBe(0);
        (await f.store.db.prepare('UPDATE tasks SET lastView=?, statusChangedAt=? WHERE id=?')
          .run(JSON.stringify({ status: 'done' }), f.now - 60 * DAY, parent.id));
        expect((await f.preview())).toMatchObject({ stale: { deliveries: 1 }, released: { versions: 1 } });
        expect((await f.service.run(f.now)).releasedHolds).toBe(1);
        expect(await f.store.kvGet(record)).toBeUndefined();
        expect(await f.exists(f.old)).toBe(false);
      });

      it('keeps a version something else holds too', async () => {
        const f = (await held());
        const working = (await f.task('active'));
        (await f.store.createResourceLease({ attachmentId: f.data.id, revisionId: f.old.id, taskId: working.id, worldId: working.id,
          worldGeneration: 1, access: 'write', state: 'active' } as any));
        expect((await f.preview()).released).toEqual({ versions: 0, captures: 1 });
        (await f.service.run(f.now));
        expect([await f.exists(f.old), await f.exists(f.capture)]).toEqual([true, false]);
      });

      it('counts what a run deletes, with the versions only a deleted capture led to', async () => {
        const f = (await held('waiting'));
        // The waiting task's copy descends from `old` through `capture`, which nothing names itself.
        const kept = (await f.checkpointRevision(f.data.id, Buffer.alloc(64, 8), f.now - 60 * DAY));
        (await f.store.db.prepare('UPDATE resource_revisions SET parentRevisionId=? WHERE id=?').run(f.old.id, f.capture.id));
        (await f.store.db.prepare('UPDATE resource_revisions SET parentRevisionId=? WHERE id=?').run(f.capture.id, kept.id));
        (await f.store.db.prepare("UPDATE resource_leases SET state='released'").run());
        // `kept` is held; the chain from it to `old` through `capture` keeps both.
        (await f.store.kvSet(f.baseline, JSON.stringify({ revisionId: kept.id })));
        expect((await f.preview()).today).toEqual(nothing);
        // Not held any more: the run deletes the captures, then the version only they led to.
        (await f.store.kvDelete(f.baseline));
        expect((await f.preview()).today).toEqual({ versions: 1, captures: 2 });
        const ran = (await f.service.run(f.now));
        expect({ versions: ran.expiredVersions, captures: ran.deletedRevisions }).toEqual({ versions: 1, captures: 2 });
      });

      describe('holds that existed before the rule first ran', () => {
        it('are recorded at the first run and kept by every later one, while new holds are released', async () => {
          const f = (await held('done', 60, 'released', { firstRunBefore: false }));
          const dump = async () => JSON.stringify([await f.store.db.prepare('SELECT * FROM resource_revisions ORDER BY id').all(),
            await f.store.db.prepare('SELECT * FROM resource_leases ORDER BY id').all(),
            await f.store.db.prepare("SELECT k, v FROM kv WHERE k NOT LIKE 'storage-%' ORDER BY k").all()]);
          const before = (await dump());
          const listed = (await f.service.previewEarlierHolds(f.now));
          expect(listed.items.map((item) => [item.revisionId, item.kind, item.tasks])).toEqual([
            [f.old.id, 'version', [f.finished.id]], [f.capture.id, 'capture', [f.finished.id]]]);
          expect(listed.items.map((item) => [item.resource, item.project, item.bytes])).toEqual([['data', 'Data', 64], ['data', 'Data', 64]]);
          expect(listed.tasks[f.finished.id]).toMatchObject({ title: 'done', status: 'done' });
          expect(listed.resources[0]!.estimatedBytes).toBeLessThanOrEqual(listed.resources[0]!.storedBytes);
          expect(await dump()).toBe(before);
          for (let i = 0; i < 2; i++) expect((await f.service.run(f.now)).releasedHolds).toBe(0);
          expect([await f.leaseState(), await f.exists(f.old), await f.exists(f.capture)]).toEqual(['active', true, true]);
          expect((await f.service.previewEarlierHolds(f.now)).recordedAt).toBe(f.now);
          // A task finishing afterwards gets the rule.
          const later = (await f.task('done', f.now - 2 * DAY));
          (await f.world(later.id, 'released'));
          const lease = (await f.store.createResourceLease({ attachmentId: f.data.id, revisionId: f.old.id, taskId: later.id, worldId: later.id,
            worldGeneration: 1, access: 'write', state: 'active' } as any));
          expect((await f.service.run(f.now)).releasedHolds).toBe(1);
          expect(((await f.store.db.prepare('SELECT state FROM resource_leases WHERE id=?').get(lease.id)) as { state: string }).state).toBe('released');
          expect(await f.exists(f.old)).toBe(true);
        });

        it('are released only by the approved run, which deletes exactly the approved versions', async () => {
          const f = (await held('done', 60, 'released', { firstRunBefore: false }));
          (await f.service.run(f.now));
          const listed = (await f.service.previewEarlierHolds(f.now));
          const approved = { holds: listed.holds.map(holdKey), revisions: listed.items.map((item) => item.revisionId) };
          expect(approved.holds).toHaveLength(2);
          // A dry run, and a list missing an item, change nothing.
          expect(await f.service.releaseApproved(approved, { now: f.now, dryRun: true })).toMatchObject({ refused: false, released: 0, deleted: [] });
          expect(await f.service.releaseApproved({ ...approved, revisions: [f.capture.id] }, { now: f.now }))
            .toMatchObject({ refused: true, unapproved: [f.old.id], released: 0, deleted: [] });
          expect([await f.leaseState(), await f.exists(f.old), await f.exists(f.capture)]).toEqual(['active', true, true]);
          // Approving only the baseline frees only the capture: approved as listed.
          expect(await f.service.releaseApproved({ holds: approved.holds.filter((key) => key.startsWith('baseline:')), revisions: [f.capture.id] },
            { now: f.now, dryRun: true })).toMatchObject({ refused: false, holds: 1 });
          const ran = (await f.service.releaseApproved(approved, { now: f.now, batch: 1 }));
          expect(ran).toMatchObject({ refused: false, holds: 2, released: 2, deleted: [f.capture.id, f.old.id], skipped: [], deletedBytes: 128 });
          expect([await f.leaseState(), await f.exists(f.old), await f.exists(f.capture)]).toEqual(['released', false, false]);
          expect((await f.service.previewEarlierHolds(f.now))).toMatchObject({ holds: [], items: [] });
        });

        it('keeps a version named to keep (a production test fixture) with the holds on it, and the run then stays within the list', async () => {
          const f = (await held('done', 60, 'released', { firstRunBefore: false }));
          (await f.service.run(f.now));
          const listed = (await f.service.previewEarlierHolds(f.now, [f.old.id]));
          expect(listed.holds.map((hold) => hold.kind)).toEqual(['baseline']);
          expect(listed.items.map((item) => item.revisionId)).toEqual([f.capture.id]);
          const ran = (await f.service.releaseApproved({ holds: listed.holds.map(holdKey), revisions: [f.capture.id] }, { now: f.now }));
          expect(ran).toMatchObject({ refused: false, released: 1, deleted: [f.capture.id] });
          expect([await f.leaseState(), await f.exists(f.old)]).toEqual(['active', true]);
          // The lease stays an earlier hold: no later run releases it.
          expect((await f.service.run(f.now)).releasedHolds).toBe(0);
          expect(await f.exists(f.old)).toBe(true);
        });

        it('rechecks each version just before deleting it', async () => {
          const f = (await held('done', 60, 'released', { firstRunBefore: false }));
          (await f.service.run(f.now));
          const listed = (await f.service.previewEarlierHolds(f.now));
          const working = (await f.task('active'));
          const deleteRevision = f.resources.deleteRevision.bind(f.resources);
          // A task starts from the old version while the first item is being deleted.
          f.resources.deleteRevision = async (id: string, options?: { allowCurrent?: boolean }) => {
            const deleted = await deleteRevision(id, options);
            (await f.store.createResourceLease({ attachmentId: f.data.id, revisionId: f.old.id, taskId: working.id, worldId: working.id,
              worldGeneration: 1, access: 'write', state: 'active' } as any));
            return deleted;
          };
          const ran = (await f.service.releaseApproved({ holds: listed.holds.map(holdKey), revisions: listed.items.map((item) => item.revisionId) },
            { now: f.now, batch: 1 }));
          expect(ran).toMatchObject({ released: 2, deleted: [f.capture.id], skipped: [f.old.id] });
          expect(await f.exists(f.old)).toBe(true);
        });
      });
    });

    it('keeps every data version on a private installation', async () => {
      const f = (await fixture());
      const now = Date.now();
      const data = (await f.attachment('data'));
      const old = (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(64, 1) }]));
      (await f.store.db.prepare('UPDATE resource_revisions SET createdAt=? WHERE id=?').run(now - 90 * DAY, old.id));
      const newer = (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(64, 2) }]));
      (await f.store.db.prepare('UPDATE resource_revisions SET createdAt=? WHERE id=?').run(now - 60 * DAY, newer.id));
      (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(64, 3) }]));
      expect((await f.service.run(now)).expiredVersions).toBe(0);
      expect((await f.store.getResourceRevision(old.id))).toBeDefined();
    });

    it('stops counting a checkpoint once it is queued for deletion', async () => {
      const f = (await fixture());
      const done = (await f.task('done', 1));
      (await f.worldCheckpoint(done.id, 1));
      expect((await f.usage()).retainedBytes).toBe(100);
      (await f.store.expireFinishedWorldCheckpoints(Date.now()));
      expect((await f.usage()).retainedBytes).toBe(0);
    });
  });

  describe('over-quota policy', () => {
    async function overQuota() {
      const f = (await fixture());
      const now = Date.now();
      const older = (await f.attachment('older'));
      // Random, so restic cannot compress it; the quota leaves room for its own metadata.
      (await f.resources.importFiles(older.id, [{ path: 'a.bin', data: crypto.randomBytes(40_000) }]));
      (await f.resources.importFiles(older.id, [{ path: 'a.bin', data: crypto.randomBytes(40_000) }]));
      const current = (await f.attachment('current'));
      (await f.resources.importFiles(current.id, [{ path: 'b.bin', data: crypto.randomBytes(40_000) }]));
      (await f.store.saveStorageLocation({ ...f.managed, quotaBytes: QUOTA }));
      return { ...f, now, older, current };
    }

    it('records when it went over, notices once per stage, and clears when back under', async () => {
      const f = (await overQuota());
      expect((await f.usage()).retainedBytes).toBeGreaterThan(QUOTA);
      (await f.service.enforceQuota(f.organizationId, f.now));
      (await f.service.enforceQuota(f.organizationId, f.now + DAY));
      expect(f.notices.map((notice) => notice.stage)).toEqual(['over']);
      expect(f.notices[0]).toMatchObject({ overSince: f.now, deleteAt: f.now + STORAGE_POLICY.overQuotaDeletionMs, quotaBytes: QUOTA });

      (await f.service.enforceQuota(f.organizationId, f.now + 336 * DAY));
      (await f.service.enforceQuota(f.organizationId, f.now + 359 * DAY));
      expect(f.notices.map((notice) => notice.stage)).toEqual(['over', '30d', '7d']);
      expect((await f.store.listResourceRevisions(f.older.id))).toHaveLength(2);

      (await f.store.saveStorageLocation({ ...f.managed, quotaBytes: 10 * QUOTA }));
      (await f.service.enforceQuota(f.organizationId, f.now + 360 * DAY));
      expect((await f.store.storageOverQuota(f.organizationId))).toBeUndefined();
    });

    it('is read-only for new data while over, but still saves work in progress', async () => {
      const f = (await overQuota());
      await expect(f.resources.importFiles(f.current.id, [{ path: 'c.bin', data: Buffer.alloc(10, 9) }]))
        .rejects.toThrow(/quota/);
      await expect(f.store.reserveStorageUpload('upload', f.organizationId, f.managed.id, 10, f.now + 60_000))
        .rejects.toThrow(/quota exceeded/);
      (await f.store.reserveStorageUpload('checkpoint', f.organizationId, f.managed.id, 10, f.now + 60_000, { enforceQuota: false }));
      expect((await f.checkpointRevision(f.current.id, Buffer.alloc(10, 7), f.now)).id).toBeTruthy();
    });

    it('deletes older versions first, after 12 months, only until the organization fits', async () => {
      const f = (await overQuota());
      (await f.service.enforceQuota(f.organizationId, f.now));
      (await f.service.enforceQuota(f.organizationId, f.now + STORAGE_POLICY.overQuotaDeletionMs));

      expect(f.notices.map((notice) => notice.stage)).toEqual(['over', 'deleted']);
      const olderRevisions = (await f.store.listResourceRevisions(f.older.id));
      expect(olderRevisions.map((revision) => revision.id)).toEqual([(await f.store.getResourceAttachment(f.older.id))!.currentRevisionId]);
      expect((await f.store.listResourceRevisions(f.current.id))).toHaveLength(1);
      // Pruned at once, whatever the schedule: the quota counts stored bytes.
      const pruned = (await f.store.repositoryPruneStates([repositoryName(f.older.id, f.managed.id)]))[0]!;
      expect(pruned.markedAt).toBeUndefined();
      expect(pruned.outcome!.bytesBefore - pruned.outcome!.bytesAfter).toBeGreaterThanOrEqual(40_000);
      expect((await f.usage()).retainedBytes).toBeLessThanOrEqual(QUOTA);
      expect((await f.store.storageOverQuota(f.organizationId))).toBeUndefined();
    });

    // CEO review of #1677: pruning only the repository it just deleted from,
    // the deletion went on to delete versions while another repository's
    // garbage (pruned 10 h ago, so inside the daily floor) still counted.
    it('prunes the garbage of every repository first, and deletes nothing when that brings it under', async () => {
      const f = (await overQuota());
      (await f.store.saveStorageLocation({ ...f.managed, quotaBytes: 10 * QUOTA }));
      const scratch = (await f.attachment('scratch'));
      const name = repositoryName(scratch.id, f.managed.id);
      const first = (await f.resources.importFiles(scratch.id, [{ path: 'c.bin', data: crypto.randomBytes(60_000) }]));
      (await f.resources.importFiles(scratch.id, [{ path: 'c.bin', data: Buffer.from('small') }]));
      // Its last prune finished 10 h ago.
      const attempt = (await f.store.startRepositoryPrune(name, { rule: 'requested', thresholdBytes: 2 ** 30, bytesBefore: 0 }, Date.now() - 10 * 3_600_000));
      (await f.store.finishRepositoryPrune(attempt, { bytesBefore: 0, bytesAfter: 0, durationMs: 1 }, Date.now() - 10 * 3_600_000));
      expect((await f.resources.deleteRevision(first.id))).toBeDefined();
      const marked = (await f.store.repositoryPruneStates([name]))[0]!;
      expect(marked.markedAt).toBeDefined();
      // Over by less than that garbage.
      const quota = (await f.usage()).retainedBytes - 30_000;
      (await f.store.saveStorageLocation({ ...f.managed, quotaBytes: quota }));
      (await f.service.enforceQuota(f.organizationId, f.now));
      (await f.service.enforceQuota(f.organizationId, f.now + STORAGE_POLICY.overQuotaDeletionMs));

      expect((await f.store.listResourceRevisions(f.older.id))).toHaveLength(2);
      expect((await f.store.listResourceRevisions(f.current.id))).toHaveLength(1);
      expect((await f.store.listResourceRevisions(scratch.id))).toHaveLength(1);
      expect((await f.store.repositoryPruneStates([name]))[0]!.markedAt).toBeUndefined();
      expect((await f.usage()).retainedBytes).toBeLessThanOrEqual(quota);
      expect((await f.store.storageOverQuota(f.organizationId))).toBeUndefined();
    });

    it('deletes nothing while a prune of the organization\'s garbage waits for its retry, or once stopping', async () => {
      const f = (await overQuota());
      const name = repositoryName(f.older.id, f.managed.id);
      (await f.store.markRepositoryGarbage(name, { bytes: 1_000 }));
      // A prune of it failed a minute ago: it is retried within the hour, and only then is anything deleted.
      (await f.store.startRepositoryPrune(name, { rule: 'requested', thresholdBytes: 2 ** 30, bytesBefore: 0 }, Date.now() - 60_000));
      (await f.service.enforceQuota(f.organizationId, f.now));
      (await f.service.enforceQuota(f.organizationId, f.now + STORAGE_POLICY.overQuotaDeletionMs));
      expect((await f.store.listResourceRevisions(f.older.id))).toHaveLength(2);
      expect((await f.store.storageOverQuota(f.organizationId))).toBeDefined();
      // The app stopping: no prune starts and nothing is deleted.
      const longAgo = Date.now() - 2 * DAY;
      (await f.store.db.prepare('UPDATE resource_repository_prunes SET startedAt=? WHERE repository=?').run(longAgo, name));
      f.service.stop();
      (await f.service.run(f.now + STORAGE_POLICY.overQuotaDeletionMs));
      (await f.service.enforceQuota(f.organizationId, f.now + STORAGE_POLICY.overQuotaDeletionMs));
      expect((await f.store.listResourceRevisions(f.older.id))).toHaveLength(2);
      expect((await f.store.repositoryPruneStates([name]))[0]!.startedAt).toBe(longAgo);
    });

    it('then deletes current data oldest first, but never data a task is using', async () => {
      const f = (await overQuota());
      (await f.store.saveStorageLocation({ ...f.managed, quotaBytes: 100 }));
      const inUse = (await f.store.getResourceAttachment(f.current.id))!.currentRevisionId!;
      (await f.store.db.prepare(`INSERT INTO resource_leases (id, attachmentId, revisionId, taskId, worldId, worldGeneration,
        access, state, createdAt) VALUES ('lease', ?, ?, 'task', 'world', 1, 'write', 'active', ?)`).run(f.current.id, inUse, f.now));

      (await f.service.enforceQuota(f.organizationId, f.now));
      (await f.service.enforceQuota(f.organizationId, f.now + STORAGE_POLICY.overQuotaDeletionMs));

      expect((await f.store.listResourceRevisions(f.older.id))).toHaveLength(0);
      expect((await f.store.getResourceAttachment(f.older.id))!.currentRevisionId).toBeUndefined();
      expect((await f.store.getResourceRevision(inUse))).toBeDefined();
      expect((await f.store.storageOverQuota(f.organizationId))).toBeDefined();
    });
  });

    describe('owner notices', () => {
      it('puts one current notice in each owner\'s inbox, emails them, and withdraws it once resolved', async () => {
        const f = (await fixture());
        (await f.store.setOrganizationMembership(f.organizationId, 'owner-1', 'owner'));
        (await f.store.setOrganizationMembership(f.organizationId, 'member-1', 'member'));
        const sent: Array<{ to: string; subject: string; text: string }> = [];
        const notify = storageNotifier({ store: f.store, publicUrl: 'https://tavya.test/',
          email: { configured: async () => true, send: async (message) => { sent.push(message); } },
          userEmail: async (userId) => `${userId}@example.com`, siteName: async () => 'tavya' });
        const notice = (stage: StorageNotice['stage']): StorageNotice => ({ organizationId: f.organizationId, stage,
          retainedBytes: 6 * 1024 ** 3, quotaBytes: 5 * 1024 ** 3, overSince: Date.parse('2026-10-01T00:00:00Z'),
          deleteAt: Date.parse('2027-10-01T00:00:00Z') });

        await notify(notice('over'));
        await notify(notice('30d'));
        const inbox = (await f.store.listInbox('owner-1', f.organizationId));
        expect(inbox).toHaveLength(1);
        expect(inbox[0]!.subject).toMatchObject({ kind: 'storage', stage: '30d', deleteAt: Date.parse('2027-10-01T00:00:00Z') });
        expect((await f.store.listInbox('member-1', f.organizationId))).toHaveLength(0);
        expect(sent.map((message) => message.to)).toEqual(['owner-1@example.com', 'owner-1@example.com']);
        expect(sent[1]).toMatchObject({ subject: expect.stringMatching(/over its tavya storage limit/) });
        // Where storage is added: the organization's own Plan & billing, as a full address.
        expect(sent[1]!.text).toMatch(/6\.0 GB of 5\.0 GB[\s\S]*Free space, or add storage in Plan & billing, before 2027-10-01 \(30 days\)[\s\S]*Add storage in Plan & billing: https:\/\/tavya\.test\/\S*settings#settings-plan$/);

        await notify(notice('resolved'));
        expect((await f.store.listInbox('owner-1', f.organizationId))).toHaveLength(0);
        expect(sent).toHaveLength(2);
      });
    });

  describe('storage page', () => {
    it('records what each organization stores today, for Insights\' storage over time', async () => {
      const f = (await fixture());
      const data = (await f.attachment('data'));
      (await f.resources.importFiles(data.id, [{ path: 'file.bin', data: Buffer.alloc(4096, 7) }]));
      const doing = (await f.task('waiting'));
      (await f.worldCheckpoint(doing.id, Date.now()));
      const now = Date.now();
      (await f.service.run(now));
      const day = JSON.parse((await f.store.kvGet(`storage-day:${f.organizationId}:${new Date(now).toISOString().slice(0, 10)}`))!);
      const stored = (await f.usage()).retainedBytes;
      expect(day.bytes).toBe(stored);
      expect(day.byKind.workspaces).toBe(100);
      expect(day.byKind.resources).toBeGreaterThan(0);
      expect(day.byKind.resources + day.byKind.workspaces + day.byKind.reviewFiles + day.byKind.other).toBe(stored);
      expect(day.byProject[f.project.id]).toBe(day.byKind.resources + day.byKind.workspaces);
    });

    it('shows deleted data the bucket still holds, without counting it toward the quota', async () => {
      const f = (await fixture());
      const data = (await f.attachment('data'));
      (await f.resources.importFiles(data.id, [{ path: 'a.bin', data: Buffer.alloc(300, 1) }]));
      const runs: number[] = [];
      const until = Date.parse('2026-11-09T00:00:00Z');
      const reconciler = { run: async (now?: number) => { runs.push(now!); },
        report: async () => ({ at: 1, organizations: { [f.organizationId]: { live: 1, pendingDelete: 25e9, pendingDeleteUntil: until, untracked: 0 } } }) as any };
      const service = new ManagedStorageService({ store: f.store, resources: f.resources, reconciler });
      const before = (await f.service.contents(f.organizationId));
      const view = (await service.contents(f.organizationId));
      expect(view.pendingDeletion).toEqual({ bytes: 25e9, until, measuredAt: 1 });
      expect(view.retainedBytes).toBe(before.retainedBytes);
      expect(before.pendingDeletion).toBeUndefined();
      // The hourly run settles unrecorded uploads and reconciles.
      (await service.run(5));
      expect(runs).toEqual([5]);
    });

    it('groups what an organization stores by project and lets an owner clear history', async () => {
      const f = (await fixture());
      const data = (await f.attachment('data'));
      (await f.resources.importFiles(data.id, [{ path: 'a.bin', data: Buffer.alloc(300, 1) }]));
      (await f.resources.importFiles(data.id, [{ path: 'a.bin', data: Buffer.alloc(200, 2) }]));
      const done = (await f.task('done', Date.now()));
      (await f.worldCheckpoint(done.id, Date.now()));

      const view = (await f.service.contents(f.organizationId));
      const stored = (await f.store.resourceStoredBytes(data.id));
      expect(stored).toBeGreaterThan(500);
      expect(view.projects).toEqual([expect.objectContaining({ projectId: f.project.id, name: 'Data', bytes: stored + 100,
        resources: [{ id: data.id, name: 'data', bytes: stored, currentBytes: 200, olderVersions: 1, taskCopies: 0 }],
        checkpoints: { count: 1, bytes: 100, finishedCount: 1, finishedBytes: 100 } })]);
      expect(view.policy).toEqual({ finishedTaskCheckpointDays: 30, overQuotaDeletionDays: 365 });
      // The parts add up to what the quota counts.
      expect(view.projects[0]!.bytes + view.otherBytes).toBe(view.retainedBytes);

      const deleted = (await f.service.deleteOlderVersions(data.id));
      expect(deleted.deleted).toBe(1);
      expect(deleted.bytes).toBe(stored - (await f.store.resourceStoredBytes(data.id)));
      expect(deleted.bytes).toBeGreaterThanOrEqual(300);
      // Pruned at once: the space is free now, not at the week's prune.
      const pruned = (await f.store.repositoryPruneStates([repositoryName(data.id, f.managed.id)]))[0]!;
      expect(pruned.markedAt).toBeUndefined();
      expect(pruned.outcome).toBeDefined();
      expect((await f.service.deleteFinishedWorkspaces(f.organizationId, f.project.id))).toEqual({ queued: 1 });
      const after = (await f.service.contents(f.organizationId));
      expect(after.projects[0]).toMatchObject({ bytes: (await f.store.resourceStoredBytes(data.id)), checkpoints: { count: 0 } });
    });

    it('Delete older versions prunes even when the forget estimated nothing', async () => {
      const f = (await fixture());
      const data = (await f.attachment('data'));
      (await f.resources.importFiles(data.id, [{ path: 'a.bin', data: crypto.randomBytes(50_000) }]));
      (await f.resources.importFiles(data.id, [{ path: 'a.bin', data: Buffer.from('small') }]));
      // Its summary says it added nothing (its data first came with a snapshot an earlier prune kept for it).
      vi.spyOn(f.resources.restic as any, 'storedBy').mockResolvedValue({ bytes: 0, unestimated: 0 });
      const before = (await f.store.resourceStoredBytes(data.id));
      const deleted = (await f.service.deleteOlderVersions(data.id));
      expect(deleted.deleted).toBe(1);
      expect(deleted.bytes).toBeGreaterThanOrEqual(45_000);
      expect((await f.store.resourceStoredBytes(data.id))).toBeLessThan(before - 45_000);
      expect((await f.store.repositoryPruneStates([repositoryName(data.id, f.managed.id)]))[0]!.outcome).toBeDefined();
    });

    // pramana's storage page said 1.22 TB for a project while the organization
    // stored 56 GB: every version's full size was added up, although versions
    // share their unchanged files.
    it('counts versions that share most of their files once, as the quota does', async () => {
      const f = (await fixture());
      const data = (await f.attachment('data'));
      const big = crypto.randomBytes(40_000);
      for (let version = 0; version < 6; version++)
        (await f.resources.importFiles(data.id, [{ path: 'big.bin', data: big }, { path: 'small.txt', data: Buffer.from(`v${version}`) }]));
      const view = (await f.service.contents(f.organizationId));
      const resource = view.projects[0]!.resources[0]!;
      expect(resource.olderVersions).toBe(5);
      expect(resource.currentBytes).toBeGreaterThanOrEqual(40_000);
      // Six logical copies would be 240 kB; stored once it is about 40 kB.
      expect(resource.bytes).toBeLessThan(2 * 40_000);
      expect(view.projects[0]!.bytes).toBeLessThanOrEqual(view.retainedBytes);
      expect(view.projects[0]!.bytes + view.otherBytes).toBe(view.retainedBytes);
    });
  });
});
