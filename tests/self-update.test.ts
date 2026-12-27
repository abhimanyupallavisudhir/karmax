// The CLI keeps itself current (src/cli/self-update.ts, #1786): a newer release is kept only when npm's integrity and
// the GitHub release's SHA256SUMS agree on it and it answers --version; every later command runs it; a relay moves to
// it only while no agent uses it. Offline: npm and GitHub are a fake fetch serving a real tarball.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { assetName, autoUpdates, delegate, fileOfTarball, IDLE_BEFORE_RESTART_MS, keepCurrent, kept, RELEASES, RESTART_EXIT, stage, takes, versionsDir } from '../src/cli/self-update.js';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-self-update-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A CLI of `version` that prints it for --version, else its arguments and exits with the first one's number. */
const bundle = (version: string, exit = '', afterMs = 0) => `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${version}'); process.exit(0); }
require('node:fs').writeFileSync(process.env.TAVYA_TEST_OUT, JSON.stringify({ version: '${version}', args, kept: process.env.TAVYA_RUNNING_KEPT }));
setTimeout(() => process.exit(${exit || 'Number(args[0]) || 0'}), ${afterMs});
`;

function release(version: string, source = bundle(version)) {
  const dir = fs.mkdtempSync(path.join(scratch, 'pkg-'));
  fs.mkdirSync(path.join(dir, 'package', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package', 'dist', 'tavya.mjs'), source.replace('require(', '(await import("node:module")).createRequire(import.meta.url)('));
  fs.writeFileSync(path.join(dir, 'package', 'package.json'), JSON.stringify({ name: '@tavya/cli', version }));
  execFileSync('tar', ['czf', path.join(dir, 'cli.tgz'), '-C', dir, 'package']);
  const tgz = fs.readFileSync(path.join(dir, 'cli.tgz'));
  const mjs = fs.readFileSync(path.join(dir, 'package', 'dist', 'tavya.mjs'));
  return { tgz, mjs, integrity: `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`, sha256: crypto.createHash('sha256').update(mjs).digest('hex') };
}

/** npm and GitHub as they answer for `version`; `alter` changes one of them. */
function registry(version: string, built = release(version), alter: { sums?: string; integrity?: string } = {}) {
  const tarball = `https://registry.npmjs.org/@tavya/cli/-/cli-${version}.tgz`;
  const routes: Record<string, () => Buffer | string> = {
    [`${RELEASES}/cli-v${version}/SHA256SUMS`]: () => alter.sums ?? `${'0'.repeat(64)}  tavya-linux-x64\n${built.sha256}  tavya.mjs\n`,
    [`https://registry.npmjs.org/@tavya/cli/${version}`]: () => JSON.stringify({ version, dist: { tarball, integrity: alter.integrity ?? built.integrity } }),
    [tarball]: () => built.tgz,
  };
  const asked: string[] = [];
  const fake = (async (url: string) => {
    asked.push(String(url));
    const answer = routes[String(url)];
    return answer ? new Response(answer()) : new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fake, asked };
}

describe('which versions it takes', () => {
  it('only a newer one of the same major, only from a released copy, never when turned off', () => {
    expect(takes('1.11.3', '1.12.0')).toBe(true);
    expect(takes('1.12.0', '1.12.0')).toBe(false);
    expect(takes('1.12.0', '1.11.9')).toBe(false);
    expect(takes('1.12.0', '2.0.0')).toBe(false);
    expect(autoUpdates('npm', {})).toBe(true);
    expect(autoUpdates('binary', {})).toBe(true);
    expect(autoUpdates(undefined, {})).toBe(false);
    expect(autoUpdates('npm', { TAVYA_NO_AUTO_UPDATE: '1' })).toBe(false);
    expect(assetName('npm')).toBe('tavya.mjs');
    expect(assetName('binary', 'win32', 'x64')).toBe('tavya-windows-x64.exe');
    expect(assetName('binary', 'darwin', 'arm64')).toBe('tavya-darwin-arm64');
    expect(versionsDir({}, 'linux', '/home/ada')).toBe('/home/ada/.local/share/tavya/versions');
    expect(versionsDir({}, 'darwin', '/Users/ada')).toBe('/Users/ada/Library/Application Support/tavya/versions');
  });
});

describe('stage: fetched, checked twice, kept', () => {
  it('keeps a version npm and the GitHub release agree on, which answers --version', async () => {
    const dir = path.join(scratch, 'ok');
    const built = release('1.12.0');
    const got = await stage('npm', '1.12.0', { fetch: registry('1.12.0', built).fetch, dir });
    expect(got).toMatchObject({ version: '1.12.0', sha256: built.sha256, packaging: 'npm' });
    expect(fs.readFileSync(path.join(dir, '1.12.0', 'tavya.mjs'))).toEqual(built.mjs);
    expect(fileOfTarball(built.tgz, 'package/dist/tavya.mjs')).toEqual(built.mjs);
    expect(kept('npm', dir)?.version).toBe('1.12.0');
    expect(kept('binary', dir)).toBeUndefined();
    // A file changed after it was kept is not run.
    fs.appendFileSync(path.join(dir, '1.12.0', 'tavya.mjs'), '// changed');
    expect(kept('npm', dir)).toBeUndefined();
  });

  it('refuses a package whose integrity npm does not vouch for, one the release’s checksums disagree with, and one that says another version', async () => {
    const built = release('1.12.1');
    const other = crypto.createHash('sha512').update('something else').digest('base64');
    expect(await stage('npm', '1.12.1', { fetch: registry('1.12.1', built, { integrity: `sha512-${other}` }).fetch, dir: path.join(scratch, 'a') }))
      .toEqual({ refused: '@tavya/cli@1.12.1 from npm does not match its integrity' });
    expect(await stage('npm', '1.12.1', { fetch: registry('1.12.1', built, { sums: `${'a'.repeat(64)}  tavya.mjs\n` }).fetch, dir: path.join(scratch, 'b') }))
      .toEqual({ refused: 'tavya.mjs of 1.12.1 does not match the release’s SHA256SUMS' });
    expect(await stage('npm', '1.12.1', { fetch: registry('1.12.1', built, { sums: '' }).fetch, dir: path.join(scratch, 'c') }))
      .toEqual({ refused: 'the release cli-v1.12.1 lists no tavya.mjs' });
    const liar = release('1.12.1', bundle('1.11.0'));
    expect(await stage('npm', '1.12.1', { fetch: registry('1.12.1', liar).fetch, dir: path.join(scratch, 'd') }))
      .toEqual({ refused: '1.12.1 answered “1.11.0” to --version' });
    for (const name of ['a', 'b', 'c', 'd']) expect(kept('npm', path.join(scratch, name))).toBeUndefined();
    expect(await stage('npm', '../1.0.0', { fetch: registry('1.12.1').fetch, dir: path.join(scratch, 'e') })).toEqual({ refused: 'not a version: ../1.0.0' });
  });
});

describe('every command runs the newest kept version', () => {
  it('delegates with its arguments and exit code; not to an older one, not twice, not when turned off', async () => {
    const dir = path.join(scratch, 'run');
    await stage('npm', '1.12.0', { fetch: registry('1.12.0').fetch, dir });
    const out = path.join(scratch, 'out.json');
    const env = { ...process.env, TAVYA_VERSIONS_DIR: dir, TAVYA_TEST_OUT: out };
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      expect(await delegate('1.11.3', 'npm', ['7', 'task', 'list'], env)).toBe(7);
      expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual({ version: '1.12.0', args: ['7', 'task', 'list'], kept: '1.12.0' });
      expect(delegate('1.12.0', 'npm', [], env)).toBeUndefined();
      expect(delegate('1.11.3', 'npm', [], { ...env, TAVYA_NO_DELEGATE: '1' })).toBeUndefined();
      expect(delegate('1.11.3', 'npm', [], { ...env, TAVYA_NO_AUTO_UPDATE: '1' })).toBeUndefined();
      expect(delegate('1.11.3', undefined, [], env)).toBeUndefined();
    } finally { process.env = saved; }
  });

  it('a relay it runs that moved on (RESTART_EXIT) is followed by the newer kept version', async () => {
    const dir = path.join(scratch, 'chain');
    const out = path.join(scratch, 'chain.json');
    const saved = { ...process.env };
    Object.assign(process.env, { TAVYA_VERSIONS_DIR: dir, TAVYA_TEST_OUT: out });
    try {
      // 1.12.0 stages 1.12.1 and ends as a relay moving on does; 1.12.1 then runs with the same arguments.
      const first = release('1.12.0', bundle('1.12.0', String(RESTART_EXIT), 2000));
      await stage('npm', '1.12.0', { fetch: registry('1.12.0', first).fetch, dir });
      const running = delegate('1.11.3', 'npm', ['relay']);
      await stage('npm', '1.12.1', { fetch: registry('1.12.1').fetch, dir });
      expect(await running).toBe(0);
      expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toMatchObject({ version: '1.12.1', args: ['relay'] });
    } finally { process.env = saved; }
  });
});

describe('the relay moves only while no agent uses it', () => {
  it('stages the newest, says so, and restarts once idle for long enough', async () => {
    const saved = { ...process.env };
    process.env.TAVYA_VERSIONS_DIR = path.join(scratch, 'relay');
    try {
      let idle = 0;
      const said: string[] = [];
      const restarts: string[] = [];
      const fake = registry('1.12.0');
      const stop = keepCurrent({ current: '1.11.3', how: 'npm', latest: async () => '1.12.0', idleFor: () => idle,
        restart: (next) => restarts.push(next.version), say: (line) => said.push(line),
        stageWith: (how, version) => stage(how, version, { fetch: fake.fetch }) });
      await expect.poll(() => said).toContain('tavya 1.12.0 is ready: this relay moves to it when no agent is using it.');
      expect(restarts).toEqual([]);
      idle = IDLE_BEFORE_RESTART_MS;
      // The next minute's look (here: wait for the timer rather than a minute) restarts it.
      const tick = keepCurrent({ current: '1.11.3', how: 'npm', latest: async () => '1.12.0', idleFor: () => idle,
        restart: (next) => restarts.push(next.version), say: (line) => said.push(line), stageWith: async () => ({ refused: 'not asked again' }) });
      await expect.poll(() => restarts).toEqual(['1.12.0']);
      stop(); tick();
    } finally { process.env = saved; }
  });
});
