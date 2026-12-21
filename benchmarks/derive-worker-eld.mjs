// Preload for benchmarks/derive-worker-event-loop.ts (NODE_OPTIONS=--import=<this file>):
// the app's gateway (src/main.ts) and its activity-worker child each write their own
// event-loop delay, once a second, to KARMAX_BENCH_ELD_DIR/<role>.jsonl (p50, p99 and
// max in ms over that second, from node:perf_hooks at 1 ms resolution). Any other
// Node process the app starts (git helpers, converter hosts) inherits it and does nothing.
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const dir = process.env.KARMAX_BENCH_ELD_DIR;
const script = process.argv[1] ?? '';
const role = script.endsWith('activity-worker-main.ts') ? 'worker' : script.endsWith(path.join('src', 'main.ts')) ? 'gateway' : undefined;
if (dir && role) {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const file = path.join(dir, `${role}.jsonl`);
  setInterval(() => {
    const ms = (ns) => Math.round(ns / 1e4) / 100;
    fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), p50: ms(histogram.percentile(50)), p99: ms(histogram.percentile(99)), max: ms(histogram.max) })}\n`);
    histogram.reset();
  }, 1000).unref();
}
