import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { projectActivity } from '../src/store/file-activity.js';

// The desktop apps' sync engine (desktop/sync, Rust; wiki planned/files-drive P4-2, "Sync engine
// boundary") against a real gateway: its `tavya-sync` CLI lists, downloads, uploads (one request
// and resumable), renames, deletes into Trash and keeps both on a conflict, through Files' own
// API. The macOS File Provider extension calls the same engine. Needs the CLI built
// (`cargo build --release -p tavya-sync-cli` in desktop/sync; ci.yml does on one shard) — skipped without it.

const cli = process.env.TAVYA_SYNC_CLI ?? path.resolve('desktop/sync/target/release/tavya-sync');
const built = fs.existsSync(cli);
// Named (CI builds it for this run): never skipped silently.
if (process.env.TAVYA_SYNC_CLI && !built) throw new Error(`TAVYA_SYNC_CLI names no engine: ${cli}`);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const f = await projectFilesFixture(cleanups);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-sync-state-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-sync-work-'));
  cleanups.push(() => { fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); });
  /** One engine command, as the Mac would run it; its JSON answer. */
  const sync = (args: string[], options: { token?: string; env?: Record<string, string> } = {}) => new Promise<any>((resolve, reject) => {
    execFile(cli, ['--server', f.server.url, '--project', f.project.id, '--state', state, '--device', 'Test Mac', ...args],
      { env: { ...process.env, TAVYA_TOKEN: options.token ?? maintainer, ...options.env }, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`${error?.message ?? ''}\n${stdout}\n${stderr}`)); }
      });
  });
  const file = (name: string, bytes: Buffer | string) => { const at = path.join(work, name); fs.writeFileSync(at, bytes); return at; };
  const change = async (changes: unknown[]) => (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
    headers: { authorization: `Bearer ${maintainer}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) })).status;
  const read = async (where: string) => Buffer.from(await (await f.get(where, maintainer, true)).arrayBuffer());
  const rows = async () => (await projectActivity(f.store.db, f.project.id, { place: f.data.id, limit: 500 })).rows;
  return { ...f, maintainer, sync, file, change, read, rows, work };
}

const names = (items: any[]) => items.map((item) => item.name).sort();

describe.skipIf(!built)('the sync engine against a real server', () => {
  it('shows the project\'s data (repositories and the wiki only on the way to it), downloads by range, and follows the log', async () => {
    const f = await fixture();
    // The fixture has no top-level data: the top level holds only the repository that data is mounted in.
    expect(names(await f.sync(['ls', '']))).toEqual(['site']);
    expect(names(await f.sync(['ls', 'site']))).toEqual(['data']);
    const raw = await f.sync(['ls', 'site/data/raw']);
    expect(names(raw)).toEqual(['big.bin', 'pages']);
    const site = await f.sync(['stat', 'site']);
    expect(site.capabilities).toEqual({ read: true, write: false, add: false, rename: false, delete: false });
    const big = raw.find((item: any) => item.name === 'big.bin');
    expect(big.capabilities).toMatchObject({ write: true, rename: true, delete: true });
    // Contents: the bytes, at the version Files gives the file.
    const out = path.join(f.work, 'big.out');
    const got = await f.sync(['get', 'site/data/raw/big.bin', out]);
    expect(fs.readFileSync(out).equals(f.corpus.find((c) => c.path === 'big.bin')!.data)).toBe(true);
    expect(got.version).toBe((await (await f.get('site/data/raw/big.bin', f.maintainer)).json()).version);
    const part = path.join(f.work, 'part.out');
    expect(await f.sync(['range', 'site/data/raw/big.bin', '1000', '50', part])).toMatchObject({ size: 300_000 });
    expect(fs.readFileSync(part).subarray(1000).equals(f.corpus.find((c) => c.path === 'big.bin')!.data.subarray(1000, 1050))).toBe(true);

    // Someone changes things in Files: the engine learns it from the log, and a rename keeps the item's id.
    const pages = await f.sync(['ls', 'site/data/raw/pages']);
    const before = Object.fromEntries(pages.map((item: any) => [item.name, item.id]));
    expect(await f.change([{ op: 'move', from: 'site/data/raw/pages/b.csv', to: 'site/data/raw/pages/renamed.csv' },
      { op: 'write', path: 'site/data/raw/pages/a.txt', text: 'alpha, from the web\n' }])).toBe(200);
    expect(await f.change([{ op: 'delete', path: 'site/data/raw/big.bin' }])).toBe(200);
    const anchor = await f.sync(['anchor']);
    const pulled = await f.sync(['pull']);
    expect(pulled).toMatchObject({ changed: true, relisted: 0 });
    const changes = await f.sync(['changes', anchor]);
    const renamed = changes.updated.find((item: any) => item.name === 'renamed.csv');
    expect(renamed.id).toBe(before['b.csv']);
    expect(changes.updated.find((item: any) => item.name === 'a.txt')).toMatchObject({ id: before['a.txt'], size: 'alpha, from the web\n'.length });
    expect(changes.deleted).toEqual([big.id]);
  });

  it('uploads new files (in one request and resumable), keeps both on a conflict, renames, deletes into Trash, logged as sync', async () => {
    const f = await fixture();
    await f.sync(['ls', 'site/data/raw/pages']);
    // A new small file.
    const made = await f.sync(['put', 'site/data/raw/pages/new.txt', f.file('new.txt', 'from the Mac\n')]);
    expect(made.item).toMatchObject({ name: 'new.txt', version: (await (await f.get('site/data/raw/pages/new.txt', f.maintainer)).json()).version });
    expect((await f.read('site/data/raw/pages/new.txt')).toString()).toBe('from the Mac\n');
    // A big one goes resumable (tus), in parts.
    const bytes = crypto.randomBytes(40 * 1024 * 1024 + 123);
    const large = await f.sync(['put', 'site/data/raw/pages/video.mov', f.file('video.mov', bytes)]);
    expect(large.item.size).toBe(bytes.length);
    expect(crypto.createHash('sha256').update(await f.read('site/data/raw/pages/video.mov')).digest('hex')).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    // An edit from the version it started from.
    const before = (await (await f.get('site/data/raw/pages/a.txt', f.maintainer)).json()).version;
    const edited = await f.sync(['put', 'site/data/raw/pages/a.txt', f.file('a1.txt', 'alpha, edited on the Mac\n')]);
    expect(edited.conflictCopy).toBeNull();
    // The same bytes again from the version before (the answer to a save was lost, and the OS tries again): ours, no copy.
    const again = await f.sync(['put', 'site/data/raw/pages/a.txt', f.file('a1-again.txt', 'alpha, edited on the Mac\n')], { env: { TAVYA_BASE_VERSION: before } });
    expect(again.conflictCopy).toBeNull();
    expect(again.item.version).toBe(edited.item.version);
    // Someone else changed it meanwhile: both kept, the Mac's beside it.
    expect(await f.change([{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'theirs\n' }])).toBe(200);
    const raced = await f.sync(['put', 'site/data/raw/pages/a.txt', f.file('a2.txt', 'ours\n')], { env: { TAVYA_BASE_VERSION: edited.item.version } });
    expect(raced.conflictCopy).toMatchObject({ name: 'a (conflict, Test Mac).txt' });
    expect((await f.read('site/data/raw/pages/a.txt')).toString()).toBe('theirs\n');
    expect((await f.read('site/data/raw/pages/a (conflict, Test Mac).txt')).toString()).toBe('ours\n');
    // Rename keeps the id; delete goes to Trash.
    const moved = await f.sync(['mv', 'site/data/raw/pages/new.txt', 'site/data/raw/new-name.txt']);
    expect(moved.id).toBe(made.item.id);
    expect((await f.read('site/data/raw/new-name.txt')).toString()).toBe('from the Mac\n');
    // Changed on tavya since the engine saw it: tavya refuses the delete (the version it names is not the file's).
    expect(await f.change([{ op: 'write', path: 'site/data/raw/new-name.txt', text: 'changed on tavya\n' }])).toBe(200);
    expect(await f.sync(['rm', 'site/data/raw/new-name.txt'], { env: { TAVYA_BASE_VERSION: moved.version } })).toMatchObject({ error: 'deletion-rejected' });
    expect((await f.read('site/data/raw/new-name.txt')).toString()).toBe('changed on tavya\n');
    expect(await f.sync(['rm', 'site/data/raw/new-name.txt'])).toEqual({ deleted: 'site/data/raw/new-name.txt' });
    const trash = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/trash`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any;
    expect(JSON.stringify(trash)).toContain('new-name.txt');
    // A folder: deleted as the engine last read the log (it sends where it read to; tavya refuses if anything landed inside since).
    await f.sync(['ls', 'site/data/raw/pages']);
    expect(await f.sync(['rm', 'site/data/raw/pages'])).toEqual({ deleted: 'site/data/raw/pages' });
    expect((await f.get('site/data/raw/pages', f.maintainer)).status).toBe(404);
    // Every write the engine made is logged as a sync client's.
    const synced = (await f.rows()).filter((row) => row.via === 'sync').map((row) => row.path);
    expect(synced).toEqual(expect.arrayContaining(['pages/new.txt', 'pages/video.mov', 'pages/a (conflict, Test Mac).txt', 'new-name.txt', 'pages']));
  });

  it('reads its own changes back from the log as its own: a rename keeps its item, a name used again stays', async () => {
    const f = await fixture();
    await f.sync(['ls', 'site/data/raw/pages']);
    const anchor = await f.sync(['anchor']);
    const made = await f.sync(['put', 'site/data/raw/pages/new.txt', f.file('new.txt', 'from the Mac\n')]);
    const moved = await f.sync(['mv', 'site/data/raw/pages/new.txt', 'site/data/raw/pages/renamed.txt']);
    await f.sync(['put', 'site/data/raw/pages/gone.txt', f.file('gone.txt', 'brief\n')]);
    await f.sync(['rm', 'site/data/raw/pages/gone.txt']);
    const again = await f.sync(['put', 'site/data/raw/pages/gone.txt', f.file('back.txt', 'back\n')]);
    const before = await f.sync(['changes', anchor]);
    // The log holds all five; read back, none acts again.
    expect(await f.sync(['pull'])).toMatchObject({ applied: expect.any(Number), relisted: 0 });
    const names = (await f.sync(['ls', 'site/data/raw/pages'])).map((item: any) => `${item.name} ${item.id}`);
    expect(names).toEqual(expect.arrayContaining([`renamed.txt ${made.item.id}`, `gone.txt ${again.item.id}`]));
    expect(names.some((name: string) => name.startsWith('new.txt '))).toBe(false);
    expect(moved.id).toBe(made.item.id);
    const after = await f.sync(['changes', anchor]);
    expect(after.updated.map((item: any) => item.id).sort()).toEqual(before.updated.map((item: any) => item.id).sort());
    expect(after.deleted).toEqual(before.deleted);
  });

  it('refuses clearly without write access or a token, and never shows another project', async () => {
    const f = await fixture();
    const viewer = f.viewer;
    const listed = await f.sync(['ls', 'site/data/raw/pages'], { token: viewer });
    expect(listed.every((item: any) => !item.capabilities.write && !item.capabilities.delete)).toBe(true);
    expect(await f.sync(['put', 'site/data/raw/pages/x.txt', f.file('x.txt', 'x')], { token: viewer })).toMatchObject({ error: 'read-only' });
    expect(await f.sync(['pull'], { token: 'tvp_not-a-token' })).toMatchObject({ error: 'not-authenticated' });
    // A token of another project sees nothing of this one (404, as for a stranger).
    const other = await f.store.createProject('Elsewhere');
    const stranger = (await f.tokens.mintPrincipal('user:bob', capsOf('maintainer') as string[], other.id)).token;
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-sync-other-'));
    cleanups.push(() => fs.rmSync(state, { recursive: true, force: true }));
    const answer = await new Promise<any>((resolve) => execFile(cli, ['--server', f.server.url, '--project', f.project.id, '--state', state, 'ls', ''],
      { env: { ...process.env, TAVYA_TOKEN: stranger } }, (_e, stdout) => resolve(JSON.parse(stdout))));
    expect(answer.error).toMatch(/not-found|read-only|failed/);
  });
});
