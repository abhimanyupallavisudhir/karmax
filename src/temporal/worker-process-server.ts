import fs from 'node:fs';
import { reportError } from '../platform/error-reports.js';
import { Worker as Guardian } from 'node:worker_threads';
import type { WorkerManager } from './worker-pool.js';
import type { ExternalWorkflowRef } from '../packages/bundle.js';
import { heapNow, type WorkerHeap, type WorkerJournaledNotice, type WorkerProcessRequest, type WorkerProcessReply, type WorkerProcessNotice } from './worker-process.js';
import { followUpJournaled } from '../activities/follow-up-wakes.js';
import { storeMetricsSnapshot } from '../store/transaction-metrics.js';

export interface WorkerProcessRuntime {
  worker: Pick<WorkerManager, 'start' | 'refresh' | 'stop'> & { status?(): Pick<WorkerHeap, 'workflows' | 'workflowCache'> }
    & Partial<Pick<WorkerManager, 'drain' | 'endDrain' | 'idle' | 'inFlight'>>;
  close(): Promise<void>;
  /** This process's derivation jobs, Git mirror counters and restic pools (it runs the derive queue), sent with every ping. */
  derive?(): import('../platform/derive-metrics.js').DeriveProcessSnapshot;
  /** A deploy drain: give up this home's worker lock once polling has stopped,
   * and hold the database pool to a drainer's share (wiki planned/deploy-drain). */
  drained?(): void;
}

/** How long a drain's end waits for its activities to stop and report before
 * the process exits (an agent turn stops its harness first); what still runs
 * is abandoned then. With the 3 s kill deadline after it, inside the
 * gateway's own wait (`END_WAIT_MS`, src/runtime/deploy-drain.ts). */
export const DRAIN_END_WAIT_MS = 30_000;
/** The worker process kills itself this long after it starts stopping. */
export const STOP_DEADLINE_MS = 3_000;

/** A separate event loop enforces parent lifetime even if provider parsing
 * wedges the activity thread. PID start time prevents mistaking a recycled PID
 * for the original supervisor. This guard intentionally fails closed on Linux. */
function watchParent(): Guardian {
  if (process.platform !== 'linux') throw new Error('supervised workers require Linux');
  const parent = process.ppid;
  const stat = fs.readFileSync(`/proc/${parent}/stat`, 'utf8');
  const identity = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
  const guardian = new Guardian(`
    const fs = require('node:fs');
    const { workerData } = require('node:worker_threads');
    function check() {
      try {
        const stat = fs.readFileSync('/proc/' + workerData.parent + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);
        if (fields[19] === workerData.identity && fields[0] !== 'Z') return;
      } catch {}
      process.kill(workerData.child, 'SIGKILL');
    }
    check();
    setInterval(check, 100);
  `, { eval: true, workerData: { parent, identity, child: process.pid } });
  guardian.on('error', () => process.kill(process.pid, 'SIGKILL'));
  guardian.unref();
  return guardian;
}

let eventsAnnounced = false;
/** Tell the supervisor that events were committed here, so its relay delivers
 * them now instead of at its next poll (LT-15). One notice per burst. */
export function announceEventsAppended(): void {
  if (eventsAnnounced || !process.send || !process.connected) return;
  eventsAnnounced = true;
  setImmediate(() => {
    eventsAnnounced = false;
    if (!process.connected) return;
    const notice: WorkerProcessNotice = { type: 'worker.events' };
    process.send!(notice, () => { /* a lost hint is recovered by polling */ });
  });
}

/** Trusted child entrypoints install this before constructing runtime services.
 * No application state is opened until the supervisor sends its start request.
 * The factory must clean up partial initialization if it throws.
 */
export function serveWorkerProcess(create: () => Promise<WorkerProcessRuntime>, options: { stopTimeoutMs?: number } = {}): void {
  if (!process.send || !process.connected) throw new Error('worker entrypoint requires a supervisor IPC channel');
  // Mirror the primary process backstop: an isolated rejected promise must not
  // terminate every unrelated activity hosted by this worker. Synchronous
  // uncaught exceptions still use Node's normal crash/restart behavior.
  process.on('unhandledRejection', reason => {
    console.error('unhandled rejection (worker kept running):', reason instanceof Error ? reason.stack ?? reason.message : reason);
    reportError({ kind: 'rejection', error: reason, where: 'worker process' });
  });
  const guardian = watchParent();
  let runtime: WorkerProcessRuntime | undefined;
  let started = false;
  let closing = false;
  let pending = 0;
  let queue = Promise.resolve();
  let shutdown: Promise<void> | undefined;
  const reply = (id: number, ok: boolean, error?: string, extra: Partial<WorkerProcessReply> = {}): Promise<void> => new Promise(resolve => {
    if (!process.connected) return resolve();
    const response: WorkerProcessReply = { ...extra, type: 'worker.reply', id, ok, ...(error ? { error } : {}) };
    process.send!(response, () => resolve());
  });
  const drain = () => shutdown ??= (async () => {
    // If the worker cannot drain, process termination owns cleanup. Do not
    // close its Store/client while activities may still be using them.
    await runtime?.worker.stop();
    await runtime?.close();
  })();
  const deadline = () => {
    const timer = setTimeout(() => process.kill(process.pid, 'SIGKILL'), options.stopTimeoutMs ?? STOP_DEADLINE_MS);
    timer.unref();
  };
  // A deploy drain (wiki planned/deploy-drain): polling stopped, activities
  // still running. The process exits by itself once none is left, or once its
  // end (the supervisor's deadline, or a stop) has stopped them.
  let draining = false;
  const finish = () => {
    if (closing) return;
    closing = true;
    deadline();
    void drain().then(() => process.exit(0), () => process.exit(1));
  };
  const endDrain = (waitMs = DRAIN_END_WAIT_MS) => {
    runtime?.worker.endDrain?.();
    const waited = setTimeout(finish, waitMs);
    waited.unref();
    void runtime?.worker.idle?.().then(() => { clearTimeout(waited); finish(); });
  };
  const stop = () => {
    if (draining) { endDrain(20_000); return; }
    if (closing) return;
    closing = true;
    deadline();
    void queue.finally(drain).then(() => process.exit(0), () => process.exit(1));
  };
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.on('message', (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const journaled = value as Partial<WorkerJournaledNotice>;
    if (journaled.type === 'worker.journaled') {
      if (Array.isArray(journaled.taskIds))
        for (const taskId of journaled.taskIds.slice(0, 1_000)) if (typeof taskId === 'string') followUpJournaled(taskId);
      return;
    }
    const request = value as Partial<WorkerProcessRequest>;
    if (request.type !== 'worker.request' || !Number.isSafeInteger(request.id)
      || !['start', 'refresh', 'stop', 'ping', 'drain', 'drain-end'].includes(String(request.action))) return;
    const id = request.id!;
    if (closing || (pending >= 16 && request.action !== 'stop')) { void reply(id, false, 'worker is not accepting commands'); return; }
    if (request.action === 'ping') {
      void reply(id, !!runtime, runtime ? undefined : 'worker is not started',
        { heap: heapNow(runtime?.worker.status?.()), store: storeMetricsSnapshot(), ...(runtime?.derive ? { derive: runtime.derive() } : {}) });
      return;
    }
    if (request.action === 'drain-end') {
      if (draining) endDrain();
      void reply(id, draining, draining ? undefined : 'worker is not draining');
      return;
    }
    if (request.action === 'drain') {
      if (!runtime?.worker.drain || draining) { void reply(id, false, draining ? 'worker is already draining' : 'worker cannot drain'); return; }
      draining = true;
      pending++;
      queue = queue.then(async () => {
        try {
          await runtime!.worker.drain!();
          runtime!.drained?.();
          await reply(id, true, undefined, { inFlight: runtime!.worker.inFlight?.() ?? 0 });
          void runtime!.worker.idle?.().then(finish);
        } catch (error) {
          await reply(id, false, error instanceof Error ? error.message : 'worker could not drain');
          endDrain(5_000);
        } finally { pending--; }
      });
      return;
    }
    if (draining) { void reply(id, false, 'worker is draining'); return; }
    if (request.action !== 'stop' && (!Array.isArray(request.packages) || request.packages.some(ref =>
      !ref || typeof ref.type !== 'string' || typeof ref.entryFile !== 'string'))) {
      void reply(id, false, 'invalid workflow package references'); return;
    }
    if (request.action === 'stop') { closing = true; deadline(); }
    pending++;
    queue = queue.then(async () => {
      let exitCode = 0;
      try {
        if (request.action === 'start') {
          if (started) throw new Error('worker already started');
          started = true;
          runtime = await create();
          await runtime.worker.start(request.packages as ExternalWorkflowRef[]);
        } else if (request.action === 'refresh') {
          if (!runtime) throw new Error('worker is not started');
          await runtime.worker.refresh(request.packages as ExternalWorkflowRef[]);
        } else await drain();
        await reply(id, true);
      } catch (error) {
        exitCode = 1;
        await reply(id, false, error instanceof Error ? error.message : 'worker command failed');
      } finally {
        pending--;
        if (request.action === 'stop') {
          await guardian.terminate();
          process.exit(exitCode);
        }
      }
    });
  });
}
