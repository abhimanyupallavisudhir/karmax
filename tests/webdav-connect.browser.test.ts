import { afterAll, afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { peopleFilesFixture, PASSWORD } from './helpers/people-files-fixture.js';
import { davClient } from './helpers/dav-client.js';

/**
 * Connect a drive (wiki features/project-files § WebDAV), in the shipped
 * console signed in for real: the Files bar's drive button opens a small
 * dialog with the WebDAV address (Copy) and Create app password (shown once,
 * Copy); the password mounts that address; Profile lists it as an App
 * password, where it is revoked. `SHOTS=1` → design/files/drive-*.png.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser | undefined;
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

it('connects a drive: the address, an app password shown once, mounted, then revoked in Profile', { timeout: 120_000 }, async () => {
  const f = await peopleFilesFixture(cleanups);
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'plan.md', text: '# Plan\n', expect: null }])).status).toBe(200);
  browser ??= await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 760 }, permissions: ['clipboard-read', 'clipboard-write'] });
  cleanups.push(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => void dialog.accept());
  expect((await page.request.post(`${f.server.url}/api/auth/sign-in/email`, { headers: { origin: f.server.url, 'x-forwarded-for': '203.0.113.7' },
    data: { email: f.people.grace.email, password: PASSWORD } })).status()).toBe(200);
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `drive-${name}.png`) }); } };

  // A project's Files: the drive button, one compact icon in the bar.
  await page.goto(`${f.server.url}/${f.organization.slug}/shared-drive/files`);
  await page.locator('.files-row', { hasText: 'plan.md' }).waitFor();
  await page.getByRole('button', { name: 'Close setup guide' }).click({ timeout: 2_000 }).catch(() => {});
  const button = page.locator('#files-drive');
  expect(await button.getAttribute('title')).toBe('Connect a drive');
  await button.click();
  const dialog = page.locator('.files-drive-dialog');
  await dialog.waitFor();
  const address = await dialog.locator('input[aria-label="Address"]').inputValue();
  expect(address).toBe(`${f.server.url}/dav/${f.organization.slug}/shared-drive/`);
  // How each computer connects lives in the ⓘ, not on the dialog.
  expect(await dialog.locator('.files-share-head .info-dot').getAttribute('title')).toContain('Finder → Go → Connect to Server');
  await dialog.locator('[data-copy="Address"]').click();
  expect(await page.evaluate(() => (globalThis as any).navigator.clipboard.readText() as Promise<string>)).toBe(address);
  await shoot('dialog');
  await dialog.getByRole('button', { name: 'Create app password' }).click();
  const password = await dialog.locator('input[aria-label="Password"]').inputValue();
  expect(password).toMatch(/^tvp_/);
  await shoot('password');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await dialog.waitFor({ state: 'detached' });

  // It mounts that address (any user name), and opens Files only.
  const dav = davClient(f.server.url);
  const listed = await dav.propfind(password, new URL(address).pathname, '1');
  expect(listed.status).toBe(207);
  expect(dav.hrefs(listed.text)).toContain(`${new URL(address).pathname}plan.md`);
  expect((await fetch(`${f.server.url}/api/tasks`, { headers: { authorization: `Bearer ${password}` } })).status).toBe(401);

  // The organization's Files offers the organization's address.
  await page.goto(`${f.server.url}/${f.organization.slug}/files`);
  await page.locator('#files-drive').click();
  expect(await page.locator('.files-drive-dialog input[aria-label="Address"]').inputValue()).toBe(`${f.server.url}/dav/${f.organization.slug}/`);
  await page.keyboard.press('Escape');

  // Profile: recognisable as an App password, and revoked there.
  await page.goto(`${f.server.url}/profile`);
  const row = page.locator('.app-grant-row', { hasText: 'Drive ·' });
  await row.waitFor();
  expect(await row.locator('.chip').first().innerText()).toBe('App password');
  expect(await row.innerText()).toContain('Your Files');
  await row.scrollIntoViewIfNeeded();
  await shoot('profile');
  await row.getByRole('button', { name: 'Revoke' }).click();
  await row.waitFor({ state: 'detached' });
  expect((await dav.propfind(password, new URL(address).pathname, '0')).status).toBe(401);
  expect(errors).toEqual([]);
});
