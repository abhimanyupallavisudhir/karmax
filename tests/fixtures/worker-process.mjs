// A real subprocess exercising the production protocol with controlled failures.
import { announceEventsAppended, serveWorkerProcess } from '../../src/temporal/worker-process-server.ts';
import { followUpMark, wireFollowUpWakes } from '../../src/activities/follow-up-wakes.ts';
const mode = process.env.WORKER_FIXTURE_MODE;
serveWorkerProcess(async () => ({
  worker: {
    async start() {
      if (mode === 'rejected-callback') setTimeout(() => {
        void Promise.reject(new Error('callback write failed'));
        setTimeout(() => announceEventsAppended(), 0); // still alive after the rejection
      }, 10);
      if (mode === 'frozen') while (true) { /* deliberate CPU stall */ }
      if (mode === 'frozen-idle') setTimeout(() => { while (true) { /* deliberate CPU stall */ } }, 50);
      if (mode === 'journaled') {
        wireFollowUpWakes();
        const seen = new Map();
        setInterval(() => {
          for (const taskId of ['task-a', 'task-b']) {
            const mark = followUpMark(taskId);
            if (mark && mark !== seen.get(taskId)) { seen.set(taskId, mark); process.send({ type: 'fixture.journaled', taskId }); }
          }
        }, 5).unref();
      }
      if (mode === 'announce') setTimeout(() => {
        for (let i = 0; i < 5; i++) announceEventsAppended(); // one burst of commits
        setTimeout(() => announceEventsAppended(), 50); // a later commit
      }, 20);
    },
    async refresh() {
      if (mode === 'crash-refresh') process.exit(7);
      if (mode === 'frozen-refresh') while (true) { /* deliberate CPU stall */ }
      await new Promise(resolve => setTimeout(resolve, 20));
      if (mode === 'reject-refresh') throw new Error('bundle rejected');
    },
    async stop() { if (mode === 'failed-stop') throw new Error('drain failed'); },
    // A deploy drain with one activity that finishes 50 ms after polling stops.
    ...(mode === 'drain' ? (() => {
      let done;
      const finished = new Promise(resolve => { done = resolve; });
      return { async drain() { setTimeout(done, 50); }, idle: () => finished, inFlight: () => 1, endDrain() { done(); } };
    })() : {}),
    ...(mode === 'drain-crash' ? { async drain() { setTimeout(() => process.exit(3), 50); }, idle: () => new Promise(() => {}), inFlight: () => 1 } : {}),
    ...(mode === 'cache-status' ? { status: () => ({ workflowCache: { cached: 3, limit: 250, shrinks: 1 },
      workflows: { usedBytes: 10, limitBytes: 20 } }) } : {}),
  },
  async close() {},
}));
process.send({ type: 'fixture.ready' });
