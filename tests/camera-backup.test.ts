import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';

// Camera backup end to end (wiki features/project-files § Camera backup): the
// phone apps' own engines — Android's Java (mobile/android/app/src/main/java/io/tavya/app/backup)
// and iOS's Swift (mobile/ios/CameraBackupCore) — run as command-line programs
// against a real tavya: resumable (tus) uploads into Camera/<YYYY>/<MM>/ at the
// project's top level, nothing sent twice, an edited photo as a new version, a
// name clash, a full storage that stops backup, and a kill mid-upload that
// resumes without sending a part again. Each engine runs when its toolchain is
// here (javac; swift), else its cases are skipped with the reason.

const ROOT = path.resolve(__dirname, '..');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const DEC = Date.parse('2026-12-14T10:00:00Z');
const NOV = Date.parse('2026-11-02T08:00:00Z');
const MiB = 1024 * 1024;

type Result = { result: { state: string; done: number; total: number; skipped: number; reason: string | null }; sent: number; ms: number; peakHeap?: number; peakRss?: number };
type Engine = { name: string; why?: string; run(args: string[]): Promise<{ code: number; result?: Result }> };

function which(command: string, args = ['--version']): boolean {
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0;
}

const build = path.join(os.tmpdir(), `camera-backup-engines-${process.pid}`);
const javaHome = process.env.KARMAX_JAVA_HOME || process.env.JAVA_HOME;
const javac = javaHome && fs.existsSync(path.join(javaHome, 'bin', 'javac')) ? path.join(javaHome, 'bin', 'javac') : which('javac', ['-version']) ? 'javac' : '';
const java = javac ? (javac === 'javac' ? 'java' : path.join(javaHome!, 'bin', 'java')) : '';
const swift = process.env.KARMAX_SWIFT || (which('swift') ? 'swift' : '');

function spawn(command: string, args: string[]): Promise<{ code: number; result?: Result }> {
  return new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 64 * MiB }, (error, stdout, stderr) => {
      const lines = stdout.trim().split('\n').filter(Boolean);
      const last = lines.length ? JSON.parse(lines[lines.length - 1]!) : undefined;
      const code = error ? (typeof (error as any).code === 'number' ? (error as any).code : 1) : 0;
      if (code && code !== 137) process.stderr.write(`${command} failed (${code}):\n${stderr}\n${stdout}\n`);
      resolve({ code, result: last?.result ? last : undefined });
    });
  });
}

const engines: Engine[] = [];
beforeAll(() => {
  fs.mkdirSync(build, { recursive: true });
  const javaOut = path.join(build, 'java');
  if (javac) {
    const core = path.join(ROOT, 'mobile/android/app/src/main/java/io/tavya/app/backup');
    const files = [...fs.readdirSync(core).map((f) => path.join(core, f)), path.join(ROOT, 'mobile/android/app/src/test/java/io/tavya/app/backup/Cli.java')];
    const compiled = spawnSync(javac, ['-nowarn', '-d', javaOut, ...files], { encoding: 'utf8' });
    if (compiled.status !== 0) throw new Error(`javac failed: ${compiled.stderr}`);
    engines.push({ name: 'Android engine (Java)', run: (args) => spawn(java, ['-Xmx256m', '-cp', javaOut, 'io.tavya.app.backup.Cli', ...args]) });
  } else engines.push({ name: 'Android engine (Java)', why: 'no JDK (javac) here', run: async () => ({ code: -1 }) });
  if (swift) {
    const pkg = path.join(ROOT, 'mobile/ios/CameraBackupCore/cli');
    const built = spawnSync(swift, ['build', '-c', 'release', '--package-path', pkg, '--scratch-path', path.join(build, 'swift'), '--product', 'camera-backup-cli'], { encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`swift build failed: ${built.stderr}\n${built.stdout}`);
    const binary = path.join(build, 'swift', 'release', 'camera-backup-cli');
    engines.push({ name: 'iOS engine (Swift)', run: (args) => spawn(binary, args) });
  } else engines.push({ name: 'iOS engine (Swift)', why: 'no Swift toolchain here', run: async () => ({ code: -1 }) });
}, 900_000);
afterAll(() => fs.rmSync(build, { recursive: true, force: true }));

/** A project whose top level holds files (two repositories: neither is the root), a maintainer's token, and a quota we can fill. */
async function tavya() {
  const f = await projectFilesFixture(cleanups);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-backup-docs-'));
  cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
  sh(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'index.md'), '# Docs\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'docs');
  sh(path.join(f.remotes, f.owner), 'clone', '-q', '--bare', work, 'docs.git');
  const docs = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github', providerId: '3', owner: f.owner,
    name: 'docs', sshUrl: `git@github.com:${f.owner}/docs.git`, defaultBranch: 'main', private: true });
  await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: docs.id });
  // The organization's storage: a quota that `quota.full` fills (as managed storage's would be).
  const quota = { full: false };
  vi.spyOn(f.resources, 'storageLocationFor').mockResolvedValue('loc');
  vi.spyOn(f.store, 'storageLocationUsageForQuota').mockImplementation(async (_location, over) => {
    const value = { locationId: 'loc', retainedBytes: quota.full ? 2e12 : 0, quotaBytes: 1e12, availableBytes: quota.full ? 0 : 1e12 };
    over(value as any);
    return value as any;
  });
  const token = await f.tokenFor(capsOf('maintainer') as string[]);
  const api = async (route: string, init: RequestInit = {}) => {
    const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });
    return { status: response.status, body: response.headers.get('content-type')?.includes('json') ? await response.json() as any : await response.arrayBuffer() };
  };
  const names = async (folder: string) => ((await api(`/files?path=${encodeURIComponent(folder)}`)).body.entries ?? []).map((e: any) => e.name).sort();
  const raw = async (file: string) => Buffer.from((await api(`/files/raw?path=${encodeURIComponent(file)}`)).body as ArrayBuffer);
  return { ...f, quota, token, api, names, raw };
}

/** A phone: files and a manifest the CLI reads as its photo library. */
function phone() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-backup-phone-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assets: Array<{ key: string; file: string; name: string; created: number; video?: boolean }> = [];
  const save = () => fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(assets));
  const put = (key: string, name: string, created: number, bytes: Buffer, video = false) => {
    const file = `${key.replace(/[^a-z0-9]/gi, '_')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(path.join(dir, file), bytes);
    const at = assets.findIndex((a) => a.key === key);
    const asset = { key, file, name, created, video };
    if (at >= 0) assets[at] = asset; else assets.push(asset);
    save();
    return bytes;
  };
  save();
  return { dir, manifest: path.join(dir, 'manifest.json'), state: path.join(dir, 'state'), put };
}

async function backup(engine: Engine, t: Awaited<ReturnType<typeof tavya>>, p: ReturnType<typeof phone>, extra: string[] = []) {
  return engine.run([t.server.url, t.token, t.project.id, t.project.organizationId!, p.state, p.manifest, ...extra]);
}

describe('camera backup, end to end against a real tavya', () => {
  for (const index of [0, 1]) {
    const label = index === 0 ? 'Android engine (Java)' : 'iOS engine (Swift)';

    it(`${label}: originals into Camera/<YYYY>/<MM>/ through resumable uploads, each once; an edit is a new version; a taken name gets the asset's suffix`, async (context) => {
      const engine = engines[index]!;
      if (engine.why) return context.skip(engine.why);
      const t = await tavya();
      const p = phone();
      const heic = p.put('image:1', 'IMG_0001.HEIC', DEC, crypto.randomBytes(300_000));
      const jpeg = p.put('image:2', 'IMG_0002.JPG', NOV, crypto.randomBytes(120_000));
      // A Live Photo: its still and its video, side by side.
      const still = p.put('live:3/photo', 'IMG_0003.HEIC', DEC, crypto.randomBytes(200_000));
      const motion = p.put('live:3/video', 'IMG_0003.MOV', DEC, crypto.randomBytes(900_000), true);
      const video = p.put('video:4', 'VID_0004.MOV', DEC, crypto.randomBytes(20 * MiB + 17), true);

      const first = await backup(engine, t, p);
      expect(first.code).toBe(0);
      expect(first.result!.result).toMatchObject({ state: 'done', done: 5 });
      expect(await t.names('Camera/2026/12')).toEqual(['IMG_0001.HEIC', 'IMG_0003.HEIC', 'IMG_0003.MOV', 'VID_0004.MOV']);
      expect(await t.names('Camera/2026/11')).toEqual(['IMG_0002.JPG']);
      expect((await t.raw('Camera/2026/12/IMG_0001.HEIC')).equals(heic)).toBe(true);
      expect((await t.raw('Camera/2026/11/IMG_0002.JPG')).equals(jpeg)).toBe(true);
      expect((await t.raw('Camera/2026/12/IMG_0003.HEIC')).equals(still)).toBe(true);
      expect((await t.raw('Camera/2026/12/IMG_0003.MOV')).equals(motion)).toBe(true);
      expect((await t.raw('Camera/2026/12/VID_0004.MOV')).equals(video)).toBe(true);
      // Through resumable uploads, all used up.
      expect(Number((await t.store.db.prepare('SELECT COUNT(*) AS n FROM resumable_uploads').get() as any).n)).toBe(0);
      // At the top level, in the project's own Files data.
      expect(await t.names('')).toContain('Camera');

      // Again: nothing is sent.
      const again = await backup(engine, t, p);
      expect(again.result!.result).toMatchObject({ state: 'done', total: 0 });
      expect(again.result!.sent).toBe(0);

      // Edited on the phone: a new version of the same file.
      const edited = p.put('image:1', 'IMG_0001.HEIC', DEC, crypto.randomBytes(310_000));
      const third = await backup(engine, t, p);
      expect(third.result!.result).toMatchObject({ state: 'done', done: 1 });
      expect((await t.raw('Camera/2026/12/IMG_0001.HEIC')).equals(edited)).toBe(true);
      const versions = (await t.api(`/files/versions?path=${encodeURIComponent('Camera/2026/12/IMG_0001.HEIC')}`)).body.versions;
      expect(versions.map((v: any) => v.size)).toEqual([310_000, 300_000]);

      // Another device's IMG_0005.HEIC is there: this phone's own goes beside it, named after the asset.
      expect((await t.api('/files/changes', { method: 'POST', body: JSON.stringify({ changes: [{ op: 'write', path: 'Camera/2026/12/IMG_0005.HEIC', text: 'theirs', expect: null }] }) })).status).toBe(200);
      const ours = p.put('image:5', 'IMG_0005.HEIC', DEC, crypto.randomBytes(50_000));
      expect((await backup(engine, t, p)).result!.result).toMatchObject({ state: 'done', done: 1 });
      const suffix = crypto.createHash('sha256').update('image:5').digest('hex').slice(0, 6);
      expect((await t.raw(`Camera/2026/12/IMG_0005 (${suffix}).HEIC`)).equals(ours)).toBe(true);
      expect((await t.raw('Camera/2026/12/IMG_0005.HEIC')).toString()).toBe('theirs');
    }, 300_000);

    it(`${label}: killed after tavya wrote its files but before it heard so, it adopts them: nothing sent twice, no renamed copies`, async (context) => {
      const engine = engines[index]!;
      if (engine.why) return context.skip(engine.why);
      const t = await tavya();
      const p = phone();
      const a = p.put('image:1', 'IMG_0001.HEIC', DEC, crypto.randomBytes(300_000));
      const b = p.put('image:2', 'IMG_0002.HEIC', DEC, crypto.randomBytes(200_000));
      expect((await backup(engine, t, p, ['--exit-after-commit'])).code).toBe(137);
      expect(await t.names('Camera/2026/12')).toEqual(['IMG_0001.HEIC', 'IMG_0002.HEIC']);
      const again = await backup(engine, t, p);
      expect(again.result!.result).toMatchObject({ state: 'done', done: 2 });
      expect(again.result!.sent).toBe(0);
      expect(await t.names('Camera/2026/12')).toEqual(['IMG_0001.HEIC', 'IMG_0002.HEIC']);
      expect((await t.raw('Camera/2026/12/IMG_0001.HEIC')).equals(a)).toBe(true);
      expect((await t.raw('Camera/2026/12/IMG_0002.HEIC')).equals(b)).toBe(true);
      const versions = (await t.api(`/files/versions?path=${encodeURIComponent('Camera/2026/12/IMG_0001.HEIC')}`)).body.versions;
      expect(versions).toHaveLength(1);
    }, 300_000);

    it(`${label}: a full storage stops backup with its reason (no retry loop), and it goes on once there is room`, async (context) => {
      const engine = engines[index]!;
      if (engine.why) return context.skip(engine.why);
      const t = await tavya();
      const p = phone();
      p.put('image:1', 'IMG_0001.HEIC', DEC, crypto.randomBytes(50_000));
      expect((await backup(engine, t, p)).result!.result.state).toBe('done');
      t.quota.full = true;
      const photo = p.put('image:2', 'IMG_0002.HEIC', DEC, crypto.randomBytes(60_000));
      const stopped = await backup(engine, t, p);
      expect(stopped.result!.result).toMatchObject({ state: 'stopped', reason: 'storage-full' });
      expect(await t.names('Camera/2026/12')).toEqual(['IMG_0001.HEIC']);
      // Woken again at once: it waits for its time, asking tavya nothing.
      const calls = vi.mocked(t.store.storageLocationUsageForQuota).mock.calls.length;
      expect((await backup(engine, t, p)).result!.result).toMatchObject({ state: 'stopped', reason: 'storage-full' });
      expect(vi.mocked(t.store.storageLocationUsageForQuota).mock.calls.length).toBe(calls);
      // Room again; the person taps the status (a manual look): it goes on.
      t.quota.full = false;
      expect((await backup(engine, t, p, ['--manual'])).result!.result).toMatchObject({ state: 'done' });
      expect((await t.raw('Camera/2026/12/IMG_0002.HEIC')).equals(photo)).toBe(true);
    }, 300_000);

    it(`${label}: killed in the middle of a video, it resumes the same upload and sends at most one part again`, async (context) => {
      const engine = engines[index]!;
      if (engine.why) return context.skip(engine.why);
      const t = await tavya();
      const p = phone();
      const size = 30 * MiB + 5;
      const video = p.put('video:1', 'VID_0001.MP4', DEC, crypto.randomBytes(size), true);
      const killed = await backup(engine, t, p, ['--parallel', '1', '--exit-after-bytes', String(12 * MiB)]);
      expect(killed.code).toBe(137);
      expect(await t.names('Camera/2026/12')).toEqual([]);
      const open = await t.store.db.prepare('SELECT received FROM resumable_uploads').all() as Array<{ received: number }>;
      expect(open).toHaveLength(1);
      const received = Number(open[0]!.received);
      expect(received).toBeGreaterThanOrEqual(8 * MiB);
      const resumed = await backup(engine, t, p, ['--parallel', '1']);
      expect(resumed.result!.result).toMatchObject({ state: 'done', done: 1 });
      expect((await t.raw('Camera/2026/12/VID_0001.MP4')).equals(video)).toBe(true);
      // Sent before the kill (12 MiB) and after it, against the file's size: what went twice. The killed
      // part's bytes that reached tavya are kept; at most the first part after the restart goes again (when
      // the dead connection's last bytes land after the new run asked where it stands: 409, resync).
      const resent = 12 * MiB + resumed.result!.sent - size;
      expect(resent).toBeLessThanOrEqual(8 * MiB);
      console.log(`${label}: killed at 12 MiB of ${(size / MiB).toFixed(0)} MiB; tavya had ${(received / MiB).toFixed(2)} MiB; resumed sending ${(resumed.result!.sent / MiB).toFixed(2)} MiB (re-sent ${(resent / MiB).toFixed(2)} MiB)`);
    }, 300_000);
  }
});
