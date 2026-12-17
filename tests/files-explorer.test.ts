import { afterEach, describe, expect, it } from 'vitest';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { projectActivity } from '../src/store/file-activity.js';

// tavya in File Explorer against a real gateway, on a real Windows (desktop.yml's windows job; wiki features/project-files
// § Desktop sync (Windows)): `tavya-files.exe` (desktop/sync/windows, the Cloud Files layer over the desktop sync engine)
// adds the project as a sync root, its provider answers Windows' callbacks, and the file system is used as Explorer and
// apps use it — folders listed, files read (downloaded on open), pinned and unpinned (attrib +P / +U, what "Always keep on
// this device" and "Free up space" set), edited, renamed, deleted, in conflict with a change made in Files, and tavya's
// own changes reaching the placeholders. Removing it revokes its token and unregisters the sync root.
// Elsewhere (Linux, macOS) it skips; TAVYA_FILES_EXE names the build (CI), and a named build that is missing fails.

const exe = process.env.TAVYA_FILES_EXE ?? path.resolve('desktop/sync/target/release/tavya-files.exe');
const runs = process.platform === 'win32' && fs.existsSync(exe);
if (process.env.TAVYA_FILES_EXE && process.platform === 'win32' && !runs) throw new Error(`TAVYA_FILES_EXE names no build: ${exe}`);

// Every use of the sync root is asynchronous: Windows waits on the provider, whose engine asks the server running in
// this very process, so a synchronous call (readdirSync…) would block the server's answer until the callback times out.
const exists = (at: string) => fsp.access(at).then(() => true, () => false);

/** What the provider said (its log), added to a wait that runs out. */
let explain = () => '';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<T> {
  const started = Date.now();
  let last: unknown;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch (error) { last = error; }
    if (Date.now() - started > ms) throw new Error(`${what}: not within ${ms / 1000}s${last ? ` (${String(last)})` : ''}${explain()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Where the test stands (CI's log names the stage a slow or stuck run reached). */
const started = Date.now();
const stage = (what: string) => console.log(`[files-explorer +${((Date.now() - started) / 1000).toFixed(1)}s] ${what}`);

describe.skipIf(!runs)('tavya in File Explorer against a real server', () => {
  it('syncs a project through Cloud Files: list, open, pin, edit, rename, delete, conflict, tavya\'s changes, remove', async () => {
    stage('fixture: a gateway with a repository and data');
    const f = await projectFilesFixture(cleanups);
    stage('fixture ready');
    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-files-home-'));
    // In the user's profile, as real sync roots are: Windows won't look up one under the hidden AppData.
    const folders = fs.mkdtempSync(path.join(os.homedir(), 'tavya-files-folders-'));
    const env = { ...process.env, TAVYA_FILES_HOME: home, TAVYA_FILES_FOLDERS: folders };
    explain = () => { try { return `\nprovider.log:\n${fs.readFileSync(path.join(home, 'provider.log'), 'utf8').slice(-20_000)}`; } catch { return '\n(no provider.log)'; } };
    const helper = (args: string[], input = '') => new Promise<any>((resolve, reject) => {
      const child = execFile(exe, args, { env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }, (error, stdout, stderr) => {
        try { resolve(JSON.parse(String(stdout).trim().split('\n').pop()!)); } catch { reject(new Error(`${error?.message}\n${stdout}\n${stderr}`)); }
      });
      child.stdin!.end(input);
    });
    let provider: ChildProcess | undefined;
    cleanups.push(async () => {
      await helper(['uninstall']).catch(() => {});
      provider?.kill();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(folders, { recursive: true, force: true });
    });
    const state = (at: string) => helper(['state', at]);
    const server = async (where: string) => { const res = await f.get(where, token, true); return res.status === 200 ? Buffer.from(await res.arrayBuffer()).toString() : null; };
    const change = async (changes: unknown[]) => (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) })).status;
    const rows = async () => (await projectActivity(f.store.db, f.project.id, { place: f.data.id, limit: 500 })).rows as any[];

    stage('add the project');
    // Added as the app adds it: the token on stdin, a sync root and its folder; then the provider runs.
    const added = await helper(['add', '--project', f.project.id, '--name', 'Site Builder', '--server', f.server.url, '--device', 'Test PC'], token);
    expect(added.added).toBe(f.project.id);
    const root = added.folder as string;
    expect(path.dirname(root)).toBe(folders);
    provider = spawn(exe, ['run'], { env, stdio: 'ignore' });
    // Connected: Windows reaches the provider for this sync root (its log says why not, if it can't).
    const status = await until('the provider connects the sync root', async () => { const s = await helper(['status']); return s.roots?.[0]?.connected && s; })
      .catch((error) => { throw new Error(`${error.message}\nprovider.log:\n${fs.existsSync(path.join(home, 'provider.log')) ? fs.readFileSync(path.join(home, 'provider.log'), 'utf8') : '(none)'}`); });
    expect(status.roots).toEqual([expect.objectContaining({ projectId: f.project.id, name: 'Site Builder', folder: root })]);
    const at = (p: string) => path.join(root, ...p.split('/'));

    // The server's own answer for the data folder, timed (tells a slow server from a slow layer on this Windows).
    {
      const t = Date.now();
      const res = await fetch(`${f.server.url}/api/projects/${f.project.id}/files?path=site/data/raw&versions=1&limit=2000`, { headers: { authorization: `Bearer ${token}` } });
      stage(`the server lists site/data/raw: ${res.status} in ${Date.now() - t} ms: ${(await res.text()).slice(0, 300)}`);
    }
    stage('list folders');
    // Folders listed when opened (FETCH_PLACEHOLDERS): the data, and the repository only on the way to it.
    const providerLog = () => (fs.existsSync(path.join(home, 'provider.log')) ? fs.readFileSync(path.join(home, 'provider.log'), 'utf8') : '(no provider.log)');
    try {
      expect(await fsp.readdir(root)).toEqual(['site']);
      expect(await fsp.readdir(at('site'))).toEqual(['data']);
      expect((await fsp.readdir(at('site/data/raw'))).sort()).toEqual(['big.bin', 'pages']);
    } catch (error) { throw new Error(`${(error as Error).message}\nprovider.log:\n${providerLog()}`); }
    expect(await state(at('site/data/raw/big.bin'))).toMatchObject({ placeholder: true, inSync: true, offline: true });

    stage('open a file');
    // Opened: downloaded (FETCH_DATA, by range), the bytes Files has.
    const big = f.corpus.find((c) => c.path === 'big.bin')!.data;
    expect((await fsp.readFile(at('site/data/raw/big.bin'))).equals(big)).toBe(true);
    // Windows marks the file fully on disk once its transfers settle, a moment after the read returns.
    await until('downloaded', async () => { const st = await state(at('site/data/raw/big.bin')); return st.offline === false && st.inSync === true; });

    stage('pin and unpin');
    // Always keep on this device / Free up space: Windows' pin states, which the provider follows.
    await fsp.readdir(at('site/data/raw/pages'));
    await new Promise<void>((resolve, reject) => execFile('attrib', ['+P', at('site/data/raw/pages/a.txt')], (e) => (e ? reject(e) : resolve())));
    await until('pinned and downloaded', async () => (await state(at('site/data/raw/pages/a.txt'))).offline === false);
    await new Promise<void>((resolve, reject) => execFile('attrib', ['-P', '+U', at('site/data/raw/big.bin')], (e) => (e ? reject(e) : resolve())));
    await until('freed', async () => (await state(at('site/data/raw/big.bin'))).offline === true);

    stage('edit');
    // An edit: uploaded with expect = the version it started from, logged as a sync client's.
    await fsp.writeFile(at('site/data/raw/pages/a.txt'), 'alpha, edited on Windows\n');
    await until('the edit on tavya', async () => (await server('site/data/raw/pages/a.txt')) === 'alpha, edited on Windows\n');
    await until('logged via sync', async () => (await rows()).some((r) => r.path === 'pages/a.txt' && r.via === 'sync'));

    stage('rename');
    // A rename keeps the item: a move in Files' log, not a delete and a new file.
    const id = (await state(at('site/data/raw/pages/b.csv'))).id;
    await fsp.rename(at('site/data/raw/pages/b.csv'), at('site/data/raw/pages/renamed.csv'));
    expect(await server('site/data/raw/pages/renamed.csv')).toBe('x,y\n1,2\n');
    expect(await server('site/data/raw/pages/b.csv')).toBe(null);
    expect((await state(at('site/data/raw/pages/renamed.csv'))).id).toBe(id);
    expect((await rows()).some((r) => r.op === 'move' && r.path === 'pages/renamed.csv')).toBe(true);

    stage('new file and folder');
    // A new file and folder made here.
    await fsp.mkdir(at('site/data/raw/notes'));
    await fsp.writeFile(at('site/data/raw/notes/today.txt'), 'made on Windows');
    await until('uploaded', async () => (await server('site/data/raw/notes/today.txt')) === 'made on Windows');

    stage('delete');
    // A delete goes to tavya's Trash.
    await fsp.unlink(at('site/data/raw/pages/renamed.csv'));
    await until('deleted on tavya', async () => (await f.get('site/data/raw/pages/renamed.csv', token, true)).status === 404);
    const trash = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/trash`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(JSON.stringify(trash)).toContain('renamed.csv');

    stage("tavya's change");
    // tavya's changes reach the placeholders (the app signals; the provider also reads the log every minute).
    expect(await change([{ op: 'write', path: 'site/data/raw/pages/from-web.txt', text: 'from the web' }])).toBe(200);
    await helper(['signal']);
    await until('the new file here', () => exists(at('site/data/raw/pages/from-web.txt')));
    expect(await fsp.readFile(at('site/data/raw/pages/from-web.txt'), 'utf8')).toBe('from the web');

    stage('conflict');
    // A conflict keeps both: tavya's version at the file, this PC's edit beside it as name (conflict, <device>).ext.
    expect(await change([{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'changed in Files\n' }])).toBe(200);
    await fsp.writeFile(at('site/data/raw/pages/a.txt'), 'changed on this PC\n');
    await until('the conflict copy on tavya', async () => (await server('site/data/raw/pages/a (conflict, Test PC).txt')) === 'changed on this PC\n');
    await until('the copy here', () => exists(at('site/data/raw/pages/a (conflict, Test PC).txt')));
    await until('tavya\'s version here', async () => (await fsp.readFile(at('site/data/raw/pages/a.txt'), 'utf8')) === 'changed in Files\n');

    stage('remove');
    // Removed: the sync root and its folder gone, the token revoked at tavya (RFC 7009; this fixture's token is a
    // test principal's, so only the request is checked here: the console's Files-only token is what the app revokes).
    const removed = await helper(['remove', '--project', f.project.id]);
    expect(removed).toMatchObject({ removed: f.project.id });
    expect(typeof removed.revoked).toBe('boolean');
    expect(fs.existsSync(root)).toBe(false);
    expect((await helper(['status'])).roots).toEqual([]);
    expect((await helper(['registered'])).some((r: any) => r.folder === root)).toBe(false);
  }, 300_000);
});
