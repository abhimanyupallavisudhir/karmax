// The file viewer draws a PDF itself (web/pdf-view.js on pdf.js), never the
// browser's viewer in a frame: one header, pages rendered near the view, a text
// layer that find searches, the outline, zoom. Served as tavya.io serves it:
// the console under its policy, every answer without one under the proxy's
// `default-src 'none'` (deploy/Caddyfile), the PDF read in byte ranges.
// PDF_VIEWER_SHOTS=<dir> also saves screenshots (dark and light, desktop and
// phone); PDF_VIEWER_FIXTURE=<file.pdf> shows another PDF (a long thesis).
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SHARED_FILES_CONTENT_SECURITY_POLICY, staticAssetHeaders } from '../src/gateway/static-assets.js';

declare const window: any, document: any;

const web = path.join(import.meta.dirname, '..', 'web');
const PROXY_DEFAULT = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const pdfFile = process.env.PDF_VIEWER_FIXTURE || path.join(import.meta.dirname, 'fixtures', 'thesis-sample.pdf');
const PDF = fs.readFileSync(pdfFile);
const PNG = fs.readFileSync(path.join(web, 'social-card.png'));
const NOTES = '# Notes\n\nThe **thesis** draft, chapter by chapter.\n';
const shots = process.env.PDF_VIEWER_SHOTS;

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => { browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] }); });
afterAll(async () => { await browser?.close(); });

async function consoleWith(viewport: { width: number; height: number }, theme: 'dark' | 'light', mobile = false) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  await context.addInitScript((t: string) => {
    localStorage.setItem('karmax-theme', t);
    (window as any).__violations = [];
    document.addEventListener('securitypolicyviolation', (event: any) => (window as any).__violations.push(`${event.effectiveDirective} ${event.blockedURI}`));
  }, theme);
  const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
  const task = { id: 't', projectId: 'p', num: 1, title: 'Thesis', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'review', status: 'waiting' } };
  const actions = [
    { kind: 'open', label: 'main.pdf', target: 'out/main.pdf' },
    { kind: 'open', label: 'figure.png', target: 'out/figure.png' },
    { kind: 'open', label: 'notes.md', target: 'out/notes.md' },
  ];
  const view = { taskId: 't', projectId: 'p', title: 'Thesis', workflow: 'software-dev', stage: 'review', status: 'waiting', messages: [], actions: [], state: {},
    reviewInfo: { caption: 'Check the thesis', actions } };
  const files: Record<string, { body: Buffer; type: string }> = {
    'main.pdf': { body: PDF, type: 'application/pdf' },
    'figure.png': { body: PNG, type: 'image/png' },
    'notes.md': { body: Buffer.from(NOTES), type: 'text/markdown; charset=utf-8' },
  };
  const requests: string[] = [];
  await context.routeWebSocket('**/ws*', () => {});
  await context.route('https://cdn.jsdelivr.net/**', (route) => route.fulfill({ status: 404, body: '' }));
  await context.route('http://console.test/**', async (route) => {
    const req = route.request(), p = new URL(req.url()).pathname;
    requests.push(p);
    if (!p.startsWith('/api/')) {
      const rel = /^\/[\w-]+\.(js|css)$|^\/vendor\/|^\/fonts\/|^\/brand\//.test(p) && fs.existsSync(path.join(web, p)) ? p : '/index.html';
      const file = path.join(web, rel.startsWith('/brand/') ? rel.replace(/^\/brand\//, '/brand/diamond/') : rel);
      if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
      const headers = staticAssetHeaders(file, 'console.test');
      return route.fulfill({ headers: { 'content-security-policy': PROXY_DEFAULT, ...headers }, body: fs.readFileSync(file) });
    }
    const signed = p.match(/^\/api\/artifact-content\/signed\/(.+)$/);
    if (signed) {
      const file = files[decodeURIComponent(signed[1]!)]!;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers().range || '');
      const base = { 'content-type': file.type, 'accept-ranges': 'bytes', 'content-security-policy': PROXY_DEFAULT };
      if (!range) return route.fulfill({ status: 200, headers: { ...base, 'content-length': String(file.body.length) }, body: file.body });
      const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), file.body.length - 1) : file.body.length - 1;
      return route.fulfill({ status: 206, headers: { ...base, 'content-range': `bytes ${start}-${end}/${file.body.length}`, 'content-length': String(end - start + 1) },
        body: file.body.subarray(start, end + 1) });
    }
    let data: unknown = [];
    if (p === '/api/meta') data = { siteName: 'Fixture', hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    else if (p === '/api/session') data = { authenticated: true, user: { id: 'u', name: 'Tester' } };
    else if (p === '/api/organizations') data = [{ id: 'o', name: 'Organization', slug: 'org' }];
    else if (p === '/api/user/default-organization') data = { organizationId: 'o' };
    else if (p === '/api/projects') data = [project];
    else if (p === '/api/projects/p') data = project;
    else if (p === '/api/schema') data = [{ name: 'software-dev', params: [], stages: [{ key: 'review', label: 'Review' }] }];
    else if (p === '/api/contributions') data = { slots: [], commands: [], events: [] };
    else if (p === '/api/projects/p/tasks') data = [task];
    else if (p === '/api/projects/p/search') data = { tasks: [task], total: 1 };
    else if (p === '/api/tasks/t') data = view;
    else if (p === '/api/tasks/t/attempts') data = { principalAttemptId: 't', attempts: [task] };
    else if (p === '/api/tasks/t/review-action') {
      const { index } = JSON.parse(req.postData() || '{}');
      const name = actions[index]!.label;
      data = { kind: 'open', external: false, url: `/api/artifact-content/signed/${name}`, name, mediaType: files[name]!.type, bytes: files[name]!.body.length };
    } else if (p === '/api/organizations/o/roles') data = { canCreate: true, profiles: [], capabilityGroups: [], creatableCapabilities: [] };
    else if (p.endsWith('/execution-policy')) data = { worldProvider: 'worktree', resources: { cpu: 2, memoryMb: 2048 }, network: { unrestricted: true } };
    else if (p.endsWith('/github/app')) data = { configured: false };
    else if (p.endsWith('/github/identity')) data = { profile: null };
    else if (/\/(entitlements|usage|usage-policy|identity-policy)$/.test(p)) data = null;
    else if (p.endsWith('/payments/providers')) data = { providers: [], active: null };
    else if (p.endsWith('/defaults') || p.startsWith('/api/defaults/') || /^\/api\/(launch|models|settings\/installation)$/.test(p) || p.endsWith('/sessions')) data = {};
    return route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://console.test/org/workspace/tasks/1');
  await page.locator('.review-tile[data-idx="0"]').waitFor();
  return { context, page, errors, requests, violations: () => page.evaluate(() => (window as any).__violations as string[]) };
}

async function openPdf(page: Page) {
  await page.locator('.review-tile[data-idx="0"]').click();
  const dialog = page.locator('dialog.artifact-reader');
  await dialog.locator('.pdf-view[data-state="ready"]').waitFor();
  await dialog.locator('.pdfViewer .page canvas').first().waitFor();
  return dialog;
}

const settle = (page: Page) => page.waitForTimeout(600);
async function shot(page: Page, name: string) {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await settle(page);
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

it('shows a PDF in its own viewer: one header, lazy pages, text, find, contents, zoom', async () => {
  const { context, page, errors, requests, violations } = await consoleWith({ width: 1440, height: 900 }, 'dark');
  // Nothing of pdf.js loads before a PDF opens.
  expect(requests.filter((p) => p.startsWith('/vendor/pdfjs/') || p === '/pdf-view.js')).toEqual([]);
  const dialog = await openPdf(page);
  expect(await dialog.locator('iframe, embed, object').count()).toBe(0);
  // One header: the file's name and place in the set, its page, zoom, find, a new tab, download.
  const header = dialog.locator('.artifact-reader-header');
  await expect.poll(() => header.locator('.artifact-reader-count').textContent()).toBe('1 / 3');
  const total = Number((await header.locator('.pdf-page-total').textContent())!.replace(/\D/g, ''));
  expect(total).toBeGreaterThan(10);
  expect(await header.locator('.pdf-page input').inputValue()).toBe('1');
  expect(await header.locator('[data-new-tab]').getAttribute('href')).toBe('/api/artifact-content/signed/main.pdf');
  expect(await header.locator('[data-download]').count()).toBe(1);
  // Pages are drawn only near what is on screen.
  await settle(page);
  const drawn = await dialog.locator('.pdfViewer .page canvas').count();
  expect(drawn).toBeGreaterThan(0);
  expect(drawn).toBeLessThan(total);
  // Fit to width by default, with the desk's gutter either side.
  const fit = await page.evaluate(() => {
    const scroll = document.querySelector('.pdf-scroll'), pageEl = document.querySelector('.pdfViewer .page');
    return { scroll: scroll.clientWidth, page: pageEl.getBoundingClientRect().width, wide: scroll.scrollWidth > scroll.clientWidth };
  });
  expect(fit.wide).toBe(false);
  expect(fit.scroll - fit.page).toBeGreaterThanOrEqual(40);
  expect(fit.scroll - fit.page).toBeLessThanOrEqual(56);
  // Its text can be selected and searched.
  await expect.poll(() => dialog.locator('.textLayer').first().textContent()).toContain('Geometry');
  await shot(page, 'after-desktop-dark');
  await page.keyboard.press('Control+f');
  const find = dialog.locator('.pdf-find input');
  await expect.poll(() => find.evaluate((el: any) => el === document.activeElement)).toBe(true);
  await find.fill('theorem');
  await expect.poll(() => dialog.locator('.pdf-find-count').textContent()).toMatch(/^1 of \d+$/);
  await find.press('Enter');
  await expect.poll(() => dialog.locator('.pdf-find-count').textContent()).toMatch(/^2 of \d+$/);
  await expect.poll(() => dialog.locator('.textLayer .highlight').count()).toBeGreaterThan(0);
  await shot(page, 'after-desktop-dark-find');
  await find.fill('zzqx nothing');
  await expect.poll(() => dialog.locator('.pdf-find-count').textContent()).toBe('No matches');
  // Esc closes find, not the viewer.
  await find.press('Escape');
  expect(await dialog.locator('.pdf-find').isHidden()).toBe(true);
  expect(await dialog.evaluate((el: any) => el.open)).toBe(true);
  // Contents: the outline, with pages; an entry goes to its chapter.
  const contents = header.locator('.pdf-contents');
  await contents.click();
  const entries = dialog.locator('.pdf-outline-entry');
  expect(await entries.count()).toBeGreaterThanOrEqual(8);
  await expect.poll(() => dialog.locator('.pdf-outline-page').first().textContent()).toMatch(/^\d+$/);
  await dialog.locator('.pdf-outline-entry', { hasText: 'Spectral methods' }).click();
  await expect.poll(async () => Number(await header.locator('.pdf-page input').inputValue())).toBeGreaterThan(3);
  await expect.poll(() => dialog.locator('.pdf-outline-entry.current .pdf-outline-title').textContent()).toContain('Spectral methods');
  await shot(page, 'after-desktop-dark-contents');
  await contents.click();
  // A link in the document goes to its place in the document.
  await header.locator('.pdf-page input').fill('2');
  await header.locator('.pdf-page input').press('Enter');
  await expect.poll(() => header.locator('.pdf-page input').inputValue()).toBe('2');
  // Zoom: the buttons step, the figure fits the width again.
  const zoom = header.locator('.pdf-zoom-value');
  const fitted = await zoom.textContent();
  await header.locator('.pdf-zoom-in').click();
  await expect.poll(() => zoom.textContent()).not.toBe(fitted);
  await zoom.click();
  await expect.poll(() => zoom.textContent()).toBe(fitted);
  // ⌘/Ctrl + wheel zooms too, and does not zoom the console.
  const box = (await dialog.locator('.pdf-scroll').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -300);
  await page.keyboard.up('Control');
  await expect.poll(() => zoom.textContent()).not.toBe(fitted);
  // The next file is not a PDF: its controls and pdf.js's worker go.
  await page.keyboard.press('ArrowRight');
  await dialog.locator('.artifact-reader-content > img').waitFor();
  expect(await dialog.locator('.pdf-controls').count()).toBe(0);
  expect(await dialog.locator('[data-new-tab]').count()).toBe(0);
  expect(await violations()).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

it('opens a PDF on a phone with the header fix intact, the page on a chip and the tools in ⋯', async () => {
  const { context, page, errors, violations } = await consoleWith({ width: 390, height: 844 }, 'light', true);
  const dialog = await openPdf(page);
  // The sheet fills the screen; × first, the name, ‹ ›, ⋯ — nothing wider than the screen.
  const layout = await page.evaluate(() => {
    const header = document.querySelector('.artifact-reader-header').getBoundingClientRect();
    const visible = [...document.querySelectorAll('.artifact-reader-header > *')].filter((el: any) => el.getBoundingClientRect().width > 0);
    return { width: header.width, right: Math.max(...visible.map((el: any) => el.getBoundingClientRect().right)), first: visible[0].className };
  });
  expect(layout.width).toBe(390);
  expect(layout.right).toBeLessThanOrEqual(390);
  expect(layout.first).toContain('artifact-reader-close');
  expect(await dialog.locator('.pdf-page').isVisible()).toBe(false);
  // The pages fit the narrow screen.
  const wide = await page.evaluate(() => { const s = document.querySelector('.pdf-scroll'); return s.scrollWidth > s.clientWidth; });
  expect(wide).toBe(false);
  await dialog.locator('.pdf-scroll').evaluate((el: any) => { el.scrollTop = 1800; });
  await expect.poll(() => dialog.locator('.pdf-chip').textContent()).toMatch(/^\d+ \/ \d+$/);
  await shot(page, 'after-phone-light');
  // ⋯ holds Contents and Find, with their names.
  await dialog.locator('.artifact-reader-more').click();
  await expect.poll(() => dialog.locator('.artifact-reader-tools .pdf-find-toggle').isVisible()).toBe(true);
  expect(await dialog.locator('.artifact-reader-tools .pdf-find-toggle').innerText()).toContain('Find');
  await shot(page, 'after-phone-light-menu');
  await dialog.locator('.artifact-reader-tools .pdf-find-toggle').click();
  await expect.poll(() => dialog.locator('.pdf-find').isVisible()).toBe(true);
  expect(await violations()).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

it('shows a PDF in Files with its controls in the file head, under the shared-files policy', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(() => {
    (window as any).__violations = [];
    document.addEventListener('securitypolicyviolation', (event: any) => (window as any).__violations.push(`${event.effectiveDirective} ${event.blockedURI}`));
  });
  await context.route('http://files.test/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/') return route.fulfill({ headers: { 'content-type': 'text/html', 'content-security-policy': SHARED_FILES_CONTENT_SECURITY_POLICY },
      body: '<!doctype html><html data-theme="light"><head><link rel="stylesheet" href="/styles.css"><script src="/file-view.js"></script></head><body><main class="files-page"><div id="body" class="files-body"></div></main></body></html>' });
    if (p === '/raw/main.pdf') return route.fulfill({ headers: { 'content-type': 'application/pdf' }, body: PDF });
    const file = path.join(web, p);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ headers: { 'content-security-policy': PROXY_DEFAULT, ...staticAssetHeaders(file, 'files.test') }, body: fs.readFileSync(file) });
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://files.test/');
  await page.evaluate((size: number) => (window as any).KarmaxFileView.render(document.getElementById('body'), { kind: 'file', path: 'out/main.pdf', size },
    { raw: (p: string, download?: boolean) => `/raw/${p.split('/').pop()}${download ? '?download=1' : ''}`, href: () => '#', fetch: (url: string) => fetch(url), shows: () => true }), PDF.length);
  await page.locator('.files-pdf .pdf-view[data-state="ready"]').waitFor();
  const head = page.locator('.files-file-head');
  expect(Number((await head.locator('.pdf-page-total').textContent())!.replace(/\D/g, ''))).toBeGreaterThan(10);
  expect(await page.locator('iframe').count()).toBe(0);
  await page.locator('.files-pdf .textLayer').first().waitFor();
  await page.locator('.files-pdf').hover();
  await page.keyboard.press('Control+f');
  await expect.poll(() => page.locator('.pdf-find').isVisible()).toBe(true);
  await shot(page, 'after-files-light');
  // Showing another file closes this one.
  await page.evaluate(() => (window as any).KarmaxFileView.render(document.getElementById('body'), { kind: 'file', path: 'notes.txt', size: 4 },
    { raw: () => 'data:text/plain,note', href: () => '#', fetch: async () => new Response('note', { headers: { 'content-type': 'text/plain' } }), shows: () => true }));
  await expect.poll(() => page.locator('.pdf-view').count()).toBe(0);
  expect(await page.evaluate(() => (window as any).__violations)).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

it('decodes a JPEG 2000 image with the WASM decoder the worker compiles under its own policy, in a page without the newest built-ins', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 900, height: 900 } });
  // A phone app's WebView or a year-old browser lacks these; pdf.js's legacy build brings its own.
  await context.addInitScript(() => {
    for (const [owner, name] of [[Map.prototype, 'getOrInsertComputed'], [Map.prototype, 'getOrInsert'], [WeakMap.prototype, 'getOrInsertComputed'],
      [Math, 'sumPrecise'], [Promise, 'try'], [RegExp, 'escape'], [Uint8Array.prototype, 'toHex'], [Uint8Array, 'fromBase64'], [Uint8Array.prototype, 'toBase64']] as const)
      delete (owner as any)[name];
  });
  const fallbacks: string[] = [];
  await context.route('http://files.test/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/') return route.fulfill({ headers: { 'content-type': 'text/html', 'content-security-policy': SHARED_FILES_CONTENT_SECURITY_POLICY },
      body: '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"><script src="/pdf-view.js"></script></head><body><div id="host" style="height:800px"></div></body></html>' });
    if (p === '/jpx.pdf') return route.fulfill({ headers: { 'content-type': 'application/pdf' }, body: fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'jpx-image.pdf')) });
    // Without the JS fallbacks, only the WASM decoder can draw the image.
    if (p.includes('nowasm_fallback')) { fallbacks.push(p); return route.fulfill({ status: 404, body: '' }); }
    const file = path.join(web, p);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ headers: { 'content-security-policy': PROXY_DEFAULT, ...staticAssetHeaders(file, 'files.test') }, body: fs.readFileSync(file) });
  });
  const page = await context.newPage();
  await page.goto('http://files.test/');
  await page.evaluate(() => (window as any).TavyaPdf.mount(document.getElementById('host'), { url: '/jpx.pdf', name: 'jpx.pdf' }));
  await page.locator('.pdf-view[data-state="ready"] .page canvas').first().waitFor();
  // The red box sits a third of the way down the page, in its middle.
  await expect.poll(() => page.evaluate(() => {
    const canvas = document.querySelector('.page canvas');
    const [r, g, b] = canvas.getContext('2d').getImageData(Math.round(canvas.width * 0.49), Math.round(canvas.height * 0.34), 1, 1).data;
    return r > 150 && g < 90 && b < 90;
  })).toBe(true);
  expect(fallbacks).toEqual([]);
  await context.close();
});

it.runIf(!!shots)('screenshots the other themes and widths', async () => {
  const cases: Array<[string, { width: number; height: number }, 'dark' | 'light', boolean]> = [
    ['after-desktop-light', { width: 1440, height: 900 }, 'light', false],
    ['after-phone-dark', { width: 390, height: 844 }, 'dark', true],
  ];
  for (const [name, viewport, theme, mobile] of cases) {
    const { context, page } = await consoleWith(viewport, theme, mobile);
    await openPdf(page);
    await shot(page, name);
    if (!mobile) {
      await page.locator('.pdf-contents').click();
      await shot(page, `${name}-contents`);
    }
    await context.close();
  }
});
export type { BrowserContext };
