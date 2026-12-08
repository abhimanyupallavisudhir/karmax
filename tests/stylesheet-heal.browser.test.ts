import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';
import { hostedGateway, launchChromium, signIn, type HostedGateway } from './helpers/browser.js';
import { configureErrorReports, ERROR_EVENT_TYPE, ERROR_REPORTS_KEY, errorReporter } from '../src/platform/error-reports.js';

// The console's script and stylesheet are one build (task #1312). The owner's
// console drew the Status card as grey browser buttons on 2026-12-05 and again
// on 2026-12-07, with production's files all current: the page ran the newest
// app.js beside the stylesheet of 2026-11-30, the last one at a bare address
// (`/styles.css`). A browser reuses a kept page unasked (Back, a restored or
// reopened tab); a page kept from before 2026-11-30 names `/styles.css` and
// `/app.js` without versions, gets the stylesheet it kept and, once the cache
// let the large script go, today's script from the server.
//
// Fixed twice over: the page is never kept (no-store, static-caching and
// release-mix tests), and the script checks that the stylesheet is its own
// build, heals the page and counts each occurrence (web/app.js `// ── One build`).

declare const document: any, getComputedStyle: any;

let browser: Browser;
let h: HostedGateway;
let reportsProject: string;
const EMAIL = 'owner@stylesheet-heal.test', PASSWORD = 'correct horse battery staple';

beforeAll(async () => {
  browser = await launchChromium({ args: ['--disable-features=BackForwardCache'] });
  h = await hostedGateway();
  await h.owner({ name: 'Owner', email: EMAIL, password: PASSWORD, organization: 'Heal' });
  configureErrorReports(h.store, { role: 'gateway' });
  reportsProject = (await h.store.createProject('tavya')).id;
  await h.store.kvSet(ERROR_REPORTS_KEY, JSON.stringify({ projectId: reportsProject }));
}, 60_000);
afterAll(async () => { await browser?.close(); await h?.close(); });

const web = path.join(process.cwd(), 'web');
/** A stylesheet from before builds were marked: today's without its mark. */
const UNMARKED = fs.readFileSync(path.join(web, 'styles.css'), 'utf8').replace(/:root \{ --tavya-build: "[^"]*"; \}/, '');
const build = async () => (await (await fetch(`${h.url}/`)).text()).match(/src="\/app\.js\?v=([0-9a-f]{16})"/)![1]!;
const pageBuilds = (page: Page) => page.evaluate(() => ({
  stylesheet: getComputedStyle(document.documentElement).getPropertyValue('--tavya-build').trim().replace(/"/g, ''),
  links: [...document.querySelectorAll('link[rel="stylesheet"]')].map((link: any) => link.getAttribute('href')).filter((href: string) => href.startsWith('/styles.css')),
  notice: document.querySelector('.stylesheet-notice')?.textContent ?? null,
}));
const stylesheetBugs = async () => {
  await errorReporter()!.flush();
  return (await h.store.listProjectEvents(reportsProject)).filter((event) => event.type === ERROR_EVENT_TYPE && (event.payload as any).kind === 'console');
};
const bug = async (cause: string) => (await stylesheetBugs()).find((event) => (event.payload as any).detail?.cause === cause);

async function signedIn(): Promise<{ context: BrowserContext; page: Page; navigations: () => number }> {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await signIn(context, h.url, EMAIL, PASSWORD);
  const page = await context.newPage();
  let navigations = 0;
  page.on('request', (request) => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++; });
  return { context, page, navigations: () => navigations };
}

describe('a console page runs its script with its own stylesheet', () => {
  it('the cause: a page kept from before versioned addresses, reopened by Back, reloads into one build', async () => {
    // tavya.io as it was before 2026-11-30 (the shell names its files without
    // versions, kept and revalidated by ETag), then today's gateway, at one origin.
    let phase: 'old' | 'new' = 'old';
    const shell = fs.readFileSync(path.join(web, 'index.html'), 'utf8').replace(/\s*<!--[^>]*-->\s*<script src="\/release-check\.js"><\/script>/, '');
    const old: Record<string, [string, string, string]> = {
      '/inbox': ['text/html', 'no-cache', shell],
      '/styles.css': ['text/css', 'no-cache', UNMARKED],
      // The large script the browser's cache let go (it evicts as it likes; this makes it certain).
      '/app.js': ['text/javascript', 'no-store', 'globalThis.OLD_CONSOLE = true;'],
    };
    const gateway = new URL(h.url);
    const asked: string[] = [];
    const proxy = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://proxy');
      asked.push(`${req.method} ${req.url}`);
      const kept = phase === 'old' ? old[url.pathname] : undefined;
      if (kept) {
        const etag = `"${crypto.createHash('sha256').update(kept[2]).digest('hex').slice(0, 16)}"`;
        if (req.headers['if-none-match'] === etag) return void res.writeHead(304, { etag, 'cache-control': kept[1] }).end();
        return void res.writeHead(200, { 'content-type': kept[0], 'cache-control': kept[1], etag }).end(kept[2]);
      }
      const forward = http.request({ host: gateway.hostname, port: gateway.port, method: req.method, path: req.url, headers: req.headers },
        (answer) => { res.writeHead(answer.statusCode!, answer.headers); answer.pipe(res); });
      req.pipe(forward);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const context = await browser.newContext({ serviceWorkers: 'block' });
    try {
      const page = await context.newPage();
      let navigations = 0;
      page.on('request', (request) => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++; });
      await page.goto(`${origin}/inbox`);
      expect(await page.evaluate(() => (globalThis as any).OLD_CONSOLE)).toBe(true);
      await page.goto('about:blank');

      // A release later, Back.
      phase = 'new';
      asked.length = 0;
      navigations = 0;
      const current = await build();
      await page.goBack();
      // The browser reused the kept page and its kept stylesheet without asking;
      // only the script it no longer kept came from the server, today's.
      await expect.poll(() => asked[0]).toBe('GET /app.js');
      // Before #1312 the page stayed so: today's script, 2026-11-30's stylesheet,
      // grey buttons. Now the script finds the page stale and reloads it, once.
      await page.waitForFunction((v: string) => getComputedStyle(document.documentElement).getPropertyValue('--tavya-build').includes(v), current);
      // Back, then one reload, which asked the server for the page.
      await page.waitForTimeout(500);
      expect(navigations).toBe(2);
      expect(asked).toContain('GET /inbox');
      expect(await pageBuilds(page)).toEqual({ stylesheet: current, links: [`/styles.css?v=${current}`], notice: null });
      // It asked this browser to forget what it kept (Clear-Site-Data), for
      // the other pages it may hold from then.
      expect(asked).toContain('POST /api/console/cache-reset');
    } finally { await context.close(); await new Promise((resolve) => proxy.close(resolve)); }
  });

  it('a mismatched stylesheet: the page loads its own once, without reloading, and the server counts it', async () => {
    const { context, page, navigations } = await signedIn();
    try {
      const current = await build();
      // The first answer for this build's stylesheet is an older one (as a cache or service worker might give).
      let served = 0;
      await context.route(`**/styles.css?v=${current}*`, (route) =>
        served++ === 0 ? route.fulfill({ contentType: 'text/css', body: UNMARKED }) : route.continue());
      await page.goto(`${h.url}/`);
      await page.waitForFunction((v: string) => getComputedStyle(document.documentElement).getPropertyValue('--tavya-build').includes(v), current);
      expect(served).toBe(2);
      expect(navigations()).toBe(1);
      // The page's own stylesheet replaced the older one; nothing was said.
      expect(await pageBuilds(page)).toEqual({ stylesheet: current, links: [`/styles.css?v=${current}&heal`], notice: null });
      await expect.poll(() => bug('unmarked')).toBeTruthy();
      expect((await bug('unmarked'))!.payload).toMatchObject({ kind: 'console', name: 'ConsoleStylesheet', where: 'console stylesheet',
        detail: { cause: 'unmarked', outcome: 'loaded', expected: current, found: null, href: `/styles.css?v=${current}`, client: 'browser',
          navigation: 'navigate', fromCache: false, serviceWorker: false, serverBuild: current, reportedBy: expect.stringMatching(/^user:/) } });
    } finally { await context.close(); }
  });

  it('a stylesheet that never comes: one reload, then a word and a Reload button, each counted', async () => {
    const { context, page, navigations } = await signedIn();
    try {
      const current = await build();
      const before = (await bug('unmarked'))?.count ?? 0;
      await context.route(`**/styles.css?v=${current}*`, (route) => route.fulfill({ contentType: 'text/css', body: UNMARKED }));
      await page.goto(`${h.url}/`);
      await page.locator('.stylesheet-notice').waitFor();
      expect(navigations()).toBe(2);
      expect(await page.locator('.stylesheet-notice').textContent()).toBe('tavya’s styles didn’t load.Reload');
      await expect.poll(async () => (await bug('unmarked'))?.count).toBe(before + 2);
      // Both loads counted (reloading, then failed); the latest is kept whole.
      expect((await bug('unmarked'))!.recent!.at(-1)!.payload).toMatchObject({ detail: { outcome: 'failed', expected: current } });
      // It stays as it is: no more reloads.
      await page.waitForTimeout(1_000);
      expect(navigations()).toBe(2);
    } finally { await context.close(); }
  });
});
