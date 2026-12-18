import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostResticBinary, refuseUnlock, runHostRestic } from '../src/world/restic.js';
import { DirectoryBackend, NativeRepository, RepositoryLocked, lockRepository } from '../src/world/restic-native/index.js';

// Two app instances on one host (task #1371's deploy drain: the old app and
// the new side by side, two containers, two pid namespaces, maybe one
// hostname) respect each other's restic locks (wiki planned/files-drive §
// Locks across app instances; the CEO's review of PR 1368, item 7). restic
// 0.19.1 calls a lock stale when it names restic's own hostname and a pid it
// cannot signal — only in `restic unlock`; taking a lock (a prune's
// exclusive one, a backup's shared one) counts every lock as held. A holder in
// another pid namespace always looks dead, so a lock must never name a
// hostname another instance's restic has: a native lock names its own
// instance, and the binary takes the container's (its UTS namespace's), which
// the compose files leave to Docker (one per container).

const PASSWORD = 'a repository password';
const roots: string[] = [];
const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) child.kill('SIGKILL');
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restic-instances-'));
  roots.push(dir);
  const repo = path.join(dir, 'repo'), source = path.join(dir, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'seed.txt'), 'seed\n');
  const env = { PATH: process.env.PATH ?? '', HOME: dir, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: PASSWORD, RESTIC_CACHE_DIR: path.join(dir, 'cache') };
  execFileSync(hostResticBinary(), ['init', '-q'], { env, stdio: 'pipe' });
  execFileSync(hostResticBinary(), ['backup', '-q', '.'], { env, cwd: source, stdio: 'pipe' });
  /** restic as this instance runs it: its exit code and what it said. */
  const restic = (args: string[]) => {
    const run = spawnSync(hostResticBinary(), args, { env, cwd: source, encoding: 'utf8' });
    return { code: run.status, output: `${run.stdout}${run.stderr}` };
  };
  const locks = () => fs.readdirSync(path.join(repo, 'locks')).sort();
  return { repo, env, source, restic, locks, open: () => NativeRepository.open(new DirectoryBackend(repo), PASSWORD) };
}

/** A pid that is not running here: what any pid of another pid namespace may look like. */
function deadPid(): number {
  for (let pid = 4_000_000; ; pid--) {
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return pid; }
  }
}

/** Resolves once `child` printed a line starting with `prefix`. */
function said(child: ChildProcess, prefix: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const line = out.split('\n').find((candidate) => candidate.startsWith(prefix));
      if (line) resolve(line);
    });
    child.on('exit', (code) => reject(new Error(`exited (${code}) before saying "${prefix}": ${out}`)));
  });
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** This instance may not take the repository while the other holds it: neither restic's prune nor the native writer's exclusive lock. */
async function respects(f: ReturnType<typeof fixture>): Promise<void> {
  const prune = f.restic(['prune', '--retry-lock', '2s']);
  expect(prune.code).not.toBe(0);
  expect(prune.output).toMatch(/already locked/);
  await expect(lockRepository(await f.open(), { exclusive: true })).rejects.toBeInstanceOf(RepositoryLocked);
}

describe('a native write’s lock, held by another instance on this host', () => {
  it('is never stale to this instance’s restic, though it names this host and a pid this instance cannot see', async () => {
    const f = fixture();
    const other = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/restic-lock-holder.ts', f.repo, PASSWORD, String(deadPid())],
      { stdio: ['pipe', 'pipe', 'inherit'] });
    children.push(other);
    const [, name] = (await said(other, 'locked ')).split(' ');
    expect(f.locks()).toEqual([name]);
    // `restic unlock` (an operator's, during an incident) removes the locks it calls stale: not this one.
    expect(f.restic(['unlock']).code).toBe(0);
    expect(f.locks()).toEqual([name]);
    // What restic reads: this host's name, made the other instance's own (restic prints a lock's host and pid).
    const shown = JSON.parse(f.restic(['cat', 'lock', name!, '--no-lock']).output) as { hostname: string; pid: number };
    expect(shown.hostname.startsWith(os.hostname())).toBe(true);
    expect(shown.hostname).not.toBe(os.hostname());
    await respects(f);
    other.stdin!.end();
    await said(other, 'released');
    expect(f.locks()).toEqual([]);
    expect(f.restic(['prune']).code).toBe(0);
  }, 60_000);
});

// The binary's lock names os.Hostname(): uname(2), its UTS namespace's (a
// container's) name; restic 0.19.1 has no flag or variable for it. Each
// container has its own (Docker: the container's id), so two app containers
// never share it. Here the other instance's restic runs in its own pid and UTS
// namespaces (an unprivileged user namespace), as in another container.
const namespaces = spawnSync('unshare', ['--user', '--map-root-user', '--pid', '--fork', '--uts', 'true']).status === 0;

(namespaces ? describe : describe.skip)('a restic backup’s lock, held by another instance on this host', () => {
  async function holding(f: ReturnType<typeof fixture>, hostname?: string): Promise<{ child: ChildProcess; name: string }> {
    const script = `${hostname ? `hostname ${hostname} && ` : ''}exec "$0" backup -q --stdin --stdin-filename held.bin`;
    const child = spawn('unshare', ['--user', '--map-root-user', '--pid', '--fork', ...(hostname ? ['--uts'] : []), 'sh', '-c', script, hostResticBinary()],
      { env: f.env, cwd: f.source, stdio: ['pipe', 'ignore', 'inherit'] });
    children.push(child);
    child.stdin!.write('a few bytes the backup is still reading\n');
    await until(() => f.locks().length === 1);
    return { child, name: f.locks()[0]! };
  }

  it('is respected by this instance when the other’s hostname is its own, and `restic unlock` here leaves it', async () => {
    const f = fixture();
    const { child, name } = await holding(f, 'tavya-other-instance');
    const shown = JSON.parse(f.restic(['cat', 'lock', name, '--no-lock']).output) as { hostname: string; pid: number };
    expect(shown).toMatchObject({ hostname: 'tavya-other-instance' });
    // Its pid is the other namespace's (1 or 2 there): what it means here is unrelated.
    expect(shown.pid).toBeLessThan(10);
    expect(f.restic(['unlock']).code).toBe(0);
    expect(f.locks()).toEqual([name]);
    await respects(f);
    child.stdin!.end();
    await until(() => f.locks().length === 0);
  }, 60_000);

  it('holds a prune off even under this host’s name: taking a lock never asks whether its pid runs', async () => {
    const f = fixture();
    const { child } = await holding(f);
    await respects(f);
    child.stdin!.end();
    await until(() => f.locks().length === 0);
  }, 60_000);
});

describe('the app', () => {
  it('runs in containers with hostnames of their own (the deploy drain\'s two apps never share one)', () => {
    for (const file of ['deploy/compose.hosted.yml', 'deploy/compose.turnkey.yml']) {
      const compose = fs.readFileSync(file, 'utf8');
      const app = /\n  app:\n([\s\S]*?)(?=\n  [a-z][\w-]*:\n|\n[a-z])/.exec(compose)?.[1];
      expect(app, file).toBeDefined();
      expect(app!, file).not.toMatch(/^\s+(hostname|domainname):|^\s+(network_mode|uts|pid):\s*['"]?host/m);
    }
  });

  it('never runs `restic unlock`: the one command that judges a lock by its hostname and pid', async () => {
    await expect(runHostRestic(['unlock'], {})).rejects.toThrow(/unlock/);
    await expect(runHostRestic(['unlock', '--remove-all'], {})).rejects.toThrow(/unlock/);
    // A global flag's value before the command hides it from a first-positional check (CEO's re-review, item 6).
    for (const args of [['--cache-dir', '/tmp/cache', 'unlock'], ['-r', 'rest:http://x/', 'unlock'], ['--no-cache', '-o', 'a=b', 'unlock', '--remove-all']]) {
      expect(() => refuseUnlock(args), args.join(' ')).toThrow(/unlock/);
      await expect(runHostRestic(args, {}), args.join(' ')).rejects.toThrow(/unlock/);
    }
    // Everything else the app runs goes on.
    for (const args of [['backup', '--tag', 'tavya-upload', '.'], ['--cache-dir', '/tmp/cache', 'prune'], ['check', '--read-data']]) expect(() => refuseUnlock(args)).not.toThrow();
  });
});
