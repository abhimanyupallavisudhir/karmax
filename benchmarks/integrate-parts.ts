/** Merging newer published data into a copy saved in parts, before Review, at
 * pramana#231's shape (2026-12-22): `raw_data` in 165 parts, 1.69M files, of
 * which the world held one (`submissions`, 13 files, its own). Since it forked,
 * other tasks had saved every part again (111 with the same files, 54 with real
 * changes). tavya.io spent 68 minutes there, and the person's Confirm waited.
 *
 * Real restic through the on-demand fixture (tests/helpers/on-demand-fixture.ts):
 * a task re-saves every part (touching the unchanged ones, so each gets a new
 * snapshot as on tavya.io), changes 54 as tavya.io's had, and publishes; the
 * reader then merges that version in (`integratePublished`), timed, with its
 * host restic comparisons (`changeSet`) counted.
 *
 * The cost is per part and per file (restic reads every tree of a part it
 * compares), not per byte, so files are tiny; `--scale` shrinks every part's
 * file count (1 = tavya.io's 1.69M files; part count and shape are kept).
 *
 * Usage: npx tsx benchmarks/integrate-parts.ts [--scale 0.1] [--out file.json] */
import fs from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { RESOURCE, cleanup, fixture } from '../tests/helpers/on-demand-fixture.js';

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const SCALE = Number(arg('--scale') ?? 0.1);
const out = arg('--out');

/** tavya.io's parts, largest first: [files now, files at the fork, same files and bytes]. */
const SHAPE: Array<[number, number, 0 | 1]> = JSON.parse(fs.readFileSync(new URL('./integrate-parts-shape.json', import.meta.url), 'utf8'));

const name = (index: number) => `p${String(index).padStart(3, '0')}`;
const scaled = (files: number) => (files ? Math.max(1, Math.round(files * SCALE)) : 0);
const file = (part: string, n: number) => `${part}/d${Math.floor(n / 1000)}/f${n}.txt`;

async function main() {
  const started = performance.now();
  const initial: Record<string, string> = {};
  SHAPE.forEach(([, before], index) => { for (let n = 0; n < scaled(before); n++) initial[file(name(index), n)] = `${index}:${n}\n`; });
  const f = await fixture(initial);
  const setupFiles = Object.keys(initial).length;
  console.log(`${SHAPE.length} parts, ${setupFiles.toLocaleString('en')} files at the fork (scale ${SCALE}): ${Math.round(performance.now() - started) / 1000} s`);

  // The reader holds only its own new part.
  const reader = await f.task('Reader');
  for (let n = 0; n < 13; n++) f.write(reader.world, `submissions/s${n}.txt`, `submission ${n}\n`);

  // Another task saves every part again, as tavya.io's had.
  const other = await f.task('Other');
  const present = SHAPE.map((_, index) => index).filter((index) => scaled(SHAPE[index]![1]) > 0);
  const got = await f.tool(other.world, 'get', ...present.map((index) => `${RESOURCE}/${name(index)}`));
  if (got.code !== 0) throw new Error(`get: ${got.stderr}`);
  const later = new Date(Date.now() + 60_000);
  SHAPE.forEach(([now, before, same], index) => {
    const part = name(index);
    if (same) {
      // Saved again with the same files and bytes, but a new snapshot (as tavya.io's were, by
      // saves from before #1677, which made one even of an unchanged part): one file rewritten, same size.
      const first = f.at(other.world, file(part, 0));
      if (fs.existsSync(first)) { fs.writeFileSync(first, fs.readFileSync(first, 'utf8').replace(/\n$/, '\t')); fs.utimesSync(first, later, later); }
      return;
    }
    for (let n = scaled(before); n < scaled(now); n++) f.write(other.world, file(part, n), `${index}:${n} new\n`);
    for (let n = scaled(now); n < scaled(before); n++) f.remove(other.world, file(part, n));
    if (scaled(now) && scaled(now) === scaled(before)) f.write(other.world, file(part, 0), `${index}:0 changed\n`);
  });
  await f.publish(other.task.id, 'other');
  const theirs = await f.current();
  const changedSnapshots = Object.entries(f.parts(theirs)).filter(([part, value]) => f.parts(f.first)[part]?.snapshot !== value.snapshot).length;
  console.log(`published: ${theirs.files?.toLocaleString('en')} files; ${changedSnapshots} parts with a new snapshot; setup ${Math.round(performance.now() - started) / 1000} s`);

  const restic = f.resources.restic as unknown as { changeSet: (...args: unknown[]) => Promise<unknown> };
  const real = restic.changeSet.bind(restic);
  let compares = 0; let compareMs = 0;
  restic.changeSet = async (...args: unknown[]) => {
    const at = performance.now();
    try { return await real(...args); } finally { compares++; compareMs += performance.now() - at; }
  };
  const progress: unknown[] = [];
  const at = performance.now();
  const [report] = await f.resources.integratePublished(reader.task.id, { onProgress: (next) => progress.push(next) });
  const seconds = (performance.now() - at) / 1000;
  const result = {
    at: new Date().toISOString(), host: `${os.cpus().length} vCPU, ${Math.round(os.totalmem() / 2 ** 30)} GB`, scale: SCALE,
    parts: SHAPE.length, filesAtFork: setupFiles, filesNow: theirs.files, partsWithNewSnapshot: changedSnapshots,
    integrateSeconds: Math.round(seconds * 100) / 100, filesPerSecond: Math.round((theirs.files ?? 0) / seconds),
    hostComparisons: compares, hostComparisonSeconds: Math.round(compareMs / 10) / 100,
    mergeProgressEvents: progress.filter((next) => (next as { phase?: string }).phase === 'merge').length,
    report: report && { added: report.added, modified: report.modified, deleted: report.deleted, unheldParts: report.unheldParts },
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  await cleanup();
}

main().catch(async (error) => { console.error(error); await cleanup().catch(() => undefined); process.exit(1); });
