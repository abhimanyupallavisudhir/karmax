import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';
import { enrollWorldRepositories } from '../src/world/repository-enrollment.js';
import type { World, WorldHandle } from '../src/world/types.js';

// tavya-error 33504715b69cf63f (#1342, 2026-12-17): a repository attached to
// the project was enrolled into a running world twice. A sub-task's bootstrap
// had opened the world at 01:07; the gateway, finishing a publish_task_branch
// whose tool call had timed out, enrolled admin_docs at 01:09:47; at 01:13:50
// the bootstrap enrolled it again from its copy of the handle, cloned
// admin_docs-2 beside it and stored its own list, so admin_docs left the
// stored list but stayed on disk. #1295 and #1428 lost karmax and panagent the
// same way through a proposal's narrowed view (karmax-3, panagent-7).
describe('enrolling a project repository into a running world', () => {
  let dir: string;
  let store: Store;
  let worlds: WorldRegistry;
  let core: ReturnType<typeof makeCoreActivities>;
  /** Called on the next `test -e` an opened world runs: enrollment's look for a free folder, after it decided to clone. */
  let midEnrollment: (() => Promise<void>) | undefined;

  async function bareRepository(name: string) {
    const work = path.join(dir, `${name}-work`);
    fs.mkdirSync(work);
    await gitOrThrow(work, ['init', '-q', '-b', 'main']);
    await ensureIdentity(work);
    fs.writeFileSync(path.join(work, 'README.md'), `# ${name}\n`);
    await gitOrThrow(work, ['add', '-A']);
    await gitOrThrow(work, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(dir, ['clone', '-q', '--bare', work, path.join(dir, `${name}.git`)]);
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-enrollment-race-'));
    await bareRepository('site');
    await bareRepository('docs');
    fs.writeFileSync(path.join(dir, 'gitconfig'), `[url "file://${dir}/"]\n\tinsteadOf = git@github.com:andhbhakt/\n`);
    process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
    store = await Store.create(':memory:');
    worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
    const open = worlds.open.bind(worlds);
    worlds.open = async (handle, options) => {
      const world = await open(handle, options);
      const exec = world.exec.bind(world);
      world.exec = async (command, args, execOptions) => {
        const race = command === 'test' && args?.[0] === '-e' ? midEnrollment : undefined;
        if (race) { midEnrollment = undefined; await race(); }
        return exec(command, args, execOptions);
      };
      return world;
    };
    core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock') });
  });
  afterEach(async () => {
    midEnrollment = undefined;
    delete process.env.GIT_CONFIG_GLOBAL;
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** `cloud`: the world passes for a sandbox's (only those publish and park through the paths under test). */
  async function task(cloud = false) {
    const project = await store.createProject('Videos', { worldProvider: 'worktree' });
    const created = await store.createTask({ projectId: project.id, title: 'Render', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'render' } });
    const world = await worlds.create('worktree', { taskId: created.id, base: 'main' });
    if (cloud) {
      const local = worlds.get('worktree');
      worlds.register(Object.create(local, { kind: { value: 'e2b' }, capabilities: { value: { ...local.capabilities, remote: true } } }));
      world.handle.kind = 'e2b';
    }
    world.handle.meta = { projectId: project.id };
    world.handle = await store.registerWorld(world.handle, project.id) as WorldHandle;
    return { project, task: created, world };
  }

  async function attach(projectId: string, organizationId: string, name: string) {
    const repository = await store.upsertRepository({ organizationId, provider: 'github', owner: 'andhbhakt',
      name, sshUrl: `git@github.com:andhbhakt/${name}.git`, defaultBranch: 'main', private: true });
    await store.attachProjectRepository({ projectId, repositoryId: repository.id });
    return repository;
  }

  const stored = async (taskId: string) => (await store.currentWorld(taskId))?.repos?.map((repo) => repo.name).sort();
  const folders = (world: World) => fs.readdirSync(world.handle.root).filter((name) => !name.startsWith('.')).sort();
  const enrolledEvents = async (taskId: string) => (await store.eventsSince(taskId, 0))
    .filter((event) => event.type === 'world.repository-enrolled').map((event) => (event.payload as { repo: string }).repo);

  it('never clones a repository again that another opener of the world enrolled meanwhile, nor drops it', async () => {
    const { project, task: running, world } = await task();
    await attach(project.id, project.organizationId!, 'site');
    // This opener decided to enroll site; before it picks a folder, another one
    // (the gateway, a sub-task's bootstrap) enrolls it first.
    midEnrollment = async () => { await core.adoptAttachedRepositories(world.handle, running.id); };
    await core.adoptAttachedRepositories(world.handle, running.id);

    expect(await stored(running.id)).toEqual(['site']);
    expect(folders(world)).toEqual(['site']);
    expect(await enrolledEvents(running.id)).toEqual(['site']);
  });

  it('keeps the checkouts a proposal\'s narrowed view hides', async () => {
    const { project, task: running, world } = await task(true);
    await attach(project.id, project.organizationId!, 'site');
    await attach(project.id, project.organizationId!, 'docs');
    const full = (await core.adoptAttachedRepositories(world.handle, running.id))!.world;
    expect(await stored(running.id)).toEqual(['docs', 'site']);

    // Review of the task's own proposal, once `site` went out as a pull request of its own.
    const proposal = { ...full, meta: { ...full.meta, proposalCheckouts: ['docs'] } } as WorldHandle;
    await core.publishTaskBranch(proposal).catch(() => undefined);

    expect(await stored(running.id)).toEqual(['docs', 'site']);
    expect(folders(world)).toEqual(['docs', 'site']);
    expect((await enrolledEvents(running.id)).sort()).toEqual(['docs', 'site']);
  });

  it('records a clone that lost the race as the stored checkout, and removes it', async () => {
    const { project, task: running, world } = await task();
    await attach(project.id, project.organizationId!, 'site');
    const linked = await store.listProjectRepositories(project.id);
    const env = { env: {} };
    const stale = await worlds.open(world.handle);
    // The other opener enrolls between this one's decision and its record.
    midEnrollment = async () => {
      const other = await worlds.open(world.handle);
      await enrollWorldRepositories(other, linked, async () => env, { store });
    };
    const added = await enrollWorldRepositories(stale, linked, async () => env, { store });

    expect(added).toEqual([]);
    expect(await stored(running.id)).toEqual(['site']);
    expect(stale.handle.repos?.map((repo) => repo.name)).toEqual(['site']);
    expect(folders(world)).toEqual(['site']);
  });
});
