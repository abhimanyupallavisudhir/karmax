import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { fakeGoogleDrive } from './helpers/fake-drive-providers.js';
import { ImportRefusal, type ImportAccounts } from '../src/platform/file-imports.js';

// Import from… in Files (wiki features/project-files § Imports): the New and
// Upload menus open a picker of the person's Drive/Dropbox accounts and
// folders; the import runs on the server and its progress, what it left out
// and a pause (Reconnect) show in a Files tray, read back from the server.
// Real Chromium, real gateway and repository, a fake Google Drive. Screens
// land in design/files/ when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

async function setup() {
  const google = await fakeGoogleDrive((p) => {
    p.folder({ id: 'f-work', name: 'Work', parent: 'root' });
    p.folder({ id: 'f-photos', name: 'Photos', parent: 'f-work' });
    p.folder({ id: 'f-trips', name: 'Trips', parent: 'root' });
    p.add({ id: 'a', name: 'budget.csv', parent: 'f-work', bytes: Buffer.from('x,y\n1,2\n') });
    p.add({ id: 'b', name: 'Plan', parent: 'f-work', mime: 'application/vnd.google-apps.document' });
    p.add({ id: 'c', name: 'Survey', parent: 'f-work', mime: 'application/vnd.google-apps.form' });
    for (let i = 0; i < 40; i++) p.add({ id: `p${i}`, name: `IMG_${1000 + i}.jpg`, parent: 'f-photos', bytes: crypto.randomBytes(30_000) });
  });
  cleanups.push(() => google.close());
  const token = { value: google.token };
  const accounts: ImportAccounts = {
    list: async (_o, _p, principal) => principal.startsWith('user:') ? [{ connectionId: 'conn_drive', provider: 'google-drive', label: 'Google Drive', status: 'active' }] : [],
    open: async (_o, _p, principal) => {
      if (!principal.startsWith('user:')) throw new ImportRefusal('not yours', 403);
      return { provider: 'google-drive', label: 'Google Drive', token: async () => token.value };
    },
  };
  const f = await projectFilesFixture(cleanups, { gateway: { fileImports: { endpoints: { google: google.url }, accounts, limits: { pollMs: 50, batchFiles: 10, reconnectRecheckMs: 500 } } } });
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  await page.goto(`${f.server.url}/projects/site-builder/files`);
  await page.locator('.files-row[data-name="site-wiki"]').waitFor();
  const base = new URL(page.url()).pathname;
  const open = async (where: string) => {
    await page.goto(`${f.server.url}${base}/${where.split('/').map(encodeURIComponent).join('/')}`);
    await page.locator('#files-body .files-row').first().waitFor();
  };
  return { ...f, google, token, page, errors, step, shoot, open };
}

it('imports a Drive folder from the Upload menu: picks the account and folder, shows progress and what was left out, and the files land', async () => {
  const s = await setup();
  const { page, step } = s;
  await s.open('site/data/raw');
  await step('Import from… in the Upload menu opens the picker on the person’s Google Drive', async () => {
    await page.locator('#files-upload').click();
    await page.locator('.files-menu button', { hasText: 'Import from…' }).click();
    const dialog = page.locator('dialog.files-import');
    await dialog.waitFor();
    await expect.poll(() => dialog.locator('.files-import-source[aria-checked="true"]').textContent()).toBe('Google Drive');
    await expect.poll(() => dialog.locator('.files-import-folder').allTextContents()).toEqual(['Work', 'Trips']);
    expect(await dialog.locator('.files-import-into').textContent()).toBe('Into raw');
    expect(await dialog.locator('.files-import-go').textContent()).toBe('Import My Drive');
  });
  await step('opening a folder narrows it; Import names it', async () => {
    const dialog = page.locator('dialog.files-import');
    await dialog.locator('.files-import-folder', { hasText: 'Work' }).click();
    await expect.poll(() => dialog.locator('.files-import-folder').allTextContents()).toEqual(['Photos']);
    expect(await dialog.locator('.files-import-crumbs').innerText()).toBe('My Drive › Work');
    expect(await dialog.locator('.files-import-go').textContent()).toBe('Import “Work”');
    await s.shoot('import-picker');
  });
  await step('Dropbox with no account offers its Connect flow', async () => {
    const dialog = page.locator('dialog.files-import');
    await dialog.locator('.files-import-source', { hasText: 'Dropbox' }).click();
    await expect.poll(() => dialog.locator('button', { hasText: 'Connect Dropbox' }).count()).toBe(1);
    expect(await dialog.locator('.files-import-go').isDisabled()).toBe(true);
    await dialog.locator('.files-import-source', { hasText: 'Google Drive' }).click();
    await dialog.locator('.files-import-folder', { hasText: 'Work' }).click();
    await expect.poll(() => dialog.locator('.files-import-go').textContent()).toBe('Import “Work”');
  });
  await step('Import closes the picker; the tray shows progress, then what came and what did not', async () => {
    s.google.hold = { id: 'p20', after: 1000 };
    await page.locator('dialog.files-import .files-import-go').click();
    await page.locator('dialog.files-import').waitFor({ state: 'detached' });
    const tray = page.locator('.files-tray[data-import]');
    await tray.waitFor();
    await expect.poll(() => tray.locator('.files-tray-title').textContent()).toBe('Importing from Google Drive');
    await expect.poll(() => tray.locator('.files-tray-detail').textContent(), { timeout: 20_000 }).toMatch(/of 43 files/);
    await s.shoot('import-progress');
    s.google.hold = undefined;
    s.google.release();
    await expect.poll(() => tray.locator('.files-tray-title').textContent(), { timeout: 30_000 }).toBe('Imported 42 files from Google Drive');
    expect(await tray.locator('.files-tray-detail').textContent()).toBe('1 not imported');
    expect(await tray.locator('.files-tray-list li').innerText()).toContain('Work/Survey');
    expect(await tray.locator('.files-tray-list .info-dot').getAttribute('title')).toBe('Google Forms can’t be exported as a file.');
    // The folder shown re-reads: the imported folder is there without a reload.
    await expect.poll(() => page.locator('#files-body .files-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-name'))))
      .toContain('Work');
    await s.shoot('import-done');
  });
  await step('the files are there, Google’s documents as Office files', async () => {
    await s.open('site/data/raw/Work');
    await expect.poll(() => page.locator('#files-body .files-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-name'))))
      .toEqual(['Photos', 'budget.csv', 'Plan.docx']);
  });
  expect(s.errors).toEqual([]);
}, 120_000);

it('a paused import says why in its tray and offers Reconnect; after a reload it is still there', async () => {
  const s = await setup();
  const { page, step } = s;
  // A paused import looks at its sign-in again every 0.5 s here, showing as running meanwhile: each check below waits out such a look.
  await s.open('site/data/raw');
  await step('the provider refuses the sign-in partway: Import paused, Reconnect', async () => {
    s.google.expireAfter = 6;
    await page.locator('#files-upload').click();
    await page.locator('.files-menu button', { hasText: 'Import from…' }).click();
    const dialog = page.locator('dialog.files-import');
    await dialog.locator('.files-import-folder', { hasText: 'Work' }).click();
    await expect.poll(() => dialog.locator('.files-import-go').textContent()).toBe('Import “Work”');
    await dialog.locator('.files-import-go').click();
    const tray = page.locator('.files-tray[data-import]');
    await expect.poll(() => tray.locator('.files-tray-title').textContent(), { timeout: 30_000 }).toBe('Import paused');
    expect(await tray.locator('.files-tray-detail').textContent()).toMatch(/refused the sign-in of Google Drive/);
    expect(await tray.locator('.files-tray-action').textContent()).toBe('Reconnect');
    await s.shoot('import-paused');
  });
  await step('a reload brings the tray back from the server', async () => {
    await page.reload();
    await page.locator('#files-body .files-row').first().waitFor();
    await expect.poll(() => page.locator('.files-tray[data-import] .files-tray-title').textContent(), { timeout: 30_000 }).toBe('Import paused');
  });
  await step('a refused look is an answer: the tray goes, and it is not asked again until the page is opened anew', async () => {
    let asked = 0;
    const refuse = /\/files\/imports\?active=1/;
    await page.route(refuse, (route) => { asked++; return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Seeing a project’s imports needs project:settings:read.' }) }); });
    await expect.poll(() => page.locator('.files-tray[data-import]').count(), { timeout: 30_000 }).toBe(0);
    const after = asked;
    await page.waitForTimeout(5_000); // a retry would come after 4 s
    expect(asked).toBe(after);
    expect(await page.locator('.files-tray').filter({ hasText: 'Can’t reach tavya' }).count()).toBe(0);
    await page.unroute(refuse);
    await page.reload();
    await page.locator('#files-body .files-row').first().waitFor();
    await expect.poll(() => page.locator('.files-tray[data-import] .files-tray-title').textContent(), { timeout: 30_000 }).toBe('Import paused');
  });
  await step('signed in again, it goes on by itself to the end, though the page’s first looks get no answer', async () => {
    // The tray asks again, less and less often, rather than stop looking (it never stays as it was for good).
    let refused = 0;
    await page.route(/\/files\/imports\?active=1/, (route) => (refused++ < 2 ? route.abort() : route.continue()));
    s.token.value = s.google.token;
    await expect.poll(() => page.locator('.files-tray[data-import] .files-tray-title').textContent(), { timeout: 90_000 }).toBe('Imported 42 files from Google Drive');
    expect(refused).toBeGreaterThanOrEqual(2);
  });
  expect(s.errors).toEqual([]);
}, 200_000);
