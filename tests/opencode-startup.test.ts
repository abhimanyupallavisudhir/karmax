import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { localProviderCli } from '../src/agent/provider-cli.js';

/**
 * An OpenCode turn's startup with tavya's plugins (task #1141). OpenCode
 * 1.18.35 starts `npm install @opencode-ai/plugin` into every config directory
 * it reads, and when any plugin is configured it waits for that install before
 * the session starts. tavya configures its attachments plugin on every turn
 * (cca2dab6), so every turn in a fresh home waited on the npm registry: ~4 s on
 * CI's, for ever on one that never answers (CI shard 5 timed out in
 * opencode-effort, PR #1031).
 *
 * tavya marks the turn's config directory so OpenCode skips that install
 * (src/agent/opencode-dependencies.ts); this holds the real, pinned OpenCode to
 * it. The registry here never answers, so any install shows as a request to it
 * and a turn that waits for one never reaches the model.
 */
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'models-dev-effort.json');
const MODEL = 'openrouter/google/gemini-4-neon';
const opencode = localProviderCli('opencode');
const haveOpenCode = path.isAbsolute(opencode) && fs.existsSync(opencode);

describe.skipIf(!haveOpenCode)('an OpenCode turn\'s startup', () => {
  let registry: http.Server;
  let vendor: http.Server;
  let registryRequests: string[] = [];
  let reached: (() => void) | undefined;
  let base = '';
  let dir = '';
  const saved = { ...process.env };
  const ENV = ['KARMAX_OPENCODE_CMD', 'OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_MODELS_FETCH', 'KARMAX_HOME', 'npm_config_registry'];

  beforeAll(async () => {
    registry = http.createServer((req) => { registryRequests.push(req.url ?? ''); });
    vendor = http.createServer((req, res) => {
      reached?.();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'captured', code: 400 } }));
    });
    await Promise.all([registry, vendor].map((server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))));
    base = `http://127.0.0.1:${(vendor.address() as any).port}/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-startup-'));
    Object.assign(process.env, {
      KARMAX_OPENCODE_CMD: opencode,
      OPENCODE_MODELS_PATH: FIXTURE,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      KARMAX_HOME: path.join(dir, 'karmax-home'),
      // npm's own setting, which OpenCode's installer reads.
      npm_config_registry: `http://127.0.0.1:${(registry.address() as any).port}/`,
    });
  });
  afterAll(() => {
    registry?.closeAllConnections();
    registry?.close();
    vendor?.close();
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A fresh OpenCode home, as a new sandbox or login has (the vendor's address aside). */
  function freshHome(name: string): string {
    const home = path.join(dir, name);
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { openrouter: { options: { baseURL: base } } } }));
    return home;
  }

  /** Milliseconds until a turn's first request reaches the vendor (at most
   * `limitMs`); the turn is then stopped, and over, before the next starts. */
  async function untilVendor(turn: (signal: AbortSignal) => Promise<unknown>, limitMs = 20_000): Promise<number> {
    const abort = new AbortController();
    const began = Date.now();
    const arrived = new Promise<number>((resolve) => { reached = () => resolve(Date.now() - began); });
    const running = turn(abort.signal);
    const elapsed = await Promise.race([arrived, new Promise<number>((resolve) => setTimeout(() => resolve(Infinity), limitMs))]);
    reached = undefined;
    abort.abort();
    await running;
    return elapsed;
  }

  /** OpenCode as tavya configures it, or with every plugin taken out of that
   * configuration; both through the same `sh` and `node`. */
  function launcher(plugins: boolean): string {
    const file = path.join(dir, `opencode-${plugins ? 'as-is' : 'without-plugins'}`);
    const edit = `const c = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT); ${plugins ? '' : 'delete c.plugin; '}process.stdout.write(JSON.stringify(c))`;
    fs.writeFileSync(file, `#!/bin/sh\nexport OPENCODE_CONFIG_CONTENT="$(node -e '${edit}')"\nexec '${opencode}' "$@"\n`, { mode: 0o755 });
    return file;
  }

  /** A turn as tavya runs it, from `home` (a fresh one by default). */
  const tavyaTurn = (command: string, home?: () => string) => (signal: AbortSignal) => {
    process.env.KARMAX_OPENCODE_CMD = command;
    const world = path.join(dir, 'world');
    fs.mkdirSync(world, { recursive: true });
    return new AcpAdapter('opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: 'opencode', modelProvider: 'openrouter', model: MODEL, role: 'do' },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: 'say hi', ts: 0 }],
      systemPrompt: 'Be brief.',
      role: 'do',
      resolvedAuth: { apiKey: 'test-key', configHome: home?.() ?? freshHome(`turn-${Math.random().toString(36).slice(2)}`) },
    } as any, { emit() {}, emitActivity() {}, onSession() {}, signal } as any).catch(() => undefined);
  };

  it('with tavya\'s plugins stays within a second of the same turn without them, and needs no npm registry', async () => {
    const withPlugins = tavyaTurn(launcher(true));
    const without = tavyaTurn(launcher(false));
    await untilVendor(without); // warm the binary and the page cache
    const times = { with: [] as number[], without: [] as number[] };
    registryRequests = [];
    for (let round = 0; round < 2; round++) {
      times.with.push(await untilVendor(withPlugins));
      times.without.push(await untilVendor(without));
    }
    expect(Math.min(...times.with), `to the model's first request, in ms: ${JSON.stringify(times)}`)
      .toBeLessThan(Math.min(...times.without) + 1000);
    // Not even the install OpenCode starts, and does not wait for, without plugins.
    expect(registryRequests).toEqual([]);
  }, 120_000);

  // A home outlives a deploy that moves the OpenCode pin, and its lock (tavya's
  // mark, or OpenCode's own install) keeps naming the package as it was.
  // OpenCode compares the names in the lock, not their versions: if an upgrade
  // starts comparing versions, this fails, and the mark must name the version.
  it('needs no npm registry in a home whose lock an earlier OpenCode pin wrote', async () => {
    const home = freshHome('earlier-pin');
    const configDir = path.join(home, 'config', 'opencode');
    fs.mkdirSync(path.join(configDir, 'node_modules'));
    const earlier = { name: 'opencode', lockfileVersion: 3, packages: { '': { dependencies: { '@opencode-ai/plugin': '1.18.34' } } } };
    fs.writeFileSync(path.join(configDir, 'package-lock.json'), JSON.stringify(earlier));
    registryRequests = [];
    expect(await untilVendor(tavyaTurn(launcher(true), () => home))).toBeLessThan(20_000);
    expect(registryRequests).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(configDir, 'package-lock.json'), 'utf8'))).toEqual(earlier);
  }, 60_000);
});
