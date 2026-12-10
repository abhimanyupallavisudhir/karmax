import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

// Files' columns, sort and views (wiki features/project-files § Columns, sort
// and views), driven in the shipped console against a real gateway: Name ·
// Modified · Size with sortable headers (folders first), List · Grid · Photos
// remembered per folder, grid keys and selection, Photos by day with the
// viewer stepping through them, and a phone. Screens land in
// design/files/views-*.png when SHOTS=1.

declare const document: any, localStorage: any, getComputedStyle: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

const svg = (colour: string, size = 200) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="100%" height="100%" fill="${colour}"/><circle cx="50%" cy="50%" r="30%" fill="#fff" opacity=".35"/></svg>`;
const DAY = 86_400_000;

/** A commit on the fixture's "GitHub" remote at a chosen time. */
function commitAt(work: string, bare: string, when: number, files: Record<string, string>) {
  const date = `${Math.floor(when / 1000)} +0000`;
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), content);
  }
  execFileSync('git', ['add', '-A'], { cwd: work, env });
  execFileSync('git', ['commit', '-qm', 'photos'], { cwd: work, env });
  execFileSync('git', ['push', '-q', bare, 'main'], { cwd: work, env });
}

async function viewsFixture() {
  const f = await projectFilesFixture(cleanups);
  const now = Date.now();
  const today = new Date(new Date(now).toDateString()).getTime();
  // Three days of photos, a video and a note (which Photos leaves out); README.md changes last.
  commitAt(f.site.work, f.site.bare, now - 40 * DAY, { 'photos/old-1.svg': svg('#d97757'), 'photos/old-2.svg': svg('#c9a227'), 'photos/notes.txt': 'not a photo\n' });
  commitAt(f.site.work, f.site.bare, now - 3 * DAY, { 'photos/mid-1.svg': svg('#5454d4'), 'photos/mid-2.svg': svg('#2f9e8f'), 'photos/clip.mp4': 'not really a video' });
  commitAt(f.site.work, f.site.bare, Math.max(now - 60_000, today + 1000), { 'photos/new-1.svg': svg('#9b4dca'), 'photos/new-2.svg': svg('#e05d8b'), 'photos/new-3.svg': svg('#4a90d9') });
  commitAt(f.site.work, f.site.bare, now + 1000, { 'README.md': '# Site, changed last, and now much the largest file of this folder by far\n'.repeat(80) });
  return f;
}

const names = (page: Page) => page.locator('#files-body .files-row').evaluateAll((rows: any[]) => rows.map((row) => row.dataset.name));
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `views-${name}.png`) });
};

it('lists Name, Modified and Size, sorts by each column with folders first, and remembers the sort', async () => {
  const f = await viewsFixture();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());

  await step('a repository folder shows its three columns, by name, folders first', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-row[data-name="README.md"]').waitFor();
    expect(await page.locator('#files-body .files-head .files-col').allTextContents()).toEqual(['Name↑', 'Modified', 'Size']);
    expect(await names(page)).toEqual(['data', 'docs', 'photos', 'src', 'link-to-app', 'logo.bin', 'README.md']);
    const readme = page.locator('.files-row[data-name="README.md"]');
    expect(await readme.locator('.files-modified').innerText()).toMatch(/^Today /);
    expect(await readme.locator('.files-size').innerText()).toMatch(/KB$/);
    // A folder's size is shown only when known cheaply (a data mount's version), never summed.
    expect(await page.locator('.files-row[data-name="src"] .files-size').innerText()).toBe('');
    expect(await page.locator('.files-row[data-name="photos"] .files-modified').innerText()).toMatch(/^Today /);
    await shoot(page, 'list');
  });

  await step('Size sorts largest first, again smallest first; folders stay first', async () => {
    await page.locator('.files-head [data-sort="size"]').click();
    await page.locator('.files-head [data-sort="size"].sorted').waitFor();
    // A link has no size: last either way.
    expect(await names(page)).toEqual(['data', 'docs', 'photos', 'src', 'README.md', 'logo.bin', 'link-to-app']);
    await page.locator('.files-head [data-sort="size"]').click();
    await page.waitForFunction(() => document.querySelector('.files-head [data-sort="size"]')?.textContent.includes('↑'));
    expect(await names(page)).toEqual(['data', 'docs', 'photos', 'src', 'logo.bin', 'README.md', 'link-to-app']);
  });

  await step('Modified sorts newest first; Name A→Z, then Z→A', async () => {
    await page.locator('.files-head [data-sort="modified"]').click();
    await page.locator('.files-head [data-sort="modified"].sorted').waitFor();
    const order = await names(page);
    expect(order.slice(0, 4).sort()).toEqual(['data', 'docs', 'photos', 'src']);
    expect(order[4]).toBe('README.md');
    await page.locator('.files-head [data-sort="name"]').click();
    await page.locator('.files-head [data-sort="name"]').click();
    await page.waitForFunction(() => document.querySelector('.files-head [data-sort="name"]')?.textContent.includes('↓'));
    expect(await names(page)).toEqual(['src', 'photos', 'docs', 'data', 'README.md', 'logo.bin', 'link-to-app']);
  });

  await step('the sort is remembered across a reload and in other folders', async () => {
    await page.reload();
    await page.locator('.files-row[data-name="README.md"]').waitFor();
    expect(await names(page)).toEqual(['src', 'photos', 'docs', 'data', 'README.md', 'logo.bin', 'link-to-app']);
    await page.goto(`${f.server.url}/personal/site-builder/files/site/src`);
    await page.locator('.files-row[data-name="app.ts"]').waitFor();
    expect(await names(page)).toEqual(['weird name #1.txt', 'app.ts']);
  });

  await step('the organization’s page has the same columns, one row per project', async () => {
    await page.locator('#rail-files').click();
    await page.locator('.files-row[data-name="site-builder"]').waitFor();
    expect(await page.locator('#files-body .files-head .files-col').allTextContents()).toEqual(['Name↓', 'Modified', 'Size']);
    expect(await page.locator('#files-layout').count()).toBe(0);
  });
  expect(errors).toEqual([]);
});

it('switches between List, Grid and Photos per folder, moves through tiles with the arrows, and steps through photos in the viewer', async () => {
  const f = await viewsFixture();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  const tiles = page.locator('#files-body .files-tile');

  await step('Grid draws tiles with thumbnails and file types, and is remembered for this folder only', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/photos`);
    await page.locator('.files-row[data-name="notes.txt"]').waitFor();
    expect(await page.locator('#files-layout button').evaluateAll((buttons: any[]) => buttons.map((b) => [b.getAttribute('aria-label'), b.title !== '']))).toEqual([
      ['List', true], ['Grid', true], ['Photos', true]]);
    await page.locator('#files-layout [data-layout="grid"]').click();
    await tiles.first().waitFor();
    await page.locator('.files-tile[data-name="new-1.svg"] .files-tile-media.has-thumb').waitFor();
    expect(await page.locator('.files-tile[data-name="notes.txt"] .files-tile-type').innerText()).toBe('TXT');
    expect(await page.locator('.files-tile[data-name="clip.mp4"] .files-tile-play').count()).toBe(1);
    await shoot(page, 'grid');
    await page.reload();
    await tiles.first().waitFor();
    expect(await page.locator('#files-layout [data-layout="grid"]').getAttribute('aria-pressed')).toBe('true');
    await page.locator('.files-crumb', { hasText: /^site$/ }).click();
    await page.locator('.files-row[data-name="README.md"] .files-modified').waitFor();
    expect(await tiles.count()).toBe(0);
    await page.goBack();
    await tiles.first().waitFor();
  });

  await step('the arrows move between tiles; ⌘/Ctrl-click selects; ⋯ and right-click open the menu', async () => {
    const order = await names(page);
    const columns = await tiles.evaluateAll((all: any[]) => all.filter((tile) => tile.offsetTop === all[0].offsetTop).length);
    expect(columns).toBeGreaterThan(2);
    await page.locator(`.files-tile[data-name="${order[0]}"] .files-link`).focus();
    await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => document.activeElement.closest('.files-row')?.dataset.name)).toBe(order[1]);
    await page.keyboard.press('ArrowDown');
    expect(await page.evaluate(() => document.activeElement.closest('.files-row')?.dataset.name)).toBe(order[1 + columns]);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowLeft');
    expect(await page.evaluate(() => document.activeElement.closest('.files-row')?.dataset.name)).toBe(order[0]);
    await page.keyboard.press(' ');
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.locator(`.files-tile[data-name="${order[2]}"] .files-link`).click({ modifiers: [mod] });
    expect(await page.locator('.files-tile.selected').count()).toBe(2);
    await page.locator(`.files-tile[data-name="${order[2]}"]`).hover();
    await page.locator(`.files-tile[data-name="${order[2]}"] .files-more`).click();
    await page.locator('.files-menu').waitFor();
    expect(await page.locator('.files-menu button').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringMatching(/^Copy/)]));
    await page.keyboard.press('Escape');
    await page.locator(`.files-tile[data-name="${order[3]}"]`).click({ button: 'right' });
    await page.locator('.files-menu').waitFor();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  });

  await step('Photos shows only pictures and videos, newest first, a group per day', async () => {
    await page.locator('#files-layout [data-layout="photos"]').click();
    await page.locator('.files-photos').waitFor();
    const groups = await page.locator('.files-day').evaluateAll((days: any[]) => days.map((day) => [day.querySelector('.files-day-title').textContent,
      [...day.querySelectorAll('.files-row')].map((row) => row.dataset.name)]));
    expect(groups.map(([, photos]) => photos)).toEqual([['new-1.svg', 'new-2.svg', 'new-3.svg'], ['clip.mp4', 'mid-1.svg', 'mid-2.svg'], ['old-1.svg', 'old-2.svg']]);
    expect(groups[0]![0]).toBe('Today');
    expect(groups[1]![0]).not.toBe(groups[2]![0]);
    expect(await page.locator('.files-row[data-name="notes.txt"]').count()).toBe(0);
    await page.locator('.files-tile[data-name="new-3.svg"] .files-tile-media.has-thumb').waitFor();
    await shoot(page, 'photos');
  });

  await step('a photo opens the viewer; ← and → step through the folder’s photos', async () => {
    await page.locator('.files-tile[data-name="new-2.svg"] .files-link').click();
    const viewer = page.locator('dialog .artifact-reader-name');
    await viewer.waitFor();
    expect(await viewer.innerText()).toBe('new-2.svg');
    expect(await page.locator('dialog .artifact-reader-count').innerText()).toBe('2 / 8');
    await page.locator('dialog img[src*="new-2.svg"]').waitFor();
    await shoot(page, 'viewer');
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('dialog .artifact-reader-name')?.textContent === 'new-3.svg');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('dialog .artifact-reader-name')?.textContent === 'new-1.svg');
    await page.keyboard.press('Escape');
    await page.locator('dialog .artifact-reader-name').waitFor({ state: 'detached' });
    // The view is remembered for this folder, in a bounded list on this device.
    const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('tavya-files-layout')));
    expect(Object.values(kept)).toEqual(['photos']);
  });
  expect(errors).toEqual([]);
});

it('fills in a long history’s dates after the names, without a reload', async () => {
  const f = await viewsFixture();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  await step('the first answer has names only (dates pending); the page asks again and shows them', async () => {
    let first = true;
    // As the server answers a folder whose walk outlasts the listing's wait.
    await page.route(/\/api\/projects\/[^/]+\/files\?path=site(&|$)/, async (route) => {
      const response = await route.fetch();
      const node = await response.json();
      if (first) {
        first = false;
        for (const entry of node.entries) delete entry.modified;
        node.modifiedPending = true;
      }
      await route.fulfill({ response, json: node });
    });
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-row[data-name="README.md"]').waitFor();
    expect(await page.locator('.files-row[data-name="README.md"] .files-modified').innerText()).toBe('');
    await page.locator('.files-row[data-name="README.md"] .files-modified time').waitFor();
    expect(await page.locator('.files-row[data-name="README.md"] .files-modified').innerText()).toMatch(/^Today /);
  });
  expect(errors).toEqual([]);
});

it('keeps Name and Modified on a phone', async () => {
  const f = await viewsFixture();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  cleanups.push(() => context.close());
  await step('a folder on a phone', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-row[data-name="README.md"] .files-modified').waitFor();
    const shown = (selector: string) => page.locator(selector).first().evaluate((el: any) => getComputedStyle(el).display !== 'none');
    expect(await shown('.files-head .files-col-modified')).toBe(true);
    expect(await shown('.files-row[data-name="README.md"] .files-modified')).toBe(true);
    expect(await shown('.files-head .files-col-size')).toBe(false);
    expect(await shown('.files-row[data-name="README.md"] .files-size')).toBe(false);
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, 'phone');
    await page.goto(`${f.server.url}/personal/site-builder/files/site/photos`);
    await page.locator('.files-row[data-name="notes.txt"]').waitFor();
    await page.locator('#files-layout [data-layout="photos"]').tap();
    await page.locator('.files-photos .files-tile').first().waitFor();
    await shoot(page, 'phone-photos');
  });
  expect(errors).toEqual([]);
});
