import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { provisionGitRepos, type ProvisionTarget } from '../src/world/provision-git.js';
import { ReadyImageUnusable } from '../src/world/types.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';
import { DEPENDENCY_FILES, dependencyFilePattern, dependencyHashCommand, imageInputsDigest, materialDataChange,
  readyImageBuildOf, readyImageName, shapeMismatch } from '../src/domain/ready-image.js';
import { readyImageFit } from '../src/domain/computer-limits.js';

// Ready images (wiki features/ready-images): what a task world does on top of
// a snapshot that already has its checkouts, against real Git.

const pexec = promisify(execFile);
const cleanups: string[] = [];
afterEach(() => { for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const NO_MAINTENANCE = [['maintenance.auto', 'false'], ['gc.auto', '0']] as const;

function hostTarget(env: Record<string, string>): ProvisionTarget {
  return {
    async run(command, timeoutMs) {
      try {
        const { stdout, stderr } = await pexec('bash', ['-c', command], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } });
        return { stdout, stderr, code: 0 };
      } catch (e: any) { return { stdout: e.stdout ?? '', stderr: e.stderr ?? String(e?.message ?? e), code: e.code ?? 1 }; }
    },
    async writeFile(remotePath, content) {
      await fs.promises.mkdir(path.dirname(remotePath), { recursive: true });
      await fs.promises.writeFile(remotePath, content);
    },
  };
}

async function remoteFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ready-image-'));
  cleanups.push(root);
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  await gitOrThrow(source, ['init', '-q', '-b', 'main']);
  for (const [key, value] of NO_MAINTENANCE) await gitOrThrow(source, ['config', key, value]);
  await ensureIdentity(source);
  fs.writeFileSync(path.join(source, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(source, 'package.json'), '{"name":"app"}\n');
  fs.writeFileSync(path.join(source, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(source, 'README.md'), '# app\n');
  await gitOrThrow(source, ['add', '-A']);
  await gitOrThrow(source, ['commit', '-qm', 'base']);
  const remote = path.join(root, 'remote.git');
  await gitOrThrow(root, ['clone', '-q', '--bare', source, remote]);
  const config = [[`url.file://${root}/.insteadOf`, 'git@example:'], ...NO_MAINTENANCE];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(config.length) };
  config.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
  const commit = async (file: string, content: string, message: string) => {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), content);
    await gitOrThrow(source, ['add', '-A']);
    await gitOrThrow(source, ['commit', '-qm', message]);
    await gitOrThrow(source, ['push', '-q', remote, 'main']);
  };
  return { root, source, remote, env, commit, target: hostTarget(env) };
}

const OPTIONS = { home: '/nonexistent-home', sshUrlError: 'ssh only', copyGlobsWarning: 'no globs' };
const SOURCE = 'git@example:remote.git';

/** An image as the builder leaves it: cloned like a task's, installed, its branch and identity gone. */
async function buildImage(f: Awaited<ReturnType<typeof remoteFixture>>) {
  const world = path.join(f.root, 'world');
  const built = await provisionGitRepos(f.target, { taskId: 'ready-image-rimg_1', base: 'main', repos: [SOURCE] }, { ...OPTIONS, root: world });
  const checkout = built.repos[0]!.root;
  fs.mkdirSync(path.join(checkout, 'node_modules/left-pad'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'node_modules/left-pad/index.js'), 'module.exports = 1;\n');
  await gitOrThrow(checkout, ['checkout', '-q', '--detach']);
  await gitOrThrow(checkout, ['branch', '-qD', built.repos[0]!.branch]);
  return { world, checkout, sha: built.repos[0]!.baseSha!, image: { repos: [{ source: SOURCE, root: checkout }] } };
}

describe('a task world on top of a ready image', () => {
  it('fetches only what changed, keeps installed dependencies, and branches from the new base', async () => {
    const f = await remoteFixture();
    const image = await buildImage(f);
    await f.commit('src/a.ts', 'export const a = 1;\n', 'one');
    await f.commit('src/b.ts', 'export const b = 2;\n', 'two');
    // A stray edit in the image's working tree must not reach the task.
    fs.writeFileSync(path.join(image.checkout, 'README.md'), 'dirty\n');
    const result = await provisionGitRepos(f.target, { taskId: 'task_one', base: 'main', repos: [SOURCE], readyImage: image.image },
      { ...OPTIONS, root: image.world });
    const repo = result.repos[0]!;
    expect(repo.fetchedCommits).toBe(2);
    expect(repo.baseSha).toBe(await gitOrThrow(f.remote, ['rev-parse', 'main']));
    expect(await gitOrThrow(image.checkout, ['rev-parse', 'HEAD'])).toBe(repo.baseSha);
    expect(await gitOrThrow(image.checkout, ['branch', '--show-current'])).toBe(repo.branch);
    expect(fs.readFileSync(path.join(image.checkout, 'README.md'), 'utf8')).toBe('# app\n');
    expect(fs.existsSync(path.join(image.checkout, 'node_modules/left-pad/index.js'))).toBe(true);
  });

  it('refuses a checkout of another repository, so the world is made without the image', async () => {
    const f = await remoteFixture();
    const image = await buildImage(f);
    await gitOrThrow(image.checkout, ['remote', 'set-url', 'origin', 'git@example:other.git']);
    await expect(provisionGitRepos(f.target, { taskId: 'task_two', base: 'main', repos: [SOURCE], readyImage: image.image },
      { ...OPTIONS, root: image.world })).rejects.toBeInstanceOf(ReadyImageUnusable);
    // An image without this checkout at this path is refused too.
    await expect(provisionGitRepos(f.target, { taskId: 'task_three', base: 'main', repos: [SOURCE],
      readyImage: { repos: [{ source: SOURCE, root: '/elsewhere' }] } }, { ...OPTIONS, root: image.world })).rejects.toBeInstanceOf(ReadyImageUnusable);
  });

  it('refuses when the fetch fails, after its retries', async () => {
    process.env.KARMAX_WORLD_CLONE_RETRY_MS = '0';
    try {
      const f = await remoteFixture();
      const image = await buildImage(f);
      fs.renameSync(f.remote, `${f.remote}.gone`);
      const failure = await provisionGitRepos(f.target, { taskId: 'task_four', base: 'main', repos: [SOURCE], readyImage: image.image },
        { ...OPTIONS, root: image.world }).catch((error) => error);
      expect(failure).toBeInstanceOf(ReadyImageUnusable);
      expect(failure.message).toContain('could not fetch');
    } finally { delete process.env.KARMAX_WORLD_CLONE_RETRY_MS; }
  });
});

describe('dependency hash', () => {
  it('changes with a lockfile or manifest anywhere, and with nothing else', async () => {
    const f = await remoteFixture();
    const hash = async () => (await f.target.run(dependencyHashCommand(f.source, 'HEAD'), 60_000)).stdout.trim();
    const first = await hash();
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    await f.commit('src/index.ts', 'export {};\n', 'code only');
    expect(await hash()).toBe(first);
    await f.commit('package-lock.json', '{"lockfileVersion":3,"packages":{}}\n', 'lock');
    const second = await hash();
    expect(second).not.toBe(first);
    await f.commit('packages/web/requirements-dev.txt', 'pytest\n', 'nested manifest');
    expect(await hash()).not.toBe(second);
    // The working tree does not count: only the commit.
    fs.writeFileSync(path.join(f.source, 'package.json'), '{"name":"changed"}\n');
    expect(await hash()).not.toBe(first);
    const empty = path.join(f.root, 'empty');
    fs.mkdirSync(empty);
    await gitOrThrow(empty, ['init', '-q', '-b', 'main']);
    await ensureIdentity(empty);
    fs.writeFileSync(path.join(empty, 'notes.md'), 'x');
    await gitOrThrow(empty, ['add', '-A']);
    await gitOrThrow(empty, ['commit', '-qm', 'x']);
    expect((await f.target.run(dependencyHashCommand(empty, 'HEAD'), 60_000)).stdout.trim()).toBe('none');
  });

  it('keeps the list in one place and matches names in any folder', () => {
    const pattern = new RegExp(dependencyFilePattern());
    for (const file of ['package-lock.json', 'a/b/pnpm-lock.yaml', 'yarn.lock', 'requirements.txt', 'requirements-dev.txt', 'poetry.lock',
      'uv.lock', 'Cargo.lock', 'go.sum', 'Gemfile.lock']) expect(pattern.test(file), file).toBe(true);
    for (const file of ['README.md', 'src/package-lock.json.bak', 'lockfile', 'requirements.md']) expect(pattern.test(file), file).toBe(false);
    expect(DEPENDENCY_FILES).toContain('package-lock.json');
  });
});

describe('ready image rules', () => {
  it('names the sizes when an image is another size than the task\'s computer', () => {
    expect(shapeMismatch({ cpu: 2, memoryMb: 4096 }, { cpu: 2, memoryMb: 4096 })).toBeUndefined();
    expect(shapeMismatch({ cpu: 2, memoryMb: 4096 }, { cpu: 2, memoryMb: 8192 }))
      .toBe('ready image is 2 CPU · 4 GB; this task\'s computer is 2 CPU · 8 GB');
  });

  it('takes an image\'s size as exact on E2B, and on Agent37 only its disk as a floor', () => {
    expect(readyImageFit('e2b')).toBe('exact');
    expect(readyImageFit('agent37')).toBe('disk-floor');
    expect(readyImageFit('hetzner')).toBe('exact');
    // E2B keeps a snapshot at the size of the sandbox it was taken from.
    expect(shapeMismatch({ cpu: 2, memoryMb: 4096, diskGb: 22 }, { cpu: 4, memoryMb: 4096, diskGb: 22 }, 'e2b'))
      .toBe('ready image is 2 CPU · 4 GB · 22 GB disk; this task\'s computer is 4 CPU · 4 GB · 22 GB disk');
    // Agent37 starts an instance from a snapshot at any CPU and memory, on a disk at least as large.
    expect(shapeMismatch({ cpu: 2, memoryMb: 4096, diskGb: 50 }, { cpu: 8, memoryMb: 65_536, diskGb: 50 }, 'agent37')).toBeUndefined();
    expect(shapeMismatch({ cpu: 4, memoryMb: 16_384, diskGb: 50 }, { cpu: 2, memoryMb: 4096, diskGb: 60 }, 'agent37')).toBeUndefined();
    expect(shapeMismatch({ cpu: 2, memoryMb: 4096, diskGb: 50 }, { cpu: 2, memoryMb: 4096, diskGb: 40 }, 'agent37'))
      .toBe('ready image\'s disk is 50 GB; this task\'s computer has 40 GB');
    // A disk nobody chose is the provider's default (Agent37: 20 GB).
    expect(shapeMismatch({ cpu: 2, memoryMb: 4096 }, { cpu: 4, memoryMb: 8192, diskGb: 20 }, 'agent37')).toBeUndefined();
    expect(shapeMismatch({ diskGb: 30 }, {}, 'agent37')).toBe('ready image\'s disk is 30 GB; this task\'s computer has 20 GB');
  });

  it('rebuilds for the environment, install commands included, but not for boot commands', () => {
    const base = imageInputsDigest({ setup: ['apt-get install -y jq'], install: { app: ['npm ci'] } });
    expect(imageInputsDigest({ setup: ['apt-get install -y jq'], install: { app: ['npm ci'] }, boot: ['redis-server &'] })).toBe(base);
    expect(imageInputsDigest({ setup: ['apt-get install -y jq'], install: { app: ['npm ci', 'npm rebuild'] } })).not.toBe(base);
    expect(imageInputsDigest({ setup: [], install: { app: ['npm ci'] } })).not.toBe(base);
    expect(imageInputsDigest(undefined)).toBe(imageInputsDigest({}));
  });

  it('rebuilds for data only when enough of it changed', () => {
    const held = { a: { revisionId: 'r1', target: 'data', bytes: 10 * 1024 ** 3 } };
    expect(materialDataChange(held, [{ attachmentId: 'a', revisionId: 'r1', target: 'data', bytes: 10 * 1024 ** 3 }])).toBeUndefined();
    // 10 GB held: a new version is material from 1 GB of it on.
    expect(materialDataChange(held, [{ attachmentId: 'a', revisionId: 'r2', target: 'data', bytes: 512 * 1024 ** 2 }])).toBeUndefined();
    expect(materialDataChange(held, [{ attachmentId: 'a', revisionId: 'r2', target: 'data', bytes: 2 * 1024 ** 3 }]))
      .toBe('1 data resource changed (2.0 GB)');
  });

  it('names its snapshots so cleanup finds only this deployment\'s', () => {
    const name = readyImageName('ab12cd34ef56', 'rimg_00ff');
    expect(name).toBe('tavya-ready-ab12cd34ef56-rimg00ff');
    expect(readyImageBuildOf(`team/${name}:default`, 'ab12cd34ef56')).toBe('rimg00ff');
    expect(readyImageBuildOf(name, 'other')).toBeUndefined();
  });
});
