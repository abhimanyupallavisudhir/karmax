import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import { consoleRequest, launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

// Versions and Trash in the shipped console (wiki planned/files-drive D3, D4;
// features/project-files § Versions and Trash), against a real gateway with
// real Git remotes and restic data. Screens land in design/files/ when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

it('shows a file\'s versions from its menu and ⇧V, restores one with an undo, and keeps deletions in Trash to restore or delete forever', async () => {
  const f = await projectFilesFixture(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const folder = `${f.server.url}/personal/site-builder/files/site/data/raw/pages`;
  const api = (method: string, route: string, body?: unknown) => consoleRequest(context, f.server.url, method, `/api/projects/${f.project.id}${route}`, body);
  const content = async (where: string) => (await (await f.get(where, await f.tokenFor(['repository:read', 'project:settings:read']), true)).text());
  const dialog = page.locator('.files-versions-dialog');
  const rows = dialog.locator('.files-version');

  await step('three saves of a file, made by the person at the console', async () => {
    await page.goto(folder);
    await page.locator('.files-link', { hasText: 'a.txt' }).waitFor();
    for (const text of ['alpha two\n', 'alpha three, longer\n'])
      await api('POST', '/files/changes', { changes: [{ op: 'write', path: 'site/data/raw/pages/a.txt', text }] });
    await page.reload();
    await page.locator('.files-link', { hasText: 'a.txt' }).waitFor();
  });

  await step('the row\'s menu opens Versions: newest first, the current one marked, who and how big', async () => {
    await page.locator('.files-row', { hasText: 'a.txt' }).click({ button: 'right' });
    await page.locator('.files-menu button', { hasText: 'Versions…' }).click();
    await rows.nth(1).waitFor();
    // The two saves made in Files, then the original (the fixture's import, from before the log): it names no person.
    await rows.nth(2).waitFor();
    expect(await rows.count()).toBe(3);
    expect(await rows.nth(2).locator('.files-version-meta').innerText()).toBe('6 B');
    expect(await rows.nth(2).innerText()).not.toMatch(/· /);
    expect(await rows.first().locator('.files-version-current').innerText()).toBe('Current');
    expect(await rows.first().innerText()).toMatch(/· you/);
    expect(await rows.nth(1).locator('.files-version-meta').innerText()).toBe('10 B');
    expect(await rows.nth(1).locator('[data-download]').getAttribute('href')).toMatch(/\/files\/versions\/raw\?path=.*&download=1$/);
    expect(await dialog.locator('.info-dot').getAttribute('title')).toMatch(/30 days.*Settings → Infrastructure → Data storage → Delete older/);
    // The keyboard: ↓ goes to the next version; its buttons show while it has the focus.
    await rows.first().focus();
    await page.keyboard.press('ArrowDown');
    expect(await rows.nth(1).evaluate((row) => row === row.ownerDocument.activeElement)).toBe(true);
    await rows.nth(1).hover();
    await shoot('versions');
  });

  await step('Restore writes it back as the newest version; the toast\'s Undo puts the other back', async () => {
    await rows.nth(1).locator('[data-restore]').click();
    // The panel closes so the toast's Undo can be reached.
    await page.locator('.toast', { hasText: 'Restored the version of' }).waitFor();
    await dialog.waitFor({ state: 'detached' });
    expect(await content('site/data/raw/pages/a.txt')).toBe('alpha two\n');
    await page.locator('.files-row', { hasText: 'a.txt' }).click({ button: 'right' });
    await page.locator('.files-menu button', { hasText: 'Versions…' }).click();
    await rows.nth(3).waitFor();
    expect(await rows.count()).toBe(4);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.toast .toast-action', { hasText: 'Undo' }).click();
    await page.locator('.toast', { hasText: 'Undone' }).waitFor();
    expect(await content('site/data/raw/pages/a.txt')).toBe('alpha three, longer\n');
  });

  await step('⇧V opens Versions for the row with the focus', async () => {
    await page.locator('.files-row', { hasText: 'a.txt' }).locator('.files-link').focus();
    await page.keyboard.press('Shift+V');
    await rows.first().waitFor();
    expect(await dialog.locator('h2').innerText()).toBe('Versions · a.txt');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  });

  await step('a folder deleted is one Trash item, reached from the view picker', async () => {
    await api('POST', '/files/changes', { changes: [{ op: 'delete', path: 'site/data/raw/pages' }] });
    await api('POST', '/files/changes', { changes: [{ op: 'delete', path: 'site/data/raw/big.bin' }] });
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('#files-view').click();
    await page.locator('#files-view-menu [role="option"]', { hasText: 'Trash' }).click();
    await page.waitForURL(/\/files\?trash$/);
    await page.locator('.trash-row').nth(1).waitFor();
    expect(await page.locator('.trash-row .files-name').allInnerTexts()).toEqual(['big.bin', 'pages']);
    expect(await page.locator('.trash-row').first().locator('.files-where').innerText()).toBe('· raw');
    expect(await page.locator('.trash-row').first().locator('.files-modified').innerText()).toMatch(/· you$/);
    expect(await page.locator('.trash-row').first().locator('.files-size').innerText()).toBe('293 KB');
    expect(await page.locator('#files-view').innerText()).toMatch(/Trash/);
    expect(await page.locator('#trash-empty').getAttribute('title')).toBe('Gone from Trash now; from storage within 30 days');
    await shoot('trash');
  });

  await step('picking a row offers Restore; ⇧R puts the folder back whole', async () => {
    await page.locator('.trash-row', { hasText: 'pages' }).locator('.files-link').click();
    await page.locator('.files-picked', { hasText: '1 selected' }).waitFor();
    await shoot('trash-selected');
    await page.keyboard.press('Shift+R');
    await page.locator('.toast', { hasText: 'Restored to site/data/raw/pages' }).waitFor();
    await page.locator('.trash-row').first().waitFor();
    expect(await page.locator('.trash-row .files-name').allInnerTexts()).toEqual(['big.bin']);
    expect(await content('site/data/raw/pages/b.csv')).toBe('x,y\n1,2\n');
  });

  await step('Delete forever (asks first) takes it out of Trash; Undo brings it back; Empty trash too', async () => {
    await page.locator('.trash-row', { hasText: 'big.bin' }).locator('.files-link').focus();
    await page.keyboard.press('Delete');
    await page.locator('.files-status', { hasText: 'Trash is empty' }).waitFor();
    await page.locator('.toast .toast-action', { hasText: 'Undo' }).click();
    await page.locator('.trash-row', { hasText: 'big.bin' }).waitFor();
    await page.locator('#trash-empty').click();
    await page.locator('.files-status', { hasText: 'Trash is empty' }).waitFor();
    await page.locator('.toast', { hasText: 'Trash emptied' }).locator('.toast-action').click();
    await page.locator('.trash-row', { hasText: 'big.bin' }).waitFor();
  });

  await step('a phone: the same list, compact', async () => {
    await page.setViewportSize({ width: 390, height: 760 });
    await page.reload();
    await page.locator('.trash-row').first().waitFor();
    await shoot('trash-phone');
  });
  expect(errors).toEqual([]);
}, 180_000);
