import { Worker } from 'node:worker_threads';
import { reportError } from '../platform/error-reports.js';

/**
 * What froze a process's event loop, named while it is frozen.
 *
 * A long synchronous step (a parse, a sync file or child-process call, a big
 * GC) stops everything the process does: every request, timer and database
 * answer waits. After it, nothing says what it was: the gateway's
 * `karmax_event_loop_delay_max_seconds` read 11.46 after the boot of
 * 2026-12-18 21:13:48 UTC (tavya-error 67fdc0137fcaceba), and no log, metric
 * or stack could say what ran.
 *
 * A worker thread watches a heartbeat the main thread writes into shared
 * memory. Once it is `thresholdMs` old, the worker connects to the main
 * thread's inspector (its messages are served by interrupt, inside running
 * JavaScript) and samples its stack until the heartbeat moves again; then it
 * reports how long the loop stood still and where the samples were. A stall in
 * native code (a synchronous child process or file call) samples no
 * JavaScript, and says so. Costs nothing while the loop runs. A loop already
 * running when sampling starts runs on-stack-replaced code the profiler has no
 * record of, so its time is its caller's: a report names the step that called
 * it, never code around it.
 */
export interface StallReport {
  /** How long the event loop stood still. */
  blockedMs: number;
  /** Samples taken while it did (about one per millisecond of JavaScript). */
  samples: number;
  /** Where they were, most first: `fn (src/x.ts:12)` with its share. */
  top: Array<{ frame: string; share: number }>;
  /** The most sampled stack, innermost first. */
  stack: string[];
}

export interface StallWatch { stop(): Promise<void> }

const BEAT_MS = 50;

/** `KARMAX_STALL_REPORT_MS` (default 1000): how long the loop must stand still to be sampled and reported; 0 turns it off. */
export function stallThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.KARMAX_STALL_REPORT_MS?.trim();
  if (!configured) return 1_000;
  const ms = Number(configured);
  return Number.isFinite(ms) && ms >= 0 ? ms : 1_000;
}

/** The watcher's summary of a CPU profile (exported for tests): JavaScript,
 * evaluated in the worker. */
export const SUMMARIZE = String.raw`
function summarize(profile) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children || []) parent.set(child, node.id);
  const counts = new Map();
  for (const id of profile.samples || []) counts.set(id, (counts.get(id) || 0) + 1);
  const name = (frame) => {
    const url = String(frame.url || '').replace(/^file:\/\//, '').replace(/^.*?\/(src\/)/, '$1').replace(/^.*\/node_modules\//, 'node_modules/');
    return (frame.functionName || (url ? '(anonymous)' : '')) + (url ? ' (' + url + ':' + (frame.lineNumber + 1) + ')' : '');
  };
  const own = new Map();
  // V8's pseudo-frames ((garbage collector), (program)) have no caller: the
  // culprit is the most sampled stack of code, with them only if nothing else ran.
  const pseudo = (frame) => !frame.url && /^\(.*\)$/.test(frame.functionName || '');
  let samples = 0, heaviest, most = 0, fallback, mostPseudo = 0;
  for (const [id, count] of counts) {
    const callFrame = nodes.get(id).callFrame;
    const frame = name(callFrame) || '(unknown)';
    if (frame === '(idle)') continue;
    samples += count;
    own.set(frame, (own.get(frame) || 0) + count);
    if (pseudo(callFrame)) { if (count > mostPseudo) { mostPseudo = count; fallback = id; } }
    else if (count > most) { most = count; heaviest = id; }
  }
  heaviest ??= fallback;
  const stack = [];
  for (let id = heaviest; id !== undefined && stack.length < 12; id = parent.get(id)) {
    const frame = name(nodes.get(id).callFrame);
    if (frame && frame !== '(root)') stack.push(frame);
  }
  const top = [...own].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([frame, count]) => ({ frame, share: samples ? count / samples : 0 }));
  return { samples, top, stack };
}
`;

// CommonJS, evaluated in the worker (no loader there for TypeScript).
const WATCHER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { Session } = require('node:inspector');
const beat = new Float64Array(workerData.beat);
const threshold = workerData.thresholdMs;
let session, since = 0, busy = false, started;
const post = (method, params) => new Promise((resolve, reject) =>
  session.post(method, params || {}, (error, result) => error ? reject(error) : resolve(result)));
${SUMMARIZE}
async function check() {
  const age = Date.now() - beat[0];
  if (!session) {
    if (age < threshold) return;
    since = beat[0];
    session = new Session();
    session.connectToMainThread();
    started = post('Profiler.enable').then(() => post('Profiler.setSamplingInterval', { interval: 1000 })).then(() => post('Profiler.start')).then(() => true, () => false);
    return;
  }
  if (age >= ${BEAT_MS} * 4) return;
  const resumed = beat[0];
  let summary = { samples: 0, top: [], stack: [] };
  try { if (await started) summary = summarize((await post('Profiler.stop')).profile); } catch {}
  try { session.disconnect(); } catch {}
  session = undefined;
  parentPort.postMessage({ blockedMs: Math.max(0, resumed - since - ${BEAT_MS}), ...summary });
}
setInterval(() => { if (busy) return; busy = true; check().finally(() => { busy = false; }); }, ${BEAT_MS});
`;

/** Watch this thread's event loop; `report` hears of each stall of `thresholdMs` or more, once it is over. */
export function watchStalls(options: { report: (stall: StallReport) => void; thresholdMs?: number }): StallWatch | undefined {
  const thresholdMs = options.thresholdMs ?? stallThresholdMs();
  if (!(thresholdMs > 0)) return undefined;
  const beat = new Float64Array(new SharedArrayBuffer(8));
  beat[0] = Date.now();
  const heartbeat = setInterval(() => { beat[0] = Date.now(); }, BEAT_MS);
  heartbeat.unref();
  let worker: Worker;
  try {
    worker = new Worker(WATCHER, { eval: true, workerData: { beat: beat.buffer, thresholdMs },
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 } });
  } catch (error) {
    clearInterval(heartbeat);
    console.warn('  • Event-loop stall watch unavailable:', error instanceof Error ? error.message : error);
    return undefined;
  }
  worker.unref();
  worker.on('message', (stall: StallReport) => { try { options.report(stall); } catch { /* a report must not end the watch */ } });
  worker.on('error', (error) => console.warn('  • Event-loop stall watch stopped:', error.message));
  return { stop: async () => { clearInterval(heartbeat); await worker.terminate(); } };
}

/** "event loop stood still 11.5 s: 62% parse (src/x.ts:12), 20% (garbage collector); stack: parse (src/x.ts:12) ← load (src/y.ts:40)". */
export function describeStall(stall: StallReport): string {
  const head = `event loop stood still ${(stall.blockedMs / 1000).toFixed(1)} s`;
  if (!stall.samples) return `${head}: no JavaScript ran during it (native code: a synchronous child process or file call, or garbage collection)`;
  const top = stall.top.map(({ frame, share }) => `${Math.round(share * 100)}% ${frame}`).join(', ');
  return `${head}: ${top}${stall.stack.length ? `; stack: ${stall.stack.join(' ← ')}` : ''}`;
}

/** The error a long stall is reported as (wiki features/error-reports): its stack the most
 * sampled one, so each culprit is a bug of its own (`errorFingerprint` reads own frames). */
export class EventLoopStall extends Error {
  constructor(readonly stall: StallReport, processName: string) {
    super(`${describeStall(stall)} (${processName})`);
    this.name = 'EventLoopStall';
    const frames = stall.stack.map((frame) => {
      const match = /^(.*) \((.+):(\d+)\)$/.exec(frame);
      return match ? `    at ${match[1] || '<anonymous>'} (/app/${match[2]}:${match[3]}:1)` : `    at ${frame}`;
    });
    this.stack = [`${this.name}: ${this.message}`, ...frames].join('\n');
  }
}

/** A stall this long is a bug, not just a log line: every request, timer and
 * database answer of the process waited for it (as long as a database wait's
 * whole budget, DATABASE_ADMISSION_WAIT_MS). */
export const STALL_ERROR_MS = 5_000;

/** Watch this process's event loop for good: each stall is logged, and one of
 * STALL_ERROR_MS or more is an error report of its culprit (wiki features/error-reports). */
export function watchProcessStalls(processName: string, report: typeof reportError = reportError): StallWatch | undefined {
  return watchStalls({ report: (stall) => {
    console.warn(`[${processName}] ${describeStall(stall)}`);
    if (stall.blockedMs >= STALL_ERROR_MS) report({ kind: 'stall', error: new EventLoopStall(stall, processName), where: `${processName} event loop`,
      detail: { blockedMs: Math.round(stall.blockedMs), samples: stall.samples } });
  } });
}
