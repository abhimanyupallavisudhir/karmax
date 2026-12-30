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
 * (https), a few seconds after the crash or when the browser next runs. Each
 * one counts on one `tavya.error` bug per reason and doing (wiki
 * features/error-reports), so a tab dying in people's hands is counted like an
 * error on the server (task #1878: crashes while attaching a phone photo and
 * taking a screenshot of a selection, which nothing recorded).
 *
 * The browser sends these without credentials, so anyone can post one, and a
 * new bug starts a paid bug-fix run whose agent reads it. So nothing a sender
 * chooses reaches a bug as text: what the page was doing must be one of
 * CRASH_DOING, the page must be this console's own (else the report is
 * dropped) and is kept as which part of the console it was, and the user agent
 * as its browser and system family. The bugs a report can count on are a fixed
 * set (reason × doing); a sender can only add to their counts, at most 20 an
 * hour per address (the caller's admission).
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
/**
 * What the console says it is doing while a step that may take much memory
 * runs (web/app.js `doing`, called in app.js and selection-share.js;
 * tests/browser-crashes.browser.test.ts holds the console to this list). Steps
 * running together are said joined by ", ".
 */
export const CRASH_DOING = ['making a picture small', 'drawing a screenshot'] as const;
type ConsolePart = 'a task' | 'Files' | 'Memory' | 'the console';

export interface CrashReport {
  reason: Reason;
  /** Which part of the console the page was (consolePart): never its address. */
  page: ConsolePart;
  /** Its browser and system, e.g. "Chrome 153 / Android" (browserFamily): never the user agent. */
  browser: string | null;
  /** When it crashed: when it arrived less the report's age. */
  crashedAt: number;
  /** A frame of the page rather than the page (an iframe), and whether the tab was in view. */
  topLevel: boolean | null;
  visibility: 'visible' | 'hidden' | null;
  /** What the page said it was doing (`window.crashReport.set('doing', …)`): CRASH_DOING's, in its order, or null. */
  doing: string | null;
}

/** What the page was doing, as the known steps (several: in CRASH_DOING's order); anything else is null. */
export function knownDoing(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const said = value.split(', ');
  if (!said.every((part) => (CRASH_DOING as readonly string[]).includes(part))) return null;
  return CRASH_DOING.filter((step) => said.includes(step)).join(', ') || null;
}

/**
 * A user agent as its browser's family and major version and its system's
 * family: words of a fixed list and a number, so nothing of the string itself is kept.
 */
export function browserFamily(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const ua = value.slice(0, 1000);
  const system = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /CrOS/.test(ua) ? 'ChromeOS'
    : /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'other';
  const browsers: Array<[string, RegExp]> = [
    ['Edge', /Edg(?:e|A|iOS)?\/(\d{1,4})\b/], ['Opera', /OPR\/(\d{1,4})\b/], ['Samsung Internet', /SamsungBrowser\/(\d{1,4})\b/],
    ['Headless Chrome', /HeadlessChrome\/(\d{1,4})\b/], ['Chrome', /(?:Chrome|CriOS)\/(\d{1,4})\b/],
    ['Firefox', /(?:Firefox|FxiOS)\/(\d{1,4})\b/], ['Safari', /Version\/(\d{1,4})[\d.]* (?:Mobile\/\w+ )?Safari\//],
  ];
  for (const [name, pattern] of browsers) {
    const major = pattern.exec(ua)?.[1];
    if (major) return `${name} ${Number(major)} / ${system}`;
  }
  return `other / ${system}`;
}

/** Which part of the console a page is, by its path (for the bug's `where`). */
export function consolePart(pathname: string): ConsolePart {
  if (/\/tasks\/[^/]+/.test(pathname)) return 'a task';
  if (/\/files(?:\/|$)/.test(pathname)) return 'Files';
  if (/\/memory(?:\/|$)/.test(pathname)) return 'Memory';
  return 'the console';
}

/**
 * The origins whose pages are this console's: its public address
 * (KARMAX_PUBLIC_URL: tavya.io on production, staging.tavya.io on staging),
 * else the address the request came to (a self-host without one; https or
 * http, as a proxy in front may have ended TLS).
 */
export function consoleOrigins(publicUrl: string | undefined, host: string | undefined): string[] {
  if (publicUrl) {
    try { return [new URL(publicUrl).origin]; } catch { /* not an address: as if unset */ }
  }
  if (!host || !/^[a-z0-9.:[\]-]+$/i.test(host)) return [];
  return ['https', 'http'].flatMap((scheme) => {
    try { return [new URL(`${scheme}://${host}`).origin]; } catch { return []; }
  });
}

/**
 * The crash reports in a Reporting API upload (`application/reports+json`: a
 * list of `{type, age, url, user_agent, body}`) of pages at one of `origins`
 * (this console's: a report of any other page is dropped); other types
 * (deprecation, intervention…) are not read. Null when the body is not such a list.
 */
export function readCrashReports(body: unknown, { origins, now = Date.now() }: { origins: readonly string[]; now?: number }): CrashReport[] | null {
  if (!Array.isArray(body)) return null;
  const out: CrashReport[] = [];
  for (const report of body.slice(0, MAX_PER_REQUEST * 5)) {
    if (!report || typeof report !== 'object' || (report as { type?: unknown }).type !== 'crash') continue;
    const { age, url, user_agent: userAgent, body: details } = report as Record<string, unknown>;
    let page: URL;
    try { page = new URL(typeof url === 'string' ? url.slice(0, 4096) : ''); } catch { continue; }
    if (!origins.includes(page.origin)) continue;
    const fields = details && typeof details === 'object' ? details as Record<string, unknown> : {};
    const reason = (REASONS as readonly unknown[]).includes(fields.reason) ? fields.reason as Reason : 'other';
    const ageMs = typeof age === 'number' && Number.isFinite(age) && age >= 0 ? Math.min(age, 30 * 86_400_000) : 0;
    // Chrome says `visibility_state`; the draft once said `page_visibility`.
    const shown = fields.visibility_state ?? fields.page_visibility;
    const said = fields.crash_report_api && typeof fields.crash_report_api === 'object' ? fields.crash_report_api as Record<string, unknown> : {};
    out.push({ reason, page: consolePart(page.pathname), browser: browserFamily(userAgent), crashedAt: now - ageMs,
      topLevel: typeof fields.is_top_level === 'boolean' ? fields.is_top_level : null,
      visibility: shown === 'visible' || shown === 'hidden' ? shown : null, doing: knownDoing(said.doing) });
    if (out.length >= MAX_PER_REQUEST) break;
  }
  return out;
}

const SAID: Record<Reason, string> = {
  oom: 'ran out of memory',
  unresponsive: 'stopped responding and was killed',
  other: 'crashed',
};

/** Count each crash on the bug of its reason and doing. False when reports go nowhere. */
export async function reportCrashes(reports: CrashReport[]): Promise<boolean> {
  const reporter = errorReporter();
  if (!reporter || !(await reporter.destination())) return false;
  for (const report of reports) {
    const while_ = report.doing ? ` while ${report.doing}` : '';
    const error = Object.assign(new Error(`A browser tab of the console ${SAID[report.reason]}${while_} ("Aw, Snap!")`), { name: 'BrowserCrash', stack: undefined });
    await reporter.report({ kind: 'console', error, where: `browser crash in ${report.page}`,
      fingerprint: errorFingerprint('console', error.name, `${report.reason}:${report.doing ?? ''}`), occurredAt: report.crashedAt,
      detail: { reason: report.reason, doing: report.doing, page: report.page, browser: report.browser, crashedAt: new Date(report.crashedAt).toISOString(),
        topLevel: report.topLevel, visibility: report.visibility, reportedBy: 'browser (Reporting API, no sign-in)' } });
  }
  return true;
}
