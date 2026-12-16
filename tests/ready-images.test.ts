import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { ReadyImages, READY_IMAGES_FLAG } from '../src/world/ready-images.js';
import { ReadyImageUnusable, type World, type WorldHandle, type WorldSpec } from '../src/world/types.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { ProjectEnvironment } from '../src/store/project-environment.js';
import { finishReadyImage, getReadyImage, listReadyImages, readyImagePlan, startReadyImage, recordReadyImagePlan,
  type ReadyImageDetail } from '../src/store/ready-images.js';
import { imageInputsDigest, builderTaskId } from '../src/domain/ready-image.js';
import { WorldLifecycleManager } from '../src/world/runners.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import type { MachineShape } from '../src/domain/computer.js';

// Ready images (wiki features/ready-images): which image a new world starts
// from, every way it falls back to today's setup (and says why), builds, and
// cleanup — against a fake E2B that records what it was asked.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const HASH = 'abcdef0123456789';

interface FakeOptions {
  /** Throw from create when asked for the ready image's snapshot. */
  failImageCreate?: Error;
  /** The dependency hash a world reports. */
  hash?: string;
  /** The provider it stands for (its image-size rule: computer-limits.ts readyImageFit). */
  kind?: string;
  /** Its world says provisioning ran again on the image (a VM whose image predates tavya's). */
  reprovisioned?: boolean;
}

function fakeE2b(options: FakeOptions = {}) {
  const specs: WorldSpec[] = [];
  const destroyed: string[] = [];
  const captured: string[] = [];
  const deleted: string[] = [];
  const commands: string[] = [];
  let sandboxes = 0;
  const kind = options.kind ?? 'e2b';
  const provider = {
    kind, parkable: true,
    capabilities: { remote: true, pty: true, snapshots: true, ports: true, networkPolicy: true },
    async create(spec: WorldSpec): Promise<World> {
      specs.push(spec);
      if (spec.readyImage && options.failImageCreate) throw options.failImageCreate;
      const id = `sbx-${++sandboxes}`;
      const sources = spec.repos ?? (spec.repo ? [spec.repo] : []);
      const repos = sources.map((source) => ({ name: path.basename(source).replace(/\.git$/, ''), repo: source,
        root: `/home/user/workspace/${path.basename(source).replace(/\.git$/, '')}`, branch: `tavya/${spec.taskId}`,
        base: spec.repositoryBranches?.[source]?.base ?? spec.base, baseSha: 'b'.repeat(40),
        ...(spec.readyImage ? { fetchedCommits: 3 } : {}) }));
      const handle: WorldHandle = { version: 2, kind, provider: kind, id: spec.taskId, root: '/home/user/workspace',
        branch: `tavya/${spec.taskId}`, base: spec.base, repos, sealedProviderRef: id,
        meta: { environmentArtifact: spec.environment?.snapshot ?? 'template',
          ...(spec.readyImage && options.reprovisioned ? { reprovisioned: true } : {}) } } as WorldHandle;
      const world: World = {
        handle,
        async exec(cmd: string, args: string[]) {
          const line = [cmd, ...args].join(' ');
          commands.push(line);
          if (line.includes('ls-tree')) return { code: 0, stdout: `${options.hash ?? HASH}\n`, stderr: '' };
          if (line.includes('du -sxb')) return { code: 0, stdout: '1234567\n', stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
        async destroy() { destroyed.push(id); },
      } as unknown as World;
      return world;
    },
    async open() { throw new Error('not used'); },
    async captureImage(world: World, name: string) { captured.push(name); return { ref: `snap-${name}` }; },
    async deleteImage(ref: string) { deleted.push(ref); },
    async listImages() { return captured.map((name) => ({ ref: `snap-${name}`, name })); },
  };
  return { provider, specs, destroyed, captured, deleted, commands };
}

async function fixture(options: FakeOptions & { flag?: boolean; connection?: boolean } = {}) {
  const store = await Store.create(':memory:');
  cleanups.push(() => store.close());
  const content = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ready-images-'));
  cleanups.push(() => fs.rmSync(content, { recursive: true, force: true }));
  if (options.flag !== false) await setRolloutStage(store, READY_IMAGES_FLAG, 'on');
  const kind = options.kind ?? 'e2b';
  const project = await store.createProject('Ready', { worldProvider: kind } as any);
  if (options.connection !== false)
    await store.upsertWorldProviderConnection({ organizationId: project.organizationId!, provider: kind, credentialHandle: 'h', enabled: true });
  const environment = await new ProjectEnvironment(store).setSpec(project.id, { setup: ['apt-get install -y jq'], install: { app: ['npm ci'] } });
  const fake = fakeE2b(options);
  const worlds = new WorldRegistry();
  worlds.register(fake.provider as any);
  let now = Date.now();
  const materialized: Array<Record<string, unknown>> = [];
  const imageWorkdirs: Array<string | undefined> = [];
  let failOverImage: Error | undefined;
  const resources = {
    async materialize(_projectId: string, _taskId: string, world: World, _generation: number, _revisions: unknown, opts: Record<string, unknown>) {
      materialized.push(opts);
      if (opts.overImage && failOverImage) throw failOverImage;
      return world.handle;
    },
    async release() {},
    dataSizer: () => ({ parts: async () => undefined, pathBytes: async () => 0 }),
    async materializeImage(_projectId: string, world: World) { imageWorkdirs.push(world.handle.workdir); return { res_1: { revisionId: 'rev_1', target: 'data', bytes: 10 } }; },
  };
  const readyImages = new ReadyImages({ store, worlds, now: () => now, home: 'testhome', resources });
  const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
    readyImages, resources: resources as any, contentDir: content });
  const newTask = async (title = 'Task') => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: title } });
  const createWorld = async (taskId: string) => core.createWorld({ taskId, projectId: project.id, kind: kind as any, base: 'main' });
  const events = async (taskId: string) => (await store.eventsOfType(taskId, 'world.ready-image'))
    .map((event) => event.payload as Record<string, any>);
  /** A ready image of the project, as a finished build leaves it. */
  const seedImage = async (shape: MachineShape, detail: Partial<ReadyImageDetail> = {}, inputs = imageInputsDigest(environment)) => {
    const started = (await startReadyImage(store.db as any, { projectId: project.id, organizationId: project.organizationId!, provider: kind,
      reason: 'first image', shape, inputs, now: now - 60 * 60_000 }))!;
    await finishReadyImage(store.db as any, started.id, `snap-${started.id}`, { repos: [], resources: {}, sources: [], nested: false, ...detail },
      now - 59 * 60_000);
    return (await getReadyImage(store.db as any, started.id))!;
  };
  return { store, project, environment, fake, worlds, readyImages, core, newTask, createWorld, events, seedImage, materialized, imageWorkdirs,
    failOverImage: (error: Error) => { failOverImage = error; }, advance: (ms: number) => { now += ms; }, at: () => now };
}

describe('choosing a ready image for a new world', () => {
  it('records why a world starts as always while the project has none, and what the next image copies', async () => {
    const f = await fixture();
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect(await f.events(task.id)).toEqual([{ used: false, reason: 'the project has no ready image yet' }]);
    expect(f.fake.specs[0]!.readyImage).toBeUndefined();
    expect(await readyImagePlan(f.store.db as any, f.project.id, 'e2b')).toMatchObject({ plan: { sources: [], bases: {} } });
  });

  it('records that the first image is still being built, and starts as always meanwhile', async () => {
    const f = await fixture();
    await startReadyImage(f.store.db as any, { projectId: f.project.id, organizationId: f.project.organizationId!, provider: 'e2b',
      reason: 'first image', shape: await f.readyImages.desiredShape(f.project.id, 'e2b'), inputs: imageInputsDigest(f.environment) });
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect(f.fake.specs[0]!.readyImage).toBeUndefined();
    expect(await f.events(task.id)).toEqual([{ used: false, reason: 'the project\'s first ready image is being built' }]);
  });

  it('starts from the image, ran installs and setup there, and restores data on top of its copy', async () => {
    const f = await fixture();
    const shape = await f.readyImages.desiredShape(f.project.id, 'e2b');
    const image = await f.seedImage(shape, { resources: { res_1: { revisionId: 'rev_1', target: 'data', bytes: 10 } } });
    const task = await f.newTask();
    const handle = await f.createWorld(task.id);
    const spec = f.fake.specs[0]!;
    expect(spec.environment?.snapshot).toBe(image.ref);
    expect(spec.readyImage).toEqual({ repos: [] });
    expect(f.materialized[0]!.overImage).toEqual({ res_1: { revisionId: 'rev_1', target: 'data', bytes: 10 } });
    // Setup is in the image: nothing ran live.
    expect(f.fake.commands.some((command) => command.includes('apt-get'))).toBe(false);
    expect(await f.events(task.id)).toEqual([expect.objectContaining({ used: true, imageId: image.id, provider: 'e2b' })]);
    expect(handle.meta?.readyImage).toMatchObject({ id: image.id, generation: 1 });
  });

  it('falls back on E2B when the image is another size than this task\'s computer (exact), and says which', async () => {
    const f = await fixture();
    const shape = await f.readyImages.desiredShape(f.project.id, 'e2b');
    await f.seedImage({ ...shape, memoryMb: (shape.memoryMb ?? 2048) * 2 });
    const task = await f.newTask();
    await f.createWorld(task.id);
    const [event] = await f.events(task.id);
    expect(event).toMatchObject({ used: false });
    expect(event!.reason).toMatch(/^ready image is .* GB; this task's computer is .* GB$/);
    expect(f.fake.specs[0]!.readyImage).toBeUndefined();
  });

  it('takes the image\'s size as a floor of disk on Agent37: any CPU and memory, a disk at least the image\'s', async () => {
    const f = await fixture({ kind: 'agent37' });
    const shape = await f.readyImages.desiredShape(f.project.id, 'agent37');
    expect(shape).toMatchObject({ cpu: 2, memoryMb: 4096, diskGb: 20 });
    const image = await f.seedImage({ ...shape, cpu: 4, memoryMb: 16_384 });
    const choose = (task: MachineShape) => f.readyImages.choose({ projectId: f.project.id, organizationId: f.project.organizationId!,
      provider: 'agent37', shape: task, environment: f.environment, plan: { sources: [], bases: {} } });
    // Smaller and larger machines than the builder's, the same disk or more.
    expect((await choose({ cpu: 2, memoryMb: 4096, diskGb: 20 }))?.image?.id).toBe(image.id);
    expect((await choose({ cpu: 8, memoryMb: 65_536, diskGb: 80 }))?.image?.id).toBe(image.id);
    // A disk smaller than the image's cannot hold it.
    expect(await choose({ cpu: 4, memoryMb: 16_384, diskGb: 10 })).toEqual({ reason: 'ready image\'s disk is 20 GB; this task\'s computer has 10 GB' });
    // And through world setup: a task of another CPU and memory starts from it.
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect(f.fake.specs[0]!.environment?.snapshot).toBe(image.ref);
    expect(await f.events(task.id)).toEqual([expect.objectContaining({ used: true, imageId: image.id, provider: 'agent37' })]);
  });

  it('asks for a new Agent37 image once Auto gives the project a smaller disk than the image\'s, not for another CPU or memory', async () => {
    const f = await fixture({ kind: 'agent37' });
    const shape = await f.readyImages.desiredShape(f.project.id, 'agent37');
    await f.seedImage({ ...shape, diskGb: 60 });
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect((await f.events(task.id))[0]).toEqual({ used: false, reason: 'ready image\'s disk is 60 GB; this task\'s computer has 20 GB' });
    expect((await readyImagePlan(f.store.db as any, f.project.id, 'agent37'))?.dueReason).toBe('this project\'s computers are now 2 CPU · 4 GB · 20 GB disk');
    const other = await fixture({ kind: 'agent37' });
    await other.seedImage({ ...(await other.readyImages.desiredShape(other.project.id, 'agent37')), cpu: 8, memoryMb: 65_536 });
    expect((await other.readyImages.choose({ projectId: other.project.id, organizationId: other.project.organizationId!, provider: 'agent37',
      shape: { cpu: 2, memoryMb: 4096, diskGb: 20 }, environment: other.environment, plan: { sources: [], bases: {} } }))?.image).toBeDefined();
    expect((await readyImagePlan(other.store.db as any, other.project.id, 'agent37'))?.dueReason).toBeUndefined();
  });

  it('forgets an Agent37 image whose template is gone, and asks for a new one when its machine was provisioned again', async () => {
    const gone = await fixture({ kind: 'agent37',
      failImageCreate: new Error('Agent37 POST /instances failed (400 invalid_request): Unknown template "tavya-ready-x".') });
    const image = await gone.seedImage(await gone.readyImages.desiredShape(gone.project.id, 'agent37'));
    const task = await gone.newTask();
    await gone.createWorld(task.id);
    expect(gone.fake.specs.map((spec) => Boolean(spec.readyImage))).toEqual([true, false]);
    expect((await getReadyImage(gone.store.db as any, image.id))?.state).toBe('deleted');
    const stale = await fixture({ kind: 'agent37', reprovisioned: true });
    await stale.seedImage(await stale.readyImages.desiredShape(stale.project.id, 'agent37'));
    const second = await stale.newTask();
    await stale.createWorld(second.id);
    expect((await stale.events(second.id))[0]).toMatchObject({ used: true });
    expect((await readyImagePlan(stale.store.db as any, stale.project.id, 'agent37'))?.dueReason).toBe('tavya\'s machine provisioning changed');
  });

  it('falls back when the environment changed since the image, and asks for a new one', async () => {
    const f = await fixture();
    await f.seedImage(await f.readyImages.desiredShape(f.project.id, 'e2b'), {}, 'another-digest');
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect((await f.events(task.id))[0]!.reason).toContain('environment');
    expect((await readyImagePlan(f.store.db as any, f.project.id, 'e2b'))?.dueReason).toBe('the project\'s environment changed');
  });

  it('falls back when the project\'s repositories changed since the image', async () => {
    const f = await fixture();
    await f.seedImage(await f.readyImages.desiredShape(f.project.id, 'e2b'), { sources: ['git@github.com:acme/old.git'] });
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect((await f.events(task.id))[0]!.reason).toContain('repositories changed');
  });

  it('falls back to a fresh machine when the image\'s snapshot is gone, and forgets it', async () => {
    const f = await fixture({ failImageCreate: new Error('404: template snap-x not found') });
    const image = await f.seedImage(await f.readyImages.desiredShape(f.project.id, 'e2b'));
    const task = await f.newTask();
    const handle = await f.createWorld(task.id);
    expect(f.fake.specs.map((spec) => Boolean(spec.readyImage))).toEqual([true, false]);
    expect(f.fake.specs[1]!.environment?.snapshot).toBeUndefined();
    const [event] = await f.events(task.id);
    expect(event).toMatchObject({ used: false, imageId: image.id });
    expect(event!.reason).toContain('could not be made from the ready image');
    expect(handle.meta?.readyImage).toBeUndefined();
    expect((await getReadyImage(f.store.db as any, image.id))?.state).toBe('deleted');
  });

  it('falls back when fetching into the image fails', async () => {
    const f = await fixture({ failImageCreate: new ReadyImageUnusable('could not fetch git@github.com:acme/app.git into the ready image') });
    await f.seedImage(await f.readyImages.desiredShape(f.project.id, 'e2b'));
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect(f.fake.specs).toHaveLength(2);
    expect((await f.events(task.id))[0]!.reason).toContain('could not fetch');
    expect((await readyImagePlan(f.store.db as any, f.project.id, 'e2b'))?.dueReason).toBe('a task could not start from the ready image');
  });

  it('falls back when restoring the data on top of the image fails, destroying the half-made world', async () => {
    const f = await fixture();
    await f.seedImage(await f.readyImages.desiredShape(f.project.id, 'e2b'), { resources: { res_1: { revisionId: 'rev_1', target: 'data', bytes: 10 } } });
    f.failOverImage(new Error('restic: permission denied'));
    const task = await f.newTask();
    await f.createWorld(task.id);
    expect(f.fake.destroyed).toEqual(['sbx-1']);
    expect(f.materialized.map((options) => Boolean(options.overImage))).toEqual([true, false]);
    expect((await f.events(task.id))[0]!.reason).toContain('restic: permission denied');
    expect((await f.store.currentWorld(task.id))?.sealedProviderRef).toBe('sbx-2');
  });

  it('never uses an image for a desktop, a fork, without Early access, or on managed compute', async () => {
    const f = await fixture();
    const shape = await f.readyImages.desiredShape(f.project.id, 'e2b');
    expect(await f.readyImages.choose({ projectId: f.project.id, organizationId: f.project.organizationId!, provider: 'e2b', shape,
      flavor: 'desktop', environment: f.environment, plan: { sources: [], bases: {} } })).toEqual({ reason: expect.stringContaining('desktop') });
    expect(await f.readyImages.choose({ projectId: f.project.id, organizationId: f.project.organizationId!, provider: 'e2b', shape,
      environment: f.environment, plan: { sources: [], bases: {} }, fork: true })).toEqual({ reason: expect.stringContaining('fork') });
    const off = await fixture({ flag: false });
    const task = await off.newTask();
    await off.createWorld(task.id);
    expect(await off.events(task.id)).toEqual([]);
    const managed = await fixture({ connection: false });
    expect(await managed.readyImages.enabled(managed.project.organizationId!, 'e2b')).toBe(false);
  });
});

describe('what the agent is told', () => {
  it('says which install commands already ran in the ready image, only in the world made from it', () => {
    const world = { kind: 'e2b', id: 't', root: '/w', branch: 'tavya/t', base: 'main', generation: 1,
      repos: [{ name: 'app', repo: 'git@github.com:acme/app.git', root: '/w/app', branch: 'tavya/t', base: 'main' },
        { name: 'api', repo: 'git@github.com:acme/api.git', root: '/w/api', branch: 'tavya/t', base: 'main' }],
      meta: { projectId: 'p', readyImage: { id: 'rimg_1', generation: 1, installed: ['app'] }, environmentInstall: [
        { repository: 'app', root: '/w/app', commands: ['npm ci'] }, { repository: 'api', root: '/w/api', commands: ['pip install -r requirements.txt'] }] } } as any;
    const task = { id: 't', title: 'T', prompt: 'p' } as any;
    const profile = { provider: 'mock', model: 'm' } as any;
    const out = assemblePrompt({ profile, role: 'do', task, world });
    expect(out).toContain('These already ran in this computer\'s ready image, on the same dependency files as your base branch, so skip them unless you change those files: in /w/app `npm ci`.');
    expect(out).toContain('They are not run for you: before building or running tests, run all of them yourself, once per task: in /w/api run `pip install -r requirements.txt`.');
    // A later world of the task (restored, moved) has no Git-ignored files: everything runs again.
    const restored = assemblePrompt({ profile, role: 'do', task, world: { ...world, generation: 2 } });
    expect(restored).not.toContain('already ran');
    expect(restored).toContain('in /w/app run `npm ci`');
  });
});

describe('building ready images', () => {
  it('builds at Auto\'s size from the plan, runs installs, hashes dependencies, and cleans what a task must not inherit', async () => {
    const f = await fixture();
    await recordReadyImagePlan(f.store.db as any, { projectId: f.project.id, provider: 'e2b', organizationId: f.project.organizationId!,
      plan: { sources: ['git@github.com:acme/app.git'], bases: { 'git@github.com:acme/app.git': 'main' } } });
    const image = (await f.readyImages.build(f.project.id, 'e2b', 'first image'))!;
    expect(image).toMatchObject({ state: 'ready', reason: 'first image', ref: expect.stringMatching(/^snap-tavya-ready-testhome-rimg/) });
    expect(image.shape).toEqual(await f.readyImages.desiredShape(f.project.id, 'e2b'));
    const spec = f.fake.specs[0]!;
    expect(spec).toMatchObject({ taskId: builderTaskId(image.id), repos: ['git@github.com:acme/app.git'], resources: image.shape });
    // The project's network policy, as its tasks get it: the default allowlist lacks what installs reach (nodejs.org for node-gyp).
    expect(spec.network).toEqual((await f.store.effectiveProjectConfig(f.project)).network);
    expect(spec.network).toBeDefined();
    expect(image.detail.repos).toEqual([expect.objectContaining({ name: 'app', base: 'main', dependencies: HASH, installed: true,
      root: '/home/user/workspace/app' })]);
    expect(image.detail.resources).toEqual({ res_1: { revisionId: 'rev_1', target: 'data', bytes: 10 } });
    expect(image.detail.bytes).toBe(1234567);
    const ran = f.fake.commands.join('\n');
    expect(ran).toContain('apt-get install -y jq');
    expect(ran).toContain('npm ci');
    expect(ran).toMatch(/branch -D 'tavya\/ready-image-rimg_[0-9a-f]+'/);
    expect(ran).toContain('karmax-auth');
    expect(f.fake.destroyed).toEqual(['sbx-1']);
  });

  it('gives its builder the working folder a task world gets, so the data lands where tasks look for it', async () => {
    const f = await fixture();
    const app = 'git@github.com:acme/app.git', wiki = 'git@github.com:acme/app-wiki.git';
    // One development repository beside the wiki: a task's working folder is that checkout, and data paths resolve in it.
    await recordReadyImagePlan(f.store.db as any, { projectId: f.project.id, provider: 'e2b', organizationId: f.project.organizationId!,
      plan: { sources: [app, wiki], bases: { [app]: 'main', [wiki]: 'main' }, wiki } });
    await f.readyImages.build(f.project.id, 'e2b', 'first image');
    expect(f.imageWorkdirs).toEqual(['/home/user/workspace/app']);
  });

  it('records a failed build, deletes its builder, and rests an hour before trying again', async () => {
    const f = await fixture();
    await recordReadyImagePlan(f.store.db as any, { projectId: f.project.id, provider: 'e2b', organizationId: f.project.organizationId!,
      plan: { sources: [], bases: {} } });
    f.fake.provider.captureImage = async () => { throw new Error('snapshot quota reached'); };
    await expect(f.readyImages.build(f.project.id, 'e2b', 'first image')).rejects.toThrow('snapshot quota reached');
    const [failed] = await listReadyImages(f.store.db as any, f.project.id, 'e2b');
    expect(failed).toMatchObject({ state: 'failed', error: 'snapshot quota reached' });
    expect(f.fake.destroyed).toEqual(['sbx-1']);
    await f.readyImages.housekeep();
    await f.readyImages.settled();
    expect(f.fake.specs).toHaveLength(1);
    // A person's Rebuild does not wait.
    expect(await f.readyImages.requestRebuild(f.project.id)).toEqual(['e2b']);
    await f.readyImages.housekeep();
    await f.readyImages.settled();
    expect(f.fake.specs).toHaveLength(2);
  });

  it('builds one at a time per project and provider, keeps the newest, and deletes the one it replaced later', async () => {
    const f = await fixture();
    await recordReadyImagePlan(f.store.db as any, { projectId: f.project.id, provider: 'e2b', organizationId: f.project.organizationId!,
      plan: { sources: [], bases: {} } });
    const [one, two] = await Promise.all([f.readyImages.build(f.project.id, 'e2b', 'first image'), f.readyImages.build(f.project.id, 'e2b', 'first image')]);
    expect([one, two].filter(Boolean)).toHaveLength(1);
    f.advance(25 * 60 * 60_000);
    await f.readyImages.housekeep(); // nightly
    await f.readyImages.settled();
    const ready = (await listReadyImages(f.store.db as any, f.project.id, 'e2b')).filter((build) => build.state === 'ready');
    expect(ready).toHaveLength(2);
    expect(ready[0]!.reason).toBe('nightly');
    await f.readyImages.housekeep(); // too soon: a task may have just chosen the old one
    expect(f.fake.deleted).toEqual([]);
    f.advance(11 * 60_000);
    await f.readyImages.housekeep();
    expect(f.fake.deleted).toEqual([(one ?? two)!.ref]);
    expect((await getReadyImage(f.store.db as any, (one ?? two)!.id))?.state).toBe('deleted');
  });

  it('gives up a build whose process ended, and the reaper then deletes its builder', async () => {
    const f = await fixture();
    const lost = (await startReadyImage(f.store.db as any, { projectId: f.project.id, organizationId: f.project.organizationId!, provider: 'e2b',
      reason: 'first image', shape: {}, inputs: 'x', now: f.at() }))!;
    expect(await f.readyImages.protects(builderTaskId(lost.id))).toBe(true);
    expect(await f.readyImages.protects('task_ordinary')).toBe(false);
    f.advance(11 * 60_000);
    await f.readyImages.housekeep();
    expect((await getReadyImage(f.store.db as any, lost.id))).toMatchObject({ state: 'failed', error: 'the build stopped (its process ended)' });
    expect(await f.readyImages.protects(builderTaskId(lost.id))).toBe(false);
    // The sweep's reaper spares a running build's machine and reaps a lost one's.
    const killed: string[] = [];
    const running = (await startReadyImage(f.store.db as any, { projectId: f.project.id, organizationId: f.project.organizationId!, provider: 'e2b',
      reason: 'first image', shape: {}, inputs: 'x', now: f.at() }))!;
    (f.fake.provider as any).listSandboxes = async () => [lost, running].map((build) => ({ sandboxId: build.id, taskId: builderTaskId(build.id),
      destroy: async () => { killed.push(build.id); } }));
    const lifecycle = new WorldLifecycleManager(f.store, f.worlds, { collectGarbage: async () => {} } as any);
    lifecycle.readyImages = f.readyImages;
    await lifecycle.sweep();
    expect(killed).toEqual([lost.id]);
  });

  it('deletes snapshots it named that no record keeps (a deleted project\'s)', async () => {
    const f = await fixture();
    await recordReadyImagePlan(f.store.db as any, { projectId: f.project.id, provider: 'e2b', organizationId: f.project.organizationId!,
      plan: { sources: [], bases: {} } });
    const image = (await f.readyImages.build(f.project.id, 'e2b', 'first image'))!;
    await f.store.deleteProject(f.project.id);
    expect(await listReadyImages(f.store.db as any, f.project.id)).toEqual([]);
    expect(await readyImagePlan(f.store.db as any, f.project.id, 'e2b')).toBeUndefined();
    await f.readyImages.housekeep();
    expect(f.fake.deleted).toEqual([image.ref]);
  });
});
