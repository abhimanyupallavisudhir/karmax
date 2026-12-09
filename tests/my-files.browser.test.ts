import { afterAll, afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { myFilesFixture, PASSWORD } from './helpers/my-files-fixture.js';

declare const document: any, window: any;

// My files in the console (wiki features/my-files): the organization's Files
// page is called Files and starts with My files; opening it makes it; its root
// takes uploads (no Git/Data/Secret question, but a credentials file waits to
// be chosen); it is never in the sidebar; and it fits a phone.
// Screens land in design/files/my-files-*.png when SHOTS=1.

const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser | undefined;
afterAll(async () => { await browser?.close(); });

async function signedIn(f: Awaited<ReturnType<typeof myFilesFixture>>, email: string, viewport = { width: 1280, height: 860 }) {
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
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `my-files-${name}.png`) }); } };
  return { page, errors, shoot };
}

const rows = (page: Page) => page.locator('#files-body .files-row .files-name').allInnerTexts();

it('Files starts with My files, which opening makes, and whose root takes uploads', { timeout: 180_000 }, async () => {
  const f = await myFilesFixture(cleanups);
  const { page, errors, shoot } = await signedIn(f, f.people.ada.email);
  await page.goto(`${f.server.url}/${f.organization.slug}/files`);
  await page.locator('.files-row-mine').waitFor();
  await page.getByRole('button', { name: 'Close setup guide' }).click().catch(() => {});
  expect(await page.locator('h1').innerText()).toBe('Files');
  expect(await rows(page)).toEqual(['My files', 'shared-drive']);
  expect(await page.locator('.files-row-mine .files-icon svg circle').count()).toBe(1);
  // Nothing is made by looking.
  expect(await f.store.personalProject(f.organization.id, f.people.ada.id)).toBeUndefined();
  await shoot('files-page');

  await page.locator('.files-row-mine .files-link').click();
  await page.waitForURL(`${f.server.url}/${f.organization.slug}/files/my-files`);
  await page.locator('#files-body .files-status', { hasText: 'No files yet' }).waitFor();
  const project = (await f.store.personalProject(f.organization.id, f.people.ada.id))!;
  expect(project).toBeTruthy();
  expect(await page.locator('.files-crumb').allInnerTexts()).toEqual([f.organization.slug, 'My files']);
  // My files is never in the sidebar's projects.
  expect(await page.locator('#rail-list .rail-name').allInnerTexts()).toEqual(['Shared drive']);

  // Uploads land at its root, with no question of where they belong.
  const files = page.waitForEvent('filechooser');
  await page.keyboard.press('Shift+U');
  await (await files).setFiles([{ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes\n') },
    { name: 'budget.csv', mimeType: 'text/csv', buffer: Buffer.from('item,cost\nrent,1200\n') }]);
  await page.locator('.files-row', { hasText: 'budget.csv' }).waitFor();
  expect(await page.locator('dialog.files-upload-dialog').count()).toBe(0);
  expect(await rows(page)).toEqual(['budget.csv', 'notes.md']);
  expect(await f.raw('ada', project.id, 'budget.csv')).toBe('item,cost\nrent,1200\n');

  // A new folder at the root, and an upload into it.
  await page.keyboard.press('Shift+F');
  const input = page.locator('dialog.text-prompt .text-prompt-value');
  await input.fill('Photos');
  await input.press('Enter');
  await page.locator('.files-row', { hasText: 'Photos' }).waitFor();
  await page.locator('.files-link', { hasText: 'Photos' }).click();
  await page.waitForURL(/\/files\/my-files\/Photos$/);
  await page.locator('#files-body .files-status', { hasText: 'Empty folder' }).waitFor();
  const photo = page.waitForEvent('filechooser');
  await page.keyboard.press('Shift+U');
  await (await photo).setFiles([{ name: 'beach.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') }]);
  await page.locator('.files-row', { hasText: 'beach.png' }).waitFor();
  await page.locator('.files-crumb', { hasText: 'My files' }).click();
  await page.locator('.files-row', { hasText: 'Photos' }).waitFor();
  await shoot('root');

  // A file that looks like credentials waits, left out, until chosen.
  const secret = page.waitForEvent('filechooser');
  await page.keyboard.press('Shift+U');
  await (await secret).setFiles([{ name: '.env', mimeType: 'text/plain', buffer: Buffer.from('API_KEY=s3cret\n') },
    { name: 'todo.txt', mimeType: 'text/plain', buffer: Buffer.from('call mum\n') }]);
  const dialog = page.locator('dialog.files-upload-dialog');
  await dialog.waitFor();
  expect(await dialog.locator('.files-upload-row.skipped .files-name').allInnerTexts()).toEqual(['.env']);
  expect(await dialog.locator('.files-upload-row', { hasText: '.env' }).locator('.files-upload-meta').innerText()).toContain('Holds environment variables');
  expect(await dialog.locator('.files-upload-go').innerText()).toBe('Upload 1');
  await shoot('upload-secret');
  await dialog.locator('.files-upload-go').click();
  await page.locator('.files-row', { hasText: 'todo.txt' }).waitFor();
  expect(await rows(page)).toEqual(['Photos', 'budget.csv', 'notes.md', 'todo.txt']);

  // Delete at the root.
  await page.locator('.files-row', { hasText: 'notes.md' }).locator('.files-link').focus();
  await page.keyboard.press('Delete');
  await page.locator('.files-row', { hasText: 'notes.md' }).waitFor({ state: 'detached' });
  expect((await f.list('ada', project.id)).body.entries.map((entry: any) => entry.name)).toEqual(['Photos', 'budget.csv', 'todo.txt']);

  // Back on Files, My files leads; the project's own tabs have no wiki.
  await page.locator('.files-crumb-root').click();
  await page.locator('.files-row-mine').waitFor();
  expect(await rows(page)).toEqual(['My files', 'shared-drive']);
  await page.goto(`${f.server.url}/${f.organization.slug}/${project.name}/files`);
  await page.locator('.files-row', { hasText: 'Photos' }).waitFor();
  expect(await page.locator('.tabs .tab').allInnerTexts()).toEqual(['Tasks', 'Queues', 'Files', 'Settings']);
  expect(await page.locator('.files-crumb').allInnerTexts()).toEqual(['My files']);
  expect(errors).toEqual([]);
});

it('fits a phone, and another person sees only their own', { timeout: 120_000 }, async () => {
  const f = await myFilesFixture(cleanups);
  const { project } = (await f.call('ada', 'POST', `/api/organizations/${f.organization.id}/my-files`)).body;
  await f.change('ada', project.id, [{ op: 'write', path: 'Q4 forecast.csv', text: 'q,4\n', expect: null }, { op: 'mkdir', path: 'Photos' }]);
  const phone = await signedIn(f, f.people.ada.email, { width: 390, height: 800 });
  await phone.page.goto(`${f.server.url}/${f.organization.slug}/files`);
  await phone.page.locator('.files-row-mine').waitFor();
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await phone.shoot('phone-files');
  await phone.page.locator('.files-row-mine .files-link').click();
  await phone.page.locator('.files-row', { hasText: 'Q4 forecast.csv' }).waitFor();
  expect(await rows(phone.page)).toEqual(['Photos', 'Q4 forecast.csv']);
  expect(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await phone.shoot('phone-root');
  expect(phone.errors).toEqual([]);

  // Bob's My files is his own, empty one; Ada's address answers as nothing there.
  const bob = await signedIn(f, f.people.bob.email);
  await bob.page.goto(`${f.server.url}/${f.organization.slug}/files/my-files`);
  await bob.page.locator('#files-body .files-status', { hasText: 'No files yet' }).waitFor();
  expect((await f.store.personalProject(f.organization.id, f.people.bob.id))?.id).not.toBe(project.id);
  await bob.page.goto(`${f.server.url}/${f.organization.slug}/files/${project.id}`);
  await bob.page.locator('.files-row-mine').waitFor();
  expect(bob.page.url()).toBe(`${f.server.url}/${f.organization.slug}/files`);
});
