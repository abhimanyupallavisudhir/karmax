import { afterEach, expect, it } from 'vitest';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { projectFolder } from '../src/domain/dav.js';

/**
 * WebDAV interoperability (wiki features/project-files § WebDAV): the litmus
 * suite (basic, copymove, props, locks, http) and rclone (pinned: copy, sync,
 * check, lsjson, mount where FUSE works) against a real gateway over Files'
 * real Git and restic data. The tools come from `KARMAX_LITMUS` / `KARMAX_RCLONE`
 * (or PATH); CI's webdav-interop job builds litmus 0.13 and downloads rclone
 * v1.69.1. Without them each part says it is skipped and why.
 * `WEBDAV_INTEROP_REPORT=<file>` writes the results per group.
 */

const run = promisify(execFile);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function tool(env: string, name: string): string | undefined {
  const named = process.env[env];
  if (named && fs.existsSync(named)) return named;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  return undefined;
}

const report: Record<string, unknown> = {};
const writeReport = () => { if (process.env.WEBDAV_INTEROP_REPORT) fs.writeFileSync(process.env.WEBDAV_INTEROP_REPORT, `${JSON.stringify(report, null, 2)}\n`); };

async function fixture() {
  const f = await projectFilesFixture(cleanups);
  const token = await f.tokenFor(capsOf('maintainer') as string[]);
  const organization = (await (await fetch(`${f.server.url}/api/organizations`, { headers: { authorization: `Bearer ${token}` } })).json() as any[])[0];
  const project = (await (await fetch(`${f.server.url}/api/projects`, { headers: { authorization: `Bearer ${token}` } })).json() as any[])[0];
  return { ...f, token, base: `${f.server.url}/dav/${organization.slug}/${projectFolder(project.name)}` };
}

/** litmus's summary lines: <- summary for `basic': of 16 tests run: 16 passed, 0 failed. 100.0% */
function litmusGroups(output: string): Record<string, { run: number; passed: number; failed: number }> {
  const groups: Record<string, { run: number; passed: number; failed: number }> = {};
  for (const match of output.matchAll(/<- summary for [`'](\w+)': of (\d+) tests run: (\d+) passed, (\d+) failed/g))
    groups[match[1]!] = { run: Number(match[2]), passed: Number(match[3]), failed: Number(match[4]) };
  return groups;
}

it('passes the litmus suite: basic, copymove, props, locks, http', async (context) => {
  const litmus = tool('KARMAX_LITMUS', 'litmus');
  if (!litmus) { report.litmus = 'skipped: no litmus binary (KARMAX_LITMUS)'; writeReport(); return context.skip(); }
  const f = await fixture();
  // Into the data (versioned, per-file writes) and into Git: litmus makes its own litmus/ folder in each.
  const results: Record<string, unknown> = {};
  for (const [where, at] of [['data', 'site/data/raw'], ['git', 'site/docs']] as const) {
    // A build directory works as well as an installed litmus (its test programs and htdocs beside the script).
    const home = path.dirname(litmus);
    const local = fs.existsSync(path.join(home, 'basic')) ? { TESTROOT: home, HTDOCS: path.join(home, 'htdocs') } : {};
    const { stdout, stderr } = await run(litmus, ['-k', `${f.base}/${at}/`, 'tavya', f.token], { cwd: os.tmpdir(), timeout: 600_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...local, TESTS: 'basic copymove props locks http' } }).catch((error) => error as { stdout: string; stderr: string });
    const output = `${stdout}${stderr}`;
    const groups = litmusGroups(output);
    const warnings = [...output.matchAll(/WARNING: ([^\n]+)/g)].map((match) => match[1]!);
    const failures = [...output.matchAll(/^\s*\d+\.\s+(\S+)\.+\s*FAIL\s*\(([^\n]*)\)/gm)].map((match) => `${match[1]}: ${match[2]}`);
    results[where] = { groups, failures, warnings };
    expect([where, Object.keys(groups).sort()]).toEqual([where, ['basic', 'copymove', 'http', 'locks', 'props']]);
    for (const [group, counts] of Object.entries(groups)) expect([where, group, counts.failed, failures]).toEqual([where, group, 0, []]);
    expect([where, warnings]).toEqual([where, []]);
  }
  report.litmus = { version: '0.13', ...results };
  writeReport();
}, 900_000);

it('works with rclone: copy, sync, check, lsjson, and mount where FUSE works', async (context) => {
  const rclone = tool('KARMAX_RCLONE', 'rclone');
  if (!rclone) { report.rclone = 'skipped: no rclone binary (KARMAX_RCLONE)'; writeReport(); return context.skip(); }
  const f = await fixture();
  const version = (await run(rclone, ['version'])).stdout.split('\n')[0];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-rclone-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pass = (await run(rclone, ['obscure', f.token])).stdout.trim();
  const config = path.join(dir, 'rclone.conf');
  fs.writeFileSync(config, `[tavya]\ntype = webdav\nurl = ${f.base}\nvendor = other\nuser = me\npass = ${pass}\n`);
  const rc = (...args: string[]) => run(rclone, ['--config', config, '--low-level-retries', '2', ...args], { timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
  // A folder of small and larger files, nested.
  const local = path.join(dir, 'local');
  const files: Record<string, Buffer> = {};
  for (let i = 0; i < 40; i++) files[`notes/n${i}.txt`] = Buffer.from(`note ${i}\n`);
  files['media/clip.bin'] = crypto.randomBytes(20 * 1024 * 1024);
  files['media/photo.jpg'] = crypto.randomBytes(300_000);
  files['a b/c#d.txt'] = Buffer.from('odd names\n');
  for (const [name, bytes] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(local, name)), { recursive: true }); fs.writeFileSync(path.join(local, name), bytes); }
  const results: Record<string, string> = {};
  const step = async (name: string, work: () => Promise<void>) => {
    try { await work(); results[name] = 'pass'; }
    catch (error) { results[name] = `fail: ${(error as { stderr?: string }).stderr?.slice(-400) ?? String(error)}`; }
  };
  await step('copy', async () => { await rc('copy', local, 'tavya:site/data/raw/rc'); });
  await step('check', async () => { await rc('check', local, 'tavya:site/data/raw/rc', '--size-only'); });
  await step('lsjson', async () => {
    const listed = JSON.parse((await rc('lsjson', '-R', 'tavya:site/data/raw/rc')).stdout) as Array<{ Path: string; Size: number; IsDir: boolean }>;
    expect(listed.filter((entry) => !entry.IsDir).map((entry) => entry.Path).sort()).toEqual(Object.keys(files).sort());
    expect(listed.find((entry) => entry.Path === 'media/clip.bin')!.Size).toBe(20 * 1024 * 1024);
  });
  await step('sync', async () => {
    fs.rmSync(path.join(local, 'notes/n0.txt'));
    fs.writeFileSync(path.join(local, 'notes/n1.txt'), 'changed note\n');
    fs.writeFileSync(path.join(local, 'notes/new.txt'), 'new\n');
    await rc('sync', local, 'tavya:site/data/raw/rc');
    await rc('check', local, 'tavya:site/data/raw/rc', '--size-only');
    expect(await (await f.get('site/data/raw/rc/notes/n1.txt', f.token, true)).text()).toBe('changed note\n');
    expect((await f.get('site/data/raw/rc/notes/n0.txt', f.token, true)).status).toBe(404);
  });
  await step('copy back (download) and compare bytes', async () => {
    const back = path.join(dir, 'back');
    await rc('copy', 'tavya:site/data/raw/rc', back);
    for (const name of ['media/clip.bin', 'a b/c#d.txt']) expect(fs.readFileSync(path.join(back, name)).equals(fs.readFileSync(path.join(local, name)))).toBe(true);
  });
  // A mount, where this machine has FUSE (rclone mount --vfs-cache-mode full, as the wiki tells Linux desktops).
  if (fs.existsSync('/dev/fuse') && (tool('KARMAX_FUSERMOUNT', 'fusermount3') || tool('KARMAX_FUSERMOUNT', 'fusermount'))) {
    await step('mount', async () => {
      const mountpoint = path.join(dir, 'mnt');
      fs.mkdirSync(mountpoint);
      cleanups.push(() => run(tool('KARMAX_FUSERMOUNT', 'fusermount3') ?? 'fusermount', ['-uz', mountpoint]).then(() => undefined, () => undefined));
      const child: ChildProcess = spawn(rclone, ['--config', config, 'mount', 'tavya:site/data/raw', mountpoint, '--vfs-cache-mode', 'full',
        '--cache-dir', path.join(dir, 'cache'), '--dir-cache-time', '1s'], { stdio: 'ignore' });
      try {
        const until = Date.now() + 20_000;
        // Never a synchronous call on the mount: the gateway answering rclone runs in this process.
        const exists = (at: string) => fs.promises.access(at).then(() => true, () => false);
        while (!(await exists(path.join(mountpoint, 'rc')))) { if (Date.now() > until) throw new Error('the mount did not appear'); await new Promise((r) => setTimeout(r, 200)); }
        expect(await fs.promises.readFile(path.join(mountpoint, 'rc/notes/n1.txt'), 'utf8')).toBe('changed note\n');
        await fs.promises.writeFile(path.join(mountpoint, 'rc/from-mount.txt'), 'written through the mount\n');
        // The VFS cache uploads on close, after a moment.
        const written = Date.now() + 30_000;
        while ((await f.get('site/data/raw/rc/from-mount.txt', f.token, true)).status !== 200) { if (Date.now() > written) throw new Error('never uploaded'); await new Promise((r) => setTimeout(r, 500)); }
        expect(await (await f.get('site/data/raw/rc/from-mount.txt', f.token, true)).text()).toBe('written through the mount\n');
      } finally {
        await run(tool('KARMAX_FUSERMOUNT', 'fusermount3') ?? 'fusermount', ['-u', mountpoint]).catch(() => undefined);
        child.kill('SIGTERM');
      }
    });
  } else results.mount = 'skipped: no FUSE here';
  report.rclone = { version, ...results };
  writeReport();
  for (const [name, result] of Object.entries(results)) if (!result.startsWith('skipped')) expect([name, result]).toEqual([name, 'pass']);
}, 900_000);
