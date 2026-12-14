/** Agents reading Files without a computer (wiki features/project-files § Ask
 * and tasks on files; planned/files-drive Phase 3, D1 of its wave): a real
 * gateway over a project whose data (a real restic repository written by
 * tavya's importer) holds a folder of N files, a folder of 10,000 files in
 * 100 sub-folders and a file of 1 GiB of random bytes.
 *
 * Measured, cold (the first read in this process) and warm (median of 5):
 *  - GET …/files/read on the N-file folder: its first page (200 entries) and
 *    its last; the answer's bytes beside GET …/files (the whole listing the
 *    console reads);
 *  - recursive=1: the 10,000-file folder's first page, and the N-file folder
 *    refused (past 20,000 files) — how long the refusal takes;
 *  - 256 KiB at the end of the 1 GiB file (native range read), and from its start;
 *  - the extracted text of a file (512k characters kept), a 64k page of it;
 *  - a task (a draft) made with 50 references, each checked for its caller.
 *
 * Usage: npx tsx benchmarks/files-ask-read.ts [--rows 100000] [--gib 1] [--out file.json] */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { capsOf, projectFilesFixture } from '../tests/helpers/project-files-fixture.js';
import { putFileText } from '../src/store/file-search.js';
import { derivedSource } from '../src/domain/derivatives.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const ROWS = Number(arg('--rows') ?? 100_000);
const GIB = Number(arg('--gib') ?? 1);
const out = arg('--out');
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => Math.round(value * 10) / 10;

async function main() {
  const cleanups: Array<() => Promise<void> | void> = [];
  try {
    const f = await projectFilesFixture(cleanups);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ask-read-'));
    cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const setupStarted = performance.now();
    fs.mkdirSync(path.join(scratch, 'big'));
    for (let i = 0; i < ROWS; i++) fs.writeFileSync(path.join(scratch, 'big', `IMG_${String(i).padStart(6, '0')}.jpg`), `jpg ${i}\n`);
    for (let d = 0; d < 100; d++) {
      fs.mkdirSync(path.join(scratch, 'reports', `y${d}`), { recursive: true });
      for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(scratch, 'reports', `y${d}`, `r${i}.md`), `# Report ${d}/${i}\n`);
    }
    // 1 GiB of random bytes, written a MiB at a time.
    const movie = fs.openSync(path.join(scratch, 'movie.bin'), 'w');
    for (let i = 0; i < GIB * 1024; i++) fs.writeSync(movie, crypto.randomBytes(1024 * 1024));
    fs.closeSync(movie);
    await f.resources.importDirectory(f.data.id, scratch);
    const setupMs = performance.now() - setupStarted;

    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const get = async (route: string) => {
      const started = performance.now();
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { headers: { authorization: `Bearer ${token}` } });
      const body = Buffer.from(await response.arrayBuffer());
      return { ms: performance.now() - started, status: response.status, bytes: body.length, json: () => JSON.parse(body.toString('utf8')) };
    };
    const measure = async (route: string, runs = 5) => {
      const cold = await get(route);
      const warm: number[] = [];
      let last = cold;
      for (let i = 0; i < runs; i++) { last = await get(route); warm.push(last.ms); }
      return { status: last.status, coldMs: ms(cold.ms), warmMs: ms(median(warm)), bytes: last.bytes };
    };
    const big = encodeURIComponent('site/data/raw/big');
    const results: Record<string, unknown> = {
      rows: ROWS, fileBytes: GIB * 1024 ** 3, setupSeconds: Math.round(setupMs / 100) / 10,
      machine: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 1024 ** 3), node: process.version },
    };
    results.folderFirstPage = await measure(`/files/read?path=${big}`);
    results.folderLastPage = await measure(`/files/read?path=${big}&offset=${ROWS - 200}`);
    results.folderWholeListing = await measure(`/files?path=${big}`);
    results.recursive10k = await measure(`/files/read?path=${encodeURIComponent('site/data/raw/reports')}&recursive=1`);
    results.recursiveRefused = await measure(`/files/read?path=${big}&recursive=1`);
    const moviePath = encodeURIComponent('site/data/raw/movie.bin');
    results.rangeAtEnd = await measure(`/files/read?path=${moviePath}&offset=${GIB * 1024 ** 3 - 256 * 1024}&length=${256 * 1024}&encoding=base64`);
    results.rangeAtStart = await measure(`/files/read?path=${moviePath}&length=${256 * 1024}&encoding=base64`);
    // Extracted text: 512k characters kept for one file, read a 64k page from its middle.
    const node = (await get(`/files?path=${encodeURIComponent('site/data/raw/reports/y0/r0.md')}`)).json();
    await putFileText(f.store.db, { organizationId: f.project.organizationId!, source: derivedSource('data', node.version)!, extractor: 'pdf',
      text: 'lorem ipsum dolor sit amet '.repeat(20_000).slice(0, 512 * 1024) });
    results.extractedPage = await measure(`/files/read?path=${encodeURIComponent('site/data/raw/reports/y0/r0.md')}&extracted=1&offset=200000`);
    // A task made with 50 references: each checked for its caller (a stat), kind/place/version filled in.
    const refs = Array.from({ length: 50 }, (_, i) => ({ projectId: f.project.id, path: `site/data/raw/reports/y${i}/r${i}.md` }));
    const creates: number[] = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/tasks`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ draft: true, prompt: `About ${i}`, projectFiles: refs }) });
      if (response.status !== 200) throw new Error(`create: ${response.status} ${await response.text()}`);
      creates.push(performance.now() - started);
    }
    const plain: number[] = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      await fetch(`${f.server.url}/api/projects/${f.project.id}/tasks`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ draft: true, prompt: `Plain ${i}` }) });
      plain.push(performance.now() - started);
    }
    results.createWith50Refs = { firstMs: ms(creates[0]!), warmMs: ms(median(creates.slice(1))), withoutRefsMs: ms(median(plain)) };
    const text = JSON.stringify(results, null, 2);
    console.log(text);
    if (out) fs.writeFileSync(out, `${text}\n`);
  } finally {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
