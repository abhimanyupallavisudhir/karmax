/** The extra tree read Versions makes for a file's original (wiki features/project-files § Versions and Trash):
 * a folder of 20,000 files saved in one publication (logged folded into the folder), one of them
 * then edited in Files. Through the real API (a real restic repository on local disk, the real
 * gateway), it times Versions calls and, inside them, the one tree read that finds the original:
 *
 * - edited: Versions of the edited file (the original is read from the version its edit replaced);
 * - untouched: Versions of 200 other files of the folder (no row at all: read from the current version).
 *
 * Cold: every cached tree is dropped (forgetReads) before each call, so the read loads the snapshot,
 * the path's trees and the 20,000-entry folder's tree from the repository. Warm: the tree cache is kept.
 * The repository is on local disk; on R2 a cold read adds the store's round trips (one per tree's pack).
 *
 * Usage: tsx benchmarks/files-versions-original.ts [--files 20000] [--calls 200] [--cold-calls 40] [--postgres <url>] [--out <file.json>]
 * Without --postgres, KARMAX_TEST_POSTGRES_URL is used when set; SQLite is measured too. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import crypto from 'node:crypto';
import { ProjectFiles } from '../src/world/project-files.js';
import { forgetReads } from '../src/world/restic-engine.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const FILES = Number(arg('--files') ?? 20_000);
const CALLS = Number(arg('--calls') ?? 200);
const COLD_CALLS = Number(arg('--cold-calls') ?? 40);
const postgresUrl = arg('--postgres') ?? process.env.KARMAX_TEST_POSTGRES_URL;
const out = arg('--out');
const ms = (value: number) => Math.round(value * 100) / 100;
const quantile = (values: number[], q: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!; };
const summary = (values: number[]) => ({ n: values.length, p50: ms(quantile(values, 0.5)), p95: ms(quantile(values, 0.95)), max: ms(Math.max(...values)) });

// Every tree read made for a version (a stat pinned to a data version), timed.
const reads: number[] = [];
const stat = ProjectFiles.prototype.stat;
ProjectFiles.prototype.stat = async function (this: ProjectFiles, ...args: Parameters<ProjectFiles['stat']>) {
  const pinned = Object.keys(args[2]?.pins?.data ?? {}).length > 0;
  const start = performance.now();
  try { return await stat.apply(this, args); } finally { if (pinned) reads.push(performance.now() - start); }
};

async function freshSchema(url: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const schema = `karmax_bench_${crypto.randomBytes(5).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return { url: scoped.toString(), drop: () => admin(`DROP SCHEMA ${schema} CASCADE`) };
}

async function measure(backend: string, url?: string) {
  const { projectFilesFixture, capsOf } = await import('../tests/helpers/project-files-fixture.js');
  const cleanups: Array<() => Promise<void> | void> = [];
  try {
    const schema = url ? await freshSchema(url) : undefined;
    if (schema) cleanups.push(schema.drop);
    const f = await projectFilesFixture(cleanups, schema ? { store: schema.url } : {});
    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const json = await response.json() as any;
      if (response.status !== 200) throw new Error(`${route}: ${response.status} ${JSON.stringify(json)}`);
      return json;
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-bench-original-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'bulk'));
    const name = (n: number) => `f${String(n).padStart(5, '0')}.txt`;
    for (let n = 0; n <= FILES; n++) fs.writeFileSync(path.join(dir, 'bulk', name(n)), `file ${n}\n`);
    let start = performance.now();
    await f.resources.importDirectory(f.data.id, dir, { actor: 'user:alice', via: 'import' });
    const importMs = performance.now() - start;
    const edited = `site/data/raw/bulk/${name(7)}`;
    await call('POST', '/files/changes', { changes: [{ op: 'write', path: edited, text: 'changed\n' }] });

    const series = async (paths: (i: number) => string, expect: number, count: number, cold: boolean) => {
      reads.length = 0;
      const calls: number[] = [];
      for (let i = 0; i < count; i++) {
        if (cold) forgetReads();
        start = performance.now();
        const answer = await call('GET', `/files/versions?path=${encodeURIComponent(paths(i))}`);
        calls.push(performance.now() - start);
        if (answer.versions.length !== expect) throw new Error(`${paths(i)}: ${answer.versions.length} versions, expected ${expect}`);
      }
      if (reads.length !== count) throw new Error(`${reads.length} tree reads for ${count} calls`);
      return { treeRead: summary([...reads]), call: summary(calls) };
    };
    const run = async (paths: (i: number) => string, expect: number) => {
      const cold = await series(paths, expect, COLD_CALLS, true);
      await series(paths, expect, 1, false); // fill the cache
      return { cold, warm: await series(paths, expect, CALLS, false) };
    };
    const editedRun = await run(() => edited, 2);
    const untouched = await run((i) => `site/data/raw/bulk/${name(1000 + i * 7)}`, 1);
    return { backend, files: FILES + 1, importMs: ms(importMs), edited: editedRun, untouched };
  } finally {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  }
}

const report = { at: new Date().toISOString(), host: `${os.cpus().length} CPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`, store: 'restic repository on local disk',
  results: [await measure('SQLite'), ...(postgresUrl ? [await measure('PostgreSQL', postgresUrl)] : [])] };
console.log(JSON.stringify(report, null, 2));
if (out) { fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`); console.log(`\nwritten ${out}`); }
process.exit(0);
