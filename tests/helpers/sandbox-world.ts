import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { World, WorldPty } from '../../src/world/types.js';
import { linkHostNodeRuntime } from './offline-npm.js';

/** A world shaped like an E2B sandbox whose sandbox is `root` on this host:
 * everything karmax runs there runs for real, except the runtime bootstrap,
 * which is answered (it would install Node and link it into /usr/local/bin). */
export function sandboxWorld(root: string): World & { ptys: number; bootstraps: string[] } {
  linkHostNodeRuntime(root);
  const live = new Set<ChildProcess>();
  const world: World & { ptys: number; bootstraps: string[] } = {
    ptys: 0,
    bootstraps: [],
    handle: { version: 2, kind: 'e2b', provider: 'e2b', sealedProviderRef: 'sealed', id: 'task', root, branch: 'task', base: 'main' } as any,
    async exec(command, args, opts = {}) {
      // The runtime bootstrap: answered, never run on this machine.
      if (command === 'bash' && args[0] === '-lc' && args[1]?.includes('KARMAX_WORK_DIRECTORY_READY')) {
        world.bootstraps.push(args[1]);
        const home = /mkdir -p '([^']+)' && find/.exec(args[1])?.[1];
        if (home) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
        fs.mkdirSync(path.join(root, '.karmax-injection/work-env'), { recursive: true, mode: 0o700 });
        const digest = /if \[ -r '([^']+\.sha256)' \]/.exec(args[1])?.[1];
        const marker = digest && fs.existsSync(digest) ? `\nKARMAX_ACP_SESSION ${fs.readFileSync(digest, 'utf8').slice(0, 64)}\n` : '';
        return { code: 0, stdout: `\nKARMAX_WORK_DIRECTORY_READY\n${marker}`, stderr: '' };
      }
      const result = spawnSync(command, args, { cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env },
        input: opts.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    },
    async readFile(name) { return fs.readFileSync(path.join(root, name), 'utf8'); },
    async readFileBuffer(name) { return fs.readFileSync(path.join(root, name)); },
    async writeFile(name, content) { await world.writeFileBuffer!(name, Buffer.from(content)); },
    async writeFileBuffer(name, content) {
      if (name.endsWith('memory-guard.sh')) return; // never start a guard on the test machine
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    },
    async listFiles() { return []; },
    async startProcess() { throw new Error('unused'); },
    async openPty(spec = {}) {
      world.ptys++;
      const child = spawn('bash', ['-c', spec.command ?? 'bash'], { cwd: spec.cwd ?? root,
        env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      live.add(child);
      child.stdin!.on('error', () => {});
      const exits = new Set<(code: number | null) => void>();
      child.on('exit', (code) => { live.delete(child); for (const listener of exits) listener(code); });
      const pty: WorldPty = {
        onData(listener) { const on = (chunk: Buffer) => listener(chunk.toString()); child.stdout!.on('data', on); return () => child.stdout!.off('data', on); },
        onExit(listener) { exits.add(listener); return () => exits.delete(listener); },
        async write(data) { child.stdin!.write(data); },
        async resize() {},
        async close() { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ } },
      };
      return pty;
    },
    async destroy() { for (const child of live) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } } },
  };
  return world;
}

