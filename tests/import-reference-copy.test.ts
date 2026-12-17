import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { GITHUB_GIT_ROUTE, GithubGitGateway, type GatewayDecision } from '../src/gateway/github-git-gateway.js';
import { githubGatewayGitConfig } from '../src/world/github-gateway-config.js';
import { brokerImportLiveTaskBranch, brokerImportTaskBranch, IMPORTS_DIR } from '../src/world/git-broker.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';
import type { ExecOptions, World } from '../src/world/types.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { isPlatformPath } from '../src/domain/changed-files.js';
import { fakeGithub } from './helpers/fake-github-git.js';

/**
 * import_task_branch into a world that has no checkout of the source task's
 * repository (a task of another project, e.g. an organization's CEO task whose
 * own project has no repositories). The world gets a copy of the repository
 * under .karmax-injection/imports/<repo>:
 * - blobless (`--filter=blob:none`) when `git ls-remote` reaches it through
 *   tavya's Git gateway, file contents then arriving when read, checked by the
 *   gateway each time;
 * - otherwise (or once the gateway refuses) built from a full bundle through
 *   the broker, with the source project's access;
 * and the task's branch comes on top as a thin bundle, from the source's
 * running world or through the broker. No credential is written into it.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const identity = { GIT_AUTHOR_NAME: 'Nadia', GIT_AUTHOR_EMAIL: 'nadia@example.com', GIT_COMMITTER_NAME: 'Nadia', GIT_COMMITTER_EMAIL: 'nadia@example.com' };
/** Git runs as its own process: the servers it talks to are in this one, so it must not block it. */
const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile('git', args, { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number((error as { code?: unknown }).code) || 1 : 0, stdout, stderr }));
  });
const must = async (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) => {
  const result = await run(cwd, args, env);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** The objects of a bundle's pack (its header counts them), and whether it needs commits the receiver has. */
function bundleShape(bytes: Buffer): { objects: number; thin: boolean } {
  const start = bytes.indexOf('\n\nPACK');
  if (start < 0) throw new Error('not a bundle');
  const header = bytes.subarray(0, start).toString('utf8').split('\n');
  return { objects: bytes.readUInt32BE(start + 2 + 8), thin: header.some((line) => line.startsWith('-')) };
}

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-import-copy-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  // GitHub: acme/app, private, three files on main.
  const remotes = path.join(dir, 'github');
  const bare = path.join(remotes, 'acme/app.git');
  fs.mkdirSync(bare, { recursive: true });
  await must(bare, ['init', '--bare', '-q', '-b', 'main']);
  // As GitHub: partial clones, and fetching an object by its id (a promisor's lazy read).
  await must(bare, ['config', 'uploadpack.allowFilter', 'true']);
  await must(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const seed = path.join(dir, 'seed');
  await must(dir, ['init', '-q', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), '# app\n');
  fs.writeFileSync(path.join(seed, 'other.txt'), 'never read until access is gone\n');
  fs.mkdirSync(path.join(seed, 'docs'));
  fs.writeFileSync(path.join(seed, 'docs/guide.md'), 'a guide\n');
  await must(seed, ['add', '.']);
  await must(seed, ['commit', '-qm', 'first'], { ...process.env, ...identity });
  await must(seed, ['push', '-q', bare, 'HEAD:refs/heads/main']);
  const github = await fakeGithub(remotes, { 'acme/app': 'ghs_app' }, listen);

  // tavya's gateway: the importing task may read acme/app until `access.allowed` turns false.
  const access = { allowed: true };
  const decide = async (token: string, owner: string, name: string): Promise<GatewayDecision> => {
    if (token !== 'task-token') return { refuse: { status: 401, message: 'tavya did not accept this token' } };
    if (`${owner}/${name}` !== 'acme/app') return { refuse: { status: 404, message: 'not found' } };
    if (!access.allowed) return { refuse: { status: 403, message: 'This task may no longer read acme/app: repository:read:acme/app was withdrawn' } };
    return { allow: { slug: 'acme/app', upstreamToken: async () => 'ghs_app' } };
  };
  const gateway = new GithubGitGateway({ upstream: github.url, decide });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(GITHUB_GIT_ROUTE)) { res.writeHead(404); return void res.end(); }
    void gateway.handle(req, res, url.pathname.slice(GITHUB_GIT_ROUTE.length) + url.search);
  });
  server.requestTimeout = 0;
  const base = await listen(server);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, '.gitconfig'), githubGatewayGitConfig(base, ['acme']));
  /** Git in a cloud world: tavya's gateway file as its global configuration, the task's token in its environment. */
  const worldGit = { HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', KARMAX_TOKEN: 'task-token' };
  /** The broker's access to GitHub with the source project's credential (here: GitHub's files directly). */
  const sourceProjectAccess = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`, GIT_CONFIG_VALUE_0: 'git@github.com:' };

  const provider = new WorktreeProvider(path.join(dir, 'worlds'));
  // The source task: a checkout of acme/app (its project attaches it), one commit of its own.
  const checkout = path.join(dir, 'app');
  await must(dir, ['clone', '-q', bare, checkout]);
  await ensureIdentity(checkout);
  const source = await provider.create({ taskId: 'src-task', repo: checkout, base: 'main' });
  for (const repo of source.handle.repos!) repo.repo = 'git@github.com:acme/app.git';
  source.handle.repo = 'git@github.com:acme/app.git';
  const commit = async (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(source.handle.root, file)), { recursive: true });
    fs.writeFileSync(path.join(source.handle.root, file), text);
    await gitOrThrow(source.handle.root, ['add', '-A']);
    await gitOrThrow(source.handle.root, ['commit', '-qm', `change ${file}`]);
    return gitOrThrow(source.handle.root, ['rev-parse', 'HEAD']);
  };

  /** A world of another project with no checkout of acme/app, whose Git goes through the gateway
   * (as a cloud world's does); the bundles it receives are kept to inspect. */
  const destination = async (taskId: string, options: { repo?: string; gateway?: boolean } = {}) => {
    const world = await provider.create({ taskId, ...(options.repo ? { repo: options.repo } : {}), base: 'main' });
    const bundles: Buffer[] = [];
    const pieces = new Map<string, Buffer[]>();
    const wrapped = new Proxy(world, {
      get(target, property, receiver) {
        if (property === 'exec') return (cmd: string, args: string[], opts: ExecOptions = {}) => {
          if (cmd === 'dd') {
            const from = args.find((arg) => arg.startsWith('if='))!.slice(3);
            const into = args.find((arg) => arg.startsWith('of='))!.slice(3);
            if (/\.karmax-import-[^/]*\.bundle$/.test(into)) pieces.set(into, [...(pieces.get(into) ?? []), fs.readFileSync(path.join(world.handle.root, from))]);
          }
          const fetched = cmd === 'git' ? bundleOf(args) : undefined;
          if (fetched) bundles.push(Buffer.concat(pieces.get(fetched)!));
          return target.exec(cmd, args, cmd === 'git' && options.gateway !== false ? { ...opts, env: { ...worldGit, ...opts.env } } : opts);
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as World;
    /** The bundle a `git fetch <bundle> …` reads, as the world named it. */
    function bundleOf(args: string[]): string | undefined {
      if (args[0] !== 'fetch') return undefined;
      return [...pieces.keys()].find((name) => name.endsWith(`/${args[1]}`) || name === args[1]);
    }
    return { world: wrapped, bundles };
  };
  const inWorld = (world: World, cwd: string, args: string[]) => world.exec('git', args, { cwd });
  return { dir, bare, github, access, sourceProjectAccess, source, commit, destination, inWorld, worldGit };
}

/** Every value that must never be written into a world's copy. */
const SECRETS = ['task-token', 'ghs_app', 'password', 'KARMAX_TOKEN', 'insteadOf'];
function expectNoCredential(copy: string): void {
  const config = fs.readFileSync(path.join(copy, '.git', 'config'), 'utf8');
  for (const secret of SECRETS) expect(config, `${secret} in the copy's .git/config`).not.toContain(secret);
}

describe('import_task_branch into a world with no checkout of the repository', () => {
  it('imports a running source\'s unpublished commits into a blobless copy through the gateway; a second import brings only what is new', async () => {
    const f = await fixture();
    const tip = await f.commit('feature.txt', 'the feature\n');
    const { world, bundles } = await f.destination('ceo-task');
    const imported = await brokerImportLiveTaskBranch(world, f.source, 'src-task', { copyMissing: f.sourceProjectAccess });
    const copyPath = `${IMPORTS_DIR}/app`;
    expect(imported).toEqual([{ repo: 'app', branch: f.source.handle.branch, ref: 'refs/tavya/tasks/src-task/app', sha: tip,
      path: copyPath, contents: 'on-demand' }]);
    expect(isPlatformPath(copyPath)).toBe(true);
    const copy = path.join(world.handle.root, copyPath);
    expectNoCredential(copy);
    expect(await must(copy, ['config', '--get', 'remote.origin.url'])).toBe('git@github.com:acme/app.git');
    expect(await must(copy, ['config', '--get', 'remote.origin.promisor'])).toBe('true');
    // Commits and trees came; file contents did not, except the branch's own.
    const missing = (await f.inWorld(world, copy, ['rev-list', '--objects', '--missing=print', 'origin/main'])).stdout
      .split('\n').filter((line) => line.startsWith('?'));
    expect(missing).toHaveLength(3);
    expect((await f.inWorld(world, copy, ['show', 'refs/tavya/tasks/src-task/app:feature.txt'])).stdout).toBe('the feature\n');
    // A file read later comes through the gateway, with GitHub's token kept in tavya.
    const read = await f.inWorld(world, copy, ['show', 'origin/main:README.md']);
    expect(read).toMatchObject({ code: 0, stdout: '# app\n' });
    expect(new Set(f.github.seen.map((each) => each.token))).toEqual(new Set(['ghs_app']));
    // The task's commit came from its running world, on top of what the copy had.
    expect(bundles).toHaveLength(1);
    expect(bundleShape(bundles[0]!)).toMatchObject({ thin: true, objects: 3 });

    // A second import: only the new commit (commit, root tree, one file).
    const next = await f.commit('second.txt', 'more\n');
    const again = await brokerImportLiveTaskBranch(world, f.source, 'src-task', { copyMissing: f.sourceProjectAccess });
    expect(again).toEqual([expect.objectContaining({ sha: next, path: copyPath, contents: 'on-demand' })]);
    expect(bundles).toHaveLength(2);
    expect(bundleShape(bundles[1]!)).toEqual({ thin: true, objects: 3 });
    expect((await f.inWorld(world, copy, ['show', 'refs/tavya/tasks/src-task/app:second.txt'])).stdout).toBe('more\n');
    expectNoCredential(copy);
  }, 120_000);

  it('imports a stopped source\'s published branch through the broker, with the source project\'s access', async () => {
    const f = await fixture();
    const tip = await f.commit('feature.txt', 'published work\n');
    await must(f.source.handle.root, ['push', '-q', f.bare, `HEAD:refs/heads/${f.source.handle.branch}`]);
    const { world } = await f.destination('ceo-task');
    // The importer's own project has no access to acme/app: only the source project's is passed.
    const imported = await brokerImportTaskBranch(world, f.source.handle, 'src-task', f.sourceProjectAccess, { copyMissing: f.sourceProjectAccess });
    expect(imported).toEqual([{ repo: 'app', branch: f.source.handle.branch, ref: 'refs/tavya/tasks/src-task/app', sha: tip,
      path: `${IMPORTS_DIR}/app`, contents: 'on-demand' }]);
    const copy = path.join(world.handle.root, IMPORTS_DIR, 'app');
    expect((await f.inWorld(world, copy, ['show', 'refs/tavya/tasks/src-task/app:feature.txt'])).stdout).toBe('published work\n');
    expectNoCredential(copy);
  }, 120_000);

  it('builds a full copy through the broker when the gateway does not serve the repository', async () => {
    const f = await fixture();
    const tip = await f.commit('feature.txt', 'the feature\n');
    const { world } = await f.destination('self-hosted', { gateway: false });
    const imported = await brokerImportLiveTaskBranch(world, f.source, 'src-task', { copyMissing: f.sourceProjectAccess });
    expect(imported).toEqual([expect.objectContaining({ sha: tip, path: `${IMPORTS_DIR}/app`, contents: 'full' })]);
    const copy = path.join(world.handle.root, IMPORTS_DIR, 'app');
    expect((await run(copy, ['config', '--get', 'remote.origin.promisor'])).stdout.trim()).toBe('');
    expect(await must(copy, ['show', 'origin/main:other.txt'])).toBe('never read until access is gone');
    expect(await must(copy, ['show', 'refs/tavya/tasks/src-task/app:feature.txt'])).toBe('the feature');
    expect(f.github.seen).toEqual([]);
    expectNoCredential(copy);
  }, 120_000);

  it('says why a file cannot be read once the gateway refuses, and the next import rebuilds a full copy through the broker', async () => {
    const f = await fixture();
    await f.commit('feature.txt', 'the feature\n');
    const { world } = await f.destination('ceo-task');
    await brokerImportLiveTaskBranch(world, f.source, 'src-task', { copyMissing: f.sourceProjectAccess });
    const copy = path.join(world.handle.root, IMPORTS_DIR, 'app');
    f.access.allowed = false;
    const refused = await f.inWorld(world, copy, ['show', 'origin/main:other.txt']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('This task may no longer read acme/app: repository:read:acme/app was withdrawn');
    expect(refused.stderr).toMatch(/import_task_branch again/);

    const seen = f.github.seen.length;
    const rebuilt = await brokerImportLiveTaskBranch(world, f.source, 'src-task', { copyMissing: f.sourceProjectAccess });
    expect(rebuilt).toEqual([expect.objectContaining({ path: `${IMPORTS_DIR}/app`, contents: 'full' })]);
    // Through the broker: GitHub saw nothing more from the world.
    expect(f.github.seen.slice(seen).filter((each) => each.endpoint !== 'info/refs')).toEqual([]);
    expect((await f.inWorld(world, copy, ['config', '--get', 'remote.origin.promisor'])).stdout.trim()).toBe('');
    expect(await f.inWorld(world, copy, ['show', 'origin/main:other.txt'])).toMatchObject({ code: 0, stdout: 'never read until access is gone\n' });
    expect((await f.inWorld(world, copy, ['show', 'refs/tavya/tasks/src-task/app:feature.txt'])).stdout).toBe('the feature\n');
    expectNoCredential(copy);
  }, 120_000);

  it('keeps the copy out of a checkout at the world\'s root: nothing to commit, save or land', async () => {
    const f = await fixture();
    await f.commit('feature.txt', 'the feature\n');
    const own = path.join(f.dir, 'notes');
    await must(f.dir, ['init', '-q', '-b', 'main', own]);
    fs.writeFileSync(path.join(own, 'notes.md'), 'notes\n');
    await must(own, ['add', '.']);
    await must(own, ['commit', '-qm', 'notes'], { ...process.env, ...identity });
    const { world } = await f.destination('notes-task', { repo: own });
    expect(world.handle.repos![0]!.root).toBe(world.handle.root);
    await brokerImportLiveTaskBranch(world, f.source, 'src-task', { copyMissing: f.sourceProjectAccess });
    expect(fs.existsSync(path.join(world.handle.root, IMPORTS_DIR, 'app', '.git'))).toBe(true);
    expect(await must(world.handle.root, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
  }, 120_000);

  it('without copyMissing, still refuses a world that shares no repository', async () => {
    const f = await fixture();
    await f.commit('feature.txt', 'x\n');
    const { world } = await f.destination('plain');
    await expect(brokerImportLiveTaskBranch(world, f.source, 'src-task')).rejects.toThrow('source and destination tasks do not share an enrolled repository');
  }, 60_000);
});
