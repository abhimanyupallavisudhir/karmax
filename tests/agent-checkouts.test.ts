import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { WorktreeProvider } from '../src/world/worktree.js';
import { git, gitOrThrow, ensureIdentity } from '../src/world/git.js';
import type { World } from '../src/world/types.js';
import { makeAgentCheckoutActivities } from '../src/activities/agent-checkouts.js';
import { agentCheckoutWorld, prepareAgentWorktrees, releaseAgentWorktrees } from '../src/world/agent-checkout.js';
import { assemblePrompt } from '../src/agent/prompt.js';

// Concurrent agents' own checkouts (wiki planned/concurrent-agents § Files,
// § Decided 1–2): real Git, real worktrees, real overlay mounts where the
// machine allows them. No Temporal server.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Root and overlayfs on this machine, probed as the activity does. */
const overlayable = (() => {
  if (process.platform !== 'linux') return false;
  if (spawnSync('sudo', ['-n', 'true']).status !== 0) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-probe-'));
  for (const sub of ['l', 'u', 'w', 'm']) fs.mkdirSync(path.join(dir, sub));
  const mounted = spawnSync('sudo', ['-n', 'mount', '-t', 'overlay', 'overlay', '-o',
    `lowerdir=${dir}/l,upperdir=${dir}/u,workdir=${dir}/w`, `${dir}/m`]).status === 0;
  if (mounted) spawnSync('sudo', ['-n', 'umount', `${dir}/m`]);
  spawnSync('sudo', ['-n', 'rm', '-rf', dir]);
  return mounted;
})();
if (!overlayable) console.warn('agent-checkouts: SKIPPING overlay tests — this machine has no passwordless sudo or no overlayfs '
  + '(they run on E2B and in CI with root).');

async function fixture(options: { files?: Record<string, string>; gitignore?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-checkouts-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
  await ensureIdentity(repo);
  const files = { 'a.txt': lines('a'), 'b.txt': 'b\n', '.gitignore': options.gitignore ?? 'node_modules/\ndist/\n.env\n', ...options.files };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-qm', 'base']);
  const world = await new WorktreeProvider(path.join(dir, 'worlds')).create({ taskId: `task_${crypto.randomBytes(4).toString('hex')}`, repos: [repo], base: 'main' });
  const activities = makeAgentCheckoutActivities({ openWorld: async () => world });
  const args = { taskId: world.handle.id, worldHandle: world.handle };
  cleanups.push(async () => {
    for (const agent of ['agent-1', 'agent-2']) await releaseAgentWorktrees(world, agent).catch(() => undefined);
    spawnSync('sudo', ['-n', 'rm', '-rf', dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = world.handle.root;
  return { dir, repo, world, root, activities, args,
    read: (file: string) => fs.readFileSync(path.join(root, file), 'utf8'),
    write: (file: string, content: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), content); },
    git: (args: string[], cwd = root) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim() };
}

function lines(tag: string, count = 20): string { return Array.from({ length: count }, (_, i) => `${tag}${i + 1}`).join('\n') + '\n'; }

/** Everything that could change in a checkout: HEAD, refs, index, status and file bytes. */
function fingerprint(root: string): string {
  const hash = crypto.createHash('sha256');
  const out = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  hash.update(out(['rev-parse', 'HEAD']));
  hash.update(out(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/main']));
  hash.update(out(['status', '--porcelain=v1', '-uall']));
  hash.update(fs.readFileSync(out(['rev-parse', '--git-path', 'index']).trim().replace(/^(?!\/)/, `${root}/`)));
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git' || entry.name === '.karmax-injection') continue;
      const full = path.join(dir, entry.name);
      hash.update(path.relative(root, full));
      if (entry.isDirectory()) walk(full); else if (entry.isFile()) hash.update(fs.readFileSync(full));
    }
  };
  walk(root);
  return hash.digest('hex');
}

describe('agent worktrees', () => {
  it('starts from a snapshot of the checkout\'s working tree without touching the checkout', async () => {
    const f = await fixture();
    f.write('a.txt', lines('a').replace('a3\n', 'edited by the person\n'));
    f.write('notes/new.md', 'untracked\n');
    await gitOrThrow(f.root, ['add', 'b.txt']); // an index entry the snapshot must not disturb
    const before = fingerprint(f.root);
    const started = Date.now();
    const checkout = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'working-tree' });
    const elapsed = Date.now() - started;
    expect(fingerprint(f.root)).toBe(before);
    expect(checkout.repos).toHaveLength(1);
    const wt = checkout.repos[0]!;
    expect(wt.branch).toBe(`${f.world.handle.branch}-agent-1`);
    expect(wt.root).toBe(path.join(f.root, '.karmax-injection/agents/agent-1/repo'));
    expect(wt.checkoutRoot).toBe(f.root);
    expect(checkout.workdir).toBe(wt.root);
    expect(fs.readFileSync(path.join(wt.root, 'a.txt'), 'utf8')).toContain('edited by the person');
    expect(fs.readFileSync(path.join(wt.root, 'notes/new.md'), 'utf8')).toBe('untracked\n');
    // The snapshot is a commit on HEAD: the agent's worktree is clean.
    expect(f.git(['status', '--porcelain'], wt.root)).toBe('');
    expect(f.git(['rev-parse', 'HEAD^'], wt.root)).toBe(f.git(['rev-parse', 'HEAD']));
    expect(f.git(['status', '--porcelain'])).not.toContain('.karmax-injection');
    expect(checkout.port).toBeGreaterThan(1024);
    console.log(`agent-checkouts: worktree from a working-tree snapshot in ${elapsed} ms`);
  });

  it('starts from HEAD when the main line is live', async () => {
    const f = await fixture();
    f.write('a.txt', 'uncommitted\n');
    const checkout = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    const wt = checkout.repos[0]!.root;
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe(lines('a'));
    expect(f.git(['rev-parse', 'HEAD'], wt)).toBe(f.git(['rev-parse', 'HEAD']));
  });

  it('is reused across turns, keeping unlanded work, and re-made from its branch when lost', async () => {
    const f = await fixture();
    const first = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    const wt = first.repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'work.txt'), 'in progress\n');
    const second = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'working-tree' });
    expect(second).toEqual(first);
    expect(fs.readFileSync(path.join(wt, 'work.txt'), 'utf8')).toBe('in progress\n');
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: work' });
    // A restored world has the branch but no worktree.
    fs.rmSync(path.join(f.root, '.karmax-injection/agents'), { recursive: true, force: true });
    const third = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    expect(fs.readFileSync(path.join(third.repos[0]!.root, 'work.txt'), 'utf8')).toBe('in progress\n');
    expect(third.port).toBe(first.port === undefined ? undefined : third.port);
  });

  it('starts a later turn from the checkout once everything it did has landed', async () => {
    const f = await fixture();
    const checkout = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    const wt = checkout.repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'one.txt'), '1\n');
    expect((await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: one' })).state).toBe('clean');
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('landed');
    f.write('main.txt', 'the main agent, uncommitted\n');
    await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'working-tree' });
    expect(fs.readFileSync(path.join(wt, 'main.txt'), 'utf8')).toBe('the main agent, uncommitted\n');
    expect(fs.readFileSync(path.join(wt, 'one.txt'), 'utf8')).toBe('1\n');
  });
});

describe('settling an agent\'s turn', () => {
  it('commits what it left and reports a clean merge', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'b.txt'), 'b by the agent\n');
    fs.writeFileSync(path.join(wt, 'c.txt'), 'new\n');
    const settled = await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: add c' });
    expect(settled).toEqual({ state: 'clean', files: ['b.txt', 'c.txt'] });
    expect(f.git(['log', '-1', '--format=%s'], wt)).toBe('Agent 1: add c');
    expect(f.git(['status', '--porcelain'], wt)).toBe('');
    // Idempotent: settling again finds the same.
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'again' })).toEqual(settled);
  });

  it('reports nothing when the branch has nothing the checkout lacks', async () => {
    const f = await fixture();
    f.write('a.txt', 'person\'s edit\n');
    await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'working-tree' });
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'x' })).toEqual({ state: 'nothing', files: [] });
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).toEqual({ state: 'nothing', files: [] });
    expect(f.read('a.txt')).toBe('person\'s edit\n');
  });

  it('hands a conflict back as a merge in progress in its worktree, never in the checkout', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a5\n', 'agent\'s a5\n'));
    f.write('a.txt', lines('a').replace('a5\n', 'main\'s a5\n'));
    await gitOrThrow(f.root, ['commit', '-qam', 'main changes a5']);
    const before = fingerprint(f.root);
    const settled = await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: a5' });
    expect(settled).toEqual({ state: 'conflict', files: ['a.txt'], conflicts: ['a.txt'] });
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toMatch(/^<<<<<<< /m);
    expect(fs.existsSync(path.join(f.git(['rev-parse', '--absolute-git-dir'], wt), 'MERGE_HEAD'))).toBe(true);
    expect(fingerprint(f.root)).toBe(before);
    expect(f.read('a.txt')).not.toContain('<<<<<<<');
    // Settling again before it resolves: still the conflict, nothing committed.
    expect((await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'x' })).state).toBe('conflict');
    // Staged with the markers still in: not a resolution.
    await gitOrThrow(wt, ['add', 'a.txt']);
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'x' }))
      .toMatchObject({ state: 'conflict', conflicts: ['a.txt'] });
    // The agent resolves (without committing): the merge is concluded and lands as a fast-forward.
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a5\n', 'both a5\n'));
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: resolved' }))
      .toEqual({ state: 'clean', files: ['a.txt'] });
    const tip = f.git(['rev-parse', 'HEAD'], wt);
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).toEqual({ state: 'landed', files: ['a.txt'] });
    expect(f.git(['rev-parse', 'HEAD'])).toBe(tip);
    expect(f.read('a.txt')).toContain('both a5');
  });
});

describe('landing an agent\'s branch', () => {
  it('fast-forwards the checkout when it has not moved', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'c.txt'), 'c\n');
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: c' });
    const tip = f.git(['rev-parse', 'HEAD'], wt);
    const landed = await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' });
    expect(landed).toEqual({ state: 'landed', files: ['c.txt'] });
    expect(f.git(['rev-parse', 'HEAD'])).toBe(tip);
    expect(f.read('c.txt')).toBe('c\n');
    expect(f.git(['status', '--porcelain'])).toBe('');
    // A retried landing answers as the first did.
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).toEqual(landed);
  });

  it('merges beside the main agent\'s own commits', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'c.txt'), 'c\n');
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: c' });
    f.write('d.txt', 'd\n'); await gitOrThrow(f.root, ['add', 'd.txt']); await gitOrThrow(f.root, ['commit', '-qm', 'main: d']);
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('landed');
    expect(f.git(['log', '-1', '--format=%s %p'])).toMatch(/^Agent 1's work \S+ \S+$/);
    expect(f.read('c.txt')).toBe('c\n');
    expect(f.read('d.txt')).toBe('d\n');
  });

  it('takes the snapshot it started from as the checkout\'s commit when the checkout still is that', async () => {
    const f = await fixture();
    f.write('a.txt', 'the person\'s uncommitted edit\n');
    f.write('draft.md', 'untracked draft\n');
    const head = f.git(['rev-parse', 'HEAD']);
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'working-tree' })).repos[0]!.root;
    const start = f.git(['rev-parse', 'HEAD'], wt);
    fs.writeFileSync(path.join(wt, 'c.txt'), 'c\n');
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: c' })).toEqual({ state: 'clean', files: ['c.txt'] });
    const tip = f.git(['rev-parse', 'HEAD'], wt);
    const landed = await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' });
    expect(landed).toEqual({ state: 'landed', files: ['c.txt'] });
    expect(f.git(['rev-parse', 'HEAD'])).toBe(tip);
    expect(f.git(['rev-parse', 'HEAD^'])).toBe(start);
    expect(f.git(['rev-parse', 'HEAD^^'])).toBe(head);
    expect(f.git(['status', '--porcelain'])).toBe('');
    expect(f.read('a.txt')).toBe('the person\'s uncommitted edit\n');
    expect(f.read('draft.md')).toBe('untracked draft\n');
  });

  it('keeps the checkout\'s overlapping uncommitted edits in a commit of their own first', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a18\n', 'agent\'s a18\n'));
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: a18' });
    f.write('a.txt', lines('a').replace('a2\n', 'main\'s a2\n'));
    f.write('b.txt', 'not overlapping\n');
    const landed = await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' });
    // The commit that keeps them is named, so the main agent can be told where its edits went.
    expect(landed).toEqual({ state: 'landed', files: ['a.txt'], keptEdits: true, kept: [{ repo: expect.any(String), sha: f.git(['rev-parse', 'HEAD^1']) }] });
    expect(f.git(['log', '-2', '--format=%s'])).toBe("Agent 1's work\nAgent's uncommitted edits, kept before Agent 1's work landed");
    expect(f.read('a.txt')).toContain('main\'s a2');
    expect(f.read('a.txt')).toContain('agent\'s a18');
    expect(f.git(['status', '--porcelain'])).toBe('');
  });

  it('lands beside uncommitted edits that do not overlap, leaving them uncommitted', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'c.txt'), 'c\n');
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: c' });
    f.write('b.txt', 'main\'s uncommitted b\n');
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).toEqual({ state: 'landed', files: ['c.txt'] });
    expect(f.git(['status', '--porcelain'])).toBe('M b.txt');
    expect(f.read('c.txt')).toBe('c\n');
  });

  it('changes nothing in the checkout when the landing conflicts', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a7\n', 'agent\'s a7\n'));
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: a7' });
    // Uncommitted, conflicting edit of the main agent.
    f.write('a.txt', lines('a').replace('a7\n', 'main\'s a7\n'));
    f.write('scratch.txt', 'untracked\n');
    let before = fingerprint(f.root);
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' }))
      .toEqual({ state: 'conflict', files: ['a.txt'], conflicts: ['a.txt'] });
    expect(fingerprint(f.root)).toBe(before);
    // Committed, conflicting work of the main agent.
    await gitOrThrow(f.root, ['commit', '-qam', 'main a7']);
    before = fingerprint(f.root);
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('conflict');
    expect(fingerprint(f.root)).toBe(before);
  });

  it('hands a conflict with the checkout\'s uncommitted edits back as a merge in its worktree, and lands the resolution', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a7\n', 'agent\'s a7\n'));
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: a7' });
    f.write('a.txt', lines('a').replace('a7\n', 'main\'s a7\n'));
    f.write('notes.md', 'main\'s untracked notes\n');
    const before = fingerprint(f.root);
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' }))
      .toEqual({ state: 'conflict', files: ['a.txt'], conflicts: ['a.txt'] });
    expect(fingerprint(f.root)).toBe(before);
    // The merge is in progress in its worktree, against the checkout as it is (uncommitted edits too).
    const merging = fs.readFileSync(path.join(wt, 'a.txt'), 'utf8');
    expect(merging).toContain('main\'s a7');
    expect(merging).toMatch(/^<<<<<<< /m);
    expect(fs.readFileSync(path.join(wt, 'notes.md'), 'utf8')).toBe('main\'s untracked notes\n');
    // A retried landing, a second later (a new commit of the same edits would have another hash),
    // does not start a second merge and keeps the edits it handed back.
    const handed = f.git(['rev-parse', `refs/tavya/agent-edits/${f.world.handle.branch}-agent-1`]);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('conflict');
    expect(f.git(['rev-parse', `refs/tavya/agent-edits/${f.world.handle.branch}-agent-1`])).toBe(handed);
    // Its next turn keeps the merge and resolves it.
    await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toMatch(/^<<<<<<< /m);
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a7\n', 'both a7\n'));
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: resolved' }))
      .toEqual({ state: 'clean', files: ['a.txt'] });
    const tip = f.git(['rev-parse', 'HEAD'], wt);
    // The checkout's edits are still exactly those it was merged with: they become its commit, and the branch fast-forwards.
    expect(await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).toMatchObject({ state: 'landed' });
    expect(f.git(['rev-parse', 'HEAD'])).toBe(tip);
    expect(f.read('a.txt')).toContain('both a7');
    expect(f.read('notes.md')).toBe('main\'s untracked notes\n');
    expect(f.git(['status', '--porcelain'])).toBe('');
  });

  it('hands a conflict with the checkout\'s commits back as a merge in its worktree', async () => {
    const f = await fixture();
    const wt = (await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' })).repos[0]!.root;
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a7\n', 'agent\'s a7\n'));
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: a7' });
    f.write('a.txt', lines('a').replace('a7\n', 'main\'s a7\n'));
    await gitOrThrow(f.root, ['commit', '-qam', 'main a7']);
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('conflict');
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toMatch(/^<<<<<<< /m);
    fs.writeFileSync(path.join(wt, 'a.txt'), lines('a').replace('a7\n', 'both a7\n'));
    expect((await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1: resolved' })).state).toBe('clean');
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('landed');
    expect(f.read('a.txt')).toContain('both a7');
  });
});

describe('ignored files and data in an agent\'s worktree', () => {
  it.skipIf(!overlayable)('gives it a private copy-on-write view of node_modules over a snapshot that never changes under it', async () => {
    const f = await fixture();
    f.write('node_modules/pkg/index.js', 'version 1\n');
    f.write('node_modules/pkg/package.json', '{"version":"1"}\n');
    f.write('.env', 'SECRET=1\n');
    f.write('data/big.csv', 'shared data\n');
    f.world.handle.meta = { ...f.world.handle.meta, resourceProjections: { data: { target: 'data' } } };
    fs.appendFileSync(path.join(f.root, '.gitignore'), 'data/\n');
    await gitOrThrow(f.root, ['commit', '-qam', 'ignore data']);
    const prepared = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    console.log(`agent-checkouts: worktree ${prepared.timings.worktreeMs} ms, snapshots ${JSON.stringify(prepared.timings.snapshotMs)} ms, `
      + `mounts ${JSON.stringify(prepared.timings.mountMs)} ms (${prepared.mode})`);
    expect(prepared.mode).toBe('overlay');
    const wt = prepared.repos[0]!.root;
    const modules = path.join(wt, 'node_modules');
    expect(spawnSync('mountpoint', ['-q', modules]).status).toBe(0);
    expect(fs.readFileSync(path.join(modules, 'pkg/index.js'), 'utf8')).toBe('version 1\n');
    // Copied, and as ignored in its worktree as in the checkout.
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('SECRET=1\n');
    // Data is a link to the shared folder.
    expect(fs.lstatSync(path.join(wt, 'data')).isSymbolicLink()).toBe(true);
    fs.writeFileSync(path.join(wt, 'data/out.csv'), 'written by the agent\n');
    expect(f.read('data/out.csv')).toBe('written by the agent\n');
    expect(prepared.notices?.join('\n')).toContain(`${wt}/data`);
    // Its writes stay private.
    fs.writeFileSync(path.join(modules, 'pkg/index.js'), 'patched by the agent\n');
    fs.writeFileSync(path.join(modules, 'own.js'), 'own\n');
    expect(f.read('node_modules/pkg/index.js')).toBe('version 1\n');
    expect(fs.existsSync(path.join(f.root, 'node_modules/own.js'))).toBe(false);
    // Nothing ignored is committed.
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'x' })).toEqual({ state: 'nothing', files: [] });
    // `npm ci` in the checkout: the folder is replaced while the agent's overlay is live.
    fs.rmSync(path.join(f.root, 'node_modules'), { recursive: true, force: true });
    f.write('node_modules/pkg/index.js', 'version 2\n');
    f.write('node_modules/other/index.js', 'other\n');
    expect(fs.readFileSync(path.join(modules, 'pkg/package.json'), 'utf8')).toBe('{"version":"1"}\n');
    expect(fs.existsSync(path.join(modules, 'other'))).toBe(false);
    // Next turn: it changed its own dependencies, so it keeps its snapshot.
    const kept = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    expect(kept.timings.mountMs).toEqual({});
    expect(fs.readFileSync(path.join(modules, 'pkg/index.js'), 'utf8')).toBe('patched by the agent\n');
    // Once its upper is empty again, the next turn remounts on a fresh snapshot.
    spawnSync('sudo', ['-n', 'umount', modules]);
    spawnSync('sudo', ['-n', 'rm', '-rf', path.join(f.root, '.karmax-injection/agents/agent-1/.tavya/upper/repo/node_modules')]);
    const fresh = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    expect(Object.keys(fresh.timings.mountMs)).toEqual(['repo/node_modules']);
    expect(fs.readFileSync(path.join(modules, 'pkg/index.js'), 'utf8')).toBe('version 2\n');
    expect(fs.readFileSync(path.join(modules, 'other/index.js'), 'utf8')).toBe('other\n');
    // Only the mounted snapshot is kept.
    expect(fs.readdirSync(path.join(f.root, '.karmax-injection/agents/agent-1/.tavya/layers/repo')).filter((name) => name.includes('@')))
      .toEqual(['node_modules@2']);
    // An untouched agent follows the checkout at its next turn, never during one.
    f.write('node_modules/third/index.js', 'third\n');
    expect(fs.existsSync(path.join(modules, 'third'))).toBe(false);
    await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    expect(fs.readFileSync(path.join(modules, 'third/index.js'), 'utf8')).toBe('third\n');
    // Release: unmounted, worktree gone, branch kept.
    await f.activities.releaseAgentCheckout({ ...f.args, agent: 'agent-1' });
    expect(fs.existsSync(path.join(f.root, '.karmax-injection/agents/agent-1'))).toBe(false);
    expect(f.git(['branch', '--list', `${f.world.handle.branch}-agent-1`])).toContain('agent-1');
    expect(fs.readFileSync('/proc/self/mountinfo', 'utf8')).not.toContain(f.root);
  });

  it('copies ignored entries without root, and shares those over the copy limit', async () => {
    const f = await fixture();
    f.write('node_modules/pkg/index.js', 'x'.repeat(64 * 1024));
    f.write('dist/out.js', 'built\n');
    const copied = await prepareAgentWorktrees(f.world, 'agent-1', 'head', { overlay: false, copyLimitBytes: 32 * 1024 });
    const wt = copied.repos[0]!.root;
    expect(copied.mode).toBe('copy');
    expect(fs.lstatSync(path.join(wt, 'dist')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(wt, 'dist/out.js'), 'utf8')).toBe('built\n');
    fs.writeFileSync(path.join(wt, 'dist/out.js'), 'rebuilt by the agent\n');
    expect(f.read('dist/out.js')).toBe('built\n');
    // Over the limit: a link to the checkout's, named in its notices, and never committed.
    expect(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(copied.notices?.join('\n')).toContain(`${wt}/node_modules`);
    expect(await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'x' })).toEqual({ state: 'nothing', files: [] });
  });
});

describe('a called-in agent\'s turn in its checkout', () => {
  it('runs in its worktree with its PORT and TAVYA_AGENT', async () => {
    const f = await fixture();
    const checkout = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    const world: World = agentCheckoutWorld(f.world, checkout);
    expect(world.handle.workdir).toBe(checkout.workdir);
    expect(world.handle.root).toBe(f.root);
    expect(f.world.handle.workdir).not.toBe(checkout.workdir);
    const shown = await world.exec('bash', ['-c', 'echo "$PWD $TAVYA_AGENT $PORT"']);
    expect(shown.stdout.trim()).toBe(`${checkout.workdir} agent-1 ${checkout.port}`);
    const bare = world.withoutProjectEnvironment?.() ?? world;
    expect(bare.handle.workdir).toBe(checkout.workdir);
    expect((await world.exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()).toBe(checkout.repos[0]!.branch);
  });

  it('names its worktrees, branch, PORT and how its work lands in its World section', () => {
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    const world = { kind: 'worktree', id: 'w', root: '/w', workdir: '/w/app', branch: 'tavya/t', base: 'main',
      repos: [{ name: 'app', repo: '/src/app', root: '/w/app', branch: 'tavya/t', base: 'main' },
        { name: 'wiki', repo: '/src/wiki', root: '/w/wiki', branch: 'tavya/t', base: 'main', role: 'project-wiki' }] } as any;
    const agentCheckout = { agent: 'agent-1', workdir: '/w/.karmax-injection/agents/agent-1/app', port: 4110,
      repos: [{ name: 'app', root: '/w/.karmax-injection/agents/agent-1/app', branch: 'tavya/t-agent-1', checkoutRoot: '/w/app' },
        { name: 'wiki', root: '/w/.karmax-injection/agents/agent-1/wiki', branch: 'tavya/t-agent-1', checkoutRoot: '/w/wiki' }],
      notices: ['Project data is shared with the other agents, not copied: /w/data.'] };
    const prompt = assemblePrompt({ profile: { id: 'p', name: 'p', provider: 'claude', role: 'agent', capabilities: [] } as any,
      role: 'agent' as any, task, world, agentCheckout });
    expect(prompt).toContain('Working directory: /w/.karmax-injection/agents/agent-1/app (branch tavya/t-agent-1;');
    expect(prompt).toContain('- /w/.karmax-injection/agents/agent-1/wiki/ — your worktree of wiki on branch tavya/t-agent-1');
    expect(prompt).toContain("lands in the task's branch tavya/t by a clean merge");
    expect(prompt).toContain('the conflict comes back to you');
    expect(prompt).toContain('Your PORT is 4110');
    expect(prompt).toContain('Project data is shared with the other agents, not copied: /w/data.');
    expect(prompt).not.toContain('- /w/app/ — checkout of');
  });

  it('lists the other agents\' live trees in the World section of a turn that has peers', () => {
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    const world = { kind: 'worktree', id: 'w', root: '/w', workdir: '/w', branch: 'tavya/t', base: 'main' } as any;
    const profile = { id: 'p', name: 'p', provider: 'claude', capabilities: [] } as any;
    const peers = [{ agent: 'do', label: 'Agent', roots: [{ name: 'app', root: '/w' }] },
      { agent: 'agent-2', label: 'Agent 2', roots: [{ name: 'app', root: '/w/.karmax-injection/agents/agent-2/app' },
        { name: 'wiki', root: '/w/.karmax-injection/agents/agent-2/wiki' }] }];
    const prompt = assemblePrompt({ profile, role: 'agent' as any, task, world, peers });
    expect(prompt).toContain("Other agents' trees (read-only to you; they are working there now):\n- Agent: /w\n"
      + '- Agent 2: /w/.karmax-injection/agents/agent-2/app (app), /w/.karmax-injection/agents/agent-2/wiki (wiki)\n'
      + 'Read their files there. `git -C <path> status` / `git -C <path> diff` show their uncommitted edits; '
      + '`git -C <path> diff | git apply` builds on them (identical hunks merge cleanly later). Never write there.');
    // The main agent's turn gets them too; a turn without peers does not.
    expect(assemblePrompt({ profile, role: 'do' as any, task, world, peers: peers.slice(1) })).toContain('- Agent 2: ');
    expect(assemblePrompt({ profile, role: 'do' as any, task, world })).not.toContain("Other agents' trees");
  });

  it('measures the world\'s free memory', async () => {
    const f = await fixture();
    const { freeMb } = await f.activities.worldFreeMemory(f.args);
    expect(freeMb).toBeGreaterThan(0);
    expect(freeMb).toBeLessThanOrEqual(os.totalmem() / 1024 / 1024);
  });

  it('refuses a key that is not a called-in agent\'s', async () => {
    const f = await fixture();
    await expect(f.activities.prepareAgentCheckout({ ...f.args, agent: '../x', from: 'head' })).rejects.toThrow(/called-in agent/);
  });

  it('gives each agent its own worktree, branch and port', async () => {
    const f = await fixture();
    const one = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-1', from: 'head' });
    const two = await f.activities.prepareAgentCheckout({ ...f.args, agent: 'agent-2', from: 'head' });
    expect(two.repos[0]!.root).not.toBe(one.repos[0]!.root);
    expect(two.repos[0]!.branch).toBe(`${f.world.handle.branch}-agent-2`);
    expect(two.port).not.toBe(one.port);
    fs.writeFileSync(path.join(one.repos[0]!.root, 'one.txt'), '1\n');
    fs.writeFileSync(path.join(two.repos[0]!.root, 'two.txt'), '2\n');
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-1', message: 'Agent 1' });
    await f.activities.settleAgentCheckout({ ...f.args, agent: 'agent-2', message: 'Agent 2' });
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-1', label: 'Agent 1' })).state).toBe('landed');
    expect((await f.activities.landAgentCheckout({ ...f.args, agent: 'agent-2', label: 'Agent 2' })).state).toBe('landed');
    expect(f.read('one.txt') + f.read('two.txt')).toBe('1\n2\n');
    expect((await git(f.root, ['status', '--porcelain'])).stdout).toBe('');
  });
});

describe('runAgentTurn with an agent checkout (core wiring)', () => {
  it('runs a called-in agent\'s turn in its worktree, with PORT, TAVYA_AGENT and its peers\' trees in its prompt', async () => {
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { Store } = await import('../src/store/db.js');
    const { WorldRegistry } = await import('../src/world/registry.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-checkout-turn-'));
    const previous = { home: process.env.KARMAX_HOME, floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };
    process.env.KARMAX_HOME = dir;
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    await gitOrThrow(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-qm', 'base']);
    const store = await Store.create(':memory:');
    const project = await store.createProject('Concurrent', { repos: [repo] });
    const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'work' } });
    const worlds = new WorldRegistry(); worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
    let received: import('../src/agent/types.js').TurnInput | undefined;
    let shell = '';
    const adapter = { provider: 'mock' as const, async runTurn(input: import('../src/agent/types.js').TurnInput) {
      received = input;
      shell = (await input.world.exec('bash', ['-c', 'echo "$PWD $TAVYA_AGENT $PORT"; git rev-parse --abbrev-ref HEAD'])).stdout;
      return { termination: { kind: 'success' as const, status: 'mock.completed' }, output: 'done' };
    } };
    const core = makeCoreActivities({ store, worlds, adapters: new Map([['mock', adapter]]), profiles: new ProfileResolver(store, 'mock') });
    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repos: [repo], kind: 'worktree', base: 'main' });
    try {
      const agentCheckout = await core.prepareAgentCheckout({ taskId: task.id, worldHandle: handle, agent: 'agent-1', from: 'head' });
      const peers = [{ agent: 'do', label: 'Agent', roots: [{ name: 'repo', root: handle.root }] }];
      await core.runAgentTurn({ taskId: task.id, role: 'agent', participant: 'agent-1', worldHandle: handle,
        messages: [{ id: 'm1', role: 'user', text: '@Agent 1 work', ts: 0 }], agentCheckout, peers,
        task: { projectId: project.id, title: task.title, prompt: 'work', project: {}, workflow: 'software-dev' } } as any);
      expect(received?.world.handle.workdir).toBe(agentCheckout.workdir);
      expect(received?.extraEnv).toMatchObject({ TAVYA_AGENT: 'agent-1', PORT: String(agentCheckout.port) });
      expect(shell.trim().split('\n')).toEqual([`${agentCheckout.workdir} agent-1 ${agentCheckout.port}`, agentCheckout.repos[0]!.branch]);
      expect(received?.systemPrompt).toContain(`Working directory: ${agentCheckout.workdir} (branch ${agentCheckout.repos[0]!.branch};`);
      expect(received?.systemPrompt).toContain(`Other agents' trees (read-only to you; they are working there now):\n- Agent: ${handle.root}\n`);
      expect(received?.systemPrompt).toContain(`Your PORT is ${agentCheckout.port}`);
    } finally {
      await core.releaseAgentCheckout({ taskId: task.id, worldHandle: handle, agent: 'agent-1' }).catch(() => undefined);
      await core.destroyWorld(handle).catch(() => undefined);
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
      for (const [key, value] of [['KARMAX_HOME', previous.home], ['KARMAX_AGENT_MIN_FREE_MB', previous.floor], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});
