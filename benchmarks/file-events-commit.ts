/** The 2,100-file commit of tests/project-file-changes ("commits a folder of
 * thousands of files as one commit"), through the real API on PostgreSQL:
 * stage 2,100 uploads, then time the one POST …/files/changes that commits
 * them (and records their activity rows, and — with file automations — the
 * version's one `file.added` outbox row). Uses only what the branch before
 * file automations had, so the same script times both sides
 * (wiki features/project-files § Automations; benchmarks/results/README.md).
 *
 * Usage: tsx benchmarks/file-events-commit.ts --postgres <url> [--runs 3] [--label <text>] [--out <file.json>] */
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { capsOf, projectFilesFixture } from '../tests/helpers/project-files-fixture.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
if (!postgresUrl) throw new Error('--postgres <url> is needed');
const RUNS = Number(arg('--runs') ?? 3);
const COUNT = 2_100;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

const times: number[] = [];
let server = '';
for (let run = 0; run < RUNS; run++) {
  const cleanups: Array<() => Promise<void> | void> = [];
  const schema = `bench_${crypto.randomBytes(5).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { return await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  server = String((await admin('SHOW server_version')).rows[0].server_version);
  cleanups.push(async () => { await admin(`DROP SCHEMA ${schema} CASCADE`); });
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  try {
    const f = await projectFilesFixture(cleanups, { store: url.toString() });
    const developer = await f.tokenFor(capsOf('developer') as string[]);
    const base = `${f.server.url}/api/projects/${f.project.id}/files`;
    const upload = async (text: string) => ((await (await fetch(`${base}/uploads`, { method: 'POST',
      headers: { authorization: `Bearer ${developer}`, 'content-type': 'application/octet-stream' }, body: text })).json()) as { upload: string }).upload;
    const uploads: string[] = [];
    for (let at = 0; at < COUNT; at += 50) uploads.push(...await Promise.all(Array.from({ length: Math.min(50, COUNT - at) }, (_, i) => upload(`item ${at + i}\n`))));
    const started = performance.now();
    const response = await fetch(`${base}/changes`, { method: 'POST', headers: { authorization: `Bearer ${developer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: uploads.map((id, i) => ({ op: 'write', path: `site/bot_data/part-${i % 7}/item-${i}.txt`, upload: id })) }) });
    const took = performance.now() - started;
    if (response.status !== 200) throw new Error(`commit: HTTP ${response.status} ${await response.text()}`);
    times.push(took);
    console.log(`run ${run + 1}: the commit took ${Math.round(took)} ms`);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}
const result = { benchmark: 'file-events-commit', label: arg('--label') ?? '', date: new Date().toISOString().slice(0, 10), server,
  machine: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 1e9), node: process.version }, files: COUNT, runsMs: times.map(Math.round), medianMs: Math.round(median(times)) };
console.log(JSON.stringify(result));
const out = arg('--out');
if (out) {
  const existing = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) as unknown[] : [];
  fs.writeFileSync(out, `${JSON.stringify([...existing, result], null, 2)}\n`);
}
