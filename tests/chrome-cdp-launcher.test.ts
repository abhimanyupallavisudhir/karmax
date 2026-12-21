import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHROME_DEVTOOLS_MCP_VERSION } from '../src/autonomy/config-homes.js';

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('../src/autonomy/chrome-cdp-launcher.mjs', import.meta.url));

/** What an owner record keeps of a process: this boot and its start time (/proc/<pid>/stat field 22). */
const identity = (pid: number) => {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), start: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] };
};

it.each([false, true])('keeps browser state across MCP exits only when opted in (%s)', async (keepAlive) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-lifetime-'));
  const reservation = http.createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const chrome = path.join(dir, 'chrome');
  const mcp = path.join(dir, 'mcp');
  const pidFile = path.join(dir, 'pid');
  fs.writeFileSync(chrome, `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
fs.writeFileSync(process.env.TEST_BROWSER_PID, String(process.pid));
fs.writeFileSync(process.env.TEST_BROWSER_PID + '.args', JSON.stringify(process.argv));
let visits = 0;
http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ pid: process.pid, visits: req.url === '/visit' ? ++visits : visits }));
}).listen(Number(process.env.KARMAX_CDP_PORT), '127.0.0.1');
`, { mode: 0o700 });
  fs.writeFileSync(mcp, `#!${process.execPath}
fetch('http://127.0.0.1:' + process.env.KARMAX_CDP_PORT + '/visit')
  .then(r => r.json()).then(s => console.log(JSON.stringify({ ...s, telemetry: process.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS ? 'off' : 'on' })));
`, { mode: 0o700 });
  const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome,
    KARMAX_CDP_MCP_BIN: mcp, KARMAX_CDP_KEEP_ALIVE: keepAlive ? '1' : '0',
    KARMAX_CDP_USER_DATA_DIR: path.join(dir, 'profile'), TEST_BROWSER_PID: pidFile };
  let pid: number | undefined;
  try {
    const first = JSON.parse((await exec(process.execPath, [launcher], { env })).stdout);
    pid = first.pid;
    expect(first.visits).toBe(1);
    expect(fs.readFileSync(pidFile + '.args', 'utf8')).not.toContain('--remote-allow-origins=*');
    // Its telemetry watchdog costs ~80 MB of a 2 GB sandbox and reports tenants' tool use.
    expect(first.telemetry).toBe('off');
    if (keepAlive) {
      const second = JSON.parse((await exec(process.execPath, [launcher], { env })).stdout);
      expect(second).toEqual({ pid, visits: 2, telemetry: 'off' });
    } else {
      await expect.poll(async () => {
        try { await fetch(`http://127.0.0.1:${port}/json/version`); return true; }
        catch { return false; }
      }).toBe(false);
      expect(fs.existsSync(path.join(dir, 'profile'))).toBe(false);
    }
  } finally {
    if (!pid && fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


it('refuses to attach to an unowned CDP endpoint (AU-20)', async () => {
  const server = http.createServer((_req, res) => res.end('{}'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await expect(exec(process.execPath, [launcher], { timeout: 3000, env: { ...process.env,
      KARMAX_CDP_PORT: String(port), KARMAX_CDP_KEEP_ALIVE: '0', KARMAX_CDP_MCP_BIN: process.execPath,
    } })).rejects.toThrow(/is held by process \d+/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('runs the pinned chrome-devtools-mcp release when no version is configured (CI-33)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-pin-'));
  try {
    // A PATH with no browser and a recording npx: the launcher falls back to
    // pipe mode and shows exactly which package it would install.
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim(), path.join(bin, 'flock'));
    fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${path.join(dir, 'args')}"\n`, { mode: 0o755 });
    const reservation = http.createServer();
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    await exec(process.execPath, [launcher], { env: { PATH: bin, HOME: dir, KARMAX_CDP_PORT: String(port) }, timeout: 20_000 });
    const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n');
    expect(args).toContain(`chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`);
    // The browser image bakes the same release for remote worlds.
    expect(fs.readFileSync(new URL('../environments/browser/Dockerfile', import.meta.url), 'utf8'))
      .toContain(`ARG CHROME_DEVTOOLS_MCP_VERSION=${CHROME_DEVTOOLS_MCP_VERSION}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A browser left running by a launcher that predates the owner record (or one
// whose record was lost) must not wedge every later turn of its world: the
// deploy of AU-20 made each resumed remote task fail with "MCP connections
// could not start: chrome-devtools" (task #438). The world's own profile proves
// the browser is its own; a browser on any other profile is still refused.
it.each([
  ['an earlier launcher left no owner record', undefined],
  ['its owner record names a process that is gone', { pid: 2 ** 22 + 7 }],
])('replaces a retained browser on the world profile when %s', async (_case, record) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-legacy-'));
  const reservation = http.createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const chrome = path.join(dir, 'chrome');
  const mcp = path.join(dir, 'mcp');
  const profile = path.join(dir, 'profile');
  fs.writeFileSync(chrome, `#!${process.execPath}
const http = require('node:http');
const port = Number(/--remote-debugging-port=(\\d+)/.exec(process.argv.join(' '))[1]);
http.createServer((req, res) => res.end(JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))).listen(port, '127.0.0.1');
`, { mode: 0o700 });
  fs.writeFileSync(mcp, `#!${process.execPath}
fetch('http://127.0.0.1:' + process.env.KARMAX_CDP_PORT + '/json/version').then(r => r.json()).then(s => console.log(JSON.stringify(s)));
`, { mode: 0o700 });
  fs.mkdirSync(profile, { mode: 0o700 });
  if (record) fs.writeFileSync(path.join(profile, '.karmax-browser-owner.json'), JSON.stringify({ port, ...record }));
  // What the pre-AU-20 launcher ran: detached, wildcard origins, no record.
  const legacy = execFile(chrome, ['--headless=new', `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    '--remote-allow-origins=*', `--user-data-dir=${profile}`, 'about:blank']);
  const pids: number[] = [legacy.pid!];
  try {
    await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } }).toBe(true);
    const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
      KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
    const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 20_000 })).stdout);
    pids.push(attached.pid);
    // A fresh, hardened browser on the same (persistent) profile, now recorded.
    expect(attached.pid).not.toBe(legacy.pid);
    expect(attached.args).toContain(`--user-data-dir=${profile}`);
    expect(attached.args).not.toContain('--remote-allow-origins=*');
    expect(legacy.exitCode ?? legacy.signalCode).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(path.join(profile, '.karmax-browser-owner.json'), 'utf8'))).toEqual({ port, pid: attached.pid, ...identity(attached.pid) });
    // …and the next turn reuses it instead of replacing it again.
    expect(JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 20_000 })).stdout).pid).toBe(attached.pid);
  } finally {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('still refuses a retained-world endpoint served from another profile (AU-20)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-foreign-'));
  const server = http.createServer((_req, res) => res.end('{}'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await expect(exec(process.execPath, [launcher], { timeout: 5000, env: { ...process.env,
      KARMAX_CDP_PORT: String(port), KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_MCP_BIN: process.execPath,
      KARMAX_CDP_USER_DATA_DIR: path.join(dir, 'profile'),
    } })).rejects.toThrow(/is held by process \d+ \(node\): stop it or start it on another port/);
    // The foreign server keeps running.
    expect((await fetch(`http://127.0.0.1:${port}/`)).ok).toBe(true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// #1456 (2026-12-15): an agent's own signed-in Chrome, started in a job on
// Chrome's conventional 9222, held tavya's browser port; the launcher refused
// it and every turn restarted, then went on without browser tools. tavya's
// browser has its own port, the agent is told why when something holds it
// anyway, and the turn starts without the tools at once instead of failing.
describe('tavya\'s own browser port', () => {
  const freePort = async () => {
    const reservation = http.createServer();
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    return port;
  };
  /** A stand-in Chrome: serves the DevTools endpoint on its port and, like Chrome, takes its profile's SingletonLock. */
  const fakeChrome = (dir: string) => {
    const chrome = path.join(dir, 'chrome');
    fs.writeFileSync(chrome, `#!${process.execPath}
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const arg = (name) => (process.argv.find((a) => a.startsWith('--' + name + '=')) || '').split('=').slice(1).join('=');
const lock = path.join(arg('user-data-dir'), 'SingletonLock');
try { fs.unlinkSync(lock); } catch {}
fs.symlinkSync(os.hostname() + '-' + process.pid, lock);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'pids'))}, process.pid + '\\n');
http.createServer((req, res) => res.end(JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))).listen(Number(arg('remote-debugging-port')), '127.0.0.1');
`, { mode: 0o700 });
    const mcp = path.join(dir, 'mcp');
    fs.writeFileSync(mcp, `#!${process.execPath}
const url = process.argv[process.argv.indexOf('--browserUrl') + 1];
fetch(url + '/json/version').then(r => r.json()).then(s => console.log(JSON.stringify(s)));
`, { mode: 0o700 });
    return { chrome, mcp };
  };
  /** Every stand-in Chrome a test started, stopped (a launcher keeps its browser alive). */
  const stopBrowsers = (dir: string) => {
    for (const pid of (fs.existsSync(path.join(dir, 'pids')) ? fs.readFileSync(path.join(dir, 'pids'), 'utf8') : '').split('\n').filter(Boolean))
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already stopped */ }
  };
  /** Another process on `port` serving a DevTools-like endpoint, started in a durable job when `job` is given. */
  const foreignBrowser = async (port: number, job?: string, argv: string[] = []) => {
    const child = spawn(process.execPath, ['-e', `require('node:http').createServer((q, r) => r.end('{}')).listen(${port}, '127.0.0.1', () => console.log('up'))`, '--', ...argv],
      { env: { ...process.env, ...(job ? { KARMAX_JOB: job } : {}) }, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve, reject) => { child.stdout!.once('data', () => resolve()); child.once('exit', () => reject(new Error(`port ${port} busy`))); });
    return child;
  };
  const preflight = async (env: NodeJS.ProcessEnv) =>
    JSON.parse((await exec(process.execPath, [launcher], { env: { ...env, KARMAX_CDP_PREFLIGHT: '1' }, timeout: 10_000 })).stdout);

  it('is 19222, which an agent\'s own browser on Chrome\'s 9222 does not block', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-port-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    let foreign: ChildProcess | undefined;
    try {
      try { foreign = await foreignBrowser(9222, 'job-own-chrome'); } catch { /* 9222 taken on this machine: the agent's browser is already there */ }
      const env: NodeJS.ProcessEnv = { ...process.env, KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp, KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      delete env.KARMAX_CDP_PORT;
      expect(await preflight(env)).toEqual({ ok: true });
      const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 20_000 })).stdout);
      expect(attached.args).toContain('--remote-debugging-port=19222');
      expect(JSON.parse(fs.readFileSync(path.join(profile, '.karmax-browser-owner.json'), 'utf8'))).toEqual({ port: 19222, pid: attached.pid, ...identity(attached.pid) });
    } finally {
      foreign?.kill('SIGKILL');
      stopBrowsers(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Worlds that kept tavya's browser alive across the move hold it on the old
  // port with the world's profile: a new Chrome on that profile would hand
  // itself to the old one and exit, so the old one is replaced, sign-ins kept.
  it('replaces the world\'s browser recorded on the old port, keeping its profile', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-move-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    fs.writeFileSync(path.join(profile, 'Cookies'), 'signed in');
    const [oldPort, port] = [await freePort(), await freePort()];
    const old = spawn(chrome, ['--headless=new', `--remote-debugging-port=${oldPort}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, 'about:blank'],
      { stdio: 'ignore' });
    const pids = [old.pid!];
    try {
      await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${oldPort}/json/version`)).ok; } catch { return false; } }).toBe(true);
      fs.writeFileSync(path.join(profile, '.karmax-browser-owner.json'), JSON.stringify({ port: oldPort, pid: old.pid }));
      const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      // Its own browser, not a blocker.
      expect(await preflight(env)).toEqual({ ok: true });
      const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 20_000 })).stdout);
      pids.push(attached.pid);
      expect(attached.pid).not.toBe(old.pid);
      expect(attached.args).toEqual(expect.arrayContaining([`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`]));
      await expect.poll(() => old.exitCode ?? old.signalCode).not.toBeNull();
      expect(fs.readFileSync(path.join(profile, 'Cookies'), 'utf8')).toBe('signed in');
      expect(JSON.parse(fs.readFileSync(path.join(profile, '.karmax-browser-owner.json'), 'utf8'))).toEqual({ port, pid: attached.pid, ...identity(attached.pid) });
    } finally {
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
      stopBrowsers(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the job holding its port, and starts nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-held-'));
    const { chrome, mcp } = fakeChrome(dir);
    const port = await freePort();
    const foreign = await foreignBrowser(port, 'job-18f48038');
    try {
      const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: path.join(dir, 'profile') };
      expect(await preflight(env)).toEqual({ blocked: { reason: 'port',
        message: `port ${port}, which your browser tools' browser uses, is held by your job job-18f48038 (node, pid ${foreign.pid}): stop it (stop_job) or start your own browser on another port` } });
      // Run for real, it fails with the same words and a code of its own, leaving the job's process alone.
      const failure = await exec(process.execPath, [launcher], { env, timeout: 10_000 }).then(() => undefined, (error) => error);
      expect(failure.code).toBe(3);
      expect(failure.stderr).toContain(`is held by your job job-18f48038 (node, pid ${foreign.pid})`);
      expect((await fetch(`http://127.0.0.1:${port}/`)).ok).toBe(true);
      expect(fs.existsSync(path.join(dir, 'profile'))).toBe(false);
    } finally {
      foreign.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the job holding its profile', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-locked-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    // The agent's own Chrome on another port, but on the browser tools' profile.
    const foreign = await foreignBrowser(await freePort(), 'job-1', [`--user-data-dir=${profile}`]);
    fs.symlinkSync(`${os.hostname()}-${foreign.pid}`, path.join(profile, 'SingletonLock'));
    try {
      const env = { ...process.env, KARMAX_CDP_PORT: String(await freePort()), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      expect(await preflight(env)).toEqual({ blocked: { reason: 'profile',
        message: `your browser tools' profile is in use by your job job-1 (node, pid ${foreign.pid}): stop it, or give your own browser another --user-data-dir` } });
      // A lock left by a browser that is gone is no blocker.
      foreign.kill('SIGKILL');
      await expect.poll(() => foreign.exitCode ?? foreign.signalCode).not.toBeNull();
      expect(await preflight(env)).toEqual({ ok: true });
    } finally {
      foreign.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A VM world (AWS, Agent37, Hetzner, Fly, Google Cloud) keeps its files
  // across a park and boots afresh on every wake, handing out the same pids.
  // Chrome's SingletonLock and the owner record, both written by the last
  // boot's browser, then name a pid that some other process holds now: on
  // DharmaArtha's worlds after 2026-12-15, the agent itself, SIGTERMed 1–2 s
  // into its turn (exit 143). A pid names a browser only while that process
  // runs on the profile.
  it.each([
    ['its owner record names that pid too', 'pid'],
    ['its owner record names that pid, from another boot', 'boot'],
    ['no owner record', undefined],
  ] as const)('leaves alone a process that took the pid of the last boot\'s browser (%s)', async (_name, recorded) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-reboot-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    // Whatever runs at that pid now: not a browser, not on the profile, in no job (an agent's harness).
    const bystander = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(143)); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    fs.symlinkSync(`${os.hostname()}-${bystander.pid}`, path.join(profile, 'SingletonLock'));
    const port = await freePort();
    if (recorded) fs.writeFileSync(path.join(profile, '.karmax-browser-owner.json'), JSON.stringify({ port, pid: bystander.pid,
      ...(recorded === 'boot' ? { boot: 'a-boot-before-this-one', start: identity(bystander.pid!).start } : {}) }));
    try {
      const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      // Not a blocker: no browser holds the profile.
      expect(await preflight(env)).toEqual({ ok: true });
      const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 20_000 })).stdout);
      expect(attached.args).toEqual(expect.arrayContaining([`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`]));
      expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
      expect(JSON.parse(fs.readFileSync(path.join(profile, '.karmax-browser-owner.json'), 'utf8'))).toEqual({ port, pid: attached.pid, ...identity(attached.pid) });
    } finally {
      bystander.kill('SIGKILL');
      stopBrowsers(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // On VM worlds (AWS, Google Cloud, Hetzner) Chrome's browser process shows
  // its arguments as one string, joined by spaces, as its child processes do
  // everywhere (it rewrote its title). From d0faa6506 the launcher looked for
  // --user-data-dir=<profile> as one whole argument, so it never knew its own
  // browser again: 169 turns from 2026-12-18 to 12-21 started without their
  // browser, told that "process 1665 (x-ns-proxy-autoconfig;base64,…)" held
  // the port (pramana#231). These processes rewrite their titles the same way.
  const PAC = `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from('function FindProxyForURL(url, host) { return "SOCKS5 127.0.0.1:18233; DIRECT"; }').toString('base64')}`;
  /** A Chrome process whose /proc/<pid>/cmdline is `title`, one string as on the VMs. On `port` it answers like a
   * DevTools endpoint ('http'), or holds the socket without answering ('silent'): a child process left by a browser
   * that is gone. `stubborn`: it ignores SIGTERM. */
  const titled = async (title: string, { port, serve = 'http', stubborn = false }: { port?: number; serve?: 'http' | 'silent'; stubborn?: boolean } = {}) => {
    const script = `process.title = ${JSON.stringify(title)};
${stubborn ? "process.on('SIGTERM', () => {});" : ''}
const up = () => console.log('up');
${port === undefined ? 'up(); setInterval(() => {}, 1000);'
    : serve === 'http' ? `require('node:http').createServer((q, r) => r.end(JSON.stringify({ pid: process.pid, args: ['reused'] }))).listen(${port}, '127.0.0.1', up);`
      : `require('node:net').createServer(() => {}).listen(${port}, '127.0.0.1', up);`}`;
    const env = { ...process.env };
    delete env.KARMAX_JOB;
    // Room for the title: it takes the space of the arguments it started with.
    const child = spawn(process.execPath, ['-e', script, '--', 'x'.repeat(title.length)], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve, reject) => { child.stdout!.once('data', () => resolve()); child.once('exit', () => reject(new Error(`${title} did not start`))); });
    expect(fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0').filter(Boolean)).toEqual([title]);
    return child;
  };
  const exited = (child: ChildProcess) => expect.poll(() => child.exitCode ?? child.signalCode, { timeout: 15_000 }).not.toBeNull();
  const chromeTitle = (chrome: string, port: number, profile: string) =>
    `${chrome} --headless=new --no-sandbox --remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --user-data-dir=${profile} --no-first-run ${PAC} --noerrdialogs --ozone-platform=headless about:blank`;
  const childTitle = (chrome: string, profile: string) =>
    `${chrome} --type=renderer --no-sandbox --noerrdialogs --user-data-dir=${profile} --change-stack-guard-on-fork=enable`;

  it.each([
    ['as this release records it', true],
    ['recorded before records kept its identity', false],
  ])('reuses its own browser whose arguments show as one string (%s)', async (_name, withIdentity) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-titled-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    const port = await freePort();
    const browser = await titled(chromeTitle(chrome, port, profile), { port });
    fs.writeFileSync(path.join(profile, '.karmax-browser-owner.json'),
      JSON.stringify({ port, pid: browser.pid, ...(withIdentity ? identity(browser.pid!) : {}) }));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      delete env.KARMAX_RELAY_PROXY;
      expect(await preflight(env)).toEqual({ ok: true });
      const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 20_000 })).stdout);
      expect(attached).toEqual({ pid: browser.pid, args: ['reused'] });
      expect(browser.exitCode ?? browser.signalCode).toBeNull();
    } finally {
      browser.kill('SIGKILL');
      stopBrowsers(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['its unrecorded browser and a child process', 'browser'],
    ['a child process holding the port of a browser that is gone', 'child'],
  ] as const)('stops what is left of its own browser, arguments as one string, and starts afresh: %s', async (_name, holder) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-left-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile, { mode: 0o700 });
    fs.writeFileSync(path.join(profile, 'Cookies'), 'signed in');
    const port = await freePort();
    // The child ignores SIGTERM: it is stopped with SIGKILL.
    const left = holder === 'browser'
      ? [await titled(chromeTitle(chrome, port, profile), { port }), await titled(childTitle(chrome, profile), { stubborn: true })]
      : [await titled(childTitle(chrome, profile), { port, serve: 'silent', stubborn: true })];
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      delete env.KARMAX_RELAY_PROXY;
      // Its own: not a blocker, and nobody is blamed.
      expect(await preflight(env)).toEqual({ ok: true });
      const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 30_000 })).stdout);
      expect(attached.args).toEqual(expect.arrayContaining([`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`]));
      for (const process_ of left) { await exited(process_); expect(attached.pid).not.toBe(process_.pid); }
      expect(fs.readFileSync(path.join(profile, 'Cookies'), 'utf8')).toBe('signed in');
      expect(JSON.parse(fs.readFileSync(path.join(profile, '.karmax-browser-owner.json'), 'utf8'))).toEqual({ port, pid: attached.pid, ...identity(attached.pid) });
    } finally {
      for (const process_ of left) process_.kill('SIGKILL');
      stopBrowsers(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses another Chrome on its port, arguments as one string, and names it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-foreign-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    const port = await freePort();
    // The agent's own Chrome, on another profile (its prefix is the world's own: a whole word must match).
    const foreign = await titled(chromeTitle(chrome, port, `${profile}-mine`), { port });
    try {
      const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      const message = `port ${port}, which your browser tools' browser uses, is held by process ${foreign.pid} (chrome): stop it or start it on another port`;
      expect(await preflight(env)).toEqual({ blocked: { reason: 'port', message } });
      const failure = await exec(process.execPath, [launcher], { env, timeout: 10_000 }).then(() => undefined, (error) => error);
      expect(failure.code).toBe(3);
      expect(failure.stderr).toContain(message);
      expect(foreign.exitCode ?? foreign.signalCode).toBeNull();
      expect((await fetch(`http://127.0.0.1:${port}/`)).ok).toBe(true);
    } finally {
      foreign.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the agent\'s job holding its port even when it runs on the world\'s profile, and leaves it alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-job-'));
    const { chrome, mcp } = fakeChrome(dir);
    const profile = path.join(dir, 'profile');
    const port = await freePort();
    const job = await foreignBrowser(port, 'job-own', [`--user-data-dir=${profile}`]);
    try {
      const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
        KARMAX_CDP_KEEP_ALIVE: '1', KARMAX_CDP_USER_DATA_DIR: profile };
      expect(await preflight(env)).toEqual({ blocked: { reason: 'port',
        message: `port ${port}, which your browser tools' browser uses, is held by your job job-own (node, pid ${job.pid}): stop it (stop_job) or start your own browser on another port` } });
      expect((await exec(process.execPath, [launcher], { env, timeout: 10_000 }).then(() => undefined, (error) => error)).code).toBe(3);
      expect(job.exitCode ?? job.signalCode).toBeNull();
    } finally {
      job.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A desktop world asks for a visible browser (KARMAX_CDP_HEADFUL). If it
// cannot open its display, a headless browser on the same port must take its
// place: the pipe fallback has no port, so no fill or saved session could
// reach the agent's browser.
it('falls back to a headless browser on the port when the visible one cannot open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-headful-'));
  const reservation = http.createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const chrome = path.join(dir, 'chrome');
  const mcp = path.join(dir, 'mcp');
  // Like Chrome without an X server: a headful launch exits at once.
  fs.writeFileSync(chrome, `#!${process.execPath}
const http = require('node:http');
if (!process.argv.includes('--headless=new')) process.exit(1);
const port = Number(/--remote-debugging-port=(\\d+)/.exec(process.argv.join(' '))[1]);
http.createServer((req, res) => res.end(JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))).listen(port, '127.0.0.1');
`, { mode: 0o700 });
  fs.writeFileSync(mcp, `#!${process.execPath}
fetch('http://127.0.0.1:' + process.env.KARMAX_CDP_PORT + '/json/version').then(r => r.json())
  .then(s => console.log(JSON.stringify({ ...s, browserUrl: process.argv.includes('--browserUrl') })));
`, { mode: 0o700 });
  let pid: number | undefined;
  try {
    const env = { ...process.env, KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chrome, KARMAX_CDP_MCP_BIN: mcp,
      KARMAX_CDP_KEEP_ALIVE: '0', KARMAX_CDP_HEADFUL: '1', KARMAX_CDP_USER_DATA_DIR: path.join(dir, 'profile') };
    const attached = JSON.parse((await exec(process.execPath, [launcher], { env, timeout: 30_000 })).stdout);
    pid = attached.pid;
    expect(attached.args).toContain('--headless=new');
    expect(attached.browserUrl).toBe(true);
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

// A page whose scripts never yield held chrome-devtools-mcp's one tool lock
// for Puppeteer's 180 s protocol timeout: the call and every call queued
// behind it failed at the client's 60 s with "Request timed out" (admin_docs
// #8). The stand-in MCP below works like it: one call at a time, and a
// snapshot is a CDP call into the page that waits until the page answers or
// closes. Chrome is real.
describe.runIf(fs.existsSync(chromium.executablePath()))('a hung page in the agent\'s browser', () => {
  let dir = '';
  let site: http.Server;
  let child: ChildProcess | undefined;
  let base = '';
  let port = 0;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-browser-hang-'));
    site = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(req.url === '/hang'
        ? '<title>Just a moment...</title><script>setTimeout(() => { for (;;) {} }, 300)</script>'
        : '<title>Fine</title><p>fine</p>');
    });
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
    const reservation = http.createServer();
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    port = (reservation.address() as { port: number }).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
  });
  afterAll(async () => {
    child?.kill('SIGTERM');
    await new Promise<void>(resolve => site.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is closed when a call waits on it, the call says so, and the calls queued behind it run', async () => {
    const mcp = path.join(dir, 'mcp.mjs');
    fs.writeFileSync(mcp, `#!${process.execPath}
import readline from 'node:readline';
const port = process.env.KARMAX_CDP_PORT;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const pages = async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).filter((t) => t.type === 'page');
const tools = {
  async list_pages() { return (await pages()).map((page) => page.url).join('\\n'); },
  async take_snapshot() {
    const page = (await pages()).find((p) => p.url.endsWith('/hang'));
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve) => { socket.onopen = resolve; });
    return new Promise((resolve, reject) => {
      // A closing page first sends an Inspector.detached event, which is no answer.
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result.result.value);
      };
      socket.onclose = () => reject(new Error('Target closed'));
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.title' } }));
    });
  },
  async lighthouse_audit() { await new Promise((resolve) => setTimeout(resolve, 2500)); return 'audited'; },
  async navigate_page() { throw new Error('net::ERR_HTTP2_PROTOCOL_ERROR at https://www.united.com/'); },
};
let lock = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method !== 'tools/call') return;
  lock = lock.then(async () => {
    try { send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: await tools[message.params.name]() }] } }); }
    catch (error) { send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: error.message }], isError: true } }); }
  });
});
`, { mode: 0o700 });
    child = spawn(process.execPath, [launcher], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env,
      KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chromium.executablePath(), KARMAX_CDP_MCP_BIN: mcp,
      KARMAX_CDP_NO_SANDBOX: '1', KARMAX_CDP_KEEP_ALIVE: '0',
      KARMAX_CDP_CALL_DEADLINE_MS: '1500', KARMAX_CDP_PROBE_MS: '1000' } });
    const answers = new Map<number, (message: any) => void>();
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      const message = JSON.parse(line);
      answers.get(message.id)?.(message.result);
    });
    let next = 0;
    const call = (name: string) => new Promise<{ text: string; isError?: boolean; ms: number }>((resolve) => {
      const id = ++next;
      const started = Date.now();
      answers.set(id, (result) => resolve({ text: result.content.map((part: any) => part.text).join('\n'),
        isError: result.isError, ms: Date.now() - started }));
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }) + '\n');
    });
    await expect.poll(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);
    for (const url of [`${base}/fine`, `${base}/hang`])
      await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: 'PUT' });
    await new Promise((resolve) => setTimeout(resolve, 800));

    // The snapshot waits on the hung page; the listing waits behind it.
    const [snapshot, listing] = await Promise.all([call('take_snapshot'), call('list_pages')]);
    expect(snapshot.isError).toBe(true);
    expect(snapshot.text).toContain(`take_snapshot did not finish: the page "Just a moment..." (${base}/hang) stopped responding`);
    expect(snapshot.ms).toBeLessThan(15_000);
    expect(listing.isError).toBeFalsy();
    expect(listing.text).toContain(`${base}/fine`);
    expect(listing.text).not.toContain('/hang');

    // A slow call on pages that answer is not cut short.
    expect(await call('lighthouse_audit')).toMatchObject({ text: 'audited' });
    // A site refusing the browser says so in plain words.
    const refused = await call('navigate_page');
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/ERR_HTTP2_PROTOCOL_ERROR[\s\S]*bot protection[\s\S]*another source/);
  }, 60_000);
});
