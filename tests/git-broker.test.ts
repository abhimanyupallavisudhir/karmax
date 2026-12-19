import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorktreeProvider } from '../src/world/worktree.js';
import { brokerEnrollRepository, brokerFinalizeMerge, brokerImportTaskBranch, brokerPublishBranch, brokerPushBranches, brokerRefreshUpstream,
  describeGitPushError, isBranchContentRejection, isGithubPushProtectionRejection, isGithubWriteRefusal } from '../src/world/git-broker.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';
import { acquireFileLock } from '../src/util/file-lock.js';
import { mirroredClone } from '../src/world/git-mirror.js';
import { initialBaseId, makeInitialBase } from '../src/world/initial-base.js';

describe('cloud Git broker', () => {
  const cleanups: string[] = [];
  afterEach(() => { for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  it('locks local landing worktree administration (WD-23)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-landing-lock-')); cleanups.push(root);
    const source = path.join(root, 'source'); fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-qb', 'main']); await ensureIdentity(source);
    await gitOrThrow(source, ['commit', '--allow-empty', '-qm', 'base']);
    const sandbox = path.join(root, 'sandbox'); await gitOrThrow(root, ['clone', '-q', source, sandbox]);
    const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: 'landing', repo: sandbox, base: 'main' });
    await world.writeFile('feature', 'work');
    await gitOrThrow(world.handle.root, ['add', '.']); await gitOrThrow(world.handle.root, ['commit', '-qm', 'work']);
    Object.assign(world.handle.repos![0]!, { repo: 'git@example:repo.git', localPath: source });
    world.handle.kind = 'e2b';
    const gitModule = await import('../src/world/git.js');
    const run = gitModule.git;
    const locks: boolean[] = [];
    const spy = vi.spyOn(gitModule, 'git').mockImplementation((cwd, args, opts) => {
      if (args[0] === 'worktree' && args.some(arg => arg.includes('.karmax-land-')))
        locks.push(fs.existsSync(path.join(source, '.git', 'karmax-worktree.lock')));
      return run(cwd, args, opts);
    });
    try {
      expect((await brokerFinalizeMerge(world, 'main', undefined, {})).merged).toBe(true);
      expect(locks.length).toBeGreaterThanOrEqual(2);
      expect(locks.every(Boolean)).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it.each(['../escape', '/absolute', '.', '..', 'nested/name'])('rejects unsafe enrollment names before world access (WD-24): %s', async name => {
    const exec = vi.fn();
    const world = { handle: { root: '/workspace', repos: [] }, exec, writeFileBuffer: vi.fn() } as any;
    await expect(brokerEnrollRepository(world, { source: 'git@example:repo.git', name, branch: 'task', base: 'main' }, {}))
      .rejects.toThrow('checkout name');
    expect(exec).not.toHaveBeenCalled();
  });

  it('publishes independent repositories concurrently with bounded fan-out (LT-10)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-parallel-')); cleanups.push(root);
    const repos: string[] = [];
    for (let i = 0; i < 5; i++) {
      const repo = path.join(root, `repo${i}`); fs.mkdirSync(repo);
      await gitOrThrow(repo, ['init', '-qb', 'main']); await ensureIdentity(repo);
      await gitOrThrow(repo, ['commit', '--allow-empty', '-qm', 'base']); repos.push(repo);
    }
    const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: 'parallel', repos, base: 'main' });
    let active = 0, peak = 0;
    const exec = world.exec.bind(world);
    world.exec = async (...args) => {
      peak = Math.max(peak, ++active);
      try { await new Promise(resolve => setTimeout(resolve, 30)); return await exec(...args); }
      finally { active--; }
    };
    const result = await brokerPublishBranch(world, {});
    expect(result.skipped).toEqual([]);
    expect(result.pushed).toEqual(world.handle.repos!.map(repo => repo.name));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    await world.destroy();
  });

  it('omits an untouched base branch only for idle checkpoints', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-base-'));
    cleanups.push(root);
    const source = path.join(root, 'source'); fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    await gitOrThrow(source, ['commit', '--allow-empty', '-qm', 'base']);
    const provider = new WorktreeProvider(path.join(root, 'worlds'));
    const world = await provider.create({ taskId: 'base', repo: source, base: 'main' });
    const exec = vi.spyOn(world, 'exec');
    // Simulate a remote world whose task ref does not yet exist at origin.
    world.handle.kind = 'e2b';
    const repo = world.handle.repos![0]!;
    repo.localPath = undefined;
    repo.repo = 'git@example:base.git';
    repo.sourceAuthority = 'origin';
    const auth = vi.fn(async () => { throw new Error('transport should not be needed'); });
    expect(await brokerPublishBranch(world, auth, {}, undefined, { omitUnchangedBase: true }))
      .toEqual({ pushed: [], skipped: [] });
    expect(auth).not.toHaveBeenCalled();
    expect(exec.mock.calls.every(([cmd, args]) => cmd === 'git' && args[0] === 'rev-parse')).toBe(true);
    // Explicit publication still needs a real task ref, including at the base.
    expect((await brokerPublishBranch(world, auth)).skipped).toEqual([repo.name]);
    expect(auth).toHaveBeenCalled();
  });

  it('enrolls into a world without repositories beside a same-named directory of the agent\'s, never into it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-adopt-')); cleanups.push(root);
    const source = path.join(root, 'site');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']); await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# site\n');
    await gitOrThrow(source, ['add', '-A']); await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, path.join(root, 'site.git')]);
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
    const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: 'adopt', base: 'main' });
    await world.writeFile('site/draft.html', 'the agent\'s own draft');
    const enrolled = await brokerEnrollRepository(world, {
      source: 'git@example:site.git', name: 'site', branch: world.handle.branch, base: 'main', target: 'main' }, env);
    expect(enrolled.name).toBe('site-2');
    expect(fs.readFileSync(path.join(world.handle.root, 'site/draft.html'), 'utf8')).toBe('the agent\'s own draft');
    expect(fs.readFileSync(path.join(enrolled.root, 'README.md'), 'utf8')).toBe('# site\n');
    expect(world.handle.repos?.map((repo) => repo.name)).toEqual(['site-2']);
  });

  it('enrolls an attached empty private repo, publishes the parent, and bootstraps a child checkout/import without leaking credentials', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-enrollment-'));
    cleanups.push(root);
    const makeSource = async (name: string) => {
      const source = path.join(root, name);
      fs.mkdirSync(source);
      await gitOrThrow(source, ['init', '-q', '-b', 'main']);
      await ensureIdentity(source);
      fs.writeFileSync(path.join(source, 'README.md'), `# ${name}\n`);
      await gitOrThrow(source, ['add', '-A']);
      await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
      return source;
    };
    const [first, second] = [await makeSource('first'), await makeSource('second')];
    const empty = path.join(root, 'empty.git');
    await gitOrThrow(root, ['init', '-q', '--bare', empty]);
    const sshRemote = 'git@example:empty.git';
    const secret = 'private-installation-token-must-not-enter-world';
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
      KARMAX_TEST_INSTALLATION_TOKEN: secret,
    };
    const auth = vi.fn(async () => ({ env }));
    const provider = new WorktreeProvider(path.join(root, 'worlds'));
    const parent = await provider.create({ taskId: 'parent', repos: [first, second], base: 'main' });

    const enrolled = await brokerEnrollRepository(parent, {
      source: sshRemote, name: 'empty', branch: parent.handle.branch, base: 'main', target: 'main',
      identity: { name: 'Karmax Test', email: 'karmax@example.com' },
    }, auth);
    expect(enrolled).toMatchObject({ name: 'empty', branch: 'tavya/parent', base: 'main', sourceAuthority: 'origin',
      baseSha: await initialBaseId() });
    // Enrolling writes nothing; the first publication brings the base along.
    expect((await git(empty, ['for-each-ref', 'refs/heads'])).stdout).toBe('');
    expect((await git(enrolled.root, ['branch', '--show-current'])).stdout.trim()).toBe('tavya/parent');
    expect((await git(enrolled.root, ['config', '--get', 'remote.origin.url'])).stdout.trim()).toBe(sshRemote);
    expect(fs.readFileSync(path.join(enrolled.root, '.git', 'config'), 'utf8')).not.toContain(secret);

    fs.writeFileSync(path.join(enrolled.root, 'parent.txt'), 'parent work\n');
    await gitOrThrow(enrolled.root, ['add', '-A']);
    await gitOrThrow(enrolled.root, ['commit', '-q', '-m', 'parent work']);
    expect(await brokerPublishBranch(parent, auth)).toEqual({ pushed: ['first', 'second', 'empty'], skipped: [] });
    expect((await git(empty, ['rev-parse', '--verify', 'refs/heads/tavya/parent'])).code).toBe(0);
    expect(await gitOrThrow(empty, ['rev-parse', 'refs/heads/main'])).toBe(await initialBaseId());

    const child = await provider.create({ taskId: 'child', repos: [first, second], base: 'main' });
    const childRepo = await brokerEnrollRepository(child, {
      source: sshRemote, name: 'empty', branch: child.handle.branch, base: parent.handle.branch, target: parent.handle.branch,
      identity: { name: 'Karmax Test', email: 'karmax@example.com' },
    }, auth);
    expect((await git(childRepo.root, ['show', 'HEAD:parent.txt'])).stdout).toContain('parent work');
    const imported = await brokerImportTaskBranch(child, parent.handle, 'parent', auth);
    expect(imported).toEqual(expect.arrayContaining([
      expect.objectContaining({ repo: 'empty', branch: 'tavya/parent', ref: 'refs/tavya/tasks/parent/empty' }),
    ]));
    expect((await git(childRepo.root, ['show', 'refs/tavya/tasks/parent/empty:parent.txt'])).stdout)
      .toContain('parent work');
    expect(auth).toHaveBeenCalled();
  });

  it('transfers a cloud branch by bundle and lands it without exposing the SSH credential to the world', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-test-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);

    const provider = new WorktreeProvider(worlds);
    const world = await provider.create({ taskId: 'cloud-task', repo: source, base: 'main' });
    await world.writeFile('feature.txt', 'landed through broker\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'feature']);

    // Git still sees an SSH-shaped remote. Test-only url rewriting maps it to a
    // local bare repo, exercising the same trusted host clone/push path without
    // starting an SSH daemon or using credentials.
    const sshRemote = 'git@example:remote.git';
    world.handle.repo = sshRemote;
    world.handle.repos![0]!.repo = sshRemote;
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
    };

    // An open review terminal can inspect another revision without changing the
    // task branch. Publishing must still transfer the named task ref, not HEAD.
    await gitOrThrow(world.handle.root, ['switch', '--detach', '-q', 'main']);
    expect(await brokerPublishBranch(world, env)).toEqual({ pushed: ['source'], skipped: [] });
    const collaborator = await provider.create({ taskId: 'collaborator', repo: source, base: 'main' });
    collaborator.handle.repo = sshRemote;
    collaborator.handle.repos![0]!.repo = sshRemote;
    const imported = await brokerImportTaskBranch(collaborator, world.handle, 'cloud-task', env);
    expect(imported).toEqual([expect.objectContaining({ repo: 'source', branch: 'tavya/cloud-task',
      ref: 'refs/tavya/tasks/cloud-task/source' })]);
    expect((await git(collaborator.handle.root, ['show', `${imported[0]!.ref}:feature.txt`])).stdout)
      .toContain('landed through broker');

    const result = await brokerFinalizeMerge(world, 'main', { name: 'Karmax Test', email: 'karmax@example.com' }, env);
    expect(result.merged).toBe(true);
    expect(result.landedFiles).toContain('feature.txt');

    const verify = path.join(root, 'verify');
    await gitOrThrow(root, ['clone', '-q', remote, verify]);
    expect(fs.readFileSync(path.join(verify, 'feature.txt'), 'utf8')).toContain('landed through broker');
    const branch = await git(remote, ['show-ref', '--verify', 'refs/heads/tavya/cloud-task']);
    expect(branch.code).toBe(0);
    const refreshed = await brokerRefreshUpstream(collaborator, env, 'main');
    expect(refreshed.refs[0]).toMatchObject({ branch: 'main', ref: 'refs/remotes/origin/main', sha: result.sha });
  });

  it('publishes a live local worktree branch without SSH or a self-fetch', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-worktree-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);

    const provider = new WorktreeProvider(worlds);
    const world = await provider.create({ taskId: 'local-publish', repo: source, base: 'main' });
    await world.writeFile('feature.txt', 'still checked out\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'feature']);
    expect((await git(world.handle.root, ['branch', '--show-current'])).stdout.trim()).toBe('tavya/local-publish');

    const auth = vi.fn(async () => {
      throw new Error('local publication must not request remote credentials');
    });
    expect(await brokerPublishBranch(world, auth)).toEqual({ pushed: ['source'], skipped: [] });
    expect(auth).not.toHaveBeenCalled();
    expect((await git(source, ['rev-parse', 'refs/heads/tavya/local-publish'])).stdout.trim())
      .toBe((await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim());
  });

  it('publishes an origin-authoritative local worktree through the remote broker', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-pr-worktree-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);

    const provider = new WorktreeProvider(worlds);
    const world = await provider.create({ taskId: 'pr-publish', repo: source, base: 'main' });
    await world.writeFile('feature.txt', 'published to GitHub authority\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'feature']);

    const sshRemote = 'git@example:remote.git';
    Object.assign(world.handle.repos![0]!, { source: sshRemote, localPath: source, sourceAuthority: 'origin' });
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
    };
    expect(await brokerPublishBranch(world, env)).toEqual({ pushed: ['source'], skipped: [] });
    expect((await git(remote, ['rev-parse', 'refs/heads/tavya/pr-publish'])).stdout.trim())
      .toBe((await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim());
  });

  it('absorbs a remote child merge when checkpoint publication races the parent branch', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-child-race-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    const worlds = path.join(root, 'worlds');
    const child = path.join(root, 'child');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);

    const provider = new WorktreeProvider(worlds);
    const world = await provider.create({ taskId: 'parent-race', repo: source, base: 'main' });
    await world.writeFile('parent.txt', 'parent work\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'parent work']);

    const sshRemote = 'git@example:remote.git';
    world.handle.repo = sshRemote;
    world.handle.repos![0]!.repo = sshRemote;
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
    };
    expect(await brokerPublishBranch(world, env)).toEqual({ pushed: ['source'], skipped: [] });
    const parentHead = (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();

    await gitOrThrow(root, ['clone', '-q', remote, child]);
    await ensureIdentity(child);
    await gitOrThrow(child, ['switch', '-q', '-c', world.handle.branch, `origin/${world.handle.branch}`]);
    await gitOrThrow(child, ['switch', '-q', '-c', 'child-change']);
    fs.writeFileSync(path.join(child, 'child.txt'), 'approved child work\n');
    await gitOrThrow(child, ['add', '-A']);
    await gitOrThrow(child, ['commit', '-q', '-m', 'child work']);
    await gitOrThrow(child, ['switch', '-q', world.handle.branch]);
    await gitOrThrow(child, ['merge', '--no-ff', '-q', '-m', 'merge child', 'child-change']);
    await gitOrThrow(child, ['push', '-q', 'origin', world.handle.branch]);
    const mergedHead = (await git(child, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(mergedHead).not.toBe(parentHead);

    expect(await brokerPublishBranch(world, env, { source: parentHead })).toEqual({ pushed: ['source'], skipped: [] });
    expect((await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(mergedHead);
    expect(fs.readFileSync(path.join(world.handle.root, 'child.txt'), 'utf8')).toBe('approved child work\n');
    expect((await git(remote, ['rev-parse', `refs/heads/${world.handle.branch}`])).stdout.trim()).toBe(mergedHead);
  });

  /** A parent world that committed after a child's pull request merged into
   * its branch on GitHub: the histories diverge, which used to fail every
   * sub-task creation as non-fast-forward until the agent merged by hand. */
  async function divergedParent(prefix: string, childFile: string, parentFile: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    const child = path.join(root, 'child');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);
    const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: `${prefix}parent`, repo: source, base: 'main' });
    const sshRemote = 'git@example:remote.git';
    world.handle.repo = sshRemote;
    world.handle.repos![0]!.repo = sshRemote;
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
    expect(await brokerPublishBranch(world, env)).toEqual({ pushed: ['source'], skipped: [] });
    const published = (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();
    await gitOrThrow(root, ['clone', '-q', remote, child]);
    await ensureIdentity(child);
    await gitOrThrow(child, ['switch', '-q', '-c', world.handle.branch, `origin/${world.handle.branch}`]);
    fs.writeFileSync(path.join(child, childFile), 'child work\n');
    await gitOrThrow(child, ['add', '-A']);
    await gitOrThrow(child, ['commit', '-q', '-m', 'child work']);
    await gitOrThrow(child, ['push', '-q', 'origin', world.handle.branch]);
    const childHead = (await git(child, ['rev-parse', 'HEAD'])).stdout.trim();
    await world.writeFile(parentFile, 'parent work\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'parent work']);
    return { world, env, remote, published, childHead };
  }

  it('merges a remote branch that moved on into an idle world before publishing, when asked to integrate', async () => {
    const { world, env, remote, published, childHead } = await divergedParent('karmax-broker-integrate-', 'child.txt', 'parent.txt');
    // An ordinary publication still refuses: nothing merges behind an agent's back.
    const refused = await brokerPublishBranch(world, env, { source: published });
    expect(refused.skipped).toEqual(['source']);
    expect(refused.errors?.source).toMatch(/non-fast-forward/);

    const result = await brokerPublishBranch(world, env, { source: published }, undefined, { integrateRemote: true });
    expect(result).toEqual({ pushed: ['source'], skipped: [], integrated: [{ repo: 'source', branch: world.handle.branch, commits: 1 }] });
    const head = (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();
    // The world's branch holds both, as a merge of origin's work; origin is that merge.
    expect((await git(world.handle.root, ['merge-base', '--is-ancestor', childHead, head])).code).toBe(0);
    expect(fs.readFileSync(path.join(world.handle.root, 'child.txt'), 'utf8')).toBe('child work\n');
    expect(fs.readFileSync(path.join(world.handle.root, 'parent.txt'), 'utf8')).toBe('parent work\n');
    expect((await git(remote, ['rev-parse', `refs/heads/${world.handle.branch}`])).stdout.trim()).toBe(head);
    expect((await git(world.handle.root, ['log', '-1', '--format=%s'])).stdout).toMatch(/Merge origin\/.* on GitHub/);
  });

  it('leaves the world untouched and names the files when the remote work conflicts with it', async () => {
    const { world, env, published } = await divergedParent('karmax-broker-integrate-conflict-', 'README.md', 'README.md');
    const before = (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();
    const result = await brokerPublishBranch(world, env, { source: published }, undefined, { integrateRemote: true });
    expect(result.skipped).toEqual(['source']);
    expect(result.errors?.source).toMatch(/could not merge them by itself: they conflict in README.md/);
    expect(result.errors?.source).toMatch(/git merge origin\//);
    expect((await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(before);
    expect((await git(world.handle.root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code).not.toBe(0);
    expect((await git(world.handle.root, ['status', '--porcelain'])).stdout.trim()).toBe('');
  });

  /** GitHub refuses pushes server-side ("! [remote rejected]"): push
   * protection, rulesets, workflow permission. Task #725 was told its new
   * branch had "advanced" and then that origin had no such branch, because a
   * secret-scanning refusal was read as a non-fast-forward. A pre-receive hook
   * reproduces GitHub's refusal with its GH013 text. */
  describe('an empty repository\'s first commit (tavya-error 40d814688b2054c8)', () => {
    /** A cloud world provisioned from an empty repository: its base is the
     * initial commit, which exists only in the world. */
    async function emptyRepositoryWorld(prefix: string, taskId = 'empty') {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanups.push(root);
      const remote = path.join(root, 'remote.git');
      await gitOrThrow(root, ['init', '-q', '--bare', '-b', 'main', remote]);
      const source = path.join(root, 'source');
      await gitOrThrow(root, ['init', '-q', '-b', 'main', source]);
      await gitOrThrow(source, ['update-ref', 'refs/heads/main', await makeInitialBase(source)]);
      const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
      const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId, repo: source, base: 'main' });
      world.handle.kind = 'e2b';
      Object.assign(world.handle.repos![0]!, { repo: 'git@example:remote.git', localPath: undefined, sourceAuthority: 'origin',
        baseSha: await initialBaseId() });
      await world.writeFile('work.txt', `${taskId}\n`);
      await gitOrThrow(world.handle.root, ['add', '-A']);
      await ensureIdentity(world.handle.root);
      await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'work']);
      return { root, remote, env, world };
    }

    it('publishes the base before the task branch, so it becomes the default branch', async () => {
      const { remote, env, world } = await emptyRepositoryWorld('karmax-broker-initial-');
      const pushes: string[] = [];
      fs.writeFileSync(path.join(remote, 'hooks', 'pre-receive'),
        `#!/bin/sh\nwhile read old new ref; do echo "$ref" >> "${path.join(remote, 'pushed')}"; done\n`, { mode: 0o755 });
      expect(await brokerPushBranches(world, env)).toEqual({ pushed: ['source'], skipped: [] });
      pushes.push(...fs.readFileSync(path.join(remote, 'pushed'), 'utf8').trim().split('\n'));
      expect(pushes).toEqual(['refs/heads/main', 'refs/heads/tavya/empty']);
      expect(await gitOrThrow(remote, ['rev-parse', 'refs/heads/main'])).toBe(await initialBaseId());
      expect(await gitOrThrow(remote, ['merge-base', 'main', 'tavya/empty'])).toBe(await initialBaseId());
      // Another task on the same repository agrees on the base.
      const other = await emptyRepositoryWorld('karmax-broker-initial-other-', 'other');
      expect(await brokerPushBranches(other.world, other.env)).toEqual({ pushed: ['source'], skipped: [] });
    });

    it('also before landing by push, which reads the target from origin', async () => {
      const { remote, env, world } = await emptyRepositoryWorld('karmax-broker-initial-land-');
      const landed = await brokerFinalizeMerge(world, 'main', { name: 'Lander', email: 'lander@example.com' }, env);
      expect(landed).toMatchObject({ merged: true });
      expect(await gitOrThrow(remote, ['rev-list', '--count', 'main'])).toBe('3');
      expect((await git(remote, ['show', 'main:work.txt'])).stdout).toBe('empty\n');
    });

    it('leaves alone a base someone else published first', async () => {
      const { root, remote, env, world } = await emptyRepositoryWorld('karmax-broker-initial-race-');
      const theirs = path.join(root, 'theirs');
      await gitOrThrow(root, ['init', '-q', '-b', 'main', theirs]); await ensureIdentity(theirs);
      await gitOrThrow(theirs, ['commit', '--allow-empty', '-qm', 'their first']);
      await gitOrThrow(theirs, ['push', '-q', remote, 'main']);
      const their = await gitOrThrow(theirs, ['rev-parse', 'main']);
      expect(await brokerPushBranches(world, env)).toEqual({ pushed: ['source'], skipped: [] });
      expect(await gitOrThrow(remote, ['rev-parse', 'main'])).toBe(their);
    });

    it('says GitHub refused to let tavya write, not that a login expired', async () => {
      // What GitHub answers a token without Contents: write (the production event's words).
      const refused = "remote: Write access to repository not granted.\n"
        + "fatal: unable to access 'https://github.com/radnyees/personal.git/': The requested URL returned error: 403";
      const repo = { name: 'personal', branch: 'tavya/task', repo: 'git@github.com:radnyees/personal.git', root: '/w', base: 'main' };
      const said = describeGitPushError(repo, refused);
      expect(said).toMatch(/^GitHub refused to let tavya write to "personal"/);
      expect(said).toContain('Contents: read and write');
      expect(said).not.toMatch(/expired|Reconnect/);
      expect(isGithubWriteRefusal(refused)).toBe(true);
      expect(isGithubWriteRefusal(said)).toBe(true);
      expect(isGithubWriteRefusal(' ! [rejected] main -> main (fetch first)')).toBe(false);
    });

    it('reports a refused publication of the base instead of pushing the task branch alone', async () => {
      const { remote, env, world } = await emptyRepositoryWorld('karmax-broker-initial-refused-');
      fs.writeFileSync(path.join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "no" >&2\nexit 1\n', { mode: 0o755 });
      const result = await brokerPushBranches(world, env);
      expect(result.skipped).toEqual(['source']);
      expect(result.errors!.source).toContain('"main"');
      expect((await git(remote, ['for-each-ref', 'refs/heads'])).stdout).toBe('');
    });
  });

  describe('server-side push refusals', () => {
    const GH013 = [
      'error: GH013: Repository rule violations found for refs/heads/tavya/refused.',
      '',
      '- GITHUB PUSH PROTECTION',
      '  —————————————————————————————————————————',
      '    Resolve the following violations before pushing again',
      '',
      '    - Push cannot contain secrets',
      '',
      '     (?) Learn how to resolve a blocked push',
      '     https://docs.github.com/code-security/secret-scanning/working-with-secret-scanning-and-push-protection/working-with-push-protection-from-the-command-line#resolving-a-blocked-push',
      '',
      '      —— Stripe API Key ————————————————————————————————————',
      '       locations:',
      '         - commit: 18ea51815fb2a4d1c0f3e1c3b2b0f9d8e7a6c5b4',
      '           path: tests/task-secrets.test.ts:175',
      '         - commit: 18ea51815fb2a4d1c0f3e1c3b2b0f9d8e7a6c5b4',
      '           path: tests/task-secrets.test.ts:180',
      '',
      '       (?) To push, remove secret from commit(s) or follow this URL to allow the secret.',
      '       https://github.com/acme/app/security/secret-scanning/unblock-secret/2rXq3StripeExample',
      '',
    ].join('\n');
    const GH006 = [
      'error: GH006: Protected branch update failed for refs/heads/tavya/refused.',
      'error: Changes must be made through a pull request.',
    ].join('\n');

    async function refusingRemote(prefix: string) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      cleanups.push(root);
      const source = path.join(root, 'source');
      const remote = path.join(root, 'remote.git');
      fs.mkdirSync(source);
      await gitOrThrow(source, ['init', '-q', '-b', 'main']);
      await ensureIdentity(source);
      fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
      await gitOrThrow(source, ['add', '-A']);
      await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
      await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);
      const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: 'refused', repo: source, base: 'main' });
      world.handle.repo = 'git@example:remote.git';
      world.handle.repos![0]!.repo = 'git@example:remote.git';
      const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
      const commit = async (file: string) => {
        await world.writeFile(file, `${file}\n`);
        await gitOrThrow(world.handle.root, ['add', '-A']);
        await gitOrThrow(world.handle.root, ['commit', '-q', '-m', file]);
        return (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();
      };
      const refuse = (message: string) => {
        const hook = path.join(remote, 'hooks', 'pre-receive');
        fs.writeFileSync(hook, `#!/bin/sh\ncat >/dev/null\ncat >&2 <<'GITHUB'\n${message}\nGITHUB\nexit 1\n`);
        fs.chmodSync(hook, 0o755);
      };
      const remoteTip = async () => (await git(remote, ['rev-parse', '--verify', '--quiet', `refs/heads/${world.handle.branch}`])).stdout.trim();
      return { world, env, commit, refuse, remoteTip };
    }

    it('names the secrets push protection found in a new branch instead of a remote race', async () => {
      const { world, env, commit, refuse, remoteTip } = await refusingRemote('karmax-broker-push-protection-');
      await commit('fixture.txt');
      refuse(GH013);
      const result = await brokerPublishBranch(world, env);
      expect(result).toMatchObject({ pushed: [], skipped: ['source'] });
      const error = result.errors!.source!;
      expect(error).toMatch(/GitHub push protection refused "tavya\/refused"/);
      expect(error).toContain('Stripe API Key (tests/task-secrets.test.ts:175, tests/task-secrets.test.ts:180 in 18ea51815fb2)');
      expect(error).toContain('https://github.com/acme/app/security/secret-scanning/unblock-secret/2rXq3StripeExample');
      expect(error).not.toMatch(/non-fast-forward|could not inspect|advanced/i);
      expect(isGithubPushProtectionRejection(error)).toBe(true);
      expect(await remoteTip()).toBe('');
    });

    // pramana (2026-11-09): a branch adding 1.2 GB of data was refused by the
    // 1 GiB handoff limit and stopped its task for a person as an error. Only
    // its agent can take the data out, so the account must say what to take.
    it('names the largest files of a branch too large to hand off, as content its author must change', async () => {
      const { world, env, remoteTip } = await refusingRemote('karmax-broker-too-large-');
      await world.writeFile('data/scrape.csv', crypto.randomBytes(256 * 1024).toString('hex'));
      await world.writeFile('notes.md', 'small\n');
      await gitOrThrow(world.handle.root, ['add', '-A']);
      await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'data']);
      const previous = process.env.KARMAX_MAX_GIT_BUNDLE_MB;
      process.env.KARMAX_MAX_GIT_BUNDLE_MB = '0.1';
      try {
        const result = await brokerPublishBranch(world, env);
        expect(result).toMatchObject({ pushed: [], skipped: ['source'] });
        const error = result.errors!.source!;
        expect(error).toMatch(/Branch "tavya\/refused" of "source" is too large to publish: its commits add [\d.]+ MB of Git objects, more than the 0\.1 MB/);
        expect(error).toMatch(/Largest files it adds: data\/scrape\.csv \(0\.5 MB\), notes\.md \(0\.1 MB\)/);
        expect(error).toMatch(/remove those files from every commit/);
        expect(result.unreachable).toBeUndefined();
        expect(isBranchContentRejection(error)).toBe(true);
      } finally {
        if (previous === undefined) delete process.env.KARMAX_MAX_GIT_BUNDLE_MB;
        else process.env.KARMAX_MAX_GIT_BUNDLE_MB = previous;
      }
      expect(await remoteTip()).toBe('');
    });

    it("reads GitHub's large-file refusal as content its author must change", async () => {
      const { world, env, commit, refuse, remoteTip } = await refusingRemote('karmax-broker-gh001-');
      await commit('big.bin');
      refuse([
        'error: Trace: 2c4d9bd3a1f2e3c4b5a6',
        'error: See https://gh.io/lfs for more information.',
        "error: File data/big.bin is 150.00 MB; this exceeds GitHub's file size limit of 100.00 MB",
        'error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com.',
      ].join('\n'));
      const result = await brokerPublishBranch(world, env);
      const error = result.errors!.source!;
      expect(error).toMatch(/is too large to publish: GitHub refused it: File data\/big\.bin is 150\.00 MB, over GitHub's 100 MB limit for one file/);
      expect(isBranchContentRejection(error)).toBe(true);
      expect(isBranchContentRejection('GitHub refused the push of "x" (pre-receive hook declined). GitHub said: Changes must be made through a pull request.')).toBe(false);
      expect(await remoteTip()).toBe('');
    });

    it('never leases over, or merges with, a published branch whose next push GitHub refuses', async () => {
      const { world, env, commit, refuse, remoteTip } = await refusingRemote('karmax-broker-remote-rejected-');
      const published = await commit('first.txt');
      const observed: Record<string, string> = {};
      expect(await brokerPublishBranch(world, env, observed, (repo, head) => { observed[repo.name] = head; }))
        .toEqual({ pushed: ['source'], skipped: [] });
      const next = await commit('second.txt');
      refuse(GH006);
      for (const result of [await brokerPushBranches(world, env, undefined, observed),
        await brokerPublishBranch(world, env, observed, undefined, { integrateRemote: true })]) {
        expect(result.skipped).toEqual(['source']);
        expect(result.errors!.source).toMatch(/GitHub refused the push of "tavya\/refused" \(pre-receive hook declined\)/);
        expect(result.errors!.source).toContain('Changes must be made through a pull request.');
        expect(result.errors!.source).not.toMatch(/non-fast-forward|could not inspect|push protection/i);
      }
      expect(await remoteTip()).toBe(published);
      expect((await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(next);
    });
  });

  describe('the recorded base a publication checks', () => {
    async function advancedOrigin(prefix: string) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      cleanups.push(root);
      const source = path.join(root, 'source');
      const remote = path.join(root, 'remote.git');
      fs.mkdirSync(source);
      await gitOrThrow(source, ['init', '-q', '-b', 'main']);
      await ensureIdentity(source);
      fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
      await gitOrThrow(source, ['add', '-A']);
      await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
      const provisioned = (await git(source, ['rev-parse', 'HEAD'])).stdout.trim();
      await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);
      const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: 'recorded-base', repo: source, base: 'main' });
      world.handle.repo = 'git@example:remote.git';
      world.handle.repos![0]!.repo = 'git@example:remote.git';
      await world.writeFile('feature.txt', 'task work\n');
      await gitOrThrow(world.handle.root, ['add', '-A']);
      await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'task work']);
      // Another pull request lands on origin's main after the task began.
      const other = path.join(root, 'other');
      await gitOrThrow(root, ['clone', '-q', remote, other]);
      await ensureIdentity(other);
      fs.writeFileSync(path.join(other, 'other.txt'), 'landed meanwhile\n');
      await gitOrThrow(other, ['add', '-A']);
      await gitOrThrow(other, ['commit', '-q', '-m', 'landed meanwhile']);
      await gitOrThrow(other, ['push', '-q', 'origin', 'main']);
      const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@example:' };
      return { world, env, remote, provisioned };
    }

    // tavya.error 958f82cb12d718a9: a checkpoint recorded the base's NAME as
    // the provisioned commit, a restore put it in the world, and "main" then
    // meant origin's newer main in the broker's clone: every publication was
    // refused once anything landed on main, and the task stopped for a person.
    it('never takes a branch name for the provisioned commit', async () => {
      const { world, env, remote } = await advancedOrigin('karmax-broker-base-name-');
      world.handle.repos![0]!.baseSha = 'main';
      const result = await brokerPushBranches(world, env);
      expect(result.errors).toBeUndefined();
      expect(result.pushed).toEqual(['source']);
      expect((await git(remote, ['rev-parse', `refs/heads/${world.handle.branch}`])).stdout.trim())
        .toBe((await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim());
    });

    it("hands a branch that lost its provisioned commit back to its author, with the command that restores it", async () => {
      const { world, env, remote, provisioned } = await advancedOrigin('karmax-broker-base-lost-');
      // The agent rebuilt its work on a commit that does not contain the
      // provisioned base (an orphan here), instead of merging.
      await gitOrThrow(world.handle.root, ['checkout', '-q', '--orphan', 'rebuilt']);
      await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'rebuilt work']);
      await gitOrThrow(world.handle.root, ['branch', '-f', world.handle.branch, 'HEAD']);
      await gitOrThrow(world.handle.root, ['checkout', '-q', world.handle.branch]);
      world.handle.repos![0]!.baseSha = provisioned;
      const result = await brokerPushBranches(world, env);
      expect(result.pushed).toEqual([]);
      const error = result.errors?.source ?? '';
      expect(error).toMatch(/recorded-base ancestry violation/);
      expect(error).toContain(`git merge ${provisioned}`);
      expect(isBranchContentRejection(error)).toBe(true);
      expect((await git(remote, ['rev-parse', '--verify', '--quiet', `refs/heads/${world.handle.branch}`])).code).not.toBe(0);
    });
  });

  it('replaces a rebased task branch only when its recorded remote-head lease still matches', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-lease-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);

    const provider = new WorktreeProvider(worlds);
    const world = await provider.create({ taskId: 'lease-repair', repo: source, base: 'main' });
    await world.writeFile('feature.txt', 'first proposal\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'first proposal']);
    const firstHead = (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();

    const sshRemote = 'git@example:remote.git';
    world.handle.repo = sshRemote;
    world.handle.repos![0]!.repo = sshRemote;
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
    };
    const observed: Record<string, string> = {};
    const record = (repo: { name: string }, head: string) => { observed[repo.name] = head; };
    expect(await brokerPublishBranch(world, env, observed, record)).toEqual({ pushed: ['source'], skipped: [] });
    expect(observed).toEqual({ source: firstHead });

    // An unchanged published tip is verified at origin without exporting the
    // sandbox branch again. Dirty files remain the checkpoint layer's concern.
    const exec = vi.spyOn(world, 'exec');
    await world.writeFile('uncommitted.txt', 'retain me in the filesystem checkpoint');
    expect(await brokerPublishBranch(world, env, observed, record)).toEqual({ pushed: ['source'], skipped: [] });
    expect(exec.mock.calls.some(([command, args]) => command === 'git' && args?.includes('bundle'))).toBe(false);
    expect(await world.readFile('uncommitted.txt')).toContain('retain me');

    // A stale local publication record must not hide deletion at origin.
    await gitOrThrow(remote, ['update-ref', '-d', `refs/heads/${world.handle.branch}`]);
    exec.mockClear();
    expect(await brokerPublishBranch(world, env, observed, record)).toEqual({ pushed: ['source'], skipped: [] });
    expect(exec.mock.calls.some(([command, args]) => command === 'git' && args?.includes('bundle'))).toBe(true);
    expect((await git(remote, ['rev-parse', `refs/heads/${world.handle.branch}`])).stdout.trim()).toBe(firstHead);
    exec.mockRestore();

    // Model a repair rebase: replace the proposal commit instead of merging the
    // old task branch, making an ordinary push non-fast-forward by design.
    await gitOrThrow(world.handle.root, ['reset', '--hard', '-q', 'main']);
    await world.writeFile('feature.txt', 'repaired proposal\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'repaired proposal']);
    const repairedHead = (await git(world.handle.root, ['rev-parse', 'HEAD'])).stdout.trim();
    const unleased = await brokerPushBranches(world, env);
    expect(unleased.pushed).toEqual([]);
    expect(unleased.errors?.source).toMatch(/remote task branch non-fast-forward.*Reconnect GitHub will not fix/i);
    expect((await git(remote, ['rev-parse', `refs/heads/${world.handle.branch}`])).stdout.trim()).toBe(firstHead);
    expect(await brokerPublishBranch(world, env, observed, record))
      .toEqual({ pushed: ['source'], skipped: [] });
    expect(observed).toEqual({ source: repairedHead });
    expect((await git(remote, ['rev-parse', 'refs/heads/tavya/lease-repair'])).stdout.trim()).toBe(repairedHead);

    // A stale lease cannot overwrite a newer writer.
    await gitOrThrow(world.handle.root, ['reset', '--hard', '-q', 'main']);
    await world.writeFile('feature.txt', 'another repair\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'another repair']);
    const refused = await brokerPushBranches(world, env, undefined, { source: firstHead });
    expect(refused.pushed).toEqual([]);
    expect(refused.skipped).toEqual(['source']);
    expect(refused.errors?.source).toMatch(/remote task branch non-fast-forward.*Reconnect GitHub will not fix/i);
    expect(observed).toEqual({ source: repairedHead });
    expect((await git(remote, ['rev-parse', 'refs/heads/tavya/lease-repair'])).stdout.trim()).toBe(repairedHead);
  });

  // `git fetch` and `git commit` start `git maintenance run --auto`, which
  // current Git detaches. Left running in a throwaway clone, it was still
  // writing .git/objects when the broker deleted the clone, so CI saw a
  // completed publish reported as failed with ENOTEMPTY.
  it('never starts Git maintenance in its throwaway clones', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-maintenance-'));
    cleanups.push(root);
    const makeSource = async (name: string) => {
      const source = path.join(root, name);
      fs.mkdirSync(source);
      await gitOrThrow(source, ['init', '-q', '-b', 'main']);
      await ensureIdentity(source);
      fs.writeFileSync(path.join(source, 'README.md'), `# ${name}\n`);
      await gitOrThrow(source, ['add', '-A']);
      await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
      return source;
    };
    // Enrollment adds a checkout beside the others, so the world needs the
    // multi-repository layout.
    const repos = [await makeSource('first'), await makeSource('second')];
    await gitOrThrow(root, ['init', '-q', '--bare', path.join(root, 'empty.git')]);
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
    };
    const world = await new WorktreeProvider(path.join(root, 'worlds')).create({ taskId: 'maintenance', repos, base: 'main' });
    const trace = path.join(root, 'trace2.json');
    const previous = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      const enrolled = await brokerEnrollRepository(world, {
        source: 'git@example:empty.git', name: 'empty', branch: world.handle.branch, base: 'main', target: 'main',
        identity: { name: 'Karmax Test', email: 'karmax@example.com' },
      }, env);
      fs.writeFileSync(path.join(enrolled.root, 'work.txt'), 'work\n');
      await gitOrThrow(enrolled.root, ['add', '-A']);
      await gitOrThrow(enrolled.root, ['commit', '-q', '-m', 'work']);
      expect(await brokerPublishBranch(world, env)).toEqual({ pushed: ['first', 'second', 'empty'], skipped: [] });
    } finally {
      if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previous;
    }
    const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const repository = new Map(events.filter((event) => event.event === 'def_repo').map((event) => [event.sid, event.worktree]));
    const maintained = events
      .filter((event) => ['start', 'child_start'].includes(event.event)
        && /(^| )(maintenance run|gc --auto)( |$)/.test(event.argv.slice(1).join(' ')))
      .map((event) => String(repository.get(event.sid)));
    // The world's own checkout keeps Git's default, which shows the trace works.
    expect(maintained.some((repo) => repo.startsWith(world.handle.root))).toBe(true);
    expect(maintained.filter((repo) => /karmax-git-(broker|enroll)-/.test(repo))).toEqual([]);
    const clones = events.filter(event => event.event === 'start' && event.argv.includes('clone')
      && event.argv.some((arg: string) => arg.includes('karmax-git-broker-')));
    expect(clones.length).toBeGreaterThan(0);
    expect(clones.every(event => event.argv.includes('--single-branch'))).toBe(true);
  });

  it('preserves the underlying error for every skipped repository', async () => {
    const world = {
      handle: {
        kind: 'e2b',
        id: 'broken-publish',
        root: '/workspace',
        branch: 'tavya/broken-publish',
        base: 'main',
        repos: [{
          name: 'app',
          repo: '/not-an-ssh-remote',
          root: '/workspace',
          branch: 'tavya/broken-publish',
          base: 'main',
        }],
      },
    } as any;
    expect(await brokerPublishBranch(world, {})).toEqual({
      pushed: [],
      skipped: ['app'],
      errors: { app: 'Git broker requires an SSH remote' },
    });
  });

  it('lands in the authoritative local checkout (not origin) when the world was provisioned from a local path', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-local-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    const remote = path.join(root, 'remote.git');
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), '# base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);

    const provider = new WorktreeProvider(worlds);
    const world = await provider.create({ taskId: 'cloud-local-task', repo: source, base: 'main' });
    const baseSha = (await git(source, ['rev-parse', 'main'])).stdout.trim();
    await world.writeFile('feature.txt', 'landed in the local checkout\n');
    await gitOrThrow(world.handle.root, ['add', '-A']);
    await gitOrThrow(world.handle.root, ['commit', '-q', '-m', 'feature']);
    // A real sandbox's branch exists only remotely; this stand-in world shares
    // the source repo's refs, so detach its HEAD to release the branch ref.
    await gitOrThrow(world.handle.root, ['switch', '--detach', '-q']);

    // The sandbox sees only the SSH remote; `localPath` marks the host checkout
    // as the authoritative repository. Meanwhile the local checkout advances
    // past origin — exactly the state concurrent worktree-world merges create.
    const sshRemote = 'git@example:remote.git';
    world.handle.repo = sshRemote;
    Object.assign(world.handle.repos![0]!, { repo: sshRemote, localPath: source, baseSha });
    const env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'git@example:',
    };
    fs.writeFileSync(path.join(source, 'local-work.txt'), 'landed by a worktree world\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'local work origin never saw']);
    const originMainBefore = (await git(remote, ['rev-parse', 'main'])).stdout.trim();

    // Publish persists the branch in the local checkout without touching origin.
    expect(await brokerPublishBranch(world, env)).toEqual({ pushed: ['source'], skipped: [] });
    expect((await git(source, ['rev-parse', '--verify', 'refs/heads/tavya/cloud-local-task'])).code).toBe(0);
    expect((await git(remote, ['show-ref', 'refs/heads/tavya/cloud-local-task'])).code).not.toBe(0);

    // Project-authority refresh serves the LOCAL target state, so a local merge
    // agent resolves against the same history the merge will land on.
    const refreshed = await brokerRefreshUpstream(world, env, 'main');
    expect(refreshed.refs[0]!.sha).toBe((await git(source, ['rev-parse', 'main'])).stdout.trim());

    // PR-policy tasks land on GitHub instead. Their refresh must bypass the
    // local authority and may need to force-correct a divergent seeded
    // origin/* ref back to the actual remote tip.
    const remoteRefreshed = await brokerRefreshUpstream(world, env, 'main', 'origin');
    expect(remoteRefreshed.refs[0]!.sha).toBe(originMainBefore);
    expect((await git(world.handle.root, ['rev-parse', 'refs/remotes/origin/main'])).stdout.trim()).toBe(originMainBefore);

    const result = await brokerFinalizeMerge(world, 'main', { name: 'Karmax Test', email: 'karmax@example.com' }, env);
    expect(result.merged).toBe(true);
    expect(result.landedFiles).toContain('feature.txt');
    // The merge landed in the local checkout, on top of its local-only history…
    expect(fs.readFileSync(path.join(source, 'feature.txt'), 'utf8')).toContain('landed in the local checkout');
    expect(fs.readFileSync(path.join(source, 'local-work.txt'), 'utf8')).toContain('worktree world');
    expect((await git(source, ['rev-parse', 'main'])).stdout.trim()).toBe(result.sha);
    // …and origin's target never moved: pushes belong to the remote policy.
    expect((await git(remote, ['rev-parse', 'main'])).stdout.trim()).toBe(originMainBefore);

    // A collaborator world imports the task branch from the local checkout too.
    const collaborator = await provider.create({ taskId: 'local-collab', repo: source, base: 'main' });
    Object.assign(collaborator.handle.repos![0]!, { repo: sshRemote, localPath: source });
    const imported = await brokerImportTaskBranch(collaborator, world.handle, 'cloud-local-task', env);
    expect((await git(collaborator.handle.root, ['show', `${imported[0]!.ref}:feature.txt`])).stdout)
      .toContain('landed in the local checkout');
  });

  it('reports a partial upstream refresh without discarding repositories already refreshed', async () => {
    const calls: string[] = [];
    const world = {
      handle: {
        kind: 'e2b', id: 'partial-refresh', root: '/workspace', branch: 'tavya/partial-refresh', base: 'main',
        repos: [
          { name: 'app', repo: 'git@example:app.git', root: '/workspace/app', branch: 'tavya/partial-refresh', base: 'main' },
          { name: 'wiki', repo: '/not-an-ssh-remote', root: '/workspace/wiki', branch: 'tavya/partial-refresh', base: 'main' },
        ],
      },
      async exec(command: string, args: string[], options: { cwd: string }) {
        calls.push(`${options.cwd}:${command} ${args.join(' ')}`);
        if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/main'))
          return { code: 0, stdout: 'abc123\n', stderr: '' };
        if (args[0] === 'rev-parse') return { code: 1, stdout: '', stderr: '' };
        if (args[0] === 'fetch') return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
      async writeFileBuffer() {},
    } as any;
    const auth = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.file:///tmp/does-not-matter/.insteadOf',
      GIT_CONFIG_VALUE_0: 'git@example:',
    };

    // The fake cannot produce the app bundle, so use a host-local authority for
    // the successful repo and leave the wiki deliberately invalid.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-partial-refresh-'));
    cleanups.push(root);
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    await gitOrThrow(source, ['init', '-q', '-b', 'main']);
    await ensureIdentity(source);
    fs.writeFileSync(path.join(source, 'README.md'), 'base\n');
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
    world.handle.repos[0].localPath = source;

    const refreshed = await brokerRefreshUpstream(world, auth, 'main');
    expect(refreshed.refs).toEqual([expect.objectContaining({ repo: 'app', branch: 'main' })]);
    expect(refreshed.skipped).toEqual(['wiki']);
    expect(refreshed.errors?.wiki).toMatch(/SSH remote/);
    expect(calls.some((call) => call.startsWith('/workspace/app:git fetch'))).toBe(true);
  });

  describe('repository mirror cache (WD-17, LT-10)', () => {
    let previousHome: string | undefined;
    beforeEach(() => {
      previousHome = process.env.KARMAX_HOME;
      process.env.KARMAX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-home-'));
      cleanups.push(process.env.KARMAX_HOME);
    });
    afterEach(() => {
      if (previousHome === undefined) delete process.env.KARMAX_HOME;
      else process.env.KARMAX_HOME = previousHome;
    });
    async function cloudFixture(name: string) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `karmax-broker-${name}-`));
      cleanups.push(root);
      const source = path.join(root, 'source');
      fs.mkdirSync(source);
      await gitOrThrow(source, ['init', '-q', '-b', 'main']);
      await ensureIdentity(source);
      // History worth caching: a fresh clone transfers it on every operation.
      fs.writeFileSync(path.join(source, 'history.bin'), crypto.randomBytes(256 * 1024));
      await gitOrThrow(source, ['add', '-A']);
      await gitOrThrow(source, ['commit', '-q', '-m', 'base']);
      await gitOrThrow(root, ['clone', '-q', '--bare', source, path.join(root, `${name}.git`)]);
      const sshRemote = `git@example:${name}.git`;
      const env = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'git@example:',
      };
      const provider = new WorktreeProvider(path.join(root, 'worlds'));
      const world = async (taskId: string) => {
        const created = await provider.create({ taskId, repo: source, base: 'main' });
        created.handle.repo = sshRemote;
        created.handle.repos![0]!.repo = sshRemote;
        return created;
      };
      const commit = async (target: Awaited<ReturnType<typeof world>>, file: string) => {
        await target.writeFile(file, `${file}\n`);
        await gitOrThrow(target.handle.root, ['add', '-A']);
        await gitOrThrow(target.handle.root, ['commit', '-q', '-m', file]);
      };
      // Restore the host path first: destroying a worktree world locks its
      // repository, and an SSH-shaped `repo` would be taken as a relative path.
      const destroy = async (target: Awaited<ReturnType<typeof world>>) => {
        target.handle.repo = source;
        target.handle.repos![0]!.repo = source;
        await target.destroy();
      };
      return { root, remote: path.join(root, `${name}.git`), sshRemote, env, world, commit, destroy };
    }
    const mirrors = () => {
      const dir = path.join(process.env.KARMAX_HOME!, 'cache', 'git-mirrors');
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    };
    async function traced<T>(root: string, action: () => Promise<T>) {
      const trace = path.join(root, `trace-${crypto.randomUUID()}.json`);
      const previous = process.env.GIT_TRACE2_EVENT;
      process.env.GIT_TRACE2_EVENT = trace;
      try { await action(); }
      finally {
        if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
        else process.env.GIT_TRACE2_EVENT = previous;
      }
      return fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        .filter((event) => event.event === 'start').map((event) => event.argv.slice(1) as string[]);
    }

    it('serves publish, merge and refresh from one mirror instead of cloning origin each time', async () => {
      const f = await cloudFixture('mirrored');
      const world = await f.world('mirrored-task');
      const commands = await traced(f.root, async () => {
        await f.commit(world, 'one.txt');
        expect(await brokerPushBranches(world, f.env)).toEqual({ pushed: ['source'], skipped: [] });
        // A push names no branch: origin's default branch still seeds the
        // mirror, so the world's bundle carries only the new commit.
        const [cached] = mirrors().filter((name) => name.endsWith('.git'));
        expect((await git(path.join(process.env.KARMAX_HOME!, 'cache', 'git-mirrors', cached!), ['rev-parse', 'main'])).stdout.trim())
          .toBe((await git(f.remote, ['rev-parse', 'main'])).stdout.trim());
        await f.commit(world, 'two.txt');
        expect(await brokerPushBranches(world, f.env)).toEqual({ pushed: ['source'], skipped: [] });
        expect((await brokerFinalizeMerge(world, 'main', { name: 'Karmax Test', email: 'karmax@example.com' }, f.env)).merged).toBe(true);
        expect((await brokerRefreshUpstream(world, f.env, 'main')).skipped).toEqual([]);
      });
      // Origin is only ever asked for tips and missing objects.
      expect(commands.filter((argv) => argv.includes('clone') && argv.includes(f.sshRemote))).toEqual([]);
      expect(commands.filter((argv) => argv.includes('ls-remote') && argv.includes(f.sshRemote)).length).toBeGreaterThanOrEqual(4);
      expect(mirrors().filter((name) => name.endsWith('.git'))).toHaveLength(1);
      expect((await git(f.remote, ['show', 'main:two.txt'])).stdout).toBe('two.txt\n');
      expect((await git(f.remote, ['rev-parse', 'refs/heads/tavya/mirrored-task'])).stdout.trim())
        .toBe((await git(world.handle.root, ['rev-parse', 'tavya/mirrored-task'])).stdout.trim());
      // Nothing a world produced is written into the shared mirror.
      const mirror = path.join(process.env.KARMAX_HOME!, 'cache', 'git-mirrors', mirrors().find((name) => name.endsWith('.git'))!);
      expect((await git(mirror, ['for-each-ref', '--format=%(refname)'])).stdout.split('\n').filter(Boolean).sort())
        .toEqual(['refs/heads/main', 'refs/heads/tavya/mirrored-task']);
      const unpushed = (await git(world.handle.root, ['commit-tree', '-m', 'local only', 'HEAD^{tree}'])).stdout.trim();
      expect((await git(mirror, ['cat-file', '-e', unpushed])).code).not.toBe(0);
      await f.destroy(world);
    });

    it('serializes concurrent operations on one repository', async () => {
      const f = await cloudFixture('concurrent');
      const worlds = await Promise.all(['first', 'second', 'third'].map((id) => f.world(`concurrent-${id}`)));
      for (const world of worlds) await f.commit(world, `${world.handle.id}.txt`);
      const results = await Promise.all(worlds.map((world) => brokerPushBranches(world, f.env)));
      expect(results.every((result) => result.skipped.length === 0)).toBe(true);
      for (const world of worlds) expect((await git(f.remote, ['rev-parse', '--verify', `refs/heads/${world.handle.branch}`])).code).toBe(0);
      for (const world of worlds) await f.destroy(world);
    });

    // `0` keeps no cache; any other size is a soft bound: the only mirror, just used, stays past it (src/world/git-mirror.ts).
    it.each([['0', 0], ['1', 1]] as const)('keeps the cache within KARMAX_GIT_MIRROR_MAX_BYTES=%s', async (limit, kept) => {
      const previous = process.env.KARMAX_GIT_MIRROR_MAX_BYTES;
      process.env.KARMAX_GIT_MIRROR_MAX_BYTES = limit;
      try {
        const f = await cloudFixture(`bounded-${limit}`);
        const world = await f.world(`bounded-${limit}`);
        await f.commit(world, 'bounded.txt');
        expect(await brokerPushBranches(world, f.env)).toEqual({ pushed: ['source'], skipped: [] });
        expect(mirrors().filter((name) => name.endsWith('.git'))).toHaveLength(kept);
        await f.destroy(world);
      } finally {
        if (previous === undefined) delete process.env.KARMAX_GIT_MIRROR_MAX_BYTES;
        else process.env.KARMAX_GIT_MIRROR_MAX_BYTES = previous;
      }
    });

    it('never evicts a mirror another process still borrows', async () => {
      const busy = await cloudFixture('busy');
      const busyWorld = await busy.world('busy-task');
      await busy.commit(busyWorld, 'busy.txt');
      expect(await brokerPushBranches(busyWorld, busy.env)).toEqual({ pushed: ['source'], skipped: [] });
      const [busyMirror] = mirrors().filter((name) => name.endsWith('.git'));
      // A scratch clone in another process (the API server or a worker) holds
      // the mirror's use lock shared for as long as it lives.
      const release = await acquireFileLock(path.join(process.env.KARMAX_HOME!, 'cache', 'git-mirrors',
        busyMirror!.replace(/\.git$/, '.use')), { shared: true });
      // Short of free disk: the floor removes every mirror not in use, however recent.
      const previous = process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES;
      process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
      try {
        const idle = await cloudFixture('idle');
        const idleWorld = await idle.world('idle-task');
        await idle.commit(idleWorld, 'idle.txt');
        expect(await brokerPushBranches(idleWorld, idle.env)).toEqual({ pushed: ['source'], skipped: [] });
        expect(mirrors().filter((name) => name.endsWith('.git'))).toEqual([busyMirror]);
        release!();
        await idle.commit(idleWorld, 'again.txt');
        expect(await brokerPushBranches(idleWorld, idle.env)).toEqual({ pushed: ['source'], skipped: [] });
        expect(mirrors().filter((name) => name.endsWith('.git'))).toEqual([]);
        await idle.destroy(idleWorld);
      } finally {
        release?.();
        if (previous === undefined) delete process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES;
        else process.env.KARMAX_GIT_MIRROR_MIN_FREE_BYTES = previous;
      }
      await busy.destroy(busyWorld);
    });

    it('reports a missing remote branch the way a clone would', async () => {
      const f = await cloudFixture('missing');
      const world = await f.world('missing-task');
      const result = await brokerRefreshUpstream(world, f.env, 'no-such-branch');
      expect(result.errors?.source).toMatch(/could not fetch branch "no-such-branch"[\s\S]*not found/);
      await f.destroy(world);
    });

    it('keeps no persistent mirror off Linux, where host file locks are unavailable', async () => {
      const f = await cloudFixture('portable');
      const world = await f.world('portable-task');
      await f.commit(world, 'portable.txt');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      try {
        expect(await brokerPushBranches(world, f.env)).toEqual({ pushed: ['source'], skipped: [] });
        expect((await brokerFinalizeMerge(world, 'main', { name: 'Karmax Test', email: 'karmax@example.com' }, f.env)).merged).toBe(true);
      } finally { Object.defineProperty(process, 'platform', platform); }
      expect((await git(f.remote, ['show', 'main:portable.txt'])).stdout).toBe('portable.txt\n');
      expect(mirrors()).toEqual([]);
      await f.destroy(world);
    });

    it('drops mirrored branches whose names conflict with a branch origin now has', async () => {
      const f = await cloudFixture('renamed');
      const seed = path.join(f.root, 'seed');
      await gitOrThrow(f.root, ['clone', '-q', f.remote, seed]);
      await ensureIdentity(seed);
      const publish = async (to: string, file: string) => {
        await gitOrThrow(seed, ['checkout', '-q', '-B', to, 'main']);
        fs.writeFileSync(path.join(seed, file), `${file}\n`);
        await gitOrThrow(seed, ['add', '-A']);
        await gitOrThrow(seed, ['commit', '-q', '-m', file]);
        await gitOrThrow(seed, ['push', '-q', 'origin', to]);
        return (await git(seed, ['rev-parse', 'HEAD'])).stdout.trim();
      };
      const checkout = async (branch: string) => {
        const dir = fs.mkdtempSync(path.join(f.root, 'scratch-'));
        const cloned = await mirroredClone(f.sshRemote, path.join(dir, 'repo'), f.env, { branch, scratch: dir });
        const head = (await git(cloned.clone, ['rev-parse', `refs/heads/${branch}`])).stdout.trim();
        await cloned.release();
        return head;
      };
      await publish('feature', 'feature.txt');
      await publish('topic/x', 'topic.txt');
      await checkout('feature');
      await checkout('topic/x');
      // Origin replaced `feature` with `feature/x` and `topic/x` with `topic`;
      // the mirror still holds the old names.
      await gitOrThrow(seed, ['checkout', '-q', 'main']);
      await gitOrThrow(seed, ['push', '-q', 'origin', ':feature', ':topic/x']);
      await gitOrThrow(seed, ['branch', '-q', '-D', 'feature', 'topic/x']);
      const nested = await publish('feature/x', 'nested.txt');
      const flat = await publish('topic', 'flat.txt');
      expect(await checkout('feature/x')).toBe(nested);
      expect(await checkout('topic')).toBe(flat);
      expect(mirrors().filter((name) => name.endsWith('.git'))).toHaveLength(1);
    });

    it('never lets one tenant\'s operation read objects another tenant fetched', async () => {
      const f = await cloudFixture('tenants');
      const seed = path.join(f.root, 'seed');
      await gitOrThrow(f.root, ['clone', '-q', f.remote, seed]);
      await ensureIdentity(seed);
      await gitOrThrow(seed, ['checkout', '-q', '-b', 'private']);
      fs.writeFileSync(path.join(seed, 'private.txt'), 'only tenant A fetched this\n');
      await gitOrThrow(seed, ['add', '-A']);
      await gitOrThrow(seed, ['commit', '-q', '-m', 'private']);
      await gitOrThrow(seed, ['push', '-q', 'origin', 'private']);
      const secret = (await git(seed, ['rev-parse', 'HEAD'])).stdout.trim();
      const scratch = () => { const dir = fs.mkdtempSync(path.join(f.root, 'scratch-')); return { dir, clone: path.join(dir, 'repo') }; };
      const open = async (scope: string, branch: string) => {
        const target = scratch();
        const cloned = await mirroredClone(f.sshRemote, target.clone, f.env, { branch, scratch: target.dir, scope });
        return { ...cloned, has: async (sha: string) => (await git(cloned.clone, ['cat-file', '-e', `${sha}^{commit}`])).code === 0 };
      };
      const a = await open('repository-a', 'private');
      expect(await a.has(secret)).toBe(true);
      await a.release();
      // Origin deleted the branch; the object survives only in A's mirror.
      await gitOrThrow(seed, ['push', '-q', 'origin', ':private']);
      const again = await open('repository-a', 'main');
      expect(await again.has(secret)).toBe(true);
      await again.release();
      const b = await open('repository-b', 'main');
      expect(await b.has(secret)).toBe(false);
      await b.release();
      expect(mirrors().filter((name) => name.endsWith('.git'))).toHaveLength(2);
    });

    it('partitions mirrors by broker credential scope and SSH identity', async () => {
      const f = await cloudFixture('scoped');
      const world = await f.world('scoped-task');
      await f.commit(world, 'scoped.txt');
      for (const mirrorScope of ['repository-a', 'repository-b'])
        expect(await brokerPushBranches(world, async () => ({ env: f.env, mirrorScope }))).toEqual({ pushed: ['source'], skipped: [] });
      expect(mirrors().filter((name) => name.endsWith('.git'))).toHaveLength(2);
      for (const key of ['alice', 'bob'])
        expect(await brokerPushBranches(world, async () => ({ env: { ...f.env, GIT_SSH_COMMAND: `ssh -i /keys/${key}` } })))
          .toEqual({ pushed: ['source'], skipped: [] });
      expect(mirrors().filter((name) => name.endsWith('.git'))).toHaveLength(4);
      await f.destroy(world);
    });

    it('keeps repositories that differ only by SSH user apart', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-broker-users-'));
      cleanups.push(root);
      const commits: Record<string, string> = {};
      for (const user of ['alice', 'bob']) {
        const work = path.join(root, `${user}-work`);
        fs.mkdirSync(work);
        await gitOrThrow(work, ['init', '-q', '-b', 'main']);
        await ensureIdentity(work);
        fs.writeFileSync(path.join(work, 'owner.txt'), `${user}\n`);
        await gitOrThrow(work, ['add', '-A']);
        await gitOrThrow(work, ['commit', '-q', '-m', user]);
        await gitOrThrow(root, ['clone', '-q', '--bare', work, path.join(root, user, 'repo.git')]);
        commits[user] = (await git(work, ['rev-parse', 'HEAD'])).stdout.trim();
      }
      // `~/repo` on one host names a different repository for each user.
      const env = { GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: `url.file://${root}/alice/.insteadOf`, GIT_CONFIG_VALUE_0: 'ssh://alice@example/~/',
        GIT_CONFIG_KEY_1: `url.file://${root}/bob/.insteadOf`, GIT_CONFIG_VALUE_1: 'ssh://bob@example/~/' };
      for (const user of ['alice', 'bob']) {
        const dir = fs.mkdtempSync(path.join(root, 'scratch-'));
        const cloned = await mirroredClone(`ssh://${user}@example/~/repo.git`, path.join(dir, 'repo'), env, { scratch: dir });
        expect((await git(cloned.clone, ['rev-parse', 'refs/heads/main'])).stdout.trim()).toBe(commits[user]);
        const other = user === 'alice' ? 'bob' : 'alice';
        expect((await git(cloned.clone, ['cat-file', '-e', `${commits[other]}^{commit}`])).code).not.toBe(0);
        await cloned.release();
      }
    });
  });
});
