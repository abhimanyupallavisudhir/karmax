import { errorFingerprint, errorReporter } from './error-reports.js';

/**
 * A console tab that crashed ("Aw, Snap!"): its renderer process died, almost
 * always out of memory, so no script of the page lived to say so. The browser
 * itself tells: every page the console serves names an endpoint for the
 * Reporting API (`Reporting-Endpoints`, src/gateway/static-assets.ts), and
 * Chrome posts a `crash` report there for a page whose renderer died
 * (https://wicg.github.io/crash-reporting/), with why (`oom`, `unresponsive`;
 * none for a V8 heap limit), the page's address, its user agent and what the
 * page said it was doing. Chrome delivers them only to a secure origin
 * (https), a few seconds after the crash or when the browser next runs. Each one counts on one `tavya.error`
 * bug per reason (wiki features/error-reports), so a tab dying in people's
 * hands is counted like an error on the server (task #1878: crashes while
 * attaching a phone photo and taking a screenshot of a selection, which
 * nothing recorded).
 *
 * The browser sends these without credentials, so anyone can post one: they
 * are read strictly (a few known fields, bounded), at most a few per request,
 * and admitted per client address by the caller.
 */

/** The `Reporting-Endpoints` value the console's pages carry: crash reports go to the endpoint named `default`. */
export const BROWSER_REPORTS_PATH = '/api/browser-reports';
export const REPORTING_ENDPOINTS = `default="${BROWSER_REPORTS_PATH}"`;
/** A body of reports is small: a crash report is a few hundred bytes. */
export const BROWSER_REPORTS_MAX_BYTES = 64 * 1024;
/** Reports read from one request; a browser batches a few at most. */
const MAX_PER_REQUEST = 10;
/** Why the renderer died, as Chrome says it; anything else is kept as `other`. */
const REASONS = ['oom', 'unresponsive'] as const;
type Reason = (typeof REASONS)[number] | 'other';

export interface CrashReport {
  reason: Reason;
  /** The page's address without its query or fragment (they may carry a token). */
  url: string | null;
  userAgent: string | null;
  /** When it crashed: when it arrived less the report's age. */
  crashedAt: number;
  /** A frame of the page rather than the page (an iframe), and whether the tab was in view. */
  topLevel: boolean | null;
  visibility: 'visible' | 'hidden' | null;
  /**
   * What the page said it was doing (`window.crashReport.set`, the Crash
   * Reporting key-value API): the console sets `doing` while it makes a
   * picture small or draws a screenshot (web/app.js `doing`).
   */
  doing: string | null;
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

/** The page's address as kept: origin and path only. */
function pageAddress(value: unknown): string | null {
  const raw = text(value, 2048);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}${url.pathname}`.slice(0, 300) : null;
  } catch { return null; }
}

/**
 * The crash reports in a Reporting API upload (`application/reports+json`: a
 * list of `{type, age, url, user_agent, body}`); other types (deprecation,
 * intervention…) are not read. Null when the body is not such a list.
 */
export function readCrashReports(body: unknown, now = Date.now()): CrashReport[] | null {
  if (!Array.isArray(body)) return null;
  const out: CrashReport[] = [];
  for (const report of body.slice(0, MAX_PER_REQUEST * 5)) {
    if (!report || typeof report !== 'object' || (report as { type?: unknown }).type !== 'crash') continue;
    const { age, url, user_agent: userAgent, body: details } = report as Record<string, unknown>;
    const fields = details && typeof details === 'object' ? details as Record<string, unknown> : {};
    const reason = (REASONS as readonly unknown[]).includes(fields.reason) ? fields.reason as Reason : 'other';
    const ageMs = typeof age === 'number' && Number.isFinite(age) && age >= 0 ? Math.min(age, 30 * 86_400_000) : 0;
    // Chrome says `visibility_state`; the draft once said `page_visibility`.
    const shown = fields.visibility_state ?? fields.page_visibility;
    const visibility = shown === 'visible' || shown === 'hidden' ? shown : null;
    const said = fields.crash_report_api && typeof fields.crash_report_api === 'object' ? fields.crash_report_api as Record<string, unknown> : {};
    out.push({ reason, url: pageAddress(url), userAgent: text(userAgent, 300), crashedAt: now - ageMs,
      topLevel: typeof fields.is_top_level === 'boolean' ? fields.is_top_level : null, visibility, doing: text(said.doing, 120) });
    if (out.length >= MAX_PER_REQUEST) break;
  }
  return out;
}

const SAID: Record<Reason, string> = {
  oom: 'ran out of memory',
  unresponsive: 'stopped responding and was killed',
  other: 'crashed',
};

/** Which part of the console a page is, by its address (for the bug's `where`). */
export function consolePart(url: string | null): string {
  const path = url ? new URL(url).pathname : '';
  if (/\/tasks\/[^/]+/.test(path)) return 'a task';
  if (/\/files(?:\/|$)/.test(path)) return 'Files';
  if (/\/memory(?:\/|$)/.test(path)) return 'Memory';
  return 'the console';
}

/** Count each crash on its reason's bug. False when reports go nowhere. */
export async function reportCrashes(reports: CrashReport[]): Promise<boolean> {
  const reporter = errorReporter();
  if (!reporter || !(await reporter.destination())) return false;
  for (const report of reports) {
    const while_ = report.doing ? ` while ${report.doing}` : '';
    const error = Object.assign(new Error(`A browser tab of the console ${SAID[report.reason]}${while_} ("Aw, Snap!")`), { name: 'BrowserCrash', stack: undefined });
    await reporter.report({ kind: 'console', error, where: `browser crash in ${consolePart(report.url)}`,
      fingerprint: errorFingerprint('console', error.name, `${report.reason}:${report.doing ?? ''}`), occurredAt: report.crashedAt,
      detail: { reason: report.reason, doing: report.doing, url: report.url, userAgent: report.userAgent, crashedAt: new Date(report.crashedAt).toISOString(),
        topLevel: report.topLevel, visibility: report.visibility, reportedBy: 'browser (Reporting API, no sign-in)' } });
  }
  return true;
}
