/**
 * Node's diagnostic report (`process.report.getReport()`) is synchronous, and
 * by default its `libuv` section names both ends of every socket the process
 * holds with a blocking reverse-DNS lookup (`uv_getnameinfo` without a
 * callback). Libraries call it for one header field — the C library: the
 * Claude Agent SDK on every `query()` to pick its native binary, detect-libc —
 * so in a gateway holding ~100 sockets behind Docker's resolver one call held
 * the event loop for 4–5 s (tavya-error e009eba06ae68e7e: model discovery).
 *
 * `quietProcessReport()` turns the network section off for the whole process
 * (`process.report.excludeNetwork`, Node ≥ 22.13), so no caller, ours or a
 * dependency's, can make a report resolve names; every entry point calls it
 * first. `hostUsesMusl()` is the one libc question this codebase asks, read
 * once per process.
 */

type ReportControls = { excludeNetwork?: boolean; getReport?: () => unknown };

export function quietProcessReport(report: ReportControls | undefined = process.report as ReportControls | undefined): void {
  if (report && 'excludeNetwork' in report) report.excludeNetwork = true;
}

let musl: boolean | undefined;

/** Whether this Linux host's C library is musl (Alpine) rather than glibc. */
export function hostUsesMusl(): boolean {
  quietProcessReport();
  if (musl !== undefined) return musl;
  if (process.platform !== 'linux') return (musl = false);
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    musl = !!report && !report.header?.glibcVersionRuntime;
  } catch {
    musl = false;
  }
  return musl;
}
