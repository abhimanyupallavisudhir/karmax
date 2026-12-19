import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cliVersionOf, olderVersion } from '../src/domain/cli-version.js';
import { longRunning, SERVER_HEAD_START_MS, UPDATE_CHECK_BUDGET_MS, updateCheck, updateCheckWanted, updateCommand, updateServer } from '../src/cli/update.js';

let cache: string;
const previous = process.env.TAVYA_CACHE_DIR;
beforeEach(() => { cache = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-update-')); process.env.TAVYA_CACHE_DIR = cache; });
afterEach(() => {
  fs.rmSync(cache, { recursive: true, force: true });
  if (previous === undefined) delete process.env.TAVYA_CACHE_DIR; else process.env.TAVYA_CACHE_DIR = previous;
});

const SERVER = 'https://tavya.test';
const NPM = 'https://registry.npmjs.org/@tavya/cli/latest';
/** npm answering `version`, behind a tavya server without /api/cli/latest (an older one): counts npm's questions. */
const registry = (version: unknown, status = 200) => {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    if (String(url).startsWith(SERVER)) return new Response('{"error":"not found"}', { status: 404 });
    calls.push(String(url));
    return new Response(JSON.stringify({ name: '@tavya/cli', version }), { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
};
/** Each check below is a different day, so the once-a-day notice never hides what a test looks at. */
const forget = () => { const file = path.join(cache, 'update-check.json'); try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); delete s.toldAt; fs.writeFileSync(file, JSON.stringify(s)); } catch { /* none */ } };
const check = (current: string, options: Parameters<typeof updateCheck>[1]) => { forget(); return updateCheck(current, { server: SERVER, ...options }); };
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

it('compares x.y.z versions and reads the CLI from a User-Agent', () => {
  expect(olderVersion('1.0.1', '1.4.2')).toBe(true);
  expect(olderVersion('1.4.2', '1.4.10')).toBe(true);
  expect(olderVersion('1.4.10', '1.4.2')).toBe(false);
  expect(olderVersion('2.0.0', '1.9.9')).toBe(false);
  expect(olderVersion('1.4.2', '1.4.2')).toBe(false);
  expect(olderVersion('1.4.2-rc.1', '9.0.0')).toBe(false);
  expect(cliVersionOf('tavya-cli/1.4.3')).toBe('1.4.3');
  expect(cliVersionOf('tavya-cli/1.4.3 (darwin)')).toBe('1.4.3');
  expect(cliVersionOf('node')).toBeUndefined();
  expect(cliVersionOf('tavya-cli/next')).toBeUndefined();
  expect(cliVersionOf(undefined)).toBeUndefined();
});

it('names the update command for how tavya was installed', () => {
  expect(updateCommand('npm', '/usr/local/lib/node_modules/@tavya/cli/dist/tavya.mjs')).toBe('npm install -g @tavya/cli@latest');
  expect(updateCommand('npm', '/Users/a/.npm/_npx/0f3a/node_modules/@tavya/cli/dist/tavya.mjs')).toBe('npx @tavya/cli@latest');
  expect(updateCommand('npm', 'C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\0f3a\\node_modules\\@tavya\\cli\\dist\\tavya.mjs'))
    .toBe('npx @tavya/cli@latest');
  expect(updateCommand('binary', '/home/a/.local/bin/tavya', 'darwin')).toBe('curl -fsSL https://tavya.io/cli/install.sh | sh');
  expect(updateCommand('binary', 'C:\\tavya.exe', 'win32')).toMatch(/tavya-windows-x64\.exe from https:\/\/github\.com\/.+\/releases\/latest/);
});

it('looks for updates only from a released copy, on a terminal, for people', () => {
  expect(updateCheckWanted(['clone', 'acme/site'], true, 'npm', {})).toBe(true);
  expect(updateCheckWanted(['clone', 'acme/site'], true, undefined, {})).toBe(false); // a checkout
  expect(updateCheckWanted(['clone', 'acme/site'], false, 'npm', {})).toBe(false);
  expect(updateCheckWanted(['status', '--json'], true, 'npm', {})).toBe(false);
  expect(updateCheckWanted(['run', '--', 'jq', '--json'], true, 'npm', {})).toBe(true); // the command's own flag
  expect(updateCheckWanted(['git-credential', 'get'], true, 'npm', {})).toBe(false);
  expect(updateCheckWanted(['clone', 'acme/site'], true, 'binary', { TAVYA_NO_UPDATE_CHECK: '1' })).toBe(false);
  // -q / --quiet asks for no chatter: no notice either.
  expect(updateCheckWanted(['relay', '-q'], true, 'npm', {})).toBe(false);
  expect(updateCheckWanted(['sync', '-qv'], true, 'npm', {})).toBe(false);
  expect(updateCheckWanted(['relay', '--quiet'], true, 'npm', {})).toBe(false);
  expect(updateCheckWanted(['run', '--', 'grep', '-q', 'x'], true, 'npm', {})).toBe(true); // the command's own flag
});

it('asks the tavya server it talks to first, npm only when the server cannot say', async () => {
  expect(updateServer([], {})).toBe('https://tavya.io');
  expect(updateServer([], { TAVYA_URL: 'staging.tavya.io' })).toBe('https://staging.tavya.io');
  expect(updateServer(['status', '--url', 'http://127.0.0.1:4505/x'], { TAVYA_URL: 'tavya.io' })).toBe('http://127.0.0.1:4505');
  expect(updateServer(['status', '--url=https://self.example'], {})).toBe('https://self.example');
  const calls: string[] = [];
  const both = (async (url: string) => {
    calls.push(String(url));
    return String(url).startsWith(SERVER) ? Response.json({ latest: '1.4.22', relayReconnectsFrom: '1.4.15' }) : Response.json({ version: '9.9.9' });
  }) as unknown as typeof fetch;
  const now = Date.UTC(2026, 11, 18);
  expect(await updateCheck('1.4.11', { now, fetch: both, server: SERVER }).notice())
    .toBe('tavya 1.4.22 is out (this is 1.4.11): npm install -g @tavya/cli@latest');
  expect(calls).toEqual([`${SERVER}/api/cli/latest`]);
});

it('never waits beyond its budget: npm joins a slow server, either may answer, and nothing that hangs holds the exit', async () => {
  const now = Date.UTC(2026, 11, 18);
  /** A request that never answers and ignores its abort signal (the worst a network or a fetch can do). */
  const hang = () => new Promise<Response>(() => {});
  const timed = async (fetch: typeof globalThis.fetch, current = '1.4.11') => {
    const started = Date.now();
    fs.rmSync(path.join(cache, 'update-check.json'), { force: true });
    const notice = await updateCheck(current, { now, fetch, server: SERVER }).notice();
    return { notice, ms: Date.now() - started };
  };
  const calls: string[] = [];
  // The server hangs: npm is asked after the server's head start and answers.
  const serverHangs = (async (url: string) => { calls.push(String(url)); return String(url).startsWith(SERVER) ? hang() : Response.json({ version: '1.4.22' }); }) as unknown as typeof fetch;
  let run = await timed(serverHangs);
  expect(run.notice).toMatch(/^tavya 1\.4\.22 is out/);
  expect(calls).toEqual([`${SERVER}/api/cli/latest`, NPM]);
  expect(run.ms).toBeGreaterThanOrEqual(SERVER_HEAD_START_MS - 20);
  expect(run.ms).toBeLessThan(UPDATE_CHECK_BUDGET_MS);
  // The server answers late but before npm: its answer counts.
  const serverLate = (async (url: string) => String(url).startsWith(SERVER)
    ? new Promise<Response>((r) => setTimeout(() => r(Response.json({ latest: '1.4.23' })), SERVER_HEAD_START_MS + 100)) : hang()) as unknown as typeof fetch;
  expect((await timed(serverLate)).notice).toMatch(/^tavya 1\.4\.23 is out/);
  // Both hang: silent, at the budget and no later; and the next command does not wait on it again for ten minutes.
  run = await timed((async () => hang()) as unknown as typeof fetch);
  expect(run.notice).toBeUndefined();
  expect(run.ms).toBeGreaterThanOrEqual(UPDATE_CHECK_BUDGET_MS - 20);
  expect(run.ms).toBeLessThan(UPDATE_CHECK_BUDGET_MS + 300);
  const again = Date.now();
  expect(await updateCheck('1.4.11', { now: now + 60_000, fetch: (async () => hang()) as unknown as typeof fetch, server: SERVER }).notice()).toBeUndefined();
  expect(Date.now() - again).toBeLessThan(100);
  // A server that cannot say (an older one, 404) hands over to npm at once, not after the head start.
  calls.length = 0;
  const old = registry('1.4.22');
  run = await timed(old.fetch);
  expect(run.notice).toMatch(/^tavya 1\.4\.22 is out/);
  expect(run.ms).toBeLessThan(SERVER_HEAD_START_MS);
});

it('prints the notice at most once a day, however many commands run or however long a relay runs', async () => {
  const calls: string[] = [];
  const server = (async (url: string) => { calls.push(String(url)); return Response.json({ latest: '1.4.22' }); }) as unknown as typeof fetch;
  const now = Date.UTC(2026, 11, 18, 9);
  const at = (ms: number) => updateCheck('1.4.20', { now: now + ms, fetch: server, server: SERVER }).notice();
  expect(await at(0)).toMatch(/^tavya 1\.4\.22 is out/);
  expect(await at(60_000)).toBeUndefined();            // the next command
  expect(await at(5 * HOUR)).toBeUndefined();          // a relay's hourly check, later that day (it asked again)
  expect(calls.length).toBe(2);
  expect(await at(DAY - 1)).toBeUndefined();
  expect(await at(DAY)).toMatch(/^tavya 1\.4\.22 is out/); // a day on
  // Up to date: nothing, and nothing counted as told.
  expect(await updateCheck('1.4.22', { now: now + 3 * DAY, fetch: server, server: SERVER }).notice()).toBeUndefined();
});

it('says when npm has a newer version, asking at most once an hour', async () => {
  const npm = registry('1.4.2');
  const now = Date.UTC(2026, 9, 17);
  expect(await check('1.0.1', { now, fetch: npm.fetch }).notice())
    .toMatch(/^tavya 1\.4\.2 is out \(this is 1\.0\.1\): npm install -g @tavya\/cli@latest/);
  expect(npm.calls).toEqual([NPM]);
  // Remembered: later commands within the hour ask nobody, and a current copy says nothing.
  expect(await check('1.0.1', { now: now + HOUR - 1, fetch: npm.fetch }).notice()).toMatch(/1\.4\.2 is out/);
  expect(await check('1.4.2', { now: now + 60_000, fetch: npm.fetch }).notice()).toBeUndefined();
  expect(npm.calls).toHaveLength(1);
  // An hour later it asks again: tavya publishes several releases a day (1.4.11 named 1.4.13, cached a day, while 1.4.18 was out).
  const newer = registry('1.5.0');
  expect(await check('1.4.2', { now: now + HOUR, fetch: newer.fetch }).notice()).toMatch(/^tavya 1\.5\.0 is out/);
  expect(newer.calls).toHaveLength(1);
});

it('stays silent when npm is unreachable or answers nonsense, and waits a while before asking again', async () => {
  const now = Date.UTC(2026, 9, 17);
  const offline = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  expect(await check('1.0.1', { now, fetch: offline }).notice()).toBeUndefined();
  const npm = registry('1.4.2');
  expect(await check('1.0.1', { now: now + 1000, fetch: npm.fetch }).notice()).toBeUndefined();
  expect(npm.calls).toHaveLength(0);
  // Ten minutes on, it asks again (a failure is never remembered as an answer).
  expect(await check('1.0.1', { now: now + 10 * 60_000, fetch: npm.fetch }).notice()).toMatch(/1\.4\.2 is out/);
  expect(npm.calls).toHaveLength(1);

  fs.rmSync(path.join(cache, 'update-check.json'));
  expect(await check('1.0.1', { now, fetch: registry('1.4.2', 503).fetch }).notice()).toBeUndefined();
  fs.rmSync(path.join(cache, 'update-check.json'));
  expect(await check('1.0.1', { now, fetch: registry({ evil: true }).fetch }).notice()).toBeUndefined();
  // A failed check keeps what an earlier one found for the notice, but not as a fresh answer: the next try asks npm.
  fs.writeFileSync(path.join(cache, 'update-check.json'), JSON.stringify({ checkedAt: now - 2 * DAY, latest: '1.4.13' }));
  expect(await check('1.4.11', { now, fetch: offline }).notice()).toMatch(/1\.4\.13 is out/);
  const latest = registry('1.4.18');
  expect(await check('1.4.11', { now: now + 10 * 60_000, fetch: latest.fetch }).notice()).toMatch(/^tavya 1\.4\.18 is out/);
  expect(latest.calls).toHaveLength(1);
});

it('prints a running relay’s notice when it starts, not at an exit that never comes', () => {
  expect(longRunning(['relay'])).toBe(true);
  expect(longRunning(['relay', '--name', 'den', '--allow-lan', 'nas.local'])).toBe(true);
  expect(longRunning(['relay', 'status'])).toBe(false);
  expect(longRunning(['relay', 'log'])).toBe(false);
  expect(longRunning(['relay', '--install'])).toBe(false);
  expect(longRunning(['status'])).toBe(false);
});

it('tells the user how to update when a server refuses this CLI as too old', async () => {
  const agents: string[] = [];
  const server = http.createServer((req, res) => {
    agents.push(String(req.headers['user-agent']));
    res.writeHead(426, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'tavya 1.4.0 is too old for this server, which needs 2.0.0 or newer' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const run = await new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), 'whoami'], { stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TAVYA_URL: url, TAVYA_TOKEN: 'tvp_test', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '',
          TAVYA_CONFIG_DIR: path.join(cache, 'config'), TAVYA_NO_KEYCHAIN: '1' } });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (code) => resolve({ code: code ?? -1, stderr }));
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toBe('tavya: tavya 1.4.0 is too old for this server, which needs 2.0.0 or newer\n'
      + 'Update: npm install -g @tavya/cli@latest\n');
    expect(agents[0]).toMatch(/^tavya-cli\/\d+\.\d+\.\d+$/);
  } finally { server.close(); }
});
