import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { fakeGoogleDrive, generatedHash } from './helpers/fake-drive-providers.js';
import { PROVIDER_RATES, RateLimiter } from '../src/integrations/file-import-providers.js';
import { ImportRefusal, type ImportAccounts } from '../src/platform/file-imports.js';

// Imports at size (wiki features/project-files § Imports): a 10,000-file tree,
// and a 5 GB file streamed through a resumable upload in constant memory —
// against a fake Google Drive, into a real restic repository. Each records
// what it measured under benchmarks/results/ when KARMAX_IMPORT_BENCH_OUT is
// set (scripts: benchmarks/results/README.md).

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// The suite streams 96 MiB in three parts; the measured run sets
// KARMAX_IMPORT_BIG_BYTES=5368709120 (5 GiB, parts of 512 MiB as in production).
const BIG = Number(process.env.KARMAX_IMPORT_BIG_BYTES ?? 96 * 1024 ** 2);
const PART = Number(process.env.KARMAX_IMPORT_PART_BYTES ?? (BIG >= 1024 ** 3 ? 512 * 1024 ** 2 : 32 * 1024 ** 2));

// The engine is measured, not the provider's cap: in production an account's
// requests are held to PROVIDER_RATES (Drive 10/s), so a 10,000-file Drive
// takes ~10,000 / 10 s ≈ 17 min whatever the engine does (files-imports-sources
// tests the limiter itself).
const UNCAPPED = new RateLimiter({ 'google-drive': { perSecond: 10_000, burst: 10_000 } });

async function fixture(setup: Parameters<typeof fakeGoogleDrive>[0]) {
  const google = await fakeGoogleDrive(setup);
  cleanups.push(() => google.close());
  const accounts: ImportAccounts = {
    list: async () => [{ connectionId: 'conn_drive', provider: 'google-drive', label: 'Google Drive', status: 'active' }],
    open: async (_o, _p, principal) => {
      if (principal !== 'user:alice') throw new ImportRefusal('not yours', 403);
      return { provider: 'google-drive', label: 'Google Drive', token: async () => google.token };
    },
  };
  const f = await projectFilesFixture(cleanups, { gateway: { fileImports: { endpoints: { google: google.url }, accounts, limits: { pollMs: 50, part: PART }, limiter: UNCAPPED } } });
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const call = async (method: string, sub: string, body?: unknown) => {
    const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/imports${sub}`, { method,
      headers: { authorization: `Bearer ${maintainer}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const finish = async (id: string, ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const { body } = await call('GET', `/${id}`);
      if (['done', 'failed', 'paused', 'cancelled'].includes(body.import.state)) return body;
      if (Date.now() > deadline) throw new Error(`still ${JSON.stringify(body.import)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  return { ...f, google, maintainer, call, finish };
}

function record(name: string, result: Record<string, unknown>): void {
  const out = process.env.KARMAX_IMPORT_BENCH_OUT;
  if (!out) return;
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify({ measured: new Date().toISOString().slice(0, 10), ...result }, null, 2)}\n`);
}

describe('imports at size', () => {
  it('imports a 10,000-file tree (100 folders of 100) once, in fewer than 200 versions', async () => {
    const f = await fixture((p) => {
      for (let d = 0; d < 100; d++) {
        p.folder({ id: `d${d}`, name: `folder-${String(d).padStart(3, '0')}`, parent: 'root' });
        for (let i = 0; i < 100; i++) p.add({ id: `f${d}-${i}`, name: `file-${i}.txt`, parent: `d${d}`, bytes: Buffer.from(`folder ${d} file ${i}\n`) });
      }
    });
    const started = Date.now();
    const begun = await f.call('POST', '', { connection: 'conn_drive', to: 'site/data/raw' });
    expect(begun.status, JSON.stringify(begun.body)).toBe(201);
    const done = await f.finish(begun.body.id, 600_000);
    const seconds = (Date.now() - started) / 1000;
    expect(done.import).toMatchObject({ state: 'done', files: { found: 10_000, done: 10_000, skipped: 0, failed: 0 } });
    // Spot checks, and every folder whole.
    const listing = await (await f.get('site/data/raw/My Drive/folder-057', f.maintainer)).json();
    expect(listing.entries).toHaveLength(100);
    expect(Buffer.from(await (await f.get('site/data/raw/My Drive/folder-099/file-99.txt', f.maintainer, true)).arrayBuffer()).toString()).toBe('folder 99 file 99\n');
    const versions = Number((await f.store.db.prepare(`SELECT COUNT(*) AS n FROM resource_revisions WHERE attachmentId = ?`).get(f.data.id) as any).n);
    expect(versions).toBeLessThan(200);
    // A re-run downloads nothing.
    const downloads = f.google.log.filter((entry) => entry.path.includes('alt=media')).length;
    const requests = f.google.log.length;
    const again = await f.call('POST', '', { connection: 'conn_drive', to: 'site/data/raw' });
    const rerun = Date.now();
    expect((await f.finish(again.body.id, 600_000)).import.files).toMatchObject({ found: 10_000, skipped: 10_000 });
    const rerunSeconds = (Date.now() - rerun) / 1000;
    expect(f.google.log.filter((entry) => entry.path.includes('alt=media')).length).toBe(downloads);
    const capped = requests / PROVIDER_RATES['google-drive'].perSecond;
    console.log(`[import bench] 10,000 files: ${seconds.toFixed(1)} s (${(10_000 / seconds).toFixed(0)} files/s), ${versions} versions; re-run ${rerunSeconds.toFixed(1)} s; ${requests} requests = ${(capped / 60).toFixed(1)} min at Drive's cap`);
    record('files-drive-d3-tree', { files: 10_000, folders: 100, seconds, filesPerSecond: 10_000 / seconds, versions, rerunSeconds,
      requests, minutesAtProviderCap: capped / 60 });
  }, 900_000);

  it(`streams a ${(BIG / 1024 ** 3).toFixed(1)} GiB file into data in constant memory, a Range request per part`, async () => {
    const f = await fixture((p) => { p.add({ id: 'huge', name: 'huge.mov', parent: 'root', size: BIG, seed: 'huge' }); });
    const rss: number[] = [];
    const base = process.memoryUsage().rss;
    const sampler = setInterval(() => rss.push(process.memoryUsage().rss), 250);
    cleanups.push(() => clearInterval(sampler));
    const started = Date.now();
    const begun = await f.call('POST', '', { connection: 'conn_drive', to: 'site/data/raw' });
    expect(begun.status).toBe(201);
    const done = await f.finish(begun.body.id, 3_600_000);
    const seconds = (Date.now() - started) / 1000;
    clearInterval(sampler);
    expect(done.import).toMatchObject({ state: 'done', files: { done: 1 }, bytes: { done: BIG } });
    const peak = Math.max(...rss) - base;
    // One Range request per part.
    const ranges = f.google.log.filter((entry) => entry.range).map((entry) => entry.range);
    expect(ranges.length).toBe(Math.ceil(BIG / PART));
    // Read back whole and compared, streamed too.
    const hash = crypto.createHash('sha256');
    const response = await f.get('site/data/raw/My Drive/huge.mov', f.maintainer, true) as unknown as Response;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) hash.update(chunk);
    expect(hash.digest('hex')).toBe(generatedHash('huge', BIG));
    console.log(`[import bench] ${BIG} bytes: ${seconds.toFixed(1)} s (${(BIG / 1024 ** 2 / seconds).toFixed(0)} MiB/s), rss peak +${(peak / 1024 ** 2).toFixed(0)} MiB`);
    record('files-drive-d3-big-file', { bytes: BIG, seconds, mibPerSecond: BIG / 1024 ** 2 / seconds, rssPeakAboveStartMiB: peak / 1024 ** 2, parts: ranges.length });
    // Constant memory: what it holds does not grow with the file (B1b measured +0.3 GB for its writer whatever the size).
    expect(peak).toBeLessThan(900 * 1024 * 1024);
  }, 3_600_000);
});
