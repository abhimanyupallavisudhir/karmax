import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchChromium } from './helpers/browser.js';
import { stubGateway } from './helpers/stub-gateway.js';

// A console page runs one release's files, never a mix (task #1275). The
// owner's console drew every newer feature (bookmarks, Fork from here, the
// Status card) as grey browser buttons: it ran this release's app.js with a
// stylesheet from days before. Two ways a page got there, both reproduced
// here against the real gateway, service worker and guard:
// - the apps' offline shell kept one copy per path (`/styles.css`), version
//   ignored, and answered with it whenever a load failed;
// - a page reused without asking the server (Back, a restored tab) names its
//   own release's files, and the server answered any it no longer had with
//   the current one. Since #1312 the page is never kept (no-store), so this
//   one cannot happen to a page served since: tests/stylesheet-heal.browser.test.ts.

declare const window: any, document: any, navigator: any, getComputedStyle: any;

let browser: Browser;
beforeAll(async () => { browser = await launchChromium({ args: ['--disable-features=BackForwardCache'] }); });
afterAll(async () => { await browser?.close(); });

const web = path.join(process.cwd(), 'web');
// The shell's order: the guard first, then the stylesheet and the scripts.
const SHELL = `<!doctype html><html><head><script src="/release-check.js"></script><link rel="stylesheet" href="/styles.css" /></head><body><div id="app"></div>
<script type="module" src="/app.js"></script><script src="/register-service-worker.js" defer></script></body></html>`;

async function site() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-release-mix-'));
  fs.writeFileSync(path.join(dir, 'index.html'), SHELL);
  for (const file of ['release-check.js', 'service-worker.js', 'register-service-worker.js']) fs.copyFileSync(path.join(web, file), path.join(dir, file));
  const release = (name: string) => {
    fs.writeFileSync(path.join(dir, 'app.js'), `window.RELEASE = '${name}';\n`);
    fs.writeFileSync(path.join(dir, 'styles.css'), `:root { --release: '${name}'; }\n`);
  };
  release('R1');
  const h = await stubGateway({ hosted: true, staticDir: dir });
  return { h, release, close: async () => { await h.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

/** The release of the script and of the stylesheet the page runs. */
const running = async (page: Page) => {
  await page.waitForFunction(() => window.RELEASE);
  return page.evaluate(() => ({ script: window.RELEASE as string,
    stylesheet: getComputedStyle(document.documentElement).getPropertyValue('--release').trim().replace(/'/g, '') }));
};

it('the shell names the guard before its stylesheet and every script', () => {
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  const files = [...html.matchAll(/<(?:script [^>]*src|link rel="stylesheet" href)="([^"]+)"/g)].map((m) => m[1]);
  expect(files[0]).toBe('/release-check.js');
  expect(files).toContain('/styles.css');
});

it('the apps\' offline shell: a stylesheet that fails to load once is not answered with an older release', async () => {
  const s = await site();
  const context = await browser.newContext();
  try {
    // The desktop and phone apps register the offline shell (register-service-worker.js).
    await context.addInitScript(() => { window.Capacitor = { isNativePlatform: () => true, isPluginAvailable: (name: string) => name === 'TavyaOfflineFiles' }; });
    const page = await context.newPage();
    await page.goto(s.h.base + '/');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    expect(await running(page)).toEqual({ script: 'R1', stylesheet: 'R1' });

    // A release, then one load of its stylesheet fails (a network blip, a laptop waking).
    s.release('R2');
    let failures = 0;
    await context.route('**/styles.css*', (route) => (failures++ === 0 ? route.abort('connectionreset') : route.continue()));
    await page.reload();
    await page.waitForLoadState('load');
    // Before: { script: 'R2', stylesheet: 'R1' }.
    expect(await running(page)).toEqual({ script: 'R2', stylesheet: 'R2' });
    expect(failures).toBe(2);
  } finally { await context.close(); await s.close(); }
});

it('Back asks the server for the page again: it runs one release, never a kept page with a newer script', async () => {
  const s = await site();
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    // Release 1. Its script did not stay in the browser's cache (the cache
    // evicts as it likes; this makes it certain), its stylesheet did.
    await context.route('**/app.js*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'cache-control': 'no-store' } });
    });
    const page = await context.newPage();
    await page.goto(s.h.base + '/');
    expect(await running(page)).toEqual({ script: 'R1', stylesheet: 'R1' });
    await context.unroute('**/app.js*');
    await page.goto('about:blank');

    s.release('R2');
    const asked: string[] = [];
    page.on('request', (request) => asked.push(new URL(request.url()).pathname + new URL(request.url()).search));
    await page.goBack();
    await page.waitForLoadState('load');
    // Before #1275 Back reused release 1's page and the server answered its
    // script's address with release 2's: { script: 'R2', stylesheet: 'R1' }.
    // #1275 made such a page reload; since #1312 the page is never kept
    // (no-store), so Back asks for it and gets release 2's at once.
    expect(asked[0]).toBe('/');
    expect(await running(page)).toEqual({ script: 'R2', stylesheet: 'R2' });
    expect(asked.filter((url) => url.startsWith('/app.js?v=')).length).toBe(1);
  } finally { await context.close(); await s.close(); }
});

it('reloads at most once for one set of files', async () => {
  const s = await site();
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    // A stylesheet that never loads: one reload, then the page stays as it is.
    let loads = 0;
    await context.route('**/styles.css*', (route) => route.abort('connectionreset'));
    const page = await context.newPage();
    page.on('request', (request) => { if (request.isNavigationRequest()) loads++; });
    await page.goto(s.h.base + '/');
    await page.waitForTimeout(1500);
    expect(loads).toBe(2);
    expect((await running(page)).script).toBe('R1');
  } finally { await context.close(); await s.close(); }
});
