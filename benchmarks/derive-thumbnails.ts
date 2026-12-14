/** Thumbnails and previews at write time (wiki planned/files-drive D10;
 * features/project-files § Thumbnails and previews; ops/deriver), through the
 * real pipeline: files written through Files' API into a real restic data
 * resource, queued in the write's transaction, derived by the worker through
 * the converter host — the deriver container when --socket names its socket
 * (as on tavya.io), else one started here — and stored as objects.
 *
 * A. Photos: N unique 12 MP JPEGs (~3 MB, like a phone's) written in batches;
 *    the worker drains them at production concurrency (2). Wall time, the
 *    converters' CPU (the container's cgroup, or the host process tree) and
 *    the app's, per 1,000 photos; derived bytes per GB of photos; latency.
 * B. One of each heavy kind, timed alone: a 4K HEIC, a 50-page PDF, a 20 MB
 *    DOCX, a 20 MB PPTX, a 2 GB video (read by ranges: bytes read reported).
 * C. A folder of 100,000 photos nobody derived (imported without activity),
 *    opened in Photos: the listing with `derived=1`, then every tile asking
 *    for its thumbnail (the worst case: a window that drew them all) at 16 at
 *    a time — what the backfill queue holds, how long each answer takes.
 *
 * Media: scratch files from scripts in the task (photo-<n>.jpg, photo-4k.heic,
 * fifty.pdf, twenty.docx, twenty.pptx, two-gb.mp4) in --media <dir>.
 *
 * Usage: tsx benchmarks/derive-thumbnails.ts --media <dir> [--socket <sock> --root <dir> --container <name>]
 *   [--photos 200] [--folder 100000] [--skip-big] [--postgres <url>] [--out <file.json>] */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { projectFilesFixture, capsOf } from '../tests/helpers/project-files-fixture.js';
import { Derivations } from '../src/platform/derivations.js';
import type { FilesActivity } from '../src/platform/files-activity.js';
import { Converters } from '../src/world/derive/converters.js';
import type { ProjectFiles } from '../src/world/project-files.js';
import { BACKFILL_QUEUED_MAX, deriveQueueStats } from '../src/store/derivatives.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const media = arg('--media') ?? path.join(os.homedir(), 'karmax/scratch/bench-media');
const socket = arg('--socket'), root = arg('--root'), container = arg('--container');
const PHOTOS = Number(arg('--photos') ?? 200);
const FOLDER = Number(arg('--folder') ?? 100_000);
const postgres = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const skipBig = process.argv.includes('--skip-big');
const ms = (value: number) => Math.round(value * 10) / 10;
const pct = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0; };

const cleanups: Array<() => Promise<void> | void> = [];
const results: Record<string, unknown> = { at: new Date().toISOString(), host: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 2 ** 30) },
  converters: socket ? `deriver container (${container ?? 'socket'})` : 'local host', database: postgres ? 'PostgreSQL' : 'SQLite' };

/** The converters' CPU seconds so far: the container's cgroup, or this host's converter process tree. */
function converterCpu(): number {
  if (container) {
    const id = execFileSync('sudo', ['docker', 'inspect', container, '--format', '{{.Id}}'], { encoding: 'utf8' }).trim();
    const stat = fs.readFileSync(`/sys/fs/cgroup/system.slice/docker-${id}.scope/cpu.stat`, 'utf8');
    return Number(/usage_usec (\d+)/.exec(stat)![1]) / 1e6;
  }
  // A host started here: the node host and every converter it waited for (cutime/cstime), in clock ticks.
  let total = 0;
  for (const pid of execFileSync('pgrep', ['-f', 'converter-host.mjs --socket'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)) {
    try { const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' '); total += (Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14])) / 100; } catch { /* gone */ }
  }
  return total;
}
const appCpu = () => { const usage = process.cpuUsage(); return (usage.user + usage.system) / 1e6; };

/** A schema of its own on the PostgreSQL server, dropped after the run. */
async function freshSchema(url: string): Promise<string> {
  const schema = `karmax_bench_${crypto.randomBytes(5).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}

async function main() {
  const f = await projectFilesFixture(cleanups, postgres ? { store: await freshSchema(postgres) } : {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-bench-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const converters = socket && root ? new Converters({ socket, root }) : new Converters({ home: path.join(dir, 'home') });
  cleanups.push(() => converters.close());
  await converters.start();
  const gateway = f.gateway as unknown as { projectFiles(): ProjectFiles; filesActivity(): FilesActivity; derivationsService?: Derivations };
  const derivations = new Derivations({ store: f.store, objects: f.objects, files: gateway.projectFiles(), activity: gateway.filesActivity(), converters, concurrency: 2, pollMs: 100 });
  gateway.derivationsService = derivations;
  const token = await f.tokenFor(capsOf('maintainer') as string[]);
  const api = (route: string, init: RequestInit = {}) => fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const write = async (files: Array<{ path: string; bytes: Buffer | string }>) => {
    const changes = [];
    for (const file of files) {
      const body = typeof file.bytes === 'string' ? fs.createReadStream(file.bytes) : file.bytes;
      const staged = await api('/files/uploads', { method: 'POST', body: body as never, duplex: 'half' } as RequestInit);
      if (staged.status !== 200) throw new Error(`upload: ${staged.status} ${await staged.text()}`);
      changes.push({ op: 'write', path: file.path, upload: (await staged.json() as { upload: string }).upload });
    }
    const changed = await api('/files/changes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    if (changed.status !== 200) throw new Error(`changes: ${changed.status} ${await changed.text()}`);
  };
  const drained = async () => { for (;;) { const stats = await deriveQueueStats(f.store.db); if (!stats.queued && !stats.running) return; await new Promise((resolve) => setTimeout(resolve, 100)); } };
  const derivedBytes = async () => Number(((await f.store.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM derived_files').get()) as { n: number }).n);

  // ── A. Photos ──
  const bases = fs.readdirSync(media).filter((name) => /^photo-\d+\.jpg$/.test(name)).map((name) => path.join(media, name));
  if (bases.length && PHOTOS > 0) {
    const photoDir = path.join(dir, 'photos');
    fs.mkdirSync(photoDir);
    let sourceBytes = 0;
    const files = Array.from({ length: PHOTOS }, (_, i) => {
      // Unique content (a trailer after the JPEG's end, which decoders ignore), decoded at full cost.
      const file = path.join(photoDir, `IMG_${String(i).padStart(5, '0')}.jpg`);
      fs.writeFileSync(file, Buffer.concat([fs.readFileSync(bases[i % bases.length]!), crypto.randomBytes(16)]));
      sourceBytes += fs.statSync(file).size;
      return { path: `site/data/raw/camera/${path.basename(file)}`, bytes: file };
    });
    const writeStart = performance.now();
    for (let at = 0; at < files.length; at += 50) await write(files.slice(at, at + 50));
    const writeMs = performance.now() - writeStart;
    const queued = await deriveQueueStats(f.store.db);
    const cpu0 = converterCpu(), app0 = appCpu(), timings0 = derivations.timings.length;
    const start = performance.now();
    derivations.start();
    await drained();
    const wall = performance.now() - start;
    await derivations.stop();
    const cpu = converterCpu() - cpu0, app = appCpu() - app0;
    const runs = derivations.timings.slice(timings0);
    const bytes = await derivedBytes();
    results.photos = {
      count: PHOTOS, sourceMb: Math.round(sourceBytes / 2 ** 20), writeSeconds: ms(writeMs / 1000), queuedAtWrite: queued.queued,
      drainSeconds: ms(wall / 1000), photosPerSecond: ms(PHOTOS / (wall / 1000)),
      converterCpuSecondsPer1000: ms((cpu / PHOTOS) * 1000), appCpuSecondsPer1000: ms((app / PHOTOS) * 1000),
      wallMinutesPer1000AtConcurrency2: ms(((wall / PHOTOS) * 1000) / 60_000),
      jobMs: { p50: ms(pct(runs.map((run) => run.ms), 0.5)), p95: ms(pct(runs.map((run) => run.ms), 0.95)), max: ms(pct(runs.map((run) => run.ms), 1)) },
      failed: runs.filter((run) => !run.ok).length,
      derivedBytes: bytes, derivedMbPerGbOfPhotos: ms((bytes / 2 ** 20) / (sourceBytes / 2 ** 30)), thumbnailBytesAverage: Math.round(bytes / PHOTOS),
    };
    console.log('photos', results.photos);
  }

  // ── B. Heavy kinds, one at a time ──
  if (!skipBig) {
    const kinds: Array<{ kind: string; file: string; name: string }> = [
      { kind: '12 MP JPEG', file: bases[0] ?? '', name: 'one.jpg' },
      { kind: '4K HEIC', file: path.join(media, 'photo-4k.heic'), name: 'phone.heic' },
      { kind: '50-page PDF', file: path.join(media, 'fifty.pdf'), name: 'fifty.pdf' },
      { kind: '20 MB DOCX', file: path.join(media, 'twenty.docx'), name: 'report.docx' },
      { kind: '20 MB PPTX', file: path.join(media, 'twenty.pptx'), name: 'slides.pptx' },
      { kind: '2 GB video', file: path.join(media, 'two-gb.mp4'), name: 'holiday.mp4' },
    ];
    const heavy: Record<string, unknown> = {};
    for (const entry of kinds) {
      if (!entry.file || !fs.existsSync(entry.file)) { heavy[entry.kind] = 'missing'; continue; }
      const size = fs.statSync(entry.file).size;
      if (size <= 512 * 2 ** 20) await write([{ path: `site/data/raw/heavy/${entry.name}`, bytes: entry.file }]);
      else {
        // Past what one upload takes (a resumable upload's file): saved into the data as a version, then shown — which queues it.
        await f.resources.importFiles(f.data.id, [{ path: `heavy/${entry.name}`, data: fs.createReadStream(entry.file) as AsyncIterable<Buffer>, bytes: size }]);
        const asked = await api(`/files/raw?path=${encodeURIComponent(`site/data/raw/heavy/${entry.name}`)}&derived=thumb`);
        if (asked.status !== 404) throw new Error(`expected the video to be queued, got ${asked.status}`);
      }
      const cpu0 = converterCpu(), timings0 = derivations.timings.length;
      const start = performance.now();
      while (await derivations.runOnce());
      const wall = performance.now() - start;
      const run = derivations.timings[timings0];
      heavy[entry.kind] = { mb: ms(size / 2 ** 20), seconds: ms(wall / 1000), ok: run?.ok ?? false, converterCpuSeconds: ms(converterCpu() - cpu0),
        ...(run?.bytesRead !== undefined ? { mbRead: ms(run.bytesRead / 2 ** 20) } : {}), derivedKb: Math.round((run?.bytes ?? 0) / 1024) };
      console.log(entry.kind, heavy[entry.kind]);
    }
    results.heavy = heavy;
  }

  // ── C. A folder of 100,000 photos nobody derived, opened in Photos ──
  if (FOLDER > 0) {
    const importStart = performance.now();
    async function* tiny() { for (let i = 0; i < FOLDER; i++) yield { path: `big/IMG_${String(i).padStart(6, '0')}.jpg`, data: Buffer.from(`\xff\xd8\xff photo ${i} ${crypto.randomBytes(6).toString('hex')}`, 'latin1') }; }
    await f.resources.importFiles(f.data.id, tiny());
    const importSeconds = ms((performance.now() - importStart) / 1000);
    const listings: number[] = [];
    let entries = 0, withState = 0, listingKb = 0;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      const response = await api(`/files?path=${encodeURIComponent('site/data/raw/big')}&derived=1`);
      const text = await response.text();
      listings.push(performance.now() - start);
      const node = JSON.parse(text) as { entries: Array<{ derived?: unknown }> };
      entries = node.entries.length; withState = node.entries.filter((entry) => entry.derived).length; listingKb = Math.round(text.length / 1024);
    }
    const plain: number[] = [];
    for (let run = 0; run < 3; run++) { const start = performance.now(); await (await api(`/files?path=${encodeURIComponent('site/data/raw/big')}`)).text(); plain.push(performance.now() - start); }
    // Every tile asks for its thumbnail, 16 at a time (no worker running: the queue only grows).
    const answers: number[] = [];
    const states: Record<string, number> = {};
    let next = 0, peak = 0;
    const tileStart = performance.now();
    const asks = Number(arg('--asks') ?? FOLDER);
    await Promise.all(Array.from({ length: 16 }, async () => {
      for (;;) {
        const i = next++;
        if (i >= asks) return;
        const start = performance.now();
        const response = await api(`/files/raw?path=${encodeURIComponent(`site/data/raw/big/IMG_${String(i).padStart(6, '0')}.jpg`)}&derived=thumb`);
        const body = await response.json().catch(() => ({})) as { state?: string };
        answers.push(performance.now() - start);
        states[body.state ?? String(response.status)] = (states[body.state ?? String(response.status)] ?? 0) + 1;
        if (i % 1000 === 0) peak = Math.max(peak, (await deriveQueueStats(f.store.db)).backfill);
      }
    }));
    const stats = await deriveQueueStats(f.store.db);
    results.folder = {
      files: FOLDER, importSeconds, listing: { entries, withState, kb: listingKb, msDerived: ms(pct(listings, 0.5)), msPlain: ms(pct(plain, 0.5)) },
      tiles: { asked: asks, seconds: ms((performance.now() - tileStart) / 1000), ms: { p50: ms(pct(answers, 0.5)), p95: ms(pct(answers, 0.95)), max: ms(pct(answers, 1)) }, states },
      backfillQueued: stats.backfill, backfillCap: BACKFILL_QUEUED_MAX, queueRows: stats.queued + stats.failed + stats.running,
    };
    console.log('folder', results.folder);
  }
  if (out) fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  console.log(JSON.stringify(results, null, 2));
}

main().catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined); setTimeout(() => process.exit(), 1000).unref(); });
