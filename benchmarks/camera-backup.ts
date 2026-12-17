/** Camera backup at a phone's scale (wiki features/project-files § Camera backup; planned/files-drive F2).
 *
 * The phone apps' own engines — Android's Java and iOS's Swift, the code the
 * apps ship (built by tests/camera-backup.test.ts's recipe) — against a real
 * tavya in this process (SQLite, a real restic repository, the gateway on
 * loopback: a "fast link"):
 *
 * 1. 1,000 photos of 2–3 MB (≈2.4 GiB, random bytes as HEIC/JPEG are: they do
 *    not compress), three uploads at a time as the apps send them: wall time,
 *    photos/s, MiB/s, the client's peak memory (Java heap / Swift resident) and
 *    the server process's peak resident memory.
 * 2. The same 1,000 again with nothing changed: what a run costs when there is
 *    nothing to do (no request is made).
 * 3. A 200 MiB video, the process killed abruptly 100 MiB in, then resumed:
 *    how much went twice.
 *
 * Usage: tsx benchmarks/camera-backup.ts [--photos 1000] [--engines java,swift] [--out benchmarks/results/camera-backup-<date>.json]
 * Needs a JDK (JAVA_HOME or javac on PATH) and/or Swift (KARMAX_SWIFT or swift on PATH). */
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture, sh } from '../tests/helpers/project-files-fixture.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const PHOTOS = Number(arg('--photos') ?? 1000);
const ENGINES = (arg('--engines') ?? 'java,swift').split(',');
const OUT = arg('--out') ?? `benchmarks/results/camera-backup-${new Date().toISOString().slice(0, 10)}.json`;
const ROOT = path.resolve(import.meta.dirname, '..');
const MiB = 1024 * 1024;
const DEC = Date.parse('2026-12-14T10:00:00Z');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-backup-bench-'));
const javaHome = process.env.KARMAX_JAVA_HOME || process.env.JAVA_HOME;
const javac = javaHome ? path.join(javaHome, 'bin', 'javac') : 'javac';
const java = javaHome ? path.join(javaHome, 'bin', 'java') : 'java';
const swift = process.env.KARMAX_SWIFT || 'swift';

function build(engine: string): string[] {
  if (engine === 'java') {
    const out = path.join(work, 'java');
    const core = path.join(ROOT, 'mobile/android/app/src/main/java/io/tavya/app/backup');
    const files = [...fs.readdirSync(core).map((f) => path.join(core, f)), path.join(ROOT, 'mobile/android/app/src/test/java/io/tavya/app/backup/Cli.java')];
    const r = spawnSync(javac, ['-nowarn', '-d', out, ...files], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return [java, '-Xmx256m', '-cp', out, 'io.tavya.app.backup.Cli'];
  }
  const scratch = path.join(work, 'swift');
  const r = spawnSync(swift, ['build', '-c', 'release', '--package-path', path.join(ROOT, 'mobile/ios/CameraBackupCore/cli'), '--scratch-path', scratch], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr + r.stdout);
  return [path.join(scratch, 'release', 'camera-backup-cli')];
}

function run(command: string[], args: string[]): Promise<{ code: number; result?: any }> {
  return new Promise((resolve) => {
    execFile(command[0]!, [...command.slice(1), ...args], { maxBuffer: 256 * MiB }, (error, stdout) => {
      const lines = stdout.trim().split('\n').filter(Boolean);
      const last = lines.length ? JSON.parse(lines[lines.length - 1]!) : undefined;
      resolve({ code: error ? (typeof (error as any).code === 'number' ? (error as any).code : 1) : 0, result: last?.result ? last : undefined });
    });
  });
}

async function tavya(cleanups: Array<() => Promise<void> | void>) {
  const f = await projectFilesFixture(cleanups);
  const docs = fs.mkdtempSync(path.join(work, 'docs-'));
  sh(docs, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(docs, 'index.md'), '# Docs\n');
  sh(docs, 'add', '-A');
  sh(docs, 'commit', '-qm', 'docs');
  sh(path.join(f.remotes, f.owner), 'clone', '-q', '--bare', docs, 'docs.git');
  const repo = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github', providerId: '3', owner: f.owner,
    name: 'docs', sshUrl: `git@github.com:${f.owner}/docs.git`, defaultBranch: 'main', private: true });
  await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: repo.id });
  return { ...f, token: await f.tokenFor(capsOf('maintainer') as string[]) };
}

const results: any = { date: new Date().toISOString(), machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memoryGiB: Math.round(os.totalmem() / 2 ** 30) },
  photos: PHOTOS, link: 'loopback (client and server on one machine)', engines: {} };

for (const engine of ENGINES) {
  const cleanups: Array<() => Promise<void> | void> = [];
  try {
    const command = build(engine);
    const t = await tavya(cleanups);
    const phone = fs.mkdtempSync(path.join(work, 'phone-'));
    const assets: any[] = [];
    let bytes = 0;
    for (let i = 0; i < PHOTOS; i++) {
      const size = 2 * MiB + crypto.randomInt(0, MiB);
      const file = `p${i}`;
      fs.writeFileSync(path.join(phone, file), crypto.randomBytes(size));
      bytes += size;
      assets.push({ key: `image:${i}`, file, name: `IMG_${String(i).padStart(4, '0')}.HEIC`, created: DEC - i * 60_000 });
    }
    fs.writeFileSync(path.join(phone, 'manifest.json'), JSON.stringify(assets));
    const args = [t.server.url, t.token, t.project.id, t.project.organizationId!, path.join(phone, 'state'), path.join(phone, 'manifest.json')];
    let serverPeak = 0;
    const sampler = setInterval(() => { serverPeak = Math.max(serverPeak, process.memoryUsage().rss); }, 100);
    const serverBefore = process.memoryUsage().rss;
    const first = await run(command, args);
    clearInterval(sampler);
    if (!first.result || first.result.result.state !== 'done') throw new Error(`${engine}: ${JSON.stringify(first)}`);
    const again = await run(command, args);
    // A video killed half way, then resumed.
    const video = 200 * MiB;
    fs.writeFileSync(path.join(phone, 'video'), crypto.randomBytes(video));
    fs.writeFileSync(path.join(phone, 'manifest.json'), JSON.stringify([...assets, { key: 'video:1', file: 'video', name: 'VID_0001.MOV', created: DEC, video: true }]));
    const killed = await run(command, [...args, '--parallel', '1', '--exit-after-bytes', String(100 * MiB)]);
    const resumed = await run(command, [...args, '--parallel', '1']);
    const entry = {
      first: { ms: first.result.ms, photos: first.result.result.done, bytes, photosPerSecond: +(PHOTOS / (first.result.ms / 1000)).toFixed(1),
        mibPerSecond: +(bytes / MiB / (first.result.ms / 1000)).toFixed(1), clientPeakBytes: first.result.peakHeap ?? first.result.peakRss,
        clientMemory: first.result.peakHeap !== undefined ? 'Java heap in use (-Xmx256m)' : 'resident set', serverPeakRssBytes: serverPeak, serverRssBeforeBytes: serverBefore },
      nothingChanged: { ms: again.result?.ms, total: again.result?.result.total, sent: again.result?.sent },
      killResume: { videoBytes: video, killedAt: 100 * MiB, killedExit: killed.code, resumedSent: resumed.result?.sent, resumedState: resumed.result?.result.state,
        resentBytes: 100 * MiB + (resumed.result?.sent ?? 0) - video },
    };
    results.engines[engine] = entry;
    console.log(engine, JSON.stringify(entry, null, 2));
  } finally {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    for (const dir of fs.readdirSync(work)) if (dir.startsWith('phone-')) fs.rmSync(path.join(work, dir), { recursive: true, force: true });
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`);
fs.rmSync(work, { recursive: true, force: true });
console.log(`wrote ${OUT}`);
process.exit(0);
