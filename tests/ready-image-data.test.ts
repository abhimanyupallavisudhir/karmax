import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';

// Ready images (wiki features/ready-images): the project's data in an image,
// and a task's restore of the current version on top of that copy, with real
// restic running in a world that says it is remote (the fixture of
// resource-remote-world.test.ts).

/** Each test runs real restic several times, as jobs in worlds: ~10-25 s on a
 * 2-CPU host, and CI runners are up to twice as slow. */
const REAL_RESTIC_MS = 120_000;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/**
 * A world that says it is a remote sandbox (an E2B one) but runs its commands
 * on this host: everything restic does there goes the remote way, as a durable
 * job in the world, with the binary fetched from the gateway's public route.
 */
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-remote-resources-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\n');
  await gitOrThrow(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-qm', 'base']);
  const store = await Store.create(':memory:');
  cleanups.push(() => store.close());
  const project = await store.createProject('Remote', { repos: [repo] });
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  let gatewayUrl = '';
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker,
    undefined, undefined, { world: () => gatewayUrl });
  const tokens = new TokenAuthority();
  const client = { workflow: { getHandle: () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', resources });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'test', resources, broker,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web',
    agentInfo: { provider: 'mock', reason: 'remote resource test' } });
  const server = await gateway.listen(await findFreePortFrom(49_900));
  cleanups.push(() => server.close());
  gatewayUrl = server.url;
  const attachment = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'Data', driver: 'volume@1', target: { kind: 'path', path: 'data' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' });
  const sandbox = async (title: string) => {
    const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.26.0',
      params: { prompt: title } });
    const world = await worlds.create('worktree', { taskId: task.id, repo, base: 'main' });
    cleanups.push(() => world.destroy());
    world.handle = { ...world.handle, kind: 'e2b' };
    vi.spyOn(worlds, 'open').mockResolvedValue(world);
    return { task, world };
  };
  return { dir, store, project, resources, attachment, sandbox, worlds, gatewayUrl };
}


it('restores a new version on top of the image\'s copy: only changed files written, removed ones deleted', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'keep.txt', data: Buffer.from('same') },
    { path: 'change.txt', data: Buffer.from('before') }, { path: 'old/gone.txt', data: Buffer.from('x') }]);
  const { task, world } = await f.sandbox('Image');
  const held = await f.resources.materializeImage(f.project.id, world);
  expect(held).toEqual({ [f.attachment.id]: { revisionId: expect.any(String), target: 'data', bytes: expect.any(Number) } });
  const root = world.handle.root;
  const keep = fs.statSync(path.join(root, 'data/keep.txt'));
  expect(fs.readFileSync(path.join(root, 'data/change.txt'), 'utf8')).toBe('before');

  await f.resources.importFiles(f.attachment.id, [{ path: 'keep.txt', data: Buffer.from('same') },
    { path: 'change.txt', data: Buffer.from('after!') }, { path: 'new.txt', data: Buffer.from('new') }]);
  world.handle = await f.resources.materialize(f.project.id, task.id, world, 1, {}, { overImage: held });
  expect(fs.readFileSync(path.join(root, 'data/change.txt'), 'utf8')).toBe('after!');
  expect(fs.readFileSync(path.join(root, 'data/new.txt'), 'utf8')).toBe('new');
  expect(fs.existsSync(path.join(root, 'data/old/gone.txt'))).toBe(false);
  // Unchanged content stays the file it was (restic's --overwrite if-changed sets only its metadata).
  expect(fs.readFileSync(path.join(root, 'data/keep.txt'), 'utf8')).toBe('same');
  expect(fs.statSync(path.join(root, 'data/keep.txt')).ino).toBe(keep.ino);
}, REAL_RESTIC_MS);

it('keeps the image\'s copy of the very version a world restores, running no restore at all', async () => {
  const f = await fixture();
  await f.resources.importFiles(f.attachment.id, [{ path: 'a.txt', data: Buffer.from('a') }]);
  const { task, world } = await f.sandbox('Image');
  const held = await f.resources.materializeImage(f.project.id, world);
  const restic = (f.resources as any).restic;
  const restoreMany = vi.spyOn(restic, 'restoreMany');
  world.handle = await f.resources.materialize(f.project.id, task.id, world, 1, {}, { overImage: held });
  expect(restoreMany).toHaveBeenCalledWith(world, [], expect.anything());
  expect(fs.readFileSync(path.join(world.handle.root, 'data/a.txt'), 'utf8')).toBe('a');
  // Recorded as restored, as any other, so the task's lease and later saves treat it alike.
  expect((await f.store.eventsOfType(task.id, 'world.resource-restored')).map((event) => event.payload))
    .toEqual([expect.objectContaining({ attachmentId: f.attachment.id, revisionId: held[f.attachment.id]!.revisionId, durationMs: 0 })]);
}, REAL_RESTIC_MS);

it('restores a read-only resource on top of the image\'s read-only copy', async () => {
  const f = await fixture();
  const readOnly = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
    name: 'Corpus', driver: 'volume@1', target: { kind: 'path', path: 'corpus' }, access: 'read', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'discard' });
  await f.resources.importFiles(readOnly.id, [{ path: 'a.txt', data: Buffer.from('a') }, { path: 'b.txt', data: Buffer.from('b') }]);
  const { task, world } = await f.sandbox('Image');
  const held = await f.resources.materializeImage(f.project.id, world);
  const root = world.handle.root;
  cleanups.push(() => { fs.chmodSync(path.join(root, 'corpus'), 0o755); for (const file of fs.readdirSync(path.join(root, 'corpus'))) fs.chmodSync(path.join(root, 'corpus', file), 0o644); });
  expect(fs.statSync(path.join(root, 'corpus/a.txt')).mode & 0o222).toBe(0);
  await f.resources.importFiles(readOnly.id, [{ path: 'a.txt', data: Buffer.from('A2') }]);
  world.handle = await f.resources.materialize(f.project.id, task.id, world, 1, {}, { overImage: held });
  expect(fs.readFileSync(path.join(root, 'corpus/a.txt'), 'utf8')).toBe('A2');
  expect(fs.existsSync(path.join(root, 'corpus/b.txt'))).toBe(false);
  expect(fs.statSync(path.join(root, 'corpus/a.txt')).mode & 0o222).toBe(0);
}, REAL_RESTIC_MS);

it('leaves a resource in the world\'s root or nested in another\'s place out of the image', async () => {
  const f = await fixture();
  const nested = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
    name: 'Nested', driver: 'volume@1', target: { kind: 'path', path: 'data/inner' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' });
  await f.resources.importFiles(f.attachment.id, [{ path: 'x.txt', data: Buffer.from('x') }]);
  await f.resources.importFiles(nested.id, [{ path: 'y.txt', data: Buffer.from('y') }]);
  const { world } = await f.sandbox('Image');
  expect(await f.resources.materializeImage(f.project.id, world)).toEqual({});
}, REAL_RESTIC_MS);
