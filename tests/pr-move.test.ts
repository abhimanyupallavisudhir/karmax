import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { worldRepos, type WorldHandle } from '../src/world/types.js';
import { pullRequestHandle } from '../src/world/pr-view.js';
import { gitOrThrow, ensureIdentity } from '../src/world/git.js';

/**
 * pramana#137: a task with several branches of one repository was restored
 * from its checkpoint, which makes every checkout its own clone. Its pull
 * request for "deploy-disk" then lived in another checkout's repository, and
 * moving it to deploy-disk's new head failed with "Could not parse object",
 * which failed the pull request's whole run. Real git, no Temporal.
 */
describe('a pull request after its task\'s world was restored', () => {
  let home: string;
  let scratch: string;
  let store: Store;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prmove-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prmove-repos-'));
    store = await Store.create(':memory:');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const commitIn = async (root: string, file: string) => {
    fs.writeFileSync(path.join(root, file), `${file}\n`);
    await gitOrThrow(root, ['add', '-A']);
    await gitOrThrow(root, ['commit', '-q', '-m', file]);
    return gitOrThrow(root, ['rev-parse', 'HEAD']);
  };

  /** A task world with checkouts "app" and "docs" of one repository, "docs"
   * then made its own clone, as a checkpoint restore leaves it. */
  async function restoredWorld() {
    const repo = path.join(scratch, 'app');
    fs.mkdirSync(repo);
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
    await ensureIdentity(repo);
    await commitIn(repo, 'a.js');
    const provider = new WorktreeProvider(home);
    const world = await provider.create({ taskId: 't-pr', repo, base: 'main', target: 'main', layout: 'nested' });
    await world.addCheckout!({ name: 'docs' });
    const [main, docs] = worldRepos(world.handle);
    const shipped = await commitIn(docs!.root, 'guide.md');
    const view = pullRequestHandle(world.handle, docs!, 'task_child', 'main');
    const pr = view.repos![0]!;
    // The pull request's worktree belongs to the first checkout's repository.
    await gitOrThrow(main!.root, ['worktree', 'add', '-q', '-B', pr.branch, pr.root, shipped]);
    // "docs" becomes its own clone, on its branch at the shipped commit.
    await gitOrThrow(main!.root, ['worktree', 'remove', '--force', docs!.root]);
    await gitOrThrow(scratch, ['clone', '-q', main!.root, docs!.root]);
    await ensureIdentity(docs!.root);
    await gitOrThrow(docs!.root, ['checkout', '-q', '-B', docs!.branch, shipped]);
    const worlds = new WorldRegistry();
    worlds.register(provider);
    vi.spyOn(store, 'currentWorld').mockResolvedValue(world.handle as any);
    const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'), adapters: new Map() as any });
    return { world, view, pr, docs: docs!, main: main!, core };
  }

  it('moves to a commit only its checkout\'s own clone has', async () => {
    const { view, pr, docs, core } = await restoredWorld();
    const head = await commitIn(docs.root, 'more.md');
    await expect(gitOrThrow(pr.root, ['cat-file', '-e', `${head}^{commit}`])).rejects.toThrow();

    await core.movePullRequest(view as WorldHandle, head);

    expect(await gitOrThrow(pr.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(fs.existsSync(path.join(pr.root, 'more.md'))).toBe(true);
  });

  it('rebuilds a lost worktree from its own checkout when that has its branch', async () => {
    const { view, pr, docs, main, core } = await restoredWorld();
    // The restore lost the worktree; the branch is in "docs"' clone too.
    await gitOrThrow(main.root, ['worktree', 'remove', '--force', pr.root]);
    await gitOrThrow(docs.root, ['branch', '-f', pr.branch, 'HEAD']);
    const head = await commitIn(docs.root, 'later.md');

    await core.movePullRequest(view as WorldHandle, head);

    expect(await gitOrThrow(pr.root, ['rev-parse', 'HEAD'])).toBe(head);
    // It is a worktree of "docs"' repository now, which has every commit of "docs".
    expect(await gitOrThrow(docs.root, ['worktree', 'list'])).toContain(pr.root);
  });
});

/**
 * tavya-error 36c8650d5f6ee058 (#1342's karmax PR 1368): the pull request's
 * Reviewer ran `git checkout -q <sha>` in its worktree, which detached HEAD.
 * Every later move (`reset --hard <head>`) then moved only that detached HEAD:
 * the Reviewer saw the new commit while the branch, which is what is pushed and
 * landed, stayed at the old one, and GitHub never got the update. Whatever an
 * agent leaves checked out in the worktree, the move must move the branch.
 */
describe('a pull request whose worktree an agent left on something else', () => {
  let home: string;
  let scratch: string;
  let store: Store;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prmove-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-prmove-repos-'));
    store = await Store.create(':memory:');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const commitIn = async (root: string, file: string) => {
    fs.writeFileSync(path.join(root, file), `${file}\n`);
    await gitOrThrow(root, ['add', '-A']);
    await gitOrThrow(root, ['commit', '-q', '-m', file]);
    return gitOrThrow(root, ['rev-parse', 'HEAD']);
  };

  /** A task world with a "docs" checkout whose pull request is open at its first commit. */
  async function openedPullRequest() {
    const repo = path.join(scratch, 'app');
    fs.mkdirSync(repo);
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
    await ensureIdentity(repo);
    await commitIn(repo, 'a.js');
    const provider = new WorktreeProvider(home);
    const world = await provider.create({ taskId: 't-pr', repo, base: 'main', target: 'main', layout: 'nested' });
    await world.addCheckout!({ name: 'docs' });
    const docs = worldRepos(world.handle).find((candidate) => candidate.name === 'docs')!;
    const shipped = await commitIn(docs.root, 'guide.md');
    const worlds = new WorldRegistry();
    worlds.register(provider);
    vi.spyOn(store, 'currentWorld').mockResolvedValue(world.handle as any);
    const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'), adapters: new Map() as any });
    const view = await core.openPullRequest(world.handle as WorldHandle, { checkout: docs, head: shipped, childTaskId: 'task_child', target: 'main' });
    const pr = worldRepos(view)[0]!;
    return { world, view, pr, docs, core, shipped };
  }

  const branchOf = (root: string) => gitOrThrow(root, ['symbolic-ref', '--short', 'HEAD']);

  it('moves the branch, not just a HEAD an agent detached', async () => {
    const { view, pr, docs, core, shipped } = await openedPullRequest();
    expect(await branchOf(pr.root)).toBe(pr.branch);
    // The Reviewer checks out the commit it tests.
    await gitOrThrow(pr.root, ['checkout', '-q', shipped]);
    const head = await commitIn(docs.root, 'more.md');

    await core.movePullRequest(view as WorldHandle, head);

    expect(await gitOrThrow(pr.root, ['rev-parse', `refs/heads/${pr.branch}`])).toBe(head);
    expect(await branchOf(pr.root)).toBe(pr.branch);
    expect(fs.existsSync(path.join(pr.root, 'more.md'))).toBe(true);
  });

  it('never moves another branch an agent checked out there', async () => {
    const { view, pr, docs, core } = await openedPullRequest();
    const main = await gitOrThrow(pr.root, ['rev-parse', 'refs/heads/main']);
    await gitOrThrow(pr.root, ['checkout', '-q', '-b', 'scratch-look', 'main']);
    const head = await commitIn(docs.root, 'more.md');

    await core.movePullRequest(view as WorldHandle, head);

    expect(await gitOrThrow(pr.root, ['rev-parse', `refs/heads/${pr.branch}`])).toBe(head);
    expect(await gitOrThrow(pr.root, ['rev-parse', 'refs/heads/scratch-look'])).toBe(main);
    expect(await branchOf(pr.root)).toBe(pr.branch);
  });

  it('opening it again where its worktree exists puts the branch there too', async () => {
    const { world, pr, docs, core, shipped } = await openedPullRequest();
    await gitOrThrow(pr.root, ['checkout', '-q', shipped]);
    const head = await commitIn(docs.root, 'again.md');

    await core.openPullRequest(world.handle as WorldHandle, { checkout: docs, head, childTaskId: 'task_child', target: 'main' });

    expect(await gitOrThrow(pr.root, ['rev-parse', `refs/heads/${pr.branch}`])).toBe(head);
    expect(await branchOf(pr.root)).toBe(pr.branch);
  });
});
