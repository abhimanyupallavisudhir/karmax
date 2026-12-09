import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { COMPATIBILITY_DATE } from '../../src/ops/repository-edge-deploy.js';
import { findFreePortFrom } from '../../src/util/ports.js';

/**
 * A Worker served by workerd, Cloudflare's own runtime (the pinned `workerd`
 * package), on 127.0.0.1 over real HTTP/1.1, at the compatibility date the
 * edge Workers are deployed with. The first module is the entry. Outbound
 * `fetch` reaches loopback (a test's own servers) through a network service,
 * as Cloudflare's reaches the internet.
 */
export interface WorkerdServer {
  /** e.g. http://127.0.0.1:18700 */
  url: string;
  /** What workerd printed (console.log of the Worker included). */
  log(): string;
  close(): void;
}

export interface WorkerdModule { name: string; esModule?: string; data?: Buffer }

export async function serveWorkerd(options: { modules: WorkerdModule[]; bindings?: Record<string, string>; port?: number }): Promise<WorkerdServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workerd-'));
  const port = options.port ?? await findFreePortFrom(18_700);
  options.modules.forEach((module, i) => fs.writeFileSync(path.join(dir, `module-${i}`), module.esModule ?? module.data ?? ''));
  fs.writeFileSync(path.join(dir, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "internet", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ],
);
const worker :Workerd.Worker = (
  modules = [
${options.modules.map((module, i) => `    (name = ${JSON.stringify(module.name)}, ${module.esModule !== undefined ? 'esModule' : 'data'} = embed "module-${i}"),`).join('\n')}
  ],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  bindings = [ ${Object.entries(options.bindings ?? {}).map(([name, text]) => `(name = ${JSON.stringify(name)}, text = ${JSON.stringify(text)})`).join(', ')} ],
);
`);
  const binary = path.join(path.dirname(createRequire(import.meta.url).resolve('workerd/package.json')), 'bin', 'workerd');
  const child = spawn(binary, ['serve', '--verbose', path.join(dir, 'config.capnp')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const close = () => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); };
  const url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    const ready = await new Promise<boolean>((resolve) => http.get(`${url}/`, (response) => { response.resume(); resolve(true); })
      .on('error', () => resolve(false)));
    if (ready) return { url, log: () => log, close };
    if (attempt > 150 || child.exitCode !== null) { close(); throw new Error(`workerd did not start:\n${log}`); }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
