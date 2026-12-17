/** tavya in File Explorer at realistic sizes, on a real Windows (wiki features/project-files § Desktop sync (Windows);
 * planned/files-drive P4-2): a real gateway with real restic data (tests/helpers/project-files-fixture.ts), the Cloud
 * Files provider `tavya-files.exe` (desktop/sync/windows) connected to its sync root, and the file system used as
 * Explorer and apps use it. What the Mac's numbers (benchmarks/files-sync-engine.ts) measure through the engine's CLI,
 * this measures through Windows itself: what a person waits for.
 *
 * Measured:
 *  - opening a folder of 100,000 files: the first listing (Windows asks the provider: FETCH_PLACEHOLDERS, every page of
 *    the engine's listing, then placeholders made in batches), and again (Windows alone);
 *  - 10,000 activity-log rows (one version of 10,000 new files in a folder already open here): from the signal until
 *    the 10,000 placeholders are there;
 *  - a 5 GiB file: the first 1 MiB read (FETCH_DATA for that range, plus read-ahead), 1 MiB at its end, 64 MiB at 1 GiB
 *    (the rate), and how much of the file is on disk afterwards (not the 5 GiB);
 *  - the provider's peak memory.
 *
 * Usage (Windows, after `cargo build --release -p tavya-cloud-files` in desktop/sync and the root `npm ci`):
 *   npx tsx benchmarks/files-explorer.ts [--files 100000] [--rows 10000] [--big-gib 5] [--out file.json] */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { capsOf, projectFilesFixture } from '../tests/helpers/project-files-fixture.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const FILES = Number(arg('--files') ?? 100_000);
const ROWS = Number(arg('--rows') ?? 10_000);
const BIG_GIB = Number(arg('--big-gib') ?? 5);
const out = arg('--out');
const exe = process.env.TAVYA_FILES_EXE ?? path.resolve('desktop/sync/target/release/tavya-files.exe');
const ms = (value: number) => Math.round(value * 10) / 10;
const log = (text: string) => process.stderr.write(`${text}\n`);

async function until(what: string, check: () => boolean | Promise<boolean>, limitMs = 600_000) {
  const started = performance.now();
  while (!(await check())) {
    if (performance.now() - started > limitMs) throw new Error(`${what}: not within ${limitMs / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return performance.now() - started;
}

/** A process's peak working set (MB), from Windows. */
function peakMb(pid: number): Promise<number | null> {
  return new Promise((resolve) => execFile('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).PeakWorkingSet64`], (error, stdout) =>
    resolve(error ? null : Math.round(Number(stdout.trim()) / 2 ** 20))));
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Windows only (Cloud Files)');
  if (!fs.existsSync(exe)) throw new Error(`build it first: cd desktop/sync && cargo build --release -p tavya-cloud-files (${exe})`);
  const cleanups: Array<() => Promise<void> | void> = [];
  const result: Record<string, unknown> = { at: new Date().toISOString(), host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB, ${os.release()}`,
    files: FILES, rows: ROWS, bigGiB: BIG_GIB };
  let provider: ChildProcess | undefined;
  try {
    const f = await projectFilesFixture(cleanups);
    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'explorer-bench-'));
    // Sync roots in the user's profile, as real ones are (not under the hidden AppData, where Windows won't look one up).
    const home = path.join(scratch, 'home'), folders = fs.mkdtempSync(path.join(os.homedir(), 'tavya-bench-'));
    const env = { ...process.env, TAVYA_FILES_HOME: home, TAVYA_FILES_FOLDERS: folders };
    const helper = (args: string[], input = '') => new Promise<any>((resolve, reject) => {
      const child = execFile(exe, args, { env, maxBuffer: 64 * 1024 * 1024, timeout: 300_000 }, (error, stdout, stderr) => {
        try { resolve(JSON.parse(String(stdout).trim().split('\n').pop()!)); } catch { reject(new Error(`${error?.message}\n${stdout}\n${stderr}`)); }
      });
      child.stdin!.end(input);
    });
    cleanups.push(async () => { await helper(['uninstall']).catch(() => {}); provider?.kill(); fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(folders, { recursive: true, force: true }); });

    // The data: a folder of 100,000 files and a 5 GiB file of distinct bytes (nothing dedupes), saved as a version.
    const source = path.join(scratch, 'import');
    fs.mkdirSync(path.join(source, 'big'), { recursive: true });
    for (let n = 0; n < FILES; n++) fs.writeFileSync(path.join(source, 'big', `IMG_${String(n).padStart(6, '0')}.jpg`), `photo ${n}`);
    const video = path.join(source, 'video.mov');
    const fd = fs.openSync(video, 'w');
    for (let written = 0; written < BIG_GIB * 2 ** 30; written += 64 * 2 ** 20) fs.writeSync(fd, crypto.randomBytes(Math.min(64 * 2 ** 20, BIG_GIB * 2 ** 30 - written)));
    fs.closeSync(fd);
    let started = performance.now();
    await f.resources.importDirectory(f.data.id, source);
    log(`imported ${FILES} files and ${BIG_GIB} GiB in ${ms(performance.now() - started)} ms`);
    fs.rmSync(source, { recursive: true, force: true });

    const added = await helper(['add', '--project', f.project.id, '--name', 'Bench', '--server', f.server.url, '--device', 'Bench PC'], token);
    provider = spawn(exe, ['run'], { env, stdio: 'ignore' });
    await until('the provider connects the sync root', async () => (await helper(['status'])).roots?.[0]?.connected === true, 60_000)
      .catch((error) => { throw new Error(`${error.message}\n${fs.existsSync(path.join(home, 'provider.log')) ? fs.readFileSync(path.join(home, 'provider.log'), 'utf8') : ''}`); });
    const at = (p: string) => path.join(added.folder, ...p.split('/'));
    fs.readdirSync(added.folder); fs.readdirSync(at('site')); fs.readdirSync(at('site/data')); fs.readdirSync(at('site/data/raw'));

    // ── opening a folder of 100,000 files ──
    started = performance.now();
    const listed = fs.readdirSync(at('site/data/raw/big'));
    const firstMs = performance.now() - started;
    started = performance.now();
    const again = fs.readdirSync(at('site/data/raw/big'));
    const againMs = performance.now() - started;
    result.list100k = { items: listed.length, firstOpenMs: ms(firstMs), againMs: ms(againMs), itemsAgain: again.length };
    log(`list: ${JSON.stringify(result.list100k)}`);

    // ── 10,000 log rows in a folder open here ──
    const post = (changes: unknown[]) => fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`,
      { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    if ((await post([{ op: 'write', path: 'site/data/raw/burst/first.txt', text: 'first' }])).status !== 200) throw new Error('first write');
    await helper(['signal']);
    await until('the burst folder', () => fs.existsSync(at('site/data/raw/burst/first.txt')), 120_000);
    fs.readdirSync(at('site/data/raw/burst'));
    started = performance.now();
    const burst = await post(Array.from({ length: ROWS }, (_, n) => ({ op: 'write', path: `site/data/raw/burst/f${String(n).padStart(5, '0')}.txt`, text: `row ${n}` })));
    if (burst.status !== 200) throw new Error(`burst: ${burst.status} ${await burst.text()}`);
    const writeMs = performance.now() - started;
    started = performance.now();
    await helper(['signal']);
    const appliedMs = await until('10,000 placeholders', () => fs.readdirSync(at('site/data/raw/burst')).length === ROWS + 1);
    result.apply10k = { serverWriteMs: ms(writeMs), signalToPlaceholdersMs: ms(appliedMs) };
    log(`apply: ${JSON.stringify(result.apply10k)}`);

    // ── a 5 GiB file, read as an app reads it ──
    const file = at('site/data/raw/video.mov');
    const size = fs.statSync(file).size;
    const read = (offset: number, length: number) => {
      const handle = fs.openSync(file, 'r');
      const buffer = Buffer.alloc(length);
      const t = performance.now();
      let done = 0;
      while (done < length) { const n = fs.readSync(handle, buffer, done, length - done, offset + done); if (!n) break; done += n; }
      const took = performance.now() - t;
      fs.closeSync(handle);
      return { took, done };
    };
    const first = read(0, 2 ** 20);
    const end = read(size - 2 ** 20, 2 ** 20);
    const chunk = read(2 ** 30, 64 * 2 ** 20);
    const mibPerSecond = 64 / (chunk.took / 1000);
    result.open5g = { size, first1MiBMs: ms(first.took), last1MiBMs: ms(end.took), range64MiBMs: ms(chunk.took), readMiBps: ms(mibPerSecond),
      wholeFileEstimateS: ms((size / 2 ** 20) / mibPerSecond), onDiskAfterMb: ms(((await helper(['state', file])).onDisk ?? NaN) / 2 ** 20) };
    log(`open: ${JSON.stringify(result.open5g)}`);
    result.providerPeakMb = provider.pid ? await peakMb(provider.pid) : null;
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
  const text = JSON.stringify(result, null, 2);
  if (out) fs.writeFileSync(out, `${text}\n`);
  console.log(text);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
