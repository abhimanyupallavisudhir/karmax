import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type http from 'node:http';
import { cleanup, fixture, RESOURCE } from './helpers/on-demand-fixture.js';

afterEach(cleanup);

/**
 * What one `tavya-data get <file>` costs in storage requests and bytes
 * (wiki features/resource-storage § A task chooses its data): every request
 * restic makes to the repository, counted where tavya serves them. Cold is a
 * world's first get (no restic cache); warm, the next one. restic reads a
 * file's data blobs by range, not whole packs; what it reads whole, once per
 * world, is the index (~45 bytes a file) and the packs holding the folder
 * trees on the way to the file, which it caches. Measured 2026-12-16 at 400,000
 * files: cold 28 requests, 37.6 MB (17.8 MB index, 19.8 MB tree packs); warm
 * 14 requests, 6.5 KB. A whole-part get pays the same index once.
 *
 * KARMAX_GET_COST_FILES (default 3000) sizes the resource; at a few hundred
 * thousand files it measures the index per file, to scale to any resource.
 * KARMAX_GET_COST_OUT writes the numbers as JSON.
 */
const FILES = Number(process.env.KARMAX_GET_COST_FILES ?? 3000);
const PARTS = 4;
const PER_FOLDER = 100;

type Count = { requests: number; bytes: number };
type Tally = Record<string, Count>;

function kind(method: string, route: string): string {
  const [, area = ''] = route.split('?')[0]!.split('/');
  return `${method} ${['data', 'index', 'snapshots', 'keys', 'locks', 'config'].includes(area) ? area : area || 'repo'}`;
}

describe('a single-file get', () => {
  it(`costs a few dozen requests cold and a few KB warm (${FILES.toLocaleString('en-US')} files)`, async () => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-get-cost-'));
    try {
      // Text files of 1–3 KB in folders of 100: a corpus's shape.
      for (let index = 0; index < FILES; index++) {
        const folder = path.join(source, `part${index % PARTS}`, `vol${Math.floor(index / PARTS / PER_FOLDER)}`);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, `page${index}.txt`), crypto.randomBytes(512 + (index % 1024)).toString('base64'));
      }
      const f = await fixture({ 'README.md': 'corpus' });
      await f.resources.importDirectory(f.data.id, source);
      const { world } = await f.task('One page', {}, undefined, { data: { raw_data: 'none' } });
      const tally: Tally = {};
      const handle = f.resources.repositoryServer.handle.bind(f.resources.repositoryServer);
      f.resources.repositoryServer.handle = async (req: http.IncomingMessage, res: http.ServerResponse, route: string, options) => {
        const key = kind(req.method ?? 'GET', route);
        const count = tally[key] ??= { requests: 0, bytes: 0 };
        count.requests++;
        const write = res.write.bind(res); const end = res.end.bind(res);
        const add = (chunk: unknown) => { if (chunk && typeof chunk !== 'function') count.bytes += Buffer.byteLength(chunk as Buffer); };
        res.write = ((chunk: unknown, ...rest: unknown[]) => { add(chunk); return (write as any)(chunk, ...rest); }) as typeof res.write;
        res.end = ((chunk?: unknown, ...rest: unknown[]) => { add(chunk); return (end as any)(chunk, ...rest); }) as typeof res.end;
        return handle(req, res, route, options);
      };
      const measure = async (file: string) => {
        for (const key of Object.keys(tally)) delete tally[key];
        const started = Date.now();
        const result = await f.tool(world, 'get', `${RESOURCE}/${file}`);
        expect(result.code, result.stderr).toBe(0);
        const total = Object.values(tally).reduce((sum, count) => ({ requests: sum.requests + count.requests, bytes: sum.bytes + count.bytes }),
          { requests: 0, bytes: 0 });
        return { file, ms: Date.now() - started, total, byKind: structuredClone(tally) };
      };
      const cache = path.join(world.handle.root, '.karmax-injection/restic-cache');
      fs.rmSync(cache, { recursive: true, force: true });
      const cold = await measure('part1/vol0/page1.txt');
      const warm = await measure(`part2/vol${Math.floor((FILES - 1) / PARTS / PER_FOLDER)}/page${(Math.floor((FILES - 1) / PARTS) * PARTS) - 2}.txt`);
      const indexBytes = cold.byKind['GET index']?.bytes ?? 0;
      const report = { files: FILES, cold, warm, indexBytesPerFile: indexBytes / FILES,
        indexAt1_6MFiles: Math.round(indexBytes / FILES * 1.6e6) };
      console.log(JSON.stringify(report, null, 2));
      if (process.env.KARMAX_GET_COST_OUT) fs.writeFileSync(process.env.KARMAX_GET_COST_OUT, JSON.stringify(report, null, 2));
      // Cold: the tree packs on the way (a few at most), never the part's data packs.
      expect(cold.byKind['GET data']?.requests ?? 0).toBeLessThanOrEqual(6);
      expect(cold.total.requests).toBeLessThan(60);
      // Warm: the file's own blobs, read by range.
      expect(warm.byKind['GET data']?.bytes ?? 0).toBeLessThan(1e6);
      // Warm, the index is not read again (only what changed since: a few KB).
      expect(warm.byKind['GET index']?.bytes ?? 0).toBeLessThan(Math.max(10_000, indexBytes / 20));
      expect(warm.total.requests).toBeLessThan(30);
    } finally { fs.rmSync(source, { recursive: true, force: true }); }
  }, 30 * 60_000);
});
