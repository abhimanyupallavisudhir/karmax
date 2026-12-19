/**
 * The owner's relay must never need restarting by hand (task #1590: on
 * 2026-12-18 a tavya restart stopped his `tavya relay` 1.4.11 for good). Here
 * the real `tavya relay` process runs against a real hosted gateway in a
 * process of its own, which is killed outright (SIGKILL: no close frame, no
 * goodbye, as a crash or an OOM kill) and started again on the same port with
 * the same data, as a deploy does; and, separately, the path between them
 * freezes without closing (a VPN or Wi-Fi switch). Each time the relay comes
 * back by itself, never renewing its sign-in and never exiting.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEAD_AFTER_MS } from '../src/relay/tunnel.mjs';
import { findFreePortFrom } from '../src/util/ports.js';

const until = async (check: () => boolean | Promise<boolean>, ms: number, what: string) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}`);
};

let dir: string;
let port: number;
let gateway: ChildProcess | undefined;
let token: string;
const children: ChildProcess[] = [];

/** The gateway process on `port`, with the data in `dir`; resolves once it listens. */
async function startGateway(setup = false): Promise<{ url: string; token?: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/helpers/relay-gateway-process.ts'), dir, String(port), ...(setup ? ['--setup'] : [])],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '' } });
  gateway = child;
  children.push(child);
  let out = '', err = '';
  child.stderr!.on('data', (chunk) => { err += chunk; });
  return new Promise((resolve, reject) => {
    child.stdout!.on('data', (chunk) => {
      out += chunk;
      const line = out.split('\n').find((l) => l.startsWith('{"ready"'));
      if (line) resolve(JSON.parse(line));
    });
    child.once('exit', (code) => reject(new Error(`gateway exited ${code}\n${err.slice(-2000)}`)));
  });
}

/** The real CLI: `tavya relay`, signed in with the person's own token, against `url`. */
function startCli(url: string) {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-relay-restart-cli-'));
  const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), 'relay', '--name', 'ThinkPad'], {
    env: { ...process.env, TAVYA_URL: url, TAVYA_TOKEN: token, KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '', TAVYA_CONFIG_DIR: config,
      TAVYA_NO_KEYCHAIN: '1', TAVYA_NO_UPDATE_CHECK: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const cli = { child, stderr: '', online: () => (cli.stderr.match(/Routing your agents’ browsing/g) ?? []).length };
  child.stderr!.on('data', (chunk) => { cli.stderr += chunk; });
  return cli;
}

/** What the server says of the person's relay now (GET /api/user/relay, as the person). */
async function relayView(url: string) {
  const response = await fetch(`${url}/api/user/relay`, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
  return response?.ok ? await response.json() as any : undefined;
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-relay-restart-'));
  port = await findFreePortFrom(49310);
  token = (await startGateway(true)).token!;
}, 60_000);
afterAll(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('`tavya relay` when the server dies under it', () => {
  it('comes back by itself after the server is killed (SIGKILL) and started again on the same port; no renewal, no restart by hand', async () => {
    const url = `http://127.0.0.1:${port}`;
    const cli = startCli(url);
    await until(() => cli.online() === 1, 30_000, 'online');
    expect((await relayView(url))?.relay).toMatchObject({ online: true, label: 'ThinkPad' });

    gateway!.kill('SIGKILL');
    await new Promise((resolve) => gateway!.once('exit', resolve));
    // The relay sees the connection drop and keeps trying while nothing listens.
    await until(() => /Offline: /.test(cli.stderr), 30_000, 'offline');
    await new Promise((r) => setTimeout(r, 3000));
    expect(cli.child.exitCode).toBeNull();

    await startGateway();
    // Back within its reconnect backoff (at most 30 s), without anyone touching it.
    await until(() => cli.online() === 2, 45_000, 'online again after the restart')
      .catch((e) => { throw new Error(`${e.message}\n${cli.stderr}`); });
    expect((await relayView(url))?.relay).toMatchObject({ online: true, label: 'ThinkPad' });
    expect(cli.child.exitCode).toBeNull();
    expect(cli.stderr).not.toMatch(/Renewing|Stopped|sign in/i);
    // The new process read the history the killed one left: the first connection, then this one.
    const history = (await relayView(url))!.history as Array<{ event: string; version: string }>;
    expect(history.filter((e) => e.event === 'online').length).toBeGreaterThanOrEqual(2);
    expect(history[0]).toMatchObject({ event: 'online', version: expect.stringMatching(/^cli \d+\.\d+\.\d+$/) });
    cli.child.kill('SIGINT');
    await new Promise((resolve) => cli.child.once('exit', resolve));
  }, 120_000);

  it('a connection that freezes without closing (no FIN, no RST) is given up within its heartbeat window and replaced', async () => {
    // A path that can go silent: every connection open when frozen carries nothing more, both ways, and is never closed.
    const links = new Set<{ dead: boolean; a: net.Socket; b: net.Socket }>();
    const proxy = net.createServer((a) => {
      const b = net.connect(port, '127.0.0.1');
      const link = { dead: false, a, b };
      links.add(link);
      a.on('data', (chunk) => { if (!link.dead) b.write(chunk); });
      b.on('data', (chunk) => { if (!link.dead) a.write(chunk); });
      for (const s of [a, b]) { s.on('error', () => {}); s.on('close', () => { if (!link.dead) { a.destroy(); b.destroy(); } }); }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const cli = startCli(`http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`);
      await until(() => cli.online() === 1, 30_000, 'online');
      const frozenAt = Date.now();
      for (const link of links) link.dead = true;
      await until(() => cli.online() === 2, DEAD_AFTER_MS + 20_000, 'online again over a new connection')
        .catch((e) => { throw new Error(`${e.message}\n${cli.stderr}`); });
      // Its own heartbeat noticed (20 s of silence), not TCP's minutes.
      expect(Date.now() - frozenAt).toBeLessThan(DEAD_AFTER_MS + 15_000);
      expect(cli.child.exitCode).toBeNull();
      expect(cli.stderr).not.toMatch(/Renewing|Stopped/);
      expect((await relayView(`http://127.0.0.1:${port}`))?.relay).toMatchObject({ online: true, label: 'ThinkPad' });
      cli.child.kill('SIGINT');
      await new Promise((resolve) => cli.child.once('exit', resolve));
      for (const { a, b } of links) { a.destroy(); b.destroy(); }
    } finally { proxy.close(); }
  }, 90_000);
});
