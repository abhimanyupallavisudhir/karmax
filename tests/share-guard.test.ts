import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WorktreeProvider } from '../src/world/worktree.js';
import { gitOrThrow, ensureIdentity } from '../src/world/git.js';
import type { World, WorldPtySpec } from '../src/world/types.js';
import { prepareAgentWorktrees, releaseAgentWorktrees } from '../src/world/agent-checkout.js';
import { guardedDataPaths, readShareGuardEvents, startShareGuard, stopShareGuard, SHELF_DIR } from '../src/world/share-guard.js';
import { agentNamespaceSpec, prepareAgentNamespace } from '../src/world/agent-namespace.js';
import { ensureWorldTool } from '../src/world/world-tools.js';
import { makeAgentCheckoutActivities } from '../src/activities/agent-checkouts.js';
import { spawnRemoteAgentProcess } from '../src/agent/remote-process.js';

// Concurrent agents part C (wiki planned/concurrent-agents § Decided 4 and 7):
// the share guard over shared project data, and the read-only mounts of the
// other agents' trees. Both need root (passwordless sudo) and a C compiler;
// the guard needs fanotify permission events. CI has all three; elsewhere the
// cases say why they skip. No Temporal server.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const sudo = process.platform === 'linux' && spawnSync('sudo', ['-n', 'true']).status === 0;
const cc = spawnSync('cc', ['--version']).status === 0;
/** fanotify permission events on this kernel (as the guard probes them). */
const fanotify = (() => {
  if (!sudo || !cc) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanotify-probe-'));
  const src = path.join(dir, 'p.c');
  fs.writeFileSync(src, '#include <sys/fanotify.h>\n#include <fcntl.h>\nint main(void){return fanotify_init(FAN_CLASS_CONTENT,O_RDONLY)<0;}\n');
  const ok = spawnSync('cc', ['-o', `${dir}/p`, src]).status === 0 && spawnSync('sudo', ['-n', `${dir}/p`]).status === 0;
  fs.rmSync(dir, { recursive: true, force: true });
  return ok;
})();
if (!fanotify) console.warn('share-guard: SKIPPING the guard cases — no passwordless sudo, C compiler or fanotify permission events here (CI has them).');
if (!sudo || !cc) console.warn('share-guard: SKIPPING the read-only mount cases — no passwordless sudo or C compiler here (CI has them).');

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-guard-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
  await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\n');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-qm', 'base']);
  const world = await new WorktreeProvider(path.join(dir, 'worlds')).create({ taskId: `task_${crypto.randomBytes(4).toString('hex')}`, repos: [repo], base: 'main' });
  // The task's writable project data, as a resource projection puts it there.
  fs.mkdirSync(path.join(world.handle.root, 'data'));
  world.handle.meta = { ...world.handle.meta, resourceProjections: { res_1: { target: 'data', access: 'write' } } };
  const root = world.handle.root;
  cleanups.push(async () => {
    await stopShareGuard(world).catch(() => undefined);
    for (const agent of ['agent-1', 'agent-2']) await releaseAgentWorktrees(world, agent).catch(() => undefined);
    spawnSync('sudo', ['-n', 'rm', '-rf', dir]);
  });
  /** A shell command run as agent `agent` would (TAVYA_AGENT in its environment); how long it took. */
  const as = (agent: string, command: string) => {
    const started = Date.now();
    const run = spawnSync('sh', ['-c', command], { cwd: root, encoding: 'utf8', env: { ...process.env, TAVYA_AGENT: agent }, timeout: 20_000 });
    return { ...run, ms: Date.now() - started };
  };
  return { dir, repo, world, root, as, data: path.join(root, 'data') };
}

describe.skipIf(!fanotify)('the share guard', () => {
  it('keeps the version an agent overwrote of another agent\'s file, and reports both agents', async () => {
    const f = await fixture();
    expect(guardedDataPaths(f.world.handle)).toEqual([f.data]);
    expect(await startShareGuard(f.world)).toEqual({ state: 'running' });
    // Again: it is running already.
    expect(await startShareGuard(f.world)).toEqual({ state: 'running' });
    expect(f.as('agent-1', 'echo "fit from agent 1" > data/fit.json').status).toBe(0);
    // Agent 1 writing its own file again is not news; reading it is not either.
    expect(f.as('agent-1', 'echo "fit from agent 1" > data/fit.json && cat data/fit.json > /dev/null').status).toBe(0);
    expect(f.as('do', 'cat data/fit.json').stdout).toBe('fit from agent 1\n');
    // The main agent overwrites it: Agent 1's version is kept first.
    expect(f.as('do', 'echo "fit from main" > data/fit.json').status).toBe(0);
    expect(fs.readFileSync(path.join(f.data, 'fit.json'), 'utf8')).toBe('fit from main\n');
    let read = await readShareGuardEvents(f.world, 0);
    expect(read.running).toBe(true);
    expect(read.overwrites).toHaveLength(1);
    const [overwrite] = read.overwrites;
    expect(overwrite).toMatchObject({ kind: 'overwrite', path: path.join(f.data, 'fit.json'), writer: 'agent-1', opener: 'do', kept: true });
    expect(overwrite!.shelf!.startsWith(path.join(f.root, SHELF_DIR))).toBe(true);
    expect(fs.readFileSync(overwrite!.shelf!, 'utf8')).toBe('fit from agent 1\n');
    // The kept copy is the file owner's, so the agents may remove it.
    expect(fs.statSync(overwrite!.shelf!).uid).toBe(process.getuid!());
    // Once per file and pair: the next overwrite by the same agent is not copied again.
    expect(f.as('agent-1', 'echo again > data/fit.json && echo "main again" > data/fit.json').status).toBe(0);
    read = await readShareGuardEvents(f.world, read.offset);
    expect(read.overwrites.map((o) => [o.writer, o.opener])).toEqual([['do', 'agent-1']]);
    // Opens outside the data are not watched; a process without TAVYA_AGENT is not an agent.
    expect(spawnSync('sh', ['-c', 'echo tavya > data/fit.json'], { cwd: f.root, env: { ...process.env, TAVYA_AGENT: '' } }).status).toBe(0);
    expect((await readShareGuardEvents(f.world, read.offset)).overwrites).toEqual([]);
    await stopShareGuard(f.world);
    expect((await readShareGuardEvents(f.world, 0)).running).toBe(false);
    // The data folder's own bind mount went with it.
    expect(fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((line) => line.split(' ')[4] === f.data)).toBe(false);
  });

  it('the watch activity starts the guard and returns what it saw', async () => {
    const f = await fixture();
    const activities = makeAgentCheckoutActivities({ openWorld: async () => f.world, shareGuard: { pollMs: 100 } });
    const args = { taskId: f.world.handle.id, worldHandle: f.world.handle };
    // A new stretch: it starts the guard and says where its events begin.
    const started = await activities.watchShareGuard({ ...args, offset: -1 });
    expect(started).toMatchObject({ state: 'running', overwrites: [] });
    const watched = activities.watchShareGuard({ ...args, offset: started.offset, maxWaitMs: 15_000 });
    f.as('agent-2', 'echo two > data/x.csv');
    f.as('agent-1', 'echo one > data/x.csv');
    const seen = await watched;
    expect(seen.state).toBe('running');
    expect(seen.overwrites).toMatchObject([{ writer: 'agent-2', opener: 'agent-1', kept: true }]);
    // What it saw after the last watch comes back with its stop.
    f.as('agent-2', 'echo two again > data/x.csv');
    expect((await activities.stopShareGuard({ ...args, offset: seen.offset })).overwrites).toMatchObject([{ writer: 'agent-1', opener: 'agent-2' }]);
    expect((await readShareGuardEvents(f.world, 0)).running).toBe(false);
  });

  it('allows an open whose copy cannot finish within the deadline, and says it was not kept', async () => {
    const f = await fixture();
    expect(await startShareGuard(f.world, { deadlineMs: 300, testHang: 'copy' })).toEqual({ state: 'running' });
    f.as('agent-1', 'echo "agent 1" > data/big.bin');
    const run = f.as('agent-2', 'echo "agent 2" > data/big.bin');
    expect(run.status).toBe(0);
    expect(run.ms).toBeLessThan(3_000);
    expect(fs.readFileSync(path.join(f.data, 'big.bin'), 'utf8')).toBe('agent 2\n');
    await expect.poll(async () => (await readShareGuardEvents(f.world, 0)).overwrites, { timeout: 5_000 })
      .toMatchObject([{ writer: 'agent-1', opener: 'agent-2', kept: false, reason: 'not in time' }]);
    // Nothing half-copied stays on the shelf.
    const shelf = path.join(f.root, SHELF_DIR);
    const files = fs.existsSync(shelf) ? spawnSync('find', [shelf, '-type', 'f'], { encoding: 'utf8' }).stdout.trim() : '';
    expect(files).toBe('');
  });

  it('a guard whose event loop hangs is killed when its heartbeat stops, and the open goes through', async () => {
    const f = await fixture();
    // A deadline far away: only the supervisor's kill can answer the open.
    expect(await startShareGuard(f.world, { deadlineMs: 60_000, testHang: 'loop' })).toEqual({ state: 'running' });
    const run = f.as('agent-1', 'echo "agent 1" > data/a.txt');
    expect(run.status).toBe(0);
    expect(run.ms).toBeGreaterThan(1_000);
    expect(run.ms).toBeLessThan(8_000);
    expect(fs.readFileSync(path.join(f.data, 'a.txt'), 'utf8')).toBe('agent 1\n');
    // The supervisor says why it started it again.
    await expect.poll(() => fs.readFileSync(path.join(f.root, '.karmax-injection/share-guard/events.jsonl'), 'utf8'), { timeout: 5_000 })
      .toMatch(/"kind":"restart","at":\d+,"reason":"heartbeat"/);
  }, 30_000);

  it('a world without writable project data has nothing to guard', async () => {
    const f = await fixture();
    f.world.handle.meta = { ...f.world.handle.meta, resourceProjections: { res_1: { target: 'data', access: 'read' } } };
    expect(await startShareGuard(f.world)).toEqual({ state: 'none' });
  });

  it('measures what a guarded open costs (reported as is, wiki planned/concurrent-agents)', async () => {
    const f = await fixture();
    const bin = (await ensureWorldTool(f.world, 'share-guard'))!;
    fs.writeFileSync(path.join(f.data, 'r.txt'), 'x'.repeat(1024));
    fs.mkdirSync(path.join(f.root, 'plain'));
    fs.writeFileSync(path.join(f.root, 'plain', 'r.txt'), 'x'.repeat(1024));
    const bench = (file: string) => Number(spawnSync(bin, ['bench', file, '20000'], { encoding: 'utf8' }).stdout.trim());
    const unguarded = bench(path.join(f.root, 'plain', 'r.txt'));
    expect(await startShareGuard(f.world)).toEqual({ state: 'running' });
    const guarded = bench(path.join(f.data, 'r.txt'));
    // Same CPU for the guard and the opener: the kernel's round trip without a cross-CPU wake-up.
    const pinned = spawnSync('sh', ['-c', 'child=$(pgrep -P "$(cat .karmax-injection/share-guard/pid)" | head -1); '
      + 'sudo -n taskset -a -cp 0 "$child" >/dev/null && taskset -c 0 "$1" bench "$2" 20000', 'bench', bin, path.join(f.data, 'r.txt')],
    { cwd: f.root, encoding: 'utf8' }).stdout.trim();
    console.log(`share-guard per open: unguarded ${(unguarded / 1000).toFixed(1)} µs, guarded ${(guarded / 1000).toFixed(1)} µs, `
      + `guarded with guard and opener on one CPU ${(Number(pinned) / 1000).toFixed(1)} µs (${os.cpus().length} CPUs)`);
    expect(guarded).toBeGreaterThan(0);
  }, 60_000);
});

describe.skipIf(!sudo || !cc)('read-only trees of the other agents (an agent\'s own mount namespace)', () => {
  /** Runs `command` through the namespace's wrapper as this user; its stdout and stderr. */
  const through = (wrapper: string[], command: string, cwd: string) =>
    spawnSync(wrapper[0]!, [...wrapper.slice(1), '--', 'sh', '-c', command], { cwd, encoding: 'utf8' });
  const attempt = (file: string, name: string) => `( printf x > '${file}' ) 2>/dev/null && echo "ok ${name}" || echo "ro ${name}"`;

  it('a called-in agent cannot write the task\'s checkout or another agent\'s worktree; .git, its own worktree, runtime and data stay writable', async () => {
    const f = await fixture();
    const one = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    const two = await prepareAgentWorktrees(f.world, 'agent-2', 'head');
    const own = one.repos[0]!.root;
    const peer = two.repos[0]!.root;
    const checkout = one.repos[0]!.checkoutRoot;
    const spec = agentNamespaceSpec(f.world.handle, { agent: 'agent-1', checkoutRoots: [checkout], peerRoots: [peer] });
    expect(spec[0]).toBe(`ro ${checkout}`);
    expect(spec.at(-1)).toBe(`ro ${peer}`);
    const made = await prepareAgentNamespace(f.world, { agent: 'agent-1', checkoutRoots: [checkout], peerRoots: [peer] });
    expect('wrapper' in made ? made.wrapper.length : made.reason).toBe(2);
    const wrapper = (made as { wrapper: string[] }).wrapper;
    const run = through(wrapper, [
      'echo "ns=$TAVYA_AGENT_NS uid=$(id -u)"',
      attempt(path.join(checkout, 'a.txt'), 'checkout'),
      attempt(path.join(peer, 'a.txt'), 'peer'),
      attempt(path.join(own, 'a.txt'), 'own'),
      attempt(path.join(f.data, 'shared.csv'), 'data'),
      attempt(path.join(f.root, '.karmax-injection', 'jobs-probe'), 'runtime'),
      `git -C '${own}' commit -qam 'agent 1 commits in its worktree' && echo committed`,
    ].join('; '), own);
    expect(run.stdout).toContain(`ns=on uid=${process.getuid!()}`);
    expect(run.stdout.split('\n').filter((line) => /^(ok|ro) /.test(line))).toEqual(['ro checkout', 'ro peer', 'ok own', 'ok data', 'ok runtime']);
    // Its commit went into the shared .git (its worktree's refs and objects live there).
    expect(run.stdout).toContain('committed');
    expect(fs.readFileSync(path.join(checkout, 'a.txt'), 'utf8')).toBe('a\n');
    expect(fs.readFileSync(path.join(peer, 'a.txt'), 'utf8')).toBe('a\n');
    // Outside the namespace nothing changed: the checkout is writable as ever.
    fs.writeFileSync(path.join(checkout, 'b.txt'), 'b\n');
  });

  it('the main agent cannot write a called-in agent\'s worktree', async () => {
    const f = await fixture();
    const one = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    const made = await prepareAgentNamespace(f.world, { agent: 'do', checkoutRoots: [], peerRoots: [one.repos[0]!.root] });
    const wrapper = (made as { wrapper: string[] }).wrapper;
    const run = through(wrapper, [attempt(path.join(one.repos[0]!.root, 'a.txt'), 'agent-1'), attempt(path.join(one.repos[0]!.checkoutRoot, 'a.txt'), 'checkout')].join('; '),
      one.repos[0]!.checkoutRoot);
    expect(run.stdout.trim().split('\n')).toEqual(['ro agent-1', 'ok checkout']);
  });

  it('when the mounts cannot be made, the command still runs, as before', async () => {
    const f = await fixture();
    const one = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    const made = await prepareAgentNamespace(f.world, { agent: 'agent-1', checkoutRoots: [one.repos[0]!.checkoutRoot], peerRoots: [] });
    const wrapper = (made as { wrapper: string[] }).wrapper;
    // A spec it cannot use.
    fs.writeFileSync(wrapper[1]!, 'ro /nonexistent\nbogus line\n');
    const run = through(wrapper, `echo "ran ns=$TAVYA_AGENT_NS"; ${attempt(path.join(one.repos[0]!.checkoutRoot, 'a.txt'), 'checkout')}`, f.root);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('ran ns=off');
    expect(run.stdout).toContain('ok checkout');
    expect(run.stderr).toContain('running without read-only trees');
  });

  it('the harness launcher starts the agent through it, with the same pid, and without it when it is gone', async () => {
    const f = await fixture();
    const one = await prepareAgentWorktrees(f.world, 'agent-1', 'head');
    const checkout = one.repos[0]!.checkoutRoot;
    const made = await prepareAgentNamespace(f.world, { agent: 'agent-1', checkoutRoots: [checkout], peerRoots: [] });
    const wrapper = (made as { wrapper: string[] }).wrapper;
    const stubs = path.join(f.dir, 'stubs');
    const home = path.join(f.root, '.karmax-injection', 'agent', 'claude', 'home');
    fs.mkdirSync(stubs); fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(stubs, 'npx'), `#!/bin/sh\ncase "$*" in *'-c command -v claude') echo ${stubs}/claude ;; *) exit 9 ;; esac\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(stubs, 'claude'), `#!/bin/sh\ncase "$1" in --version) echo 1 ;; *) echo "ns=$TAVYA_AGENT_NS tmp=$TMPDIR"; ( printf x > '${checkout}/a.txt' ) 2>/dev/null && echo wrote || echo refused ;; esac\n`, { mode: 0o755 });
    let spec: WorldPtySpec | undefined;
    const world = { ...f.world, handle: f.world.handle, exec: f.world.exec.bind(f.world), writeFile: f.world.writeFile.bind(f.world),
      async openPty(options: WorldPtySpec) {
        spec = options;
        return { onData: () => () => {}, onExit: () => () => {}, write: async () => {}, resize: async () => {}, close: async () => {} };
      } } as unknown as World;
    const launch = async (withWrapper: string[]) => {
      spec = undefined;
      spawnRemoteAgentProcess({ world, provider: 'claude', agent: 'task:agent-1', command: '/sdk/claude', args: ['--output-format', 'stream-json'],
        cwd: f.root, env: { CLAUDE_CONFIG_DIR: home }, wrapper: withWrapper });
      await expect.poll(() => spec?.command, { timeout: 5_000 }).toBeTruthy();
      return spawnSync('bash', ['-c', spec!.command!], { cwd: f.root, encoding: 'utf8',
        env: { ...process.env, ...spec!.env, TMPDIR: '/tmp/kept', PATH: `${stubs}:${process.env.PATH}` } });
    };
    const inside = await launch(wrapper);
    expect(inside.stdout).toContain('ns=on tmp=/tmp/kept');
    expect(inside.stdout).toContain('refused');
    const gone = await launch(['/nonexistent/agent-ns', wrapper[1]!]);
    expect(gone.stdout).toContain('wrote');
    expect(gone.stdout).not.toContain('ns=on');
  });
});
