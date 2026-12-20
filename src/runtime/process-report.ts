/**
 * Keep `process.report.getReport()` from freezing the process.
 *
 * Node's diagnostic report lists every libuv handle, and by default looks up
 * the host name of each socket's endpoints, synchronously, on the main thread.
 * Libraries call it to learn which C library they run on (glibc or musl):
 * the Claude Agent SDK does at every `query()`, so model discovery
 * (src/agent/models.ts claudeModels) did in the gateway. With the gateway's
 * hundreds of sockets that held its event loop 3.9–5.1 s each time on tavya.io
 * (2026-12-20, #1666: four times in 3.5 h, every request waiting behind it).
 * `excludeNetwork` drops the network part of the report (the endpoints' names
 * and the interfaces), which no caller here reads.
 */
export function keepProcessReportsLocal(report: { excludeNetwork?: boolean } | undefined = processReport()): void {
  if (report) report.excludeNetwork = true;
}

/** `process.report` with `excludeNetwork` (Node 22; not yet in @types/node). */
export function processReport(): (typeof process.report & { excludeNetwork?: boolean }) | undefined {
  return process.report as typeof process.report & { excludeNetwork?: boolean };
}
