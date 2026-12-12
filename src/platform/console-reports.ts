import { errorFingerprint, errorReporter } from './error-reports.js';

/**
 * A console page that found itself running without its own stylesheet (task
 * #1312): web/app.js `// ── One build` compares the build it was served as
 * with the one its stylesheet names, heals the page, and says so here. Each
 * occurrence counts on one `tavya.error` bug per cause (wiki
 * features/error-reports), so the class of bug cannot come back unseen, and
 * the occurrences say how the page got there (its navigation, whether the
 * page came from the browser's cache, a service worker, the client).
 */

/** Why the page's stylesheet is not its own (web/app.js stylesheetProblem). */
export const STYLESHEET_CAUSES = [
  // The page names its files without versions: a page the browser kept from
  // before 2026-11-30, reused unasked (Back, a restored or reopened tab).
  'stale-page',
  // Its stylesheet did not load.
  'missing',
  // A stylesheet older than the build mark (2026-12-07): a cache answered with it.
  'unmarked',
  // Another build's stylesheet.
  'other-build',
] as const;
/** What the page did: loaded its own stylesheet, reloaded (once), or gave up and said so. */
export const STYLESHEET_OUTCOMES = ['loaded', 'reloading', 'failed'] as const;
/** The tab of a browser, an installed web app, the desktop app, a phone app. */
export const CONSOLE_CLIENTS = ['browser', 'installed', 'desktop', 'android', 'ios'] as const;
const NAVIGATIONS = ['navigate', 'reload', 'back_forward', 'prerender'] as const;

export interface StylesheetReport {
  cause: (typeof STYLESHEET_CAUSES)[number];
  outcome: (typeof STYLESHEET_OUTCOMES)[number];
  client: (typeof CONSOLE_CLIENTS)[number];
  /** The build the script was served as, and the one its stylesheet names (null: none). */
  expected: string;
  found: string | null;
  /** The address the page named its stylesheet by. */
  href: string | null;
  navigation: (typeof NAVIGATIONS)[number] | null;
  /** Whether the page itself came from the browser's cache (no bytes over the network). */
  fromCache: boolean | null;
  serviceWorker: boolean;
}

const BUILD = /^[0-9a-f]{16}$/;
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  (list as readonly unknown[]).includes(value) ? value as T : undefined;

/** The report in `body`, or what is wrong with it. */
export function readStylesheetReport(body: Record<string, unknown>): StylesheetReport | string {
  const cause = oneOf(STYLESHEET_CAUSES, body.cause);
  const outcome = oneOf(STYLESHEET_OUTCOMES, body.outcome);
  const client = oneOf(CONSOLE_CLIENTS, body.client);
  if (body.kind !== 'stylesheet' || !cause || !outcome || !client) return `kind: stylesheet, cause (${STYLESHEET_CAUSES.join('|')}), outcome (${STYLESHEET_OUTCOMES.join('|')}) and client (${CONSOLE_CLIENTS.join('|')}) are required`;
  if (typeof body.expected !== 'string' || !BUILD.test(body.expected)) return 'expected is the build the script was served as';
  const found = typeof body.found === 'string' && BUILD.test(body.found) ? body.found : null;
  const href = typeof body.href === 'string' && /^\/styles\.css(?:\?v=[0-9a-f]{1,64})?$/.test(body.href) ? body.href : null;
  return { cause, outcome, client, expected: body.expected, found, href,
    navigation: oneOf(NAVIGATIONS, body.navigation) ?? null,
    fromCache: typeof body.fromCache === 'boolean' ? body.fromCache : null,
    serviceWorker: body.serviceWorker === true };
}

const SAID: Record<StylesheetReport['cause'], string> = {
  'stale-page': 'a page the browser kept from before versioned addresses, with its stylesheet',
  missing: 'no stylesheet (it did not load)',
  unmarked: 'a stylesheet from before builds were marked',
  'other-build': 'another build\'s stylesheet',
};

/** Count one occurrence on the cause's bug. False when reports go nowhere. */
export async function reportStylesheet(report: StylesheetReport, context: { by: string; userAgent?: string; serverBuild?: string }): Promise<boolean> {
  const reporter = errorReporter();
  if (!reporter || !(await reporter.destination())) return false;
  const error = Object.assign(new Error(`The console ran its script with ${SAID[report.cause]}`), { name: 'ConsoleStylesheet', stack: undefined });
  await reporter.report({ kind: 'console', error, where: 'console stylesheet',
    fingerprint: errorFingerprint('console', error.name, report.cause),
    detail: { ...report, reportedBy: context.by, ...(context.serverBuild ? { serverBuild: context.serverBuild } : {}),
      ...(context.userAgent ? { userAgent: context.userAgent.slice(0, 300) } : {}) } });
  return true;
}
