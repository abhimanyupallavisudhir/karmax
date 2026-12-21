/** Does a busy derivation still hold the gateway's event loop? (#1670, a follow-up of #1666; wiki ops/deriver.)
 *
 * The real app (src/main.ts on PostgreSQL and a Temporal dev server, as
 * tests/helpers/split-app.ts boots it), twice:
 *  - `combined` (KARMAX_WORKER_MODE=combined): one process, so the derive
 *    queue runs on the gateway's thread — where it ran in every mode before
 *    #1670;
 *  - `process` (as tavya.io and staging run): the queue in the activity-worker
 *    child, the gateway only serving.
 * Each run writes the same corpus through Files' API into real restic data
 * resources (queued at write, as in production): per resource `--files` text
 * files and `--filler` small files no deriver wants, which make its index
 * large (tavya.io's 163 GB resource of 2026-12-20 had 231 MB of it), lets the queue drain, then
 * measures an idle window and a busy one: the same jobs queued again at once
 * (captured as the writes queued them; their records and texts removed) and
 * run until none is left. Throughout, a preload (benchmarks/derive-worker-eld.mjs)
 * records each process's own event-loop delay every second, and a client
 * asks the gateway for /api/health/live (one after another) and a Files
 * listing (every 250 ms). The restic pool's ceiling is set below one
 * repository's index (`--pool-mb`, default 0.1), so the jobs' alternation
 * between the resources reloads an index on most opens: the eviction pattern
 * of 2026-12-20, at this corpus's scale.
 *
 * Usage: tsx benchmarks/derive-worker-event-loop.ts [--postgres <url>] [--resources 2] [--files 2500] [--kb 16] [--filler 100000]
 *   [--pool-mb 0.1] [--idle-s 20] [--modes combined,process] [--out benchmarks/results/derive-worker-event-loop-<date>.json]
 * (default --postgres: KARMAX_TEST_POSTGRES_URL) */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { DEFAULT_AUTHORIZATION_PROFILES } from '../src/platform/authorization.js';
import { bootSplitApp } from '../tests/helpers/split-app.js';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => { const at = args.indexOf(`--${name}`); return at >= 0 && args[at + 1] ? args[at + 1]! : fallback; };
const POSTGRES = flag('postgres', process.env.KARMAX_TEST_POSTGRES_URL ?? '');
const RESOURCES = Number(flag('resources', '2'));
const FILES = Number(flag('files', '2500'));
const KB = Number(flag('kb', '16'));
const FILLER = Number(flag('filler', '100000'));
const POOL_MB = flag('pool-mb', '0.1');
const IDLE_MS = Number(flag('idle-s', '20')) * 1000;
const MODES = flag('modes', 'combined,process').split(',') as Array<'combined' | 'process'>;
const OUT = flag('out', `benchmarks/results/derive-worker-event-loop-${new Date().toISOString().slice(0, 10)}.json`);
const BATCH = 500;
const FILLER_BATCH = 5000;
const PRELOAD = fileURLToPath(new URL('./derive-worker-eld.mjs', import.meta.url));

interface Second { at: number; p50: number; p99: number; max: number }
const pct = (values: number[], q: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]! : NaN; };
const round = (n: number) => Math.round(n * 100) / 100;
/** The largest of many (a spread of 45,000 probes overflows the stack). */
const most = (values: number[]) => values.reduce((a, b) => Math.max(a, b), -Infinity);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A process's event-loop delay over a window: from its per-second lines. */
function loopDelay(file: string, from: number, to: number) {
  const seconds = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Second)
    .filter((second) => second.at > from + 1000 && second.at <= to) : [];
  return { seconds: seconds.length, p50Median: round(pct(seconds.map((s) => s.p50), 0.5)), p99Median: round(pct(seconds.map((s) => s.p99), 0.5)),
    p99Worst: round(most(seconds.map((s) => s.p99))), max: round(most(seconds.map((s) => s.max))),
    secondsOver100ms: seconds.filter((s) => s.max > 100).length };
}

/** Requests to the gateway, timed, until `stop()`: health one after another, and a Files listing every 250 ms. */
function probe(base: string, token: string, listing: string) {
  const health: Array<{ at: number; ms: number }> = [];
  const files: Array<{ at: number; ms: number }> = [];
  let running = true;
  const loop = async (into: typeof health, url: string, headers: Record<string, string>, gapMs: number) => {
    while (running) {
      const started = performance.now();
      await fetch(url, { headers, signal: AbortSignal.timeout(30_000) }).then((response) => response.arrayBuffer(), () => undefined);
      into.push({ at: Date.now(), ms: performance.now() - started });
      if (gapMs) await sleep(gapMs);
    }
  };
  const done = Promise.all([loop(health, `${base}/api/health/live`, {}, 0), loop(files, listing, { authorization: `Bearer ${token}` }, 250)]);
  const window = (samples: typeof health, from: number, to: number) => {
    const ms = samples.filter((sample) => sample.at > from + 1000 && sample.at <= to).map((sample) => sample.ms);
    return { requests: ms.length, p50: round(pct(ms, 0.5)), p99: round(pct(ms, 0.99)), max: round(most(ms)) };
  };
  return { stop: async () => { running = false; await done; }, window: (from: number, to: number) => ({ health: window(health, from, to), files: window(files, from, to) }) };
}

async function run(mode: 'combined' | 'process') {
  const eld = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-eld-'));
  const app = await bootSplitApp(POSTGRES, { mode, heapMb: 1024, env: { NODE_OPTIONS: `--import=${PRELOAD}`, KARMAX_BENCH_ELD_DIR: eld,
    KARMAX_RESTIC_NATIVE_INDEX_MB: POOL_MB, KARMAX_RESTIC_NATIVE_INDEX_MAX_MB: POOL_MB } });
  const db = new pg.Pool({ connectionString: app.database, max: 2 });
  const store = await Store.create(app.database);
  try {
    const project = (await store.listProjects())[0]!;
    const caps = DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === 'administrator')!.capabilities;
    const { token } = await new TokenAuthority(store).mintPrincipal('user:bench', caps as never, project.id);
    const call = async (route: string, body: unknown) => {
      const response = await fetch(`${app.base}/api/projects/${project.id}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
      return response.json();
    };
    // Every job the writes queue, kept to queue again for the busy window.
    await db.query(`CREATE TABLE bench_jobs AS SELECT * FROM derive_jobs WITH NO DATA;
      CREATE FUNCTION bench_capture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO bench_jobs SELECT NEW.*; RETURN NEW; END $$;
      CREATE TRIGGER bench_capture AFTER INSERT ON derive_jobs FOR EACH ROW EXECUTE FUNCTION bench_capture();`);
    const queued = async () => Number((await db.query(`SELECT COUNT(*) AS n FROM derive_jobs WHERE state IN ('queued', 'running')`)).rows[0].n);
    const writeStarted = Date.now();
    const places: string[] = [];
    for (let r = 0; r < RESOURCES; r++) {
      await call('/resources', { name: `corpus_${r}`, driver: 'volume@1', access: 'write', target: { kind: 'path', path: `corpus_${r}` }, files: [{ path: 'README.txt', data: 'corpus\n', encoding: 'utf8' }] });
      places.push(`corpus_${r}`);
    }
    const words = Array.from({ length: 4096 }, () => crypto.randomBytes(4).toString('hex'));
    const text = (seed: number) => { const out: string[] = []; let bytes = 0; for (let i = seed; bytes < KB * 1024; i++) { const word = words[(i * 2654435761) % words.length]!; out.push(word); bytes += word.length + 1; } return `${out.join(' ')}\n`; };
    // Files no deriver wants (`.bin`), each its own blob: what makes a resource's index large (~60 bytes a blob in memory,
    // ~110 in its JSON), so an open after an eviction reloads real work.
    for (let at = 0; at < FILLER; at += FILLER_BATCH)
      for (const place of places)
        await call('/files/changes', { changes: Array.from({ length: Math.min(FILLER_BATCH, FILLER - at) }, (_, i) => ({ op: 'write',
          path: `${place}/filler/${Math.floor((at + i) / 1000)}/f${at + i}.bin`, text: `${place} ${at + i} ${crypto.randomBytes(24).toString('hex')}\n` })) });
    // Every file's bytes its own (a source is derived once per organization, wherever it is).
    for (let at = 0; at < FILES; at += BATCH)
      for (const [r, place] of places.entries())
        await call('/files/changes', { changes: Array.from({ length: Math.min(BATCH, FILES - at) }, (_, i) => ({ op: 'write', path: `${place}/notes/${Math.floor((at + i) / 100)}/n${at + i}.txt`, text: `${place} ${at + i}\n${text(r * FILES + at + i)}` })) });
    const writeSeconds = (Date.now() - writeStarted) / 1000;
    for (const deadline = Date.now() + 10 * 60_000; await queued() && Date.now() < deadline;) await sleep(500);
    const jobs = Number((await db.query('SELECT COUNT(*) AS n FROM bench_jobs')).rows[0].n);
    console.log(`[${mode}] wrote ${RESOURCES} × (${FILLER} filler + ${FILES} text files of ${KB} KB) in ${writeSeconds.toFixed(1)} s; ${jobs} jobs queued and run`);

    const listing = `${app.base}/api/projects/${project.id}/files?path=${encodeURIComponent(`${places[0]}/notes/0`)}`;
    const probes = probe(app.base, token, listing);
    const idleFrom = Date.now();
    await sleep(IDLE_MS);
    const idleTo = Date.now();
    // The same jobs again, all at once: their records and texts gone, so each runs in full.
    await db.query(`ALTER TABLE derive_jobs DISABLE TRIGGER bench_capture;
      DELETE FROM derived_files; DELETE FROM derived_refs; DELETE FROM file_texts;
      INSERT INTO derive_jobs SELECT * FROM bench_jobs;
      INSERT INTO derive_queues ("organizationId", queued, "servedAt") SELECT "organizationId", COUNT(*), 0 FROM bench_jobs GROUP BY "organizationId"
        ON CONFLICT ("organizationId") DO UPDATE SET queued = derive_queues.queued + EXCLUDED.queued;`);
    const busyFrom = Date.now();
    for (const deadline = Date.now() + 10 * 60_000; await queued() && Date.now() < deadline;) await sleep(250);
    const busyTo = Date.now();
    await sleep(1500);
    await probes.stop();
    const done = Number((await db.query(`SELECT COUNT(*) AS n FROM derived_files WHERE deriver = 'text'`)).rows[0].n);
    const metrics = await (await fetch(`${app.base}/api/metrics`, { headers: { authorization: `Bearer ${token}` } })).text();
    const forced = Object.fromEntries([...metrics.matchAll(/^karmax_restic_pool_forced_evictions_total\{process="(\w+)"\} (\d+)$/gm)].map((m) => [m[1], Number(m[2])]));
    const result = {
      mode, jobs, derived: done, busySeconds: round((busyTo - busyFrom) / 1000), jobsPerSecond: round(done / ((busyTo - busyFrom) / 1000)), poolForcedEvictions: forced,
      gateway: { idle: loopDelay(path.join(eld, 'gateway.jsonl'), idleFrom, idleTo), busy: loopDelay(path.join(eld, 'gateway.jsonl'), busyFrom, busyTo) },
      ...(mode === 'process' ? { worker: { idle: loopDelay(path.join(eld, 'worker.jsonl'), idleFrom, idleTo), busy: loopDelay(path.join(eld, 'worker.jsonl'), busyFrom, busyTo) } } : {}),
      requests: { idle: probes.window(idleFrom, idleTo), busy: probes.window(busyFrom, busyTo) },
    };
    console.log(JSON.stringify(result, null, 2));
    expectStopped(await app.stop());
    return result;
  } finally {
    await store.close().catch(() => undefined);
    await db.end().catch(() => undefined);
    await app.dispose();
    fs.rmSync(eld, { recursive: true, force: true });
  }
}

function expectStopped(code: number | null) { if (code !== 0) console.warn(`the app exited with ${code}`); }

async function main() {
  if (!POSTGRES) throw new Error('--postgres <url> (or KARMAX_TEST_POSTGRES_URL) is required: process mode runs on PostgreSQL');
  const runs = [];
  for (const mode of MODES) runs.push(await run(mode));
  const results = { benchmark: 'derive-worker-event-loop', task: '#1670', at: new Date().toISOString(),
    machine: { cpus: os.cpus().length, memoryGb: round(os.totalmem() / 2 ** 30), node: process.version },
    corpus: { resources: RESOURCES, textFiles: FILES, kb: KB, fillerFiles: FILLER }, poolMb: Number(POOL_MB), idleSeconds: IDLE_MS / 1000, runs };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`written ${OUT}`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 1000).unref());
