import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storeBackends } from './helpers/store-backends.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { StorageLocationService } from '../src/store/storage-locations.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldAccessService } from '../src/world/access.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService, WorldNotRunningError } from '../src/world/resources.js';
import { runHostRestic } from '../src/world/restic.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';
import type { World } from '../src/world/types.js';

// #1153: which writable resources Review lists. The page reads what was saved
// and measured as the task entered Review (and since); it never opens the
// world. Real restic, worktree worlds. End to end: resource-review-workflow.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()!(); });

const tick = () => new Promise((resolve) => setTimeout(resolve, 30)); // past the kernel's file clock

describe.each(storeBackends)('what Review lists ($name)', ({ open }) => {
  async function fixture(files: Record<string, string>, options: { onDemand?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-review-changes-'));
    const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\n');
    await git(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-q', '-m', 'init']);
    const store = await open();
    const project = await store.createProject('Review', { repos: [repo] });
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
    const managed = new LocalObjectStore(path.join(dir, 'objects'));
    const locations = new StorageLocationService(store, managed, broker);
    const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(managed, broker, locations), broker,
      undefined, locations, { proxyReads: true });
    const data = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
      name: 'Data', driver: 'volume@1', target: { kind: 'path', path: 'data' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review', onDemand: options.onDemand ?? false });
    const first = await resources.importFiles(data.id, Object.entries(files).map(([file, text]) => ({ path: file, data: Buffer.from(text) })));
    const opened: World[] = [];
    cleanups.push(async () => {
      for (const world of opened) {
        await resources.release(world.handle).catch(() => undefined);
        spawnSync('chmod', ['-R', 'u+w', world.handle.root]);
        await world.destroy().catch(() => undefined);
      }
      await store.close(); fs.rmSync(dir, { recursive: true, force: true });
    });
    const worldFor = async (taskId: string, revisions: Record<string, string> = {}, generation = 1) => {
      const world = await worlds.create('worktree', { taskId, repo, base: 'main' });
      world.handle = await resources.materialize(project.id, taskId, world, generation, revisions);
      world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
      opened.push(world);
      return world;
    };
    const task = async (title: string, revisions: Record<string, string> = {}, parentTaskId?: string) => {
      const record = await store.createTask({ projectId: project.id, title, workflow: 'software-dev',
        workflowVersion: '1.0.0', params: { prompt: title }, ...(parentTaskId ? { parentTaskId } : {}) });
      return { id: record.id, world: await worldFor(record.id, revisions) };
    };
    const at = (world: World, file: string) => path.join(world.handle.root, 'data', file);
    const write = async (world: World, file: string, text: string) => {
      await tick();
      fs.mkdirSync(path.dirname(at(world, file)), { recursive: true });
      fs.writeFileSync(at(world, file), text);
    };
    let reviews = 0;
    /** As the workflows enter Review. */
    const review = async (taskId: string) => {
      await resources.beginReview(taskId, `review-${++reviews}`);
      await resources.inspectReview(taskId);
    };
    const versions = async () => (await store.listResourceRevisions(data.id)).map((revision) => revision.id).sort();
    const current = async () => (await store.getResourceAttachment(data.id))!.currentRevisionId;
    const tool = (world: World, ...args: string[]) => new Promise<number | null>((resolve) => {
      spawn(path.join(world.handle.root, '.karmax-injection/bin/tavya-data'), args, { cwd: world.handle.root, stdio: 'ignore' }).on('close', resolve);
    });
    return { dir, store, worlds, locations, resources, project, data, first, task, worldFor, at, write, review, versions, current, tool };
  }
  const changed = (added: number, modified: number, deleted: number) => [expect.objectContaining({
    resource: expect.objectContaining({ name: 'Data' }), summary: expect.objectContaining({ added, modified, deleted }) })];

  it('lists a copy until it is compared, then not at all when untouched, without running restic or opening the world', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Reader');
    await f.resources.checkpoint(t.world.handle); // a park while it worked
    expect(await f.resources.beginReview(t.id, 'one')).toBe(1);
    expect(await f.resources.reviewChanges(t.id)).toEqual([{ resource: expect.objectContaining({ id: f.data.id }) }]);
    const backup = vi.spyOn(f.resources.restic, 'backup');
    const diff = vi.spyOn(f.resources.restic, 'diff');
    await f.resources.inspectReview(t.id);
    const openWorld = vi.spyOn(f.worlds, 'open');
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
    expect(diff).not.toHaveBeenCalled();
    expect(openWorld).not.toHaveBeenCalled();
    expect(await f.versions()).toEqual([f.first.id]);
  }, 120_000);

  it('compares contents: new times, modes and rewritten identical bytes are no change and no version', async () => {
    const f = await fixture({ 'a.txt': 'same bytes', 'b/c.txt': 'c' });
    const t = await f.task('Toucher');
    await f.write(t.world, 'a.txt', 'same bytes');
    fs.utimesSync(f.at(t.world, 'b/c.txt'), new Date(), new Date());
    fs.chmodSync(f.at(t.world, 'b/c.txt'), 0o600);
    await f.review(t.id);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);
    await f.resources.settleReview(t.id);
    expect(await f.versions()).toEqual([f.first.id]);
    // An edit that keeps the file's size is one.
    const u = await f.task('Editor');
    await f.write(u.world, 'a.txt', 'SAME BYTES');
    await f.review(u.id);
    expect(await f.resources.reviewChanges(u.id)).toEqual(changed(0, 1, 0));
  }, 120_000);

  it('a changed copy saved for Review is not saved again by the park that follows', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Editor');
    await f.write(t.world, 'b.txt', 'b');
    await f.review(t.id);
    const saved = await f.versions();
    const backup = vi.spyOn(f.resources.restic, 'backup');
    const [parked] = await f.resources.checkpoint(t.world.handle);
    expect(backup).not.toHaveBeenCalled();
    expect(saved).toContain(parked!.revisionId);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(1, 0, 0));
    // Restored from that park, it still shows what it changed, and publishes it.
    const restored = await f.worldFor(t.id, { [f.data.id]: parked!.revisionId }, 2);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(1, 0, 0));
    expect(fs.readFileSync(f.at(restored, 'b.txt'), 'utf8')).toBe('b');
    await f.resources.settleReview(t.id);
    expect(await f.current()).not.toBe(f.first.id);
  }, 120_000);

  it('an unchanged copy restored from a park stays unlisted', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Reader');
    await f.review(t.id);
    const [parked] = await f.resources.checkpoint(t.world.handle);
    expect(parked!.revisionId).toBe(f.first.id);
    await f.worldFor(t.id, { [f.data.id]: parked!.revisionId }, 2);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);
  }, 120_000);

  it('a Review begun before this release is cleared by the park that saved it as the published version (#1146)', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Reader');
    await f.resources.checkpoint(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);
    // Never saved: nothing is known of it, so it is listed.
    const u = await f.task('Never parked');
    expect(await f.resources.reviewChanges(u.id)).toEqual([{ resource: expect.objectContaining({ id: f.data.id }) }]);
  }, 120_000);

  it('fetching and dropping on-demand parts is no change; a changed part is, and only it is saved', async () => {
    const f = await fixture({ 'ocr/1.txt': 'one', 'ocr/2.txt': 'two', 'mt/x.txt': 'x', 'README': 'r' }, { onDemand: true });
    const before = await f.versions();
    const t = await f.task('Fetcher');
    expect(await f.tool(t.world, 'get', 'data/ocr')).toBe(0);
    expect(await f.tool(t.world, 'get', 'data/mt')).toBe(0);
    expect(await f.tool(t.world, 'drop', 'data/mt')).toBe(0);
    await f.review(t.id);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);
    // Nothing more is read while the parts it holds stay untouched: not by the park, not by Confirm.
    const backup = vi.spyOn(f.resources.restic, 'backup');
    await f.resources.checkpoint(t.world.handle);
    await f.resources.settleReview(t.id);
    expect(backup).not.toHaveBeenCalled();
    expect(await f.versions()).toEqual(before);

    const u = await f.task('Editor');
    expect(await f.tool(u.world, 'get', 'data/ocr')).toBe(0);
    await f.review(u.id);
    expect(await f.resources.reviewChanges(u.id)).toEqual([]);
    // Another part fetched, unchanged, beside a real edit and a deletion.
    expect(await f.tool(u.world, 'get', 'data/mt')).toBe(0);
    await f.write(u.world, 'ocr/1.txt', 'ONE');
    fs.rmSync(f.at(u.world, 'ocr/2.txt'));
    await f.review(u.id);
    expect(await f.resources.reviewChanges(u.id)).toEqual(changed(0, 1, 1));
    await f.resources.settleReview(u.id);
    expect((await f.resources.verifyRevision(f.project.id, f.data.id, (await f.current())!, 0, 10)).files.map((file) => file.path).sort())
      .toEqual(['README', 'mt/x.txt', 'ocr/1.txt']);
  }, 180_000);

  it('a baseline that moved is not this task\'s change', async () => {
    const f = await fixture({ 'a.txt': 'a', 'b.txt': 'b' });
    const reader = await f.task('Reader');
    const editor = await f.task('Editor');
    const other = await f.task('Publisher');
    await f.write(other.world, 'a.txt', 'a2');
    await f.review(other.id);
    await f.resources.settleReview(other.id);
    const published = await f.current();
    expect(published).not.toBe(f.first.id);
    // Without taking it in, and after (as Review does).
    await f.review(reader.id);
    expect(await f.resources.reviewChanges(reader.id)).toEqual([]);
    // A copy without changes of its own takes nothing in: it publishes nothing (#1293).
    expect(await f.resources.integratePublished(reader.id)).toEqual([]);
    await f.review(reader.id);
    expect(fs.readFileSync(f.at(reader.world, 'a.txt'), 'utf8')).toBe('a');
    expect(await f.resources.reviewChanges(reader.id)).toEqual([]);
    await f.resources.settleReview(reader.id);
    expect(await f.current()).toBe(published);

    await f.write(editor.world, 'c.txt', 'c');
    await f.resources.integratePublished(editor.id);
    await f.review(editor.id);
    expect(await f.resources.reviewChanges(editor.id)).toEqual(changed(1, 0, 0));
  }, 180_000);

  it('a sub-task\'s copy is compared with its parent\'s, which changed it', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const parent = await f.task('Parent');
    await f.write(parent.world, 'a.txt', 'the parent\'s');
    const child = await f.task('Child', await f.resources.snapshotForks(parent.world.handle), parent.id);
    expect(fs.readFileSync(f.at(child.world, 'a.txt'), 'utf8')).toBe('the parent\'s');
    await f.review(child.id);
    expect(await f.resources.reviewChanges(child.id)).toEqual([]);
    await f.write(child.world, 'b.txt', 'b');
    await f.review(child.id);
    expect(await f.resources.reviewChanges(child.id)).toEqual(changed(1, 0, 0));
  }, 120_000);

  it('is measured again after someone writes during Review: a park, a terminal, the Files page, tavya push', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Reader');
    await f.review(t.id);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);

    await f.write(t.world, 'a.txt', 'b');
    await f.resources.checkpoint(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(0, 1, 0));
    await f.write(t.world, 'a.txt', 'a'); // put back
    await f.resources.checkpoint(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);

    // A terminal, desktop or review action closes: the world parks without a checkpoint.
    const provider = f.worlds.get('worktree');
    vi.spyOn(f.worlds, 'get').mockReturnValue(Object.assign(Object.create(provider), { capabilities: { remote: true } }));
    await f.store.saveView(t.id, { taskId: t.id, stage: 'review', status: 'waiting', updatedAt: Date.now(), messages: [], actions: [], state: {} } as any);
    const access = new WorldAccessService(f.store, f.worlds, undefined, f.resources);
    await f.write(t.world, 'terminal.txt', 'typed');
    await access.releaseLeaseAndParkIfIdle(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(1, 0, 0));
    fs.rmSync(f.at(t.world, 'terminal.txt'));
    await access.releaseLeaseAndParkIfIdle(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);

    // Stopped by its provider meanwhile: not started for this, and not taken for unchanged.
    const stopped = vi.spyOn(f.worlds, 'open').mockImplementation(async (_handle, options) => {
      expect(options).toEqual({ wake: false });
      throw new WorldNotRunningError();
    });
    await f.resources.saveReviewed(t.id);
    stopped.mockRestore();
    expect(await f.resources.reviewChanges(t.id)).toEqual([{ resource: expect.objectContaining({ id: f.data.id }) }]);
    await access.releaseLeaseAndParkIfIdle(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);

    // Edited in Files: listed, uncompared, until the next park.
    await f.resources.noteEdited(t.id, ['elsewhere/data/x']);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);
    await f.resources.noteEdited(t.id, ['data/a.txt']);
    expect(await f.resources.reviewChanges(t.id)).toEqual([{ resource: expect.objectContaining({ id: f.data.id }) }]);
    await f.resources.checkpoint(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual([]);

    // tavya push into the task.
    const laptop = path.join(f.dir, 'laptop'); fs.mkdirSync(laptop);
    fs.writeFileSync(path.join(laptop, 'a.txt'), 'a'); fs.writeFileSync(path.join(laptop, 'pushed.txt'), 'pushed');
    const grant = await f.resources.workspaceGrant(f.data.id, { access: 'append', publicUrl: await f.resources.loopbackUrl() });
    const saved = await runHostRestic(['backup', '--json', '--host', 'tavya', '--no-cache', '.'], grant.env, { cwd: laptop });
    const snapshot = JSON.parse(saved.stdout.trim().split('\n').pop()!).snapshot_id;
    await f.resources.importWorkspaceSnapshot(t.id, t.world, f.data.id, snapshot);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(1, 0, 0));
  }, 180_000);

  it('a copy that cannot be saved is listed with the reason, never taken for unchanged', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Editor');
    await f.write(t.world, 'a.txt', 'a2');
    const backup = vi.spyOn(f.resources.restic, 'backup').mockRejectedValue(new Error('Data kept changing'));
    await f.review(t.id);
    expect(await f.resources.reviewChanges(t.id)).toEqual([{ resource: expect.objectContaining({ id: f.data.id }), error: 'Data kept changing' }]);
    backup.mockRestore();
    await f.resources.checkpoint(t.world.handle);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(0, 1, 0));
  }, 120_000);

  it('publishing an unchanged copy directly makes no version, also of a resource that has none', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const empty = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
      name: 'Empty', driver: 'volume@1', target: { kind: 'path', path: 'data-empty' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review' });
    const t = await f.task('Reader');
    // Its folder is not there, then there and empty: parks and Confirm work, as with any unchanged resource.
    for (const folder of [false, true]) {
      if (folder) fs.mkdirSync(path.join(t.world.handle.root, 'data-empty'));
      expect(await f.resources.checkpoint(t.world.handle)).toEqual([{ attachmentId: f.data.id, revisionId: f.first.id }]);
      await f.review(t.id);
      expect(await f.resources.reviewChanges(t.id)).toEqual([]);
      await f.resources.settleReview(t.id);
    }
    expect((await f.resources.promote(t.id, f.data.id)).revision.id).toBe(f.first.id);
    await expect(f.resources.promote(t.id, empty.id)).rejects.toThrow('nothing to publish');
    expect((await f.store.getResourceAttachment(empty.id))!.currentRevisionId).toBeUndefined();
    expect(await f.versions()).toEqual([f.first.id]);
    // Its first files are a change.
    fs.writeFileSync(path.join(t.world.handle.root, 'data-empty/first.txt'), 'first');
    await f.review(t.id);
    expect(await f.resources.reviewChanges(t.id)).toEqual([expect.objectContaining({
      resource: expect.objectContaining({ id: empty.id }), summary: expect.objectContaining({ added: 1, modified: 0, deleted: 0 }) })]);
    await f.resources.settleReview(t.id);
    expect((await f.store.getResourceAttachment(empty.id))!.currentRevisionId).toBeTruthy();
  }, 120_000);

  it('an excluded change stays listed as it was and is not published', async () => {
    const f = await fixture({ 'a.txt': 'a' });
    const t = await f.task('Editor');
    await f.write(t.world, 'a.txt', 'a2');
    await f.review(t.id);
    await f.resources.setReviewExcluded(t.id, f.data.id, true);
    expect(await f.resources.reviewChanges(t.id)).toEqual(changed(0, 1, 0));
    await f.resources.settleReview(t.id);
    expect(await f.current()).toBe(f.first.id);
  }, 120_000);

  it('a resource moved to another storage location is still compared by content, not by size', async () => {
    const f = await fixture({ 'db.sqlite': 'page-1|page-2', 'b.txt': 'b' });
    const organizationId = f.project.organizationId!;
    const elsewhere = await f.locations.connectS3(organizationId, { name: 'Elsewhere', endpoint: 'https://objects.example',
      bucket: 'tenant-data', accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' });
    await f.store.saveStorageLocation({ ...elsewhere, status: 'ready' });
    const objects = f.locations.objectStore.bind(f.locations);
    const other = new LocalObjectStore(path.join(f.dir, 'elsewhere'));
    vi.spyOn(f.locations, 'objectStore').mockImplementation(async (id) => id === elsewhere.id ? other : objects(id));
    const toucher = await f.task('Toucher');
    const editor = await f.task('Editor');
    await f.store.updateResourceAttachment(f.data.id, { storageLocationId: elsewhere.id });

    // Rewritten with the same bytes: no change, and no copy of the resource in the new location.
    await f.write(toucher.world, 'db.sqlite', 'page-1|page-2');
    await f.review(toucher.id);
    expect(await f.resources.reviewChanges(toucher.id)).toEqual([]);
    await f.resources.settleReview(toucher.id);
    expect(await f.versions()).toEqual([f.first.id]);

    // Same size, other bytes (a database page): a change, published to the new location.
    await f.write(editor.world, 'db.sqlite', 'page-1|PAGE-2');
    await f.review(editor.id);
    expect(await f.resources.reviewChanges(editor.id)).toEqual(changed(0, 1, 0));
    await f.resources.settleReview(editor.id);
    const published = (await f.store.getResourceRevision((await f.current())!))!;
    expect(published.id).not.toBe(f.first.id);
    expect(published.storageLocationId).toBe(elsewhere.id);
  }, 180_000);
});
