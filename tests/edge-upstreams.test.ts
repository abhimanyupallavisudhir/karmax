/**
 * The edge in front of the app (deploy/Caddyfile's `karmax_app`), run for real:
 * Caddy, from the edge image's own base, proxies to real gateways on two
 * loopback ports, as on tavya.io (wiki planned/deploy-drain).
 *
 * - One app alone, booting (or its worker failed): the edge still sends it
 *   every request, as before the drain existed: pages serve, /api/* answers
 *   the app's own 503, never Caddy's empty one.
 * - A deploy drain: the new app boots beside the draining one; no request
 *   reaches it before it is ready, and none reaches the old one after its
 *   hand-off.
 *
 * Needs Docker (`caddy` on the host network); skips without it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';

/** The base of deploy/Caddy.Dockerfile: `karmax_app` uses no module of its own. */
const CADDY_IMAGE = /^FROM (caddy:\S+-alpine@sha256:\w+)\s*$/m.exec(fs.readFileSync('deploy/Caddy.Dockerfile', 'utf8'))![1]!;
const docker = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 && process.platform === 'linux'
  && process.env.KARMAX_SKIP_DOCKER !== '1';

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)); }); });
}

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

/** One app's gateway: its who.txt names it; readiness and company as the test says. */
async function app(store: Store, tokens: TokenAuthority, name: string, port: number, state: { ready: boolean; beside: boolean }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-edge-app-'));
  dirs.push(home);
  fs.writeFileSync(path.join(home, 'index.html'), '<!doctype html><title>tavya</title>');
  fs.writeFileSync(path.join(home, 'who.txt'), name);
  const gateway = await Gateway.create({ store, tokens, bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    client: {} as any, api: new KarmaxApi({ store, tokens, client: {} as any, taskQueue: 'test' }), taskQueue: 'test', staticDir: home,
    agentInfo: { provider: 'mock', reason: 'test' }, worlds: new WorldRegistry(),
    runtimeReady: () => state.ready, besideAnotherApp: () => state.beside });
  const running = await gateway.listen(port);
  expect(running.port).toBe(port);
  return { gateway, close: running.close };
}

(docker ? describe : describe.skip)('the edge in front of one app, and of two during a drain (real Caddy)', () => {
  let edge: number;
  let first: number;
  let second: number;
  let container = '';
  let store: Store;
  let tokens: TokenAuthority;

  beforeAll(async () => {
    [edge, first, second] = [await freePort(), await freePort(), await freePort()];
    const caddyfile = fs.readFileSync('deploy/Caddyfile', 'utf8');
    const start = caddyfile.indexOf('(karmax_app) {');
    const snippet = caddyfile.slice(start, caddyfile.indexOf('\n}\n', start) + 3)
      .replace('127.0.0.1:4505 127.0.0.1:4506', `127.0.0.1:${first} 127.0.0.1:${second}`);
    expect(snippet).toContain(`reverse_proxy 127.0.0.1:${first} 127.0.0.1:${second}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-edge-'));
    dirs.push(dir);
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(path.join(dir, 'Caddyfile'), `{\n\tadmin off\n\tauto_https off\n}\n\n${snippet}\nhttp://127.0.0.1:${edge} {\n\tbind 127.0.0.1\n\timport karmax_app\n}\n`);
    fs.chmodSync(path.join(dir, 'Caddyfile'), 0o644);
    container = execFileSync('docker', ['run', '-d', '--rm', '--network', 'host', '-v', `${dir}/Caddyfile:/etc/caddy/Caddyfile:ro`, CADDY_IMAGE], { encoding: 'utf8' }).trim();
    store = await Store.create(':memory:');
    tokens = new TokenAuthority(store);
  }, 180_000);
  afterAll(async () => {
    if (container) spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    await store?.close();
  });

  const get = async (p: string) => {
    const res = await fetch(`http://127.0.0.1:${edge}${p}`, { signal: AbortSignal.timeout(40_000) });
    return { status: res.status, body: await res.text() };
  };
  const served = async (n: number) => {
    const by: string[] = [];
    for (let i = 0; i < n; i++) {
      const { status, body } = await get('/who.txt');
      by.push(status === 200 ? body : `status ${status}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return by;
  };

  it('one app alone, booting: pages serve and /api/* gets the app\'s own answer, as before the drain', async () => {
    // tavya.io's one app, on whichever of the two ports Docker gave it; the other has nothing.
    const state = { ready: false, beside: false };
    const only = await app(store, tokens, 'only', second, state);
    try {
      await expect.poll(async () => (await get('/')).status, { timeout: 30_000, interval: 250 }).toBe(200);
      expect((await get('/')).body).toContain('<title>');
      expect(new Set(await served(20))).toEqual(new Set(['only']));
      const api = await get('/api/meta');
      expect(api.status).toBe(503);
      expect(JSON.parse(api.body)).toMatchObject({ error: 'runtime is not ready' });
      state.ready = true;
      expect((await get('/api/health/live')).status).toBe(200);
    } finally { await only.close(); }
  }, 120_000);

  it('a drain: nothing reaches the new app before it is ready, nothing the old one after its hand-off', async () => {
    const old = { ready: true, beside: true };
    const fresh = { ready: false, beside: true };
    const draining = await app(store, tokens, 'old', second, old);
    try {
      await expect.poll(async () => (await get('/who.txt')).body, { timeout: 30_000, interval: 250 }).toBe('old');
      // The new app boots on the port Caddy tries first.
      const booting = await app(store, tokens, 'new', first, fresh);
      try {
        expect(new Set(await served(40))).toEqual(new Set(['old']));
        fresh.ready = true;
        await expect.poll(async () => (await get('/who.txt')).body, { timeout: 15_000, interval: 250 }).toBe('new');
        draining.gateway.handOff();
        // Within the health check's interval, every request goes to the new app.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(new Set(await served(40))).toEqual(new Set(['new']));
      } finally { await booting.close(); }
    } finally { await draining.close(); }
  }, 120_000);
});
