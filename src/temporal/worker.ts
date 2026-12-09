import { Worker, NativeConnection, Runtime, DefaultLogger, WorkflowBundle, type WorkerOptions } from '@temporalio/worker';
import { Context } from '@temporalio/activity';
import { ApplicationFailure, IllegalStateError } from '@temporalio/common';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { TASK_QUEUE, TemporalConn } from './config.js';
import { buildActivities, ActivityDeps } from '../activities/index.js';
import { memoryBudget, separateWorkerMode, type HeapUsage, type MemoryBudget } from '../runtime/memory-budget.js';
import { rememberTaskFailure } from '../platform/error-reports.js';
import { activityDrain, inWorkerDrain, WorkerDrain } from './drain-signals.js';

/** Activities that stop themselves on their drain signal (an agent turn stops
 * its harness first); the worker fails them only if they have not within this. */
const SELF_DRAINING = new Set(['runAgentTurn', 'awaitJobs']);
const SELF_DRAIN_BACKSTOP_MS = 60_000;

export interface WorkerHandle {
  run(): Promise<void>;
  shutdown(): void;
  /** A deploy drain (wiki planned/deploy-drain): stop polling and resolve once
   * no poller can take another task; running activities go on. */
  drain(): Promise<void>;
  /** The drain's end: what still runs stops (retryable, picked up by the new worker). */
  endDrain(): void;
  /** Activities running on this worker now. */
  inFlight(): number;
  /** Fail, as retryable, every running activity that does not heartbeat, so
   * Temporal retries it on the next worker now. Only for a worker about to
   * exit: the abandoned work still runs here until the process ends. */
  abandonActivities(): void;
  /** Cached workflows, and the heap of the thread they run in (RT-35). */
  status(): Promise<WorkerStatus>;
  /** Heap snapshots of the workflow threads (each forces a full GC first).
   * Diagnostics and benchmarks only: a snapshot needs about the heap again. */
  workflowHeapSnapshots(): Promise<NodeJS.ReadableStream[]>;
}

export interface WorkerStatus {
  cachedWorkflows: number;
  cacheLimit: number;
  /** The workflow thread's own V8 isolate, separate from the process's main
   * heap: the SDK runs every workflow (and so the sticky cache) in a worker
   * thread. Absent if the SDK stops exposing it. */
  workflowHeap?: HeapUsage;
}

type HeapThread = {
  getHeapStatistics(): Promise<{ used_heap_size: number; heap_size_limit: number }>;
  getHeapSnapshot(): Promise<NodeJS.ReadableStream>;
};

/** The SDK's workflow threads (@temporalio/worker 1.24: `workflowCreator.
 * workerThreadClients[].workerThread`). Internal, so feature-detected; the
 * worker-process Temporal test fails if an upgrade moves it. */
function workflowThreads(worker: Worker): HeapThread[] {
  const clients = (worker as unknown as { workflowCreator?: { workerThreadClients?: { workerThread?: unknown }[] } })
    .workflowCreator?.workerThreadClients ?? [];
  return clients.map(client => client.workerThread as HeapThread)
    .filter(thread => typeof thread?.getHeapStatistics === 'function');
}

async function workflowHeap(worker: Worker): Promise<HeapUsage | undefined> {
  const threads = workflowThreads(worker);
  if (!threads.length) return undefined;
  const stats = await Promise.all(threads.map(thread => thread.getHeapStatistics()));
  return { heapUsed: stats.reduce((sum, s) => sum + s.used_heap_size, 0),
    heapLimit: stats.reduce((sum, s) => sum + s.heap_size_limit, 0) };
}

export interface WorkerOpts {
  /**
   * A prebuilt workflow bundle (from `buildVersionedBundle`) to run instead of
   * the default `workflows/index.ts`. Used when the worker must include
   * externally-loaded workflow packages (§21c); omit for the built-ins only.
   */
  workflowBundle?: WorkflowBundle;
  shutdownGraceTime?: string;
  /** Overrides `workflowCacheSize()`; the heap governor rolls the worker with less. */
  maxCachedWorkflows?: number;
  /** Tests only: leave a patch inactive (false) as a run begun before it
   *  shipped would have it; replay is unaffected (it reads the history). */
  patchActivationCallback?: WorkerOptions['patchActivationCallback'];
}

let runtimeInstalled = false;
function ensureQuietRuntime() {
  if (runtimeInstalled) return;
  // Keep worker logs quiet by default; KARMAX_TEMPORAL_LOG=debug to see them.
  const level = (process.env.KARMAX_TEMPORAL_LOG ?? 'WARN').toUpperCase() as any;
  // The Runtime is one per process. Another copy of this module (a test file
  // re-importing it, wiki ops/ci "Temporal dev server gone mid-shard") or an
  // earlier connection may already have made it: use that one.
  try { Runtime.install({ logger: new DefaultLogger(level) }); }
  catch (error) { if (!(error instanceof IllegalStateError)) throw error; }
  runtimeInstalled = true;
}

/** Generic worker envelope, separate from per-organization agent admission.
 * Hosted tenant queues and trusted usage admission are the concurrency
 * authority, so hosted must not inherit the private machine's conservative 8. */
export function activityTaskConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  return env.KARMAX_MAX_ACT ? Number(env.KARMAX_MAX_ACT)
    : env.KARMAX_DEPLOYMENT === 'hosted' ? 1_000 : 8;
}

/** Workflow heap (MiB of the workflow thread's limit) set aside per cached
 * workflow. A software-dev workflow holding a 1 MB conversation takes about
 * 3.5 MB (0.43 MB plus 3.1 bytes per conversation byte, measured 2026-10-08);
 * the heap governor shrinks the cache at 80% of the limit, so each needs about
 * 4.4 MiB of limit, and 4.9 leaves room for longer conversations. It is also
 * what keeps a 4 GiB container (1228 MiB workflow heap) at 250. */
const WORKFLOW_HEAP_MB_PER_CACHED = 4.9;

/** Sticky workflow cache. Every open task's workflow is queried by the console
 * and by its own running turn, and a query or task for an evicted workflow
 * replays its whole history. The private default suits one person's handful
 * of tasks; a hosted cell keeps hundreds open, so its cache grows with the
 * workflow thread's heap, which grows with the container (RT-35). karmax
 * workflows hold their conversation, so this stays well under the SDK's
 * heap-derived default (about 600 per GiB of heap), which assumes much smaller
 * workflow state. */
export function workflowCacheSize(env: NodeJS.ProcessEnv = process.env,
  budget: () => MemoryBudget = () => memoryBudget({ separateWorker: separateWorkerMode(env), env })): number {
  if (env.KARMAX_MAX_CACHED_WORKFLOWS) return Number(env.KARMAX_MAX_CACHED_WORKFLOWS);
  if (env.KARMAX_DEPLOYMENT !== 'hosted') return 20;
  return Math.max(10, Math.floor(budget().workerHeapMb / WORKFLOW_HEAP_MB_PER_CACHED));
}

/** Workflow tasks in flight at once. All of them run on the SDK's single
 * workflow thread (`reuseV8Context`), so slots add no workflow CPU; what they
 * overlap is the wait for Temporal: history pages for a replay, completions.
 * The 2026-10 load test's wall was that: at 128 tenants workflow tasks waited
 * 8 s for one of 8 slots while the worker process used 113 % CPU, 79 % of it
 * its main thread, so at most a third of a core went to workflows. Hosted therefore takes two per core, which the host's Temporal and
 * PostgreSQL can serve concurrently, from today's 8 (4 cores) up to 16: every
 * accepted task must finish inside Temporal's 10 s workflow-task timeout while
 * queued behind the others on that one thread. Private keeps 8. */
export function workflowTaskConcurrency(env: NodeJS.ProcessEnv = process.env, cores = os.availableParallelism()): number {
  if (env.KARMAX_MAX_WFT) return Number(env.KARMAX_MAX_WFT);
  return env.KARMAX_DEPLOYMENT === 'hosted' ? Math.min(16, Math.max(8, 2 * cores)) : 8;
}

export async function makeWorker(conn: TemporalConn, deps: ActivityDeps = {}, opts: WorkerOpts = {}): Promise<WorkerHandle> {
  const cacheLimit = opts.maxCachedWorkflows ?? workflowCacheSize();
  ensureQuietRuntime();
  const connection = await NativeConnection.connect({ address: conn.address, apiKey: conn.apiKey, tls: conn.tls });
  // Resource caps. The Worker's reusable-VM cache and task-execution pools
  // default to sizes that scale with CPU cores; on a multi-core box several of
  // these (one per test file, plus the dev server) can exhaust RAM. These caps
  // keep one worker small without affecting correctness. Tune via env for prod.
  // Run a prebuilt bundle (built-ins + external packages) when provided, else
  // bundle the built-in workflows from their source path.
  const source = opts.workflowBundle
    ? { workflowBundle: opts.workflowBundle }
    : { workflowsPath: fileURLToPath(new URL('../workflows/index.ts', import.meta.url)) };
  /** Running activities without a heartbeat, by how to abandon them. */
  const running = new Set<(error: Error) => void>();
  /** Activities this worker is running now. */
  let inFlight = 0;
  /** This worker's deploy drain, as its activities see it (drain-signals.ts). */
  const workerDrain = new WorkerDrain();
  const worker = await Worker.create({
    connection,
    namespace: conn.namespace,
    taskQueue: TASK_QUEUE,
    ...source,
    activities: buildActivities(deps),
    maxCachedWorkflows: cacheLimit,
    ...(opts.patchActivationCallback ? { patchActivationCallback: opts.patchActivationCallback } : {}),
    maxConcurrentWorkflowTaskExecutions: workflowTaskConcurrency(),
    maxConcurrentActivityTaskExecutions: activityTaskConcurrency(),
    // Agent activities heartbeat once a second so Temporal can deliver a pending
    // cancellation to their AbortSignal promptly. The SDK otherwise throttles
    // heartbeats for these 2-minute-timeout activities for up to 60 seconds,
    // leaving a cancelled provider subprocess alive long after its task closed.
    maxHeartbeatThrottleInterval: '1 second',
    // Share ONE V8 context across all cached workflows instead of one isolate per
    // workflow. With up to `maxCachedWorkflows` sticky executions, per-isolate
    // heap dominates the worker's RAM; a shared context is the single biggest memory
    // lever here. All bundled code must be trusted: Temporal determinism and
    // VM reuse do not provide a security boundary for tenant-supplied code.
    reuseV8Context: true,
    // Prompt shutdown: stop polling at once and, after a short grace, CANCEL
    // in-flight activities (the agent adapters kill their subprocess on abort),
    // so the drain completes in ~1-2s instead of waiting out a long-running agent
    // turn. tsx-watch SIGKILLs the process 5s after a reload — and karmax
    // landing on its own repo triggers exactly such a reload — so an unbounded
    // drain gets force-killed mid-activity, orphaning agent subprocesses.
    // NOTE: no shutdownForceTime — force-resolving run() skips native worker
    // finalization, which pins the Runtime singleton and breaks every later
    // harness boot in the test suite (main.ts has its own exit backstop for a
    // truly wedged drain).
    shutdownGraceTime: opts.shutdownGraceTime ?? '1 second',
    interceptors: { activity: [() => ({ inbound: { execute: (input, next) => inWorkerDrain(workerDrain, async () => {
      // Where a task's failure was thrown, for its error report: the task
      // itself only says what failed (wiki features/error-reports).
      const failed = (error: unknown): never => {
        try {
          const workflowId = Context.current().info.workflowExecution?.workflowId;
          if (workflowId) rememberTaskFailure(workflowId, error);
        } catch { /* never the activity's problem */ }
        throw error;
      };
      // A deploy drain (wiki planned/deploy-drain) ends this activity with a
      // retryable failure the new worker picks up at once: an agent turn and a
      // job watch stop themselves cleanly on their own drain signal; anything
      // else (and they, a minute late) is failed here.
      // Work a long-poll brought after the drain began runs on the new worker instead.
      if (workerDrain.state !== 'serving') throw workerDrain.handover.signal.reason;
      const drain = activityDrain(false);
      const selfDraining = SELF_DRAINING.has(Context.current().info.activityType);
      const drained = new Promise<never>((_, reject) => drain.signal.addEventListener('abort', () => {
        if (!selfDraining) reject(drain.signal.reason);
        else setTimeout(() => reject(drain.signal.reason), SELF_DRAIN_BACKSTOP_MS).unref();
      }, { once: true }));
      drained.catch(() => undefined);
      inFlight++;
      try {
        // A heartbeating activity of a dead worker is retried at its heartbeat
        // timeout; one that does not heartbeat only at its start-to-close.
        if (Context.current().info.heartbeatTimeoutMs) return await Promise.race([next(input).catch(failed), drained]);
        let abandon!: (error: Error) => void;
        const abandoned = new Promise<never>((_, reject) => { abandon = reject; });
        running.add(abandon);
        try { return await Promise.race([next(input).catch(failed), abandoned, drained]); }
        finally { running.delete(abandon); }
      } finally { inFlight--; }
    }) } })] },
  });

  let runPromise: Promise<void> | undefined;
  return {
    async run() {
      runPromise = worker.run();
      await runPromise;
      await connection.close();
    },
    shutdown() {
      // Idempotent: a drained worker is already shutting down.
      if (['RUNNING', 'INITIALIZED'].includes(worker.getState())) worker.shutdown();
    },
    async drain() {
      // Stop polling; running activities go on, except what is handed over
      // at once. Resolves once neither poller can take another task (DRAINED),
      // or the worker has stopped.
      workerDrain.begin();
      if (worker.getState() === 'RUNNING') worker.shutdown();
      // DRAINING: Core issues no new poll. A long-poll already waiting at the
      // server can still bring one task for up to a minute: an activity is
      // refused at its start below (it runs on the new worker a second later);
      // a workflow task is processed, as in the minute before any deploy.
      const deadline = Date.now() + 30_000;
      while (['RUNNING', 'STOPPING', 'INITIALIZED'].includes(worker.getState())) {
        if (Date.now() > deadline) throw new Error(`the worker did not stop polling (${worker.getState()})`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    endDrain: () => workerDrain.end(),
    inFlight: () => inFlight,
    abandonActivities() {
      // A deploy killed the worker holding task #826's GitHub check: Temporal
      // retried it after its 5-minute start-to-close, and the task's Confirm
      // waited for it all that time.
      for (const abandon of running) abandon(ApplicationFailure.retryable(
        'The worker stopped (a restart or deploy) before this finished; it runs again on the next one.', 'WorkerStopped'));
    },
    async status() {
      return { cachedWorkflows: worker.getStatus().numCachedWorkflows, cacheLimit,
        ...await workflowHeap(worker).then(heap => heap ? { workflowHeap: heap } : {}, () => ({})) };
    },
    workflowHeapSnapshots: () => Promise.all(workflowThreads(worker).map(thread => thread.getHeapSnapshot())),
  };
}
