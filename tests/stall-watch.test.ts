import { afterEach, expect, it } from 'vitest';
import { describeBusy, describeStall, EventLoopStall, stallThresholdMs, SUMMARIZE, watchStalls, type BusyReport, type StallReport, type StallWatch } from '../src/runtime/stall-watch.js';
import { errorFingerprint } from '../src/platform/error-reports.js';

let watch: StallWatch | undefined;
afterEach(async () => { await watch?.stop(); watch = undefined; });

function freezeTheLoopForATest(ms: number): number {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
  return x;
}
// A loop already running when sampling starts runs on-stack-replaced code the
// profiler has no record of, so its time is its caller's: the report names
// the step that called it (here this one), never the code around it.
function holdTheLoopForATest(ms: number): number { return freezeTheLoopForATest(ms) + 1; }

async function nextStall(reports: StallReport[], ms = 5_000): Promise<StallReport> {
  const deadline = Date.now() + ms;
  while (!reports.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(reports.length).toBeGreaterThan(0);
  return reports.shift()!;
}

// tavya-error 67fdc0137fcaceba: after a boot the gateway's loop stood still
// for 11.46 s and nothing could say what ran. A stall now names its code.
it('names the code that held the event loop, while it held it', async () => {
  const reports: StallReport[] = [];
  watch = watchStalls({ thresholdMs: 200, report: (stall) => reports.push(stall) });
  await new Promise((resolve) => setTimeout(resolve, 300)); // the watcher is up
  holdTheLoopForATest(1_200);
  const stall = await nextStall(reports);
  expect(stall.blockedMs).toBeGreaterThanOrEqual(1_000);
  expect(stall.blockedMs).toBeLessThan(2_500);
  // How many samples a stall gets is the CPU its thread got: a loaded CI
  // runner gave this one 18 (CI #4846), an idle machine ~1000. What is
  // asserted is what it names, from however many there were.
  expect(stall.samples).toBeGreaterThan(0);
  const culprit = /^(hold|freeze)TheLoopForATest \(.*tests\/stall-watch\.test\.ts:\d+\)$/;
  expect(stall.stack[0]).toMatch(culprit);
  expect(stall.top.find(({ frame }) => frame === stall.stack[0])!.share).toBeGreaterThan(0.5);
  expect(describeStall(stall)).toMatch(/^event loop stood still 1\.\d s: .*\d+% (hold|freeze)TheLoopForATest \(/);
  // A loop that keeps running is never reported.
  for (let i = 0; i < 10; i++) { holdTheLoopForATest(50); await new Promise((resolve) => setTimeout(resolve, 20)); }
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(reports).toEqual([]);
});

it('reports a stall as a bug of its culprit', () => {
  const stall = (frame: string): StallReport => ({ blockedMs: 11_460, samples: 9_000, top: [{ frame, share: 0.9 }], stack: [frame, 'boot (src/main.ts:1141)'] });
  const one = new EventLoopStall(stall('parseHistory (src/store/history.ts:40)'), 'gateway');
  const again = new EventLoopStall({ ...stall('parseHistory (src/store/history.ts:52)'), blockedMs: 6_000 }, 'gateway');
  const other = new EventLoopStall(stall('walkFiles (src/world/files.ts:7)'), 'gateway');
  expect(one.message).toBe('event loop stood still 11.5 s: 90% parseHistory (src/store/history.ts:40); stack: parseHistory (src/store/history.ts:40) ← boot (src/main.ts:1141) (gateway)');
  const key = (error: Error) => errorFingerprint('stall', error.name, error.message, error.stack);
  expect(key(one)).toBe(key(again));
  expect(key(one)).not.toBe(key(other));
  expect(describeStall({ blockedMs: 3_000, samples: 0, top: [], stack: [] })).toMatch(/no JavaScript ran during it/);
});

// tavya-error 19910cc126ca6285: a 15 s stall whose most sampled node was
// (garbage collector) (39%) was reported with "stack: (garbage collector)", so
// it named no code and became a bug apart from its culprit's, 51418bff3c9e7555
// (addPack ← addIndexFile ← repository.ts, the same stall with less GC).
it('names the code behind a stall even when garbage collection took most of it', () => {
  const summarize = new Function(`${SUMMARIZE}; return summarize;`)() as (profile: unknown) => Omit<StallReport, 'blockedMs'>;
  const src = (file: string) => `file:///app/src/world/restic-native/${file}`;
  const node = (id: number, functionName: string, url: string, children: number[] = []) =>
    ({ id, callFrame: { functionName, url, lineNumber: 0 }, children });
  const nodes = [
    node(1, '(root)', '', [2, 3, 4, 5]),
    node(2, '(garbage collector)', ''), node(3, '(program)', ''), node(4, '(idle)', ''),
    node(5, 'processTicksAndRejections', 'node:internal/process/task_queues', [6]),
    node(6, '', src('repository.ts'), [7]),
    node(7, 'addIndexFile', src('blob-index.ts'), [8]),
    node(8, 'addPack', src('blob-index.ts'), [9, 10]),
    node(9, 'reserve', src('blob-index.ts')),
    node(10, 'hexWrite', ''),
  ];
  const samples = (id: number, n: number) => Array<number>(n).fill(id);
  const profile = { nodes, samples: [...samples(2, 39), ...samples(8, 28), ...samples(9, 14), ...samples(10, 5), ...samples(3, 14), ...samples(4, 50)] };
  const stall = { blockedMs: 14_973, ...summarize(profile) };
  expect(stall.samples).toBe(100); // idle is not the loop standing still
  expect(stall.top[0]).toEqual({ frame: '(garbage collector)', share: 0.39 });
  expect(stall.stack).toEqual(['addPack (src/world/restic-native/blob-index.ts:1)', 'addIndexFile (src/world/restic-native/blob-index.ts:1)',
    '(anonymous) (src/world/restic-native/repository.ts:1)', 'processTicksAndRejections (node:internal/process/task_queues:1)']);
  const key = (error: Error) => errorFingerprint('stall', error.name, error.message, error.stack);
  expect(key(new EventLoopStall(stall, 'gateway'))).toBe('51418bff3c9e7555');
  // Only when nothing but V8's own work was sampled is that the culprit.
  expect(summarize({ nodes, samples: [...samples(2, 9), ...samples(3, 1)] }).stack).toEqual(['(garbage collector)']);
});

it('is on at a second by default, and off at 0', () => {
  expect(stallThresholdMs({})).toBe(1_000);
  expect(stallThresholdMs({ KARMAX_STALL_REPORT_MS: '2500' })).toBe(2_500);
  expect(stallThresholdMs({ KARMAX_STALL_REPORT_MS: '0' })).toBe(0);
  expect(watchStalls({ thresholdMs: 0, report: () => {} })).toBeUndefined();
});

// #1895: a deploy's new app ran at 100% CPU for a minute and every route took
// seconds, yet its loop never stood still for 1 s, so nothing said what ran.
// A loop kept busy (here 40 ms at a time, yielding between) is named too.
it('names what keeps the event loop busy without ever stopping it, once per gap', async () => {
  const busy: BusyReport[] = [];
  watch = watchStalls({ thresholdMs: 5_000, report: () => {}, busy: { share: 0.8, forMs: 600, sampleMs: 400, gapMs: 60_000, report: (report) => busy.push(report) } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const end = Date.now() + 3_000;
  while (Date.now() < end && !busy.length) { holdTheLoopForATest(40); await new Promise((resolve) => setImmediate(resolve)); }
  expect(busy).toHaveLength(1);
  expect(busy[0]!.share).toBeGreaterThanOrEqual(0.8);
  expect(busy[0]!.busyMs).toBeGreaterThanOrEqual(600);
  expect(busy[0]!.samples).toBeGreaterThan(0);
  expect(busy[0]!.top.map(({ frame }) => frame).join(' ')).toMatch(/(hold|freeze)TheLoopForATest/);
  expect(describeBusy(busy[0]!)).toMatch(/^event loop busy \d+% for \d+(\.\d)? s: .*TheLoopForATest/);
  // Busy again within the gap: no second report.
  const again = Date.now() + 1_500;
  while (Date.now() < again) { holdTheLoopForATest(40); await new Promise((resolve) => setImmediate(resolve)); }
  expect(busy).toHaveLength(1);
});

it('never reports a loop that is mostly idle', async () => {
  const busy: BusyReport[] = [];
  watch = watchStalls({ thresholdMs: 5_000, report: () => {}, busy: { share: 0.8, forMs: 400, sampleMs: 200, gapMs: 60_000, report: (report) => busy.push(report) } });
  for (let i = 0; i < 30; i++) { holdTheLoopForATest(10); await new Promise((resolve) => setTimeout(resolve, 40)); }
  expect(busy).toEqual([]);
});

// #1897: a 2.2 s stall after a deploy was a module compiled on first load, and
// its stack ran out at 12 frames of tsx and Node's loader before reaching the
// code of ours that loaded it. The report now ends with that code.
it('names our own code even below a deep stack of library frames', () => {
  const summarize = new Function(`${SUMMARIZE}; return summarize;`)() as (profile: unknown) => Omit<StallReport, 'blockedMs'>;
  const node = (id: number, functionName: string, url: string, children: number[] = []) =>
    ({ id, callFrame: { functionName, url, lineNumber: 0 }, children });
  const library = Array.from({ length: 14 }, (_, i) => node(10 + i, `load${i}`, 'node:internal/modules/cjs/loader', [10 + i + 1]));
  const nodes = [
    node(1, '(root)', '', [2]),
    node(2, 'startupJob', 'file:///app/src/main.ts', [3]),
    node(3, 'loadProvider', 'file:///app/src/world/connections.ts', [10]),
    ...library.slice(0, -1),
    node(23, 'load13', 'node:internal/modules/cjs/loader', [24]),
    node(24, 'runCallSync', 'file:///app/node_modules/esbuild/lib/main.js'),
  ];
  const stack = summarize({ nodes, samples: Array<number>(20).fill(24) }).stack;
  expect(stack[0]).toBe('runCallSync (node_modules/esbuild/lib/main.js:1)');
  expect(stack).toHaveLength(14);
  expect(stack.at(-2)).toBe('…');
  expect(stack.at(-1)).toBe('loadProvider (src/world/connections.ts:1)');
  const message = describeStall({ blockedMs: 2_200, ...summarize({ nodes, samples: Array<number>(20).fill(24) }) });
  expect(message).toContain('← … ← loadProvider (src/world/connections.ts:1)');
  // A stack that reaches our code within the cap is left as it was.
  expect(summarize({ nodes: [node(1, '(root)', '', [2]), node(2, 'f', 'file:///app/src/a.ts', [3]), node(3, 'g', 'node:fs')], samples: [3, 3] }).stack)
    .toEqual(['g (node:fs:1)', 'f (src/a.ts:1)']);
});
