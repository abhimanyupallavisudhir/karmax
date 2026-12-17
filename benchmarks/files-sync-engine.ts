/** The desktop sync engine at realistic sizes (wiki planned/files-drive P4-2; features/project-files § Desktop sync
 * (macOS)): a real gateway with real restic data (tests/helpers/project-files-fixture.ts), driven through the
 * engine's own CLI (desktop/sync, `cargo build --release -p tavya-sync-cli`), as the File Provider extension calls it.
 *
 * Measured:
 *  - enumerating a folder of 100,000 files: every page (2,000 entries each), cold (a new engine) and again (ids kept);
 *    the engine's peak memory; the server's time per page;
 *  - applying 10,000 activity-log rows (one version of 10,000 new files in a folder the OS listed): the pull, its
 *    requests and memory;
 *  - opening a 5 GiB file: the first 1 MiB, 1 MiB at its end, and 64 MiB at its start, by range (what partial
 *    hydration asks), against downloading it whole (the extrapolated time at the measured rate).
 *
 * Usage: npx tsx benchmarks/files-sync-engine.ts [--files 100000] [--rows 10000] [--big-gib 5] [--out file.json] */
import { execFile } from 'node:child_process';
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
const cli = process.env.TAVYA_SYNC_CLI ?? path.resolve('desktop/sync/target/release/tavya-sync');
const ms = (value: number) => Math.round(value * 10) / 10;

async function main() {
  if (!fs.existsSync(cli)) throw new Error(`build the CLI first: cd desktop/sync && cargo build --release -p tavya-sync-cli (${cli})`);
  const cleanups: Array<() => Promise<void> | void> = [];
  const result: Record<string, unknown> = { at: new Date().toISOString(), host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`, files: FILES, rows: ROWS, bigGiB: BIG_GIB };
  try {
    const f = await projectFilesFixture(cleanups);
    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-bench-'));
    cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const engine = (state: string) => (args: string[]) => new Promise<any>((resolve, reject) => {
      const started = performance.now();
      execFile(cli, ['--server', f.server.url, '--project', f.project.id, '--state', state, '--device', 'Bench Mac', ...args],
        { env: { ...process.env, TAVYA_TOKEN: token }, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
          try { resolve({ ...JSON.parse(stdout), processMs: ms(performance.now() - started) }); } catch { reject(new Error(`${error?.message}\n${stdout.slice(0, 500)}\n${stderr}`)); }
        });
    });
    const fresh = () => { const dir = fs.mkdtempSync(path.join(scratch, 'state-')); return engine(dir); };

    // ── a folder of 100,000 files ──
    const big = path.join(scratch, 'import', 'big');
    fs.mkdirSync(big, { recursive: true });
    for (let n = 0; n < FILES; n++) fs.writeFileSync(path.join(big, `IMG_${String(n).padStart(6, '0')}.jpg`), `photo ${n}`);
    let started = performance.now();
    await f.resources.importDirectory(f.data.id, path.join(scratch, 'import'));
    process.stderr.write(`imported ${FILES} files in ${ms(performance.now() - started)} ms\n`);
    const server: number[] = [];
    for (const after of ['', 'IMG_050000.jpg', 'IMG_098000.jpg', 'IMG_050000.jpg']) {
      const t = performance.now();
      const res = await fetch(`${f.server.url}/api/projects/${f.project.id}/files?path=site/data/raw/big&versions=1&limit=2000${after ? `&after=${after}` : ''}`,
        { headers: { authorization: `Bearer ${token}` } });
      await res.text();
      server.push(performance.now() - t);
    }
    const sync = fresh();
    const listed = await sync(['bench-list', 'site/data/raw/big']);
    result.enumerate100k = { items: listed.items, pages: listed.pages, coldMs: ms(listed.ms), slowestPageMs: ms(listed.slowestPageMs), againMs: ms(listed.againMs), slowestPageAgainMs: ms(listed.slowestPageAgainMs), peakRssMb: listed.peakRssMb,
      serverPageMs: server.map(ms) };
    process.stderr.write(`enumerate: ${JSON.stringify(result.enumerate100k)}\n`);

    // ── 10,000 log rows ──
    const post = (changes: unknown[]) => fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`,
      { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    if ((await post([{ op: 'write', path: 'site/data/raw/burst/first.txt', text: 'first' }])).status !== 200) throw new Error('first write');
    const watch = fresh();
    await watch(['ls', 'site/data/raw/burst']);
    started = performance.now();
    const burst = await post(Array.from({ length: ROWS }, (_, n) => ({ op: 'write', path: `site/data/raw/burst/f${String(n).padStart(5, '0')}.txt`, text: `row ${n}` })));
    if (burst.status !== 200) throw new Error(`burst: ${burst.status} ${await burst.text()}`);
    const writeMs = performance.now() - started;
    const pulled = await watch(['pull']);
    const quiet = await watch(['pull']);
    result.apply10k = { writeMs: ms(writeMs), applied: pulled.applied, relisted: pulled.relisted, pullMs: ms(pulled.ms), processMs: pulled.processMs,
      peakRssMb: pulled.peakRssMb, nothingNewMs: ms(quiet.ms) };
    process.stderr.write(`apply: ${JSON.stringify(result.apply10k)}\n`);

    // ── a 5 GiB file ──
    const bigFile = path.join(scratch, 'video.mov');
    // Distinct bytes throughout (nothing dedupes): the repository stores all of it, as a real video's.
    const fd = fs.openSync(bigFile, 'w');
    for (let written = 0; written < BIG_GIB * 2 ** 30; written += 64 * 2 ** 20) {
      const block = crypto.randomBytes(Math.min(64 * 2 ** 20, BIG_GIB * 2 ** 30 - written));
      fs.writeSync(fd, block);
    }
    fs.closeSync(fd);
    const uploader = fresh();
    await uploader(['ls', 'site/data/raw']);
    started = performance.now();
    const put = await uploader(['put', 'site/data/raw/video.mov', bigFile]);
    const uploadMs = performance.now() - started;
    fs.rmSync(bigFile);
    if (put.error) throw new Error(JSON.stringify(put));
    const size = BIG_GIB * 2 ** 30;
    const reader = fresh();
    const first = await reader(['bench-first', 'site/data/raw/video.mov', String(2 ** 20), '0']);
    const firstAgain = await reader(['bench-first', 'site/data/raw/video.mov', String(2 ** 20), '0']);
    const end = await reader(['bench-first', 'site/data/raw/video.mov', String(2 ** 20), String(size - 2 ** 20)]);
    const chunk = await reader(['bench-first', 'site/data/raw/video.mov', String(64 * 2 ** 20), String(2 ** 30)]);
    const mibPerSecond = 64 / (chunk.ms / 1000);
    result.open5g = { uploadMs: ms(uploadMs), uploadMiBps: ms((size / 2 ** 20) / (uploadMs / 1000)), first1MiBMs: ms(first.ms), first1MiBAgainMs: ms(firstAgain.ms),
      last1MiBMs: ms(end.ms), range64MiBMs: ms(chunk.ms), readMiBps: ms(mibPerSecond), wholeFileEstimateS: ms((size / 2 ** 20) / mibPerSecond),
      peakRssMb: Math.max(first.peakRssMb ?? 0, chunk.peakRssMb ?? 0) };
    process.stderr.write(`open: ${JSON.stringify(result.open5g)}\n`);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
  const text = JSON.stringify(result, null, 2);
  if (out) fs.writeFileSync(out, `${text}\n`);
  console.log(text);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
