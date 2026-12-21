import { serveWorkerProcess } from './worker-process-server.js';
import { quietProcessReport } from '../runtime/process-report.js';

// No diagnostic report a dependency asks for may resolve socket names on this loop.
quietProcessReport();

// Install control admission and the independent parent guardian before loading
// any application services. This entrypoint is only for a supervised child.
serveWorkerProcess(async () => {
  const { createActivityWorkerRuntime } = await import('../runtime/activity-worker.js');
  return createActivityWorkerRuntime();
});
