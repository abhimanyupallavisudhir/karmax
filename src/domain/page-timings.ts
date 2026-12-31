/**
 * How long a console page took to draw in a person's browser, as the page
 * reports it once per load (web/app.js `// ── Load timings`, POST
 * /api/console/timings). The gateway only ever timed its own answers, so a
 * page that stayed blank while the browser fetched and ran the console was
 * invisible to it (#1894: a task page blank for minutes while every request
 * of it answered within 1.7 s). Each phase is counted in the route-latency
 * rollups as a route of kind `page` (wiki ops/diagnostics § Route latency):
 * nothing of the page is kept but which phase and how long, from the
 * navigation's start. A phase the page gave up on (it said it couldn't
 * load) is `failed`, counted as an error (500); one the page was left before
 * (closed, reloaded, navigated away) is `left`, at the time it was left,
 * counted as closed before an answer (499): the blank page someone gave up on
 * is the load that matters most.
 *
 * A phone's load is counted apart, as `load shell · phone` and so on: a phone
 * on a mobile network waits for the console far longer than a laptop, and one
 * number for both says neither. Which it is comes from the request's own
 * headers, not from the page (so every console build is sorted alike): a
 * browser that says it is mobile (Chromium's `Sec-CH-UA-Mobile: ?1`, or `Mobi`
 * in its User-Agent, as every phone browser and the phone apps' WebViews
 * write). Tablets do not (an iPad's Safari says it is a Mac), so they count
 * with laptops.
 */

/** The phases a load reports, in the order they happen. */
export const PAGE_PHASES = {
  /** The console's frame (sidebar, header) replaced the loading shell. */
  shell: 'load shell',
  /** A task page's header and message box were drawn. */
  task: 'load task',
  /** A task page's newest messages were drawn. */
  conversation: 'load task conversation',
} as const;
export type PagePhase = keyof typeof PAGE_PHASES;
/** Longer than this is a tab put to sleep mid-load, not a load. */
export const PAGE_PHASE_MAX_MS = 600_000;
/** What a phone's load adds to its phases' routes. */
export const PHONE_ROUTE_SUFFIX = ' · phone';

/** Whether a request came from a phone, by the headers its browser sent. */
export function fromPhone(headers: { userAgent?: string; uaMobile?: string }): boolean {
  if (headers.uaMobile === '?1') return true;
  if (headers.uaMobile === '?0') return false;
  return /Mobi/.test(headers.userAgent ?? '');
}

export interface PageTimings {
  /** Each phase's route, time, and the status it is counted with: 200 drawn, 500 failed, 499 left. */
  phases: Array<{ route: string; ms: number; status: 200 | 499 | 500 }>;
}

/** The timings of one report, or why it is none; `phone`: it came from a phone (fromPhone). */
export function readPageTimings(body: unknown, options: { phone?: boolean } = {}): PageTimings | string {
  if (!body || typeof body !== 'object') return 'a report is an object';
  const { phases, failed, left } = body as { phases?: unknown; failed?: unknown; left?: unknown };
  if (!phases || typeof phases !== 'object' || Array.isArray(phases)) return 'phases is an object of milliseconds by phase';
  if (failed !== undefined && !(typeof failed === 'string' && Object.hasOwn(phases, failed))) return 'failed names one of the phases';
  if (left !== undefined && !(typeof left === 'string' && Object.hasOwn(phases, left))) return 'left names one of the phases';
  if (failed !== undefined && left !== undefined) return 'a load either failed or was left';
  const read: PageTimings['phases'] = [];
  for (const [phase, ms] of Object.entries(phases as Record<string, unknown>)) {
    if (!Object.hasOwn(PAGE_PHASES, phase)) return `unknown phase ${JSON.stringify(phase.slice(0, 40))}`;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return `${phase} is milliseconds`;
    if (ms > PAGE_PHASE_MAX_MS) continue;
    read.push({ route: PAGE_PHASES[phase as PagePhase] + (options.phone ? PHONE_ROUTE_SUFFIX : ''), ms, status: phase === failed ? 500 : phase === left ? 499 : 200 });
  }
  if (!read.length) return 'nothing to count';
  return { phases: read };
}
