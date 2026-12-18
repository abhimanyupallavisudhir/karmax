import { afterAll, afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { peopleFilesFixture, PASSWORD } from './helpers/people-files-fixture.js';

declare const document: any, window: any;

// A project's top level holds files directly, like a shared drive (wiki
// features/project-files): whoever may add data uploads at the top level of a
// project with no repository at its root, and the files are still there after
// a reload; a credentials file waits to be chosen; others see the files
// read-only; it fits a phone; the organization's page is called Files.
// Screens land in design/files/root-data-*.png when SHOTS=1.

const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser | undefined;
afterAll(async () => { await browser?.close(); });

async function signedIn(f: Awaited<ReturnType<typeof peopleFilesFixture>>, email: string, viewport = { width: 1280, height: 860 }) {
  browser ??= await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  cleanups.push(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => void dialog.accept());
  expect((await page.request.post(`${f.server.url}/api/auth/sign-in/email`, {
    headers: { origin: f.server.url, 'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 250)}` }, data: { email, password: PASSWORD },
  })).status()).toBe(200);
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `root-data-${name}.png`) }); } };
  return { page, errors, shoot };
}

const rows = (page: Page) => page.locator('#files-body .files-row .files-name').allInnerTexts();
const upload = async (page: Page, files: Array<{ name: string; mimeType: string; buffer: Buffer }>) => {
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Shift+U');
  await page.locator('.files-menu button', { hasText: /^Files/ }).click();
  await (await chooser).setFiles(files);
};

it('uploads at a project’s top level, and the files are there after a reload', { timeout: 180_000 }, async () => {
  const f = await peopleFilesFixture(cleanups);
  const { page, errors, shoot } = await signedIn(f, f.people.grace.email);
  await page.goto(`${f.server.url}/${f.organization.slug}/files`);
  await page.locator('.files-row', { hasText: 'shared-drive' }).waitFor();
  await page.getByRole('button', { name: 'Close setup guide' }).click().catch(() => {});
  expect(await page.locator('h1').innerText()).toBe('Files');

  await page.goto(`${f.server.url}/${f.organization.slug}/shared-drive/files`);
  await page.locator('#files-upload').waitFor();
  expect(await f.store.listResourceAttachments(f.shared.id, true)).toEqual([]);
  // Uploads land at the top level, with no question of where they belong.
  await upload(page, [{ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes\n') },
    { name: 'budget.csv', mimeType: 'text/csv', buffer: Buffer.from('item,cost\nrent,1200\n') }]);
  await page.locator('.files-row', { hasText: 'budget.csv' }).waitFor();
  expect(await page.locator('dialog.files-upload-dialog').count()).toBe(0);
  expect(await rows(page)).toEqual(['budget.csv', 'notes.md']);
  expect((await f.store.listResourceAttachments(f.shared.id, true)).map((resource) => resource.name)).toEqual(['Files']);

  // A new folder at the top level.
  await page.keyboard.press('Shift+F');
  const input = page.locator('dialog.text-prompt .text-prompt-value');
  await input.fill('Photos');
  await input.press('Enter');
  await page.locator('.files-row', { hasText: 'Photos' }).waitFor();

  // A file that looks like credentials waits, left out, until chosen.
  await upload(page, [{ name: '.env', mimeType: 'text/plain', buffer: Buffer.from('API_KEY=s3cret\n') },
    { name: 'todo.txt', mimeType: 'text/plain', buffer: Buffer.from('call the bank\n') }]);
  const dialog = page.locator('dialog.files-upload-dialog');
  await dialog.waitFor();
  expect(await dialog.locator('.files-upload-row.skipped .files-name').allInnerTexts()).toEqual(['.env']);
  expect(await dialog.locator('.files-upload-row', { hasText: '.env' }).locator('.files-upload-meta').innerText()).toContain('Holds environment variables');
  expect(await dialog.locator('.files-upload-go').innerText()).toBe('Upload 1');
  await shoot('upload-secret');
  await dialog.locator('.files-upload-go').click();
  await page.locator('.files-row', { hasText: 'todo.txt' }).waitFor();

  await page.reload();
  await page.locator('.files-row', { hasText: 'todo.txt' }).waitFor();
  expect(await rows(page)).toEqual(['Photos', 'budget.csv', 'notes.md', 'todo.txt']);
  expect(await f.raw('grace', f.shared.id, 'budget.csv')).toBe('item,cost\nrent,1200\n');
  await shoot('top-level');
  expect(errors).toEqual([]);
});

it('shows others the files read-only, and fits a phone', { timeout: 120_000 }, async () => {
  const f = await peopleFilesFixture(cleanups);
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Q4 forecast.csv', text: 'q,4\n', expect: null }, { op: 'mkdir', path: 'Photos' }])).status).toBe(200);
  const phone = await signedIn(f, f.people.grace.email, { width: 390, height: 800 });
  await phone.page.goto(`${f.server.url}/${f.organization.slug}/shared-drive/files`);
  await phone.page.locator('.files-row', { hasText: 'Q4 forecast.csv' }).waitFor();
  await phone.page.getByRole('button', { name: 'Close setup guide' }).click().catch(() => {});
  expect(await rows(phone.page)).toEqual(['Photos', 'Q4 forecast.csv']);
  expect(await phone.page.locator('#files-upload').count()).toBe(1);
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await phone.shoot('phone');
  expect(phone.errors).toEqual([]);

  // A developer, who may not change the project's data, reads the files and is offered no upload.
  const bob = await signedIn(f, f.people.bob.email);
  await bob.page.goto(`${f.server.url}/${f.organization.slug}/shared-drive/files`);
  await bob.page.locator('.files-row', { hasText: 'Q4 forecast.csv' }).waitFor();
  expect(await bob.page.locator('#files-upload').count()).toBe(0);
  expect(bob.errors).toEqual([]);
});
