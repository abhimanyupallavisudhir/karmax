import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { fakeOfflineApp } from './helpers/offline-app.js';
import { productionProxy } from './helpers/production-proxy.js';

// Offline files in the apps (wiki features/offline-files), driven in the
// shipped console against a real gateway (real Git remotes and restic data),
// with window.Capacitor's TavyaOfflineFiles played by an in-memory stand-in
// that downloads with fetch and keeps bytes by SHA-256 in localStorage (so
// they outlive a reload, as a phone's files do). Pin, the marks, refresh on a
// change notice, out of date when the download can't happen, unpin frees,
// the limit refuses, and the app opening offline through the service worker;
// then the cache of opened files (Keep on this device's other half): opened →
// cached → listed under Recently opened → read offline; checked by version
// online; Clear cache; least recently used evicted; an old database migrated.
// Screens: SHOTS=1 writes design/offline-files/*.png (not tracked).

declare const window: any, localStorage: any, indexedDB: any, navigator: any, caches: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'offline-files') : '';
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
};

async function setup() {
  const f = await projectFilesFixture(cleanups);
  const push = async (files: Record<string, string>) => {
    // On top of what Files committed meanwhile.
    sh(f.site.work, 'fetch', '-q', f.site.bare, 'main');
    sh(f.site.work, 'reset', '-q', '--hard', 'FETCH_HEAD');
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(f.site.work, file), content);
    sh(f.site.work, 'add', '-A');
    sh(f.site.work, 'commit', '-qm', 'change');
    sh(f.site.work, 'push', '-q', f.site.bare, 'HEAD:main');
    const { readMirrored } = await import('../src/world/git-mirror.js');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-offline-tip-'));
    try { await readMirrored(`git@github.com:${f.owner}/site.git`, {}, { branch: 'main', scratch }, async () => undefined); }
    finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  };
  return { ...f, push };
}

const stored = (page: Page) => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('fake-offline-files') || '{}')).length);
const menuFor = async (page: Page, name: string) => {
  const row = page.locator('#files-body .files-row', { hasText: name }).first();
  await row.hover();
  await row.locator('.files-more').click();
  return page.locator('.files-menu');
};
const mark = (page: Page, name: string) => page.locator('#files-body .files-row', { hasText: name }).first().locator('.offline-mark');

it('keeps files and folders offline, refreshes them when tavya changes, and frees them when let go', async () => {
  const f = await setup();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  await context.addInitScript(fakeOfflineApp);

  await step('a file: ⋯ → Keep on this device downloads it and marks its row', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/docs`);
    await page.locator('.files-row', { hasText: 'guide.md' }).waitFor();
    const menu = await menuFor(page, 'guide.md');
    const item = menu.locator('[role="menuitemcheckbox"]', { hasText: 'Keep on this device' });
    expect(await item.getAttribute('aria-checked')).toBe('false');
    expect(await item.getAttribute('title')).toBe('Always keep a copy here, kept up to date. Files you open are kept until space is needed.');
    await item.click();
    await mark(page, 'guide.md').and(page.locator('[data-state="current"]')).waitFor();
    expect(await mark(page, 'guide.md').getAttribute('title')).toMatch(/^Kept on this device · checked /);
    expect(await stored(page)).toBe(1);
  });

  await step('a folder says what it takes first; the right-click menu keeps it', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-row', { hasText: 'src' }).first().waitFor();
    await page.locator('.files-row', { hasText: 'src' }).first().click({ button: 'right' });
    await page.locator('.files-menu [role="menuitemcheckbox"]', { hasText: 'Keep on this device' }).click();
    const dialog = page.locator('.offline-keep-dialog');
    await dialog.waitFor();
    expect(await dialog.locator('h2').innerText()).toBe('Keep src on this device?');
    expect(await dialog.locator('[data-keep]').innerText()).toBe('Keep');
    expect(await dialog.locator('.offline-keep-meta').innerText()).toBe('2 files · 44 B');
    await shoot(page, 'keep-folder');
    await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Enter`);
    await mark(page, 'src').and(page.locator('[data-state="current"]')).waitFor();
    expect(await stored(page)).toBe(3);
    await shoot(page, 'marks');
    // A file inside a kept folder is kept by it.
    await page.goto(`${f.server.url}/personal/site-builder/files/site/src`);
    const inside = (await menuFor(page, 'app.ts')).locator('[role="menuitemcheckbox"]', { hasText: 'Keep on this device' });
    expect(await inside.getAttribute('aria-checked')).toBe('true');
    expect(await inside.isDisabled()).toBe(true);
    expect(await inside.getAttribute('title')).toBe('In a folder kept on this device');
    await page.keyboard.press('Escape');
  });

  await step('the device view lists what this device keeps, with the meter and the limit', async () => {
    await page.locator('#files-view').click();
    await page.locator('.files-view-menu [role="option"]', { hasText: 'Kept on this device' }).click();
    await page.waitForURL(/\/files\?device$/);
    await page.locator('#files-view .files-view-name', { hasText: 'Kept on this device' }).waitFor();
    await page.locator('.offline-view .files-row', { hasText: 'src' }).waitFor();
    expect(await page.locator('.offline-view .files-row .files-name').allInnerTexts()).toEqual(['guide.md', 'src']);
    expect(await page.locator('#offline-meter').innerText()).toMatch(/^53 B of/);
    expect(await page.locator('#offline-limit option:checked').innerText()).toBe('2 GB');
    await shoot(page, 'offline-view');
    // Into the folder, and a file from the device's copy.
    await page.locator('.offline-view .files-link', { hasText: 'src' }).click();
    await page.locator('.offline-view .files-link', { hasText: 'app.ts' }).click();
    await page.locator('.files-content', { hasText: 'export const answer = 42;' }).waitFor();
    await page.locator('#offline-open').click();
    expect(await page.evaluate(() => window.__offline.opened.name)).toBe('app.ts');
    await shoot(page, 'offline-file');
    await page.locator('body').press('Backspace');
    await page.locator('.offline-view .files-link', { hasText: 'weird name #1.txt' }).waitFor();
  });

  await step('a change on tavya (a files change notice) downloads only what changed', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/src`);
    await mark(page, 'app.ts').count();
    const before: number = await page.evaluate(() => window.__offline.downloads.length);
    // Someone else saves app.ts in Files: one commit, and a notice to readers of the project.
    const developer = await f.tokenFor(capsOf('developer') as string[]);
    const upload = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${developer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ op: 'write', path: 'site/src/app.ts', text: 'export const answer = 43;\n' }] }) });
    expect(upload.status).toBe(200);
    await page.waitForFunction((count: number) => window.__offline.downloads.length > count, before, { timeout: 15_000 });
    await page.waitForFunction(() => window.__offline.downloads.at(-1).includes('app.ts'));
    expect(await page.evaluate((count: number) => window.__offline.downloads.slice(count), before)).toEqual([expect.stringContaining('site%2Fsrc%2Fapp.ts')]);
    // The old bytes are let go once the new ones are whole.
    await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('fake-offline-files') || '{}')).length === 3);
  });

  await step('a newer version that can’t be downloaded marks the copy out of date, and keeps it', async () => {
    await page.locator('.files-crumb', { hasText: /^site$/ }).click();
    await page.locator('.files-row', { hasText: 'src' }).first().waitFor();
    await page.evaluate(() => { window.__offline.failNetwork = true; });
    await f.push({ 'src/app.ts': 'export const answer = 44;\n' });
    // A push GitHub tells tavya about (no webhook here): the next check finds it.
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await mark(page, 'src').and(page.locator('[data-state="stale"]')).waitFor({ timeout: 15_000 });
    expect(await mark(page, 'src').getAttribute('title')).toMatch(/^Out of date: offline · checked /);
    await shoot(page, 'out-of-date');
    await page.evaluate(() => { window.__offline.failNetwork = false; });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await mark(page, 'src').and(page.locator('[data-state="current"]')).waitFor({ timeout: 15_000 });
  });

  await step('letting go frees the bytes at once', async () => {
    await (await menuFor(page, 'src')).locator('[role="menuitemcheckbox"]', { hasText: 'Keep on this device' }).click();
    await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('fake-offline-files') || '{}')).length === 1);
    expect(await mark(page, 'src').count()).toBe(0);
  });

  await step('past the limit a folder is refused, saying what it needs', async () => {
    await page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('tavya-offline');
      open.onsuccess = () => { const tx = open.result.transaction('meta', 'readwrite'); tx.objectStore('meta').put(100, 'limit'); tx.oncomplete = () => { open.result.close(); resolve(null); }; };
    }));
    await page.reload();
    await page.locator('.files-row', { hasText: 'data' }).first().waitFor();
    await (await menuFor(page, 'data')).locator('[role="menuitemcheckbox"]', { hasText: 'Keep on this device' }).click();
    const dialog = page.locator('.offline-keep-dialog');
    await dialog.waitFor();
    expect(await dialog.locator('.offline-keep-refused').innerText()).toMatch(/^Needs 293 KB · 91 B free$/);
    expect(await dialog.locator('[data-keep]').isDisabled()).toBe(true);
    await shoot(page, 'limit');
    await dialog.locator('[data-cancel]').click();
  });
  expect(errors).toEqual([]);
});

it('opens without a network into what the device keeps (the service worker’s offline shell)', async () => {
  const f = await setup();
  // A context like the app's WebView: service workers on.
  const context: BrowserContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  cleanups.push(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(fakeOfflineApp);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  // Behind production's proxy, which gives an answer without a policy `default-src 'none'`:
  // the worker's own script is one, and its policy governs every fetch it makes.
  const origin = await productionProxy(f.server.url, cleanups);
  await page.goto(`${origin}/personal/site-builder/files/site`);
  await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
  // The app registers the worker in shell mode (it has the plugin); once it controls the page, a load keeps the console.
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active?.scriptURL.endsWith('/service-worker.js?shell=1')), { timeout: 15_000 }).toBe(true);
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
  await (await menuFor(page, 'README.md')).locator('[role="menuitemcheckbox"]', { hasText: 'Keep on this device' }).click();
  await mark(page, 'README.md').and(page.locator('[data-state="current"]')).waitFor();
  await expect.poll(() => page.evaluate(async () => (await (await caches.open('tavya-shell-v2')).keys()).some((request: Request) => /\/app\.js\?v=[0-9a-f]{16}$/.test(request.url))), { timeout: 15_000 }).toBe(true);

  expect(await page.locator('#files-body').innerText()).not.toContain('Available offline');
  // No network: the app still opens, into Files with what it keeps.
  await context.setOffline(true);
  await page.reload();
  await page.locator('.offline-shell .files-row', { hasText: 'README.md' }).waitFor();
  expect(await page.locator('.offline-pill').innerText()).toMatch(/^Offline · checked /);
  await shoot(page, 'offline-shell');
  await page.locator('.offline-shell .files-link', { hasText: 'README.md' }).click();
  await page.locator('.files-rendered h1', { hasText: 'Site' }).waitFor();
  await shoot(page, 'offline-shell-file');
  // Back online, the console proper.
  await context.setOffline(false);
  await page.locator('#files-page:not(.offline-view)').waitFor();
  expect(errors).toEqual([]);
});

const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
/** The device's meta store, written as the app would (a limit chosen earlier). */
const setLimit = (page: Page, bytes: number) => page.evaluate((value: number) => new Promise((resolve) => {
  const open = indexedDB.open('tavya-offline');
  open.onsuccess = () => { const tx = open.result.transaction('meta', 'readwrite'); tx.objectStore('meta').put(value, 'limit'); tx.oncomplete = () => { open.result.close(); resolve(null); }; };
}), bytes);
async function step(page: Page, name: string, run: () => Promise<void>) {
  try { await run(); } catch (error: any) {
    const body = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '(unreadable)');
    throw new Error(`${name}: ${error?.message ?? error}\nURL: ${page.url()}\nPage: ${body.slice(0, 2000)}`);
  }
}
/** The cache entries the device's database holds, `path:size` each: what is cached once the write is done
 * (the plugin's download starts before; leaving the page before the entry is written loses it). */
const cachedEntries = (page: Page) => page.evaluate(() => new Promise<string[]>((resolve) => {
  const open = indexedDB.open('tavya-offline');
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains('cache')) { db.close(); return resolve([]); }
    const all = db.transaction('cache').objectStore('cache').getAll();
    all.onsuccess = () => { resolve(all.result.map((entry: any) => `${entry.path}:${entry.files[0].size}`).sort()); db.close(); };
  };
}));
const recentNames = (page: Page) => page.locator('.offline-recent .files-row .files-name').allInnerTexts();

it('caches files opened in Files: Recently opened, read offline, checked by version, cleared, evicted oldest first; an older database is migrated', async () => {
  const f = await setup();
  const context: BrowserContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  cleanups.push(() => context.close());
  context.setDefaultTimeout(15_000);
  await context.addInitScript(fakeOfflineApp);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const origin = await productionProxy(f.server.url, cleanups);
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  const readme = '# Site\n\nSee [the guide](docs/guide.md).\n';

  await step(page, 'an app from before the cache (database version 2, a kept README) opens with what it kept', async () => {
    const manifest: any = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/manifest?path=site/README.md`, { headers: { authorization: `Bearer ${developer}` } })).json();
    const file = manifest.files[0];
    const pin = { id: `${f.project.id}||site/README.md`, projectId: f.project.id, view: '', path: 'site/README.md', kind: 'file', revision: file.version,
      files: [{ path: '', size: file.size, version: file.version, hash: sha256(readme) }], pending: null, state: 'current', reason: null,
      checkedAt: 1, pinnedAt: 1, name: 'README.md', projectName: 'Site builder' };
    await page.goto(`${origin}/api/meta`);
    await page.evaluate(({ pin, bytes }: { pin: any; bytes: string }) => new Promise((resolve) => {
      localStorage.setItem('fake-offline-files', JSON.stringify({ [pin.files[0].hash]: bytes }));
      const open = indexedDB.open('tavya-offline', 2);
      open.onupgradeneeded = () => { const db = open.result; db.createObjectStore('pins', { keyPath: 'id' }); db.createObjectStore('meta'); db.createObjectStore('edits', { keyPath: 'id' }); };
      open.onsuccess = () => { const tx = open.result.transaction('pins', 'readwrite'); tx.objectStore('pins').put(pin); tx.oncomplete = () => { open.result.close(); resolve(null); }; };
    }), { pin, bytes: Buffer.from(readme).toString('base64') });
    // Its first address still works.
    await page.goto(`${origin}/personal/site-builder/files?offline`);
    await page.locator('.offline-view .files-row', { hasText: 'README.md' }).waitFor();
    expect(await page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('tavya-offline');
      open.onsuccess = () => { const db = open.result; resolve({ version: db.version, stores: [...db.objectStoreNames].sort() }); db.close(); };
    }))).toEqual({ version: 3, stores: ['cache', 'edits', 'meta', 'pins'] });
    await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active?.scriptURL.endsWith('/service-worker.js?shell=1')), { timeout: 15_000 }).toBe(true);
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  });

  await step(page, 'files opened in Files are cached, listed under Recently opened, newest first', async () => {
    for (const [where, text] of [['site/docs/guide.md', 'Guide'], ['site/src/app.ts', 'export const answer = 42;']] as Array<[string, string]>) {
      await page.goto(`${origin}/personal/site-builder/files/${where}`);
      await page.locator('#files-body', { hasText: text }).waitFor();
      await expect.poll(() => cachedEntries(page)).toContain(`${where}:${where.endsWith('guide.md') ? 9 : 26}`);
    }
    // A folder is not a file: nothing downloads for it.
    await page.goto(`${origin}/personal/site-builder/files/site`);
    await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
    await (await menuFor(page, 'docs')).locator('[role="menuitemcheckbox"]', { hasText: 'Keep on this device' }).waitFor();
    await shoot(page, 'phone-keep-menu');
    await page.keyboard.press('Escape');
    const option = page.locator('.files-view-menu [role="option"]', { hasText: 'Kept on this device' });
    // The note is counted as the picker opens: reopened until the device's copies have loaded.
    await expect.poll(async () => {
      if (await page.locator('.files-view-menu').count()) await page.keyboard.press('Escape');
      await page.locator('#files-view').click();
      return option.locator('.files-view-note').innerText();
    }).toBe('1 kept · 2 recent');
    await option.click();
    await page.waitForURL(/\/files\?device$/);
    const recent = page.locator('.offline-recent');
    await recent.waitFor();
    expect(await recent.evaluate((el: any) => el.open)).toBe(false);
    expect(await recent.locator('summary').innerText()).toMatch(/^Recently opened\s+2\s+Clear cache$/);
    expect(await page.locator('.offline-view > .files-body > .files-list .files-name').allInnerTexts()).toEqual(['README.md']);
    expect(await page.locator('.offline-meter-used').getAttribute('title')).toBe('Kept: 40 B · Recently opened: 35 B, cleared first when space is needed');
    await recent.locator('summary .offline-recent-title').click();
    expect(await recentNames(page)).toEqual(['app.ts', 'guide.md']);
    expect(await recent.locator('.files-size').allInnerTexts()).toEqual(['26 B', '9 B']);
    expect(await stored(page)).toBe(3);
    await shoot(page, 'recently-opened');
  });

  await step(page, 'a cached file is checked with tavya before it is shown online', async () => {
    await page.locator('.offline-recent .files-link', { hasText: 'guide.md' }).click();
    await page.locator('.files-rendered', { hasText: 'Guide' }).waitFor();
    expect(await page.locator('.offline-place').innerText()).toMatch(/^Opened recently · checked /);
    // Changed on tavya: the copy says so, with the way to the newer one.
    const upload = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${developer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ op: 'write', path: 'site/docs/guide.md', text: '## Guide 2\n' }] }) });
    expect(upload.status).toBe(200);
    // On a phone the path is folded to its last name: "This device" is under "…".
    await page.locator('.files-crumbs-more').click();
    await page.locator('.files-menu [role="menuitem"]', { hasText: 'This device' }).click();
    await page.locator('.offline-recent .files-link', { hasText: 'guide.md' }).click();
    await page.locator('.offline-place', { hasText: 'Out of date: newer on tavya' }).waitFor();
    await shoot(page, 'cached-out-of-date');
    await page.locator('#offline-show').click();
    await page.locator('#files-body', { hasText: 'Guide 2' }).waitFor();
    // The page opened it, so its newer bytes replace the cached copy (window.__offline is this page's).
    await page.waitForFunction(() => window.__offline.downloads.some((url: string) => url.includes('guide.md')));
    await expect.poll(() => cachedEntries(page)).toContain('site/docs/guide.md:11');
    await expect.poll(() => stored(page)).toBe(3);
  });

  await step(page, 'without a network the app opens into what it keeps and what was opened', async () => {
    await context.setOffline(true);
    await page.reload();
    await page.locator('.offline-shell .files-row', { hasText: 'README.md' }).waitFor();
    await page.locator('.offline-shell .offline-recent summary .offline-recent-title').click();
    expect(await recentNames(page)).toEqual(['guide.md', 'app.ts']);
    await shoot(page, 'offline-shell-recent');
    await page.locator('.offline-shell .offline-recent .files-link', { hasText: 'app.ts' }).click();
    await page.locator('.files-content', { hasText: 'export const answer = 42;' }).waitFor();
    await context.setOffline(false);
    await page.locator('#files-page:not(.offline-view)').waitFor();
  });

  await step(page, 'Clear cache frees what was opened and keeps what is kept', async () => {
    await page.goto(`${origin}/personal/site-builder/files?device`);
    await page.locator('.offline-recent summary .offline-clear').click();
    await page.locator('.offline-recent').waitFor({ state: 'detached' });
    await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('fake-offline-files') || '{}')).length === 1);
    await page.locator('.offline-view .files-row', { hasText: 'README.md' }).waitFor();
  });

  await step(page, 'a lower limit evicts the least recently opened first, never what is kept', async () => {
    for (const [where, text] of [['site/docs/guide.md', 'Guide 2'], ['site/src/app.ts', 'export const answer = 42;']] as Array<[string, string]>) {
      await page.goto(`${origin}/personal/site-builder/files/${where}`);
      await page.locator('#files-body', { hasText: text }).waitFor();
      await expect.poll(() => cachedEntries(page)).toContain(`${where}:${where.endsWith('guide.md') ? 11 : 26}`);
      await expect.poll(() => stored(page)).toBe(where.endsWith('guide.md') ? 2 : 3);
    }
    // Kept 40 + guide 11 + app 26 = 77 bytes; 70 leaves room for app.ts, the newest.
    await setLimit(page, 70);
    await page.goto(`${origin}/personal/site-builder/files?device`);
    await page.locator('.offline-recent summary .offline-recent-title').click();
    await expect.poll(() => recentNames(page)).toEqual(['app.ts']);
    await expect.poll(() => stored(page)).toBe(2);
    await page.locator('.offline-view .files-row', { hasText: 'README.md' }).waitFor();
    // Over a tenth of the limit (7 bytes): not cached at all.
    await page.goto(`${origin}/personal/site-builder/files/site/src/weird%20name%20%231.txt`);
    await page.locator('#files-body', { hasText: 'spaces and a hash' }).waitFor();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__offline.downloads.some((url: string) => url.includes('weird')))).toBe(false);
  });
  expect(errors).toEqual([]);
});
