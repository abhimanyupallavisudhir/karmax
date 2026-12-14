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

declare const document: any, localStorage: any, getComputedStyle: any, window: any, KeyboardEvent: any;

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
    await page.keyboard.press('Shift+Space');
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

// The keyboard (wiki features/project-files § Keyboard): the same keys in List,
// Grid and Photos, on a project's Files and the organization's, all in the
// command registry. Screens: design/files/keys-*.png when SHOTS=1.
it('moves, jumps, selects, previews, filters and opens with the keyboard in List, Grid and Photos', async () => {
  const f = await viewsFixture();
  commitAt(f.site.work, f.site.bare, Date.now() + 2000, {
    ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`docs/long/f-${String(i + 1).padStart(2, '0')}.txt`, `${i}\n`])),
    // A name for each of the letters that were shortcuts, and two with a capital inside.
    ...Object.fromEntries(['ted', 'fred', 'uma', 'eve', 'nina', 'gus', 'my Thesis', 'my notes'].map((name) => [`docs/names/${name}.txt`, `${name}\n`])),
  });
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  const focused = () => page.evaluate(() => document.activeElement?.closest?.('#files-body .files-row')?.dataset.name ?? null);
  const focusIs = (name: string) => page.waitForFunction((n) => document.activeElement?.closest?.('#files-body .files-row')?.dataset.name === n, name);
  const selected = () => page.locator('#files-body .files-row.selected').evaluateAll((rows: any[]) => rows.map((row) => row.dataset.name));
  const shown = () => page.locator('#files-body .files-row:not([hidden])').evaluateAll((rows: any[]) => rows.map((row) => row.dataset.name));
  const site = async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-row[data-name="README.md"]').waitFor();
  };

  await step('List: ↓ from nothing focuses the first row; End, Home; PageDown and PageUp move by a screen', async () => {
    await site();
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('ArrowDown');
    expect(await focused()).toBe('data');
    await page.keyboard.press('End');
    expect(await focused()).toBe('README.md');
    await page.keyboard.press('Home');
    expect(await focused()).toBe('data');
    // The focus shows.
    expect(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle)).not.toBe('none');
    await page.goto(`${f.server.url}/personal/site-builder/files/site/docs/long`);
    await page.locator('.files-row[data-name="f-60.txt"]').waitFor();
    await page.keyboard.press('Home');
    expect(await focused()).toBe('f-01.txt');
    await page.keyboard.press('PageDown');
    const after = Number((await focused())!.slice(2, 4));
    expect(after).toBeGreaterThan(8);
    expect(after).toBeLessThan(60);
    await page.keyboard.press('PageUp');
    expect(await focused()).toBe('f-01.txt');
  });

  // Owner 2026-12-12: no timeout; the name shows at the top of the list until Esc.
  const jump = () => page.evaluate(() => {
    const chip = document.querySelector('#files-jump');
    return chip ? { name: chip.querySelector('.files-jump-q')!.textContent, miss: chip.classList.contains('miss') } : null;
  });
  await step('typing a name jumps to it and shows it until Esc; Backspace edits it; ↑ ↓ keep it; the same letter again goes on to the next', async () => {
    await site();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.type('re');
    expect(await focused()).toBe('README.md');
    expect(await jump()).toEqual({ name: 're', miss: false });
    expect(await page.locator('#files-jump').innerText()).toMatch(/^Jump:\s*re/);
    await shoot(page, 'keys-jump');
    // A pause changes nothing: the next letter types on. No name starts so: nothing moves.
    await page.waitForTimeout(1200);
    await page.keyboard.type('s');
    expect(await focused()).toBe('README.md');
    expect(await jump()).toEqual({ name: 'res', miss: true });
    await page.keyboard.press('Backspace');
    expect(await jump()).toEqual({ name: 're', miss: false });
    expect(new URL(page.url()).pathname).toMatch(/\/files\/site$/);
    // ↑ acts on the focus and keeps the name.
    await page.keyboard.press('ArrowUp');
    expect(await focused()).toBe('logo.bin');
    expect(await jump()).toEqual({ name: 're', miss: false });
    await page.keyboard.press('Escape');
    expect(await jump()).toBe(null);
    expect(await focused()).toBe('logo.bin');
    await page.keyboard.type('s');
    expect(await focused()).toBe('src');
    await page.keyboard.press('Escape');
    await page.keyboard.type('l');
    expect(await focused()).toBe('link-to-app');
    await page.keyboard.type('l');
    expect(await focused()).toBe('logo.bin');
    // A held Backspace erases the name and stops there: never on up a folder.
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    expect(await jump()).toBe(null);
    await page.evaluate(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', repeat: true, bubbles: true, cancelable: true })));
    await page.waitForTimeout(200);
    expect(new URL(page.url()).pathname).toMatch(/\/files\/site$/);
    // A click, or the focus leaving the list, drops the name.
    await page.keyboard.type('do');
    expect(await jump()).toEqual({ name: 'do', miss: false });
    await page.locator('#files-body .files-head').click({ position: { x: 4, y: 4 } });
    expect(await jump()).toBe(null);
    await page.locator('.files-row[data-name="docs"] .files-link').focus();
    await page.keyboard.type('do');
    await page.keyboard.press('Tab');
    expect(await jump()).toBe(null);
  });

  // Nothing opened over the page: no dialog, menu, form, palette or typed path.
  const quiet = async () => {
    expect(await page.locator('dialog[open], .files-menu, #files-path-input').count()).toBe(0);
    expect(await page.evaluate(() => document.querySelector('#modal-root')!.childElementCount + document.querySelector('#overlay-root')!.childElementCount)).toBe(0);
  };
  await step('(a) in the list, plain t f u e n g type a name and never fire a command, whether or not a name starts so', async () => {
    const starts: Record<string, string> = { t: 'ted.txt', f: 'fred.txt', u: 'uma.txt', e: 'eve.txt', n: 'nina.txt', g: 'gus.txt' };
    for (const folder of ['site', 'site/docs/names']) {
      await page.goto(`${f.server.url}/personal/site-builder/files/${folder}`);
      await page.locator('#files-body .files-row').first().waitFor();
      const url = page.url();
      await page.keyboard.press('ArrowDown');
      const first = await focused();
      for (const key of Object.keys(starts)) {
        await page.keyboard.press(key);
        await page.keyboard.press('l'); // g then l was "type a path"
        await page.waitForTimeout(150);
        await quiet();
        expect(page.url()).toBe(url);
        // Where no name starts so, nothing moves.
        expect(await focused()).toBe(folder === 'site' ? first : starts[key]);
        expect(await jump()).toEqual({ name: `${key}l`, miss: true });
        await page.keyboard.press('Escape');
      }
    }
  });

  await step('(b) with no name shown Shift+T is New file at once; while one shows it types a T', async () => {
    expect(await jump()).toBe(null);
    await page.keyboard.press('Shift+T');
    const prompt = page.locator('dialog.text-prompt');
    await prompt.waitFor({ timeout: 500 });
    expect(await prompt.getAttribute('aria-label')).toBe('New file');
    await page.keyboard.press('Escape');
    await prompt.waitFor({ state: 'detached' });
    await page.keyboard.type('my T');
    expect(await focused()).toBe('my Thesis.txt');
    expect(await jump()).toEqual({ name: 'my T', miss: false });
    await quiet();
    await page.keyboard.press('Escape');
  });

  await step('the ? panel lists the Files keys and says how the list takes letters', async () => {
    await site();
    await page.locator('.files-row[data-name="logo.bin"] .files-link').focus();
    await page.keyboard.press('?');
    const help = page.locator('.help-panel');
    await help.waitFor();
    const section = help.locator('.help-section', { has: page.locator('.section-h', { hasText: /^Files$/ }) });
    const files = await section.innerText();
    for (const said of ['↓ goes into the file list. There, typing jumps to a name.', 'Clear the name, the selection, the filter, then leave the list',
      'Jump to a name', 'Preview', 'Filter this folder', 'Select as you go', 'Next / previous file', 'Back / forward', 'Artifacts'])
      expect(files).toContain(said);
    if (shots) {
      // The whole panel at once: a tall window.
      await page.setViewportSize({ width: 1280, height: 1500 });
      await help.screenshot({ path: path.join(shots, 'views-keys-help.png') });
      await page.setViewportSize({ width: 1280, height: 820 });
    }
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'detached' });
  });

  await step('→ opens a folder and ← comes back to it; Enter opens; Backspace goes up; Alt+← and Alt+→ go back and forward', async () => {
    await page.locator('.files-row[data-name="logo.bin"] .files-link').focus();
    await page.keyboard.type('sr');
    // Opening a folder ends the name.
    await page.keyboard.press('ArrowRight');
    await page.waitForURL(/\/files\/site\/src$/);
    await page.locator('.files-row[data-name="app.ts"]').waitFor();
    await page.keyboard.press('ArrowLeft');
    await page.waitForURL(/\/files\/site$/);
    await focusIs('src');
    expect(await jump()).toBe(null);
    await page.keyboard.type('do');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/files\/site\/docs$/);
    await page.locator('.files-row[data-name="guide.md"]').waitFor();
    await page.keyboard.press('Backspace');
    await page.waitForURL(/\/files\/site$/);
    await focusIs('docs');
    await page.keyboard.press('Alt+ArrowLeft');
    await page.waitForURL(/\/files\/site\/docs$/);
    await page.locator('.files-row[data-name="guide.md"]').waitFor();
    await page.keyboard.press('Alt+ArrowRight');
    await page.waitForURL(/\/files\/site$/);
    await focusIs('docs');
  });

  await step('Shift+arrows select from an anchor; Shift+Space toggles a row; ⌘A all; Esc clears and keeps the focus', async () => {
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    expect(await selected()).toEqual(['data', 'docs', 'photos']);
    await page.keyboard.press('Shift+ArrowUp');
    expect(await selected()).toEqual(['data', 'docs']);
    expect(await focused()).toBe('docs');
    await page.keyboard.press('Escape');
    expect(await selected()).toEqual([]);
    expect(await focused()).toBe('docs');
    await page.keyboard.press('Shift+End');
    expect(await selected()).toEqual(['docs', 'photos', 'src', 'link-to-app', 'logo.bin', 'README.md']);
    expect(await focused()).toBe('README.md');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+Space');
    expect(await selected()).toEqual(['README.md']);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Shift+Space');
    expect(await selected()).toEqual(['logo.bin', 'README.md']);
    await page.keyboard.press('Shift+Space');
    expect(await selected()).toEqual(['README.md']);
    await page.keyboard.press(`${mod}+a`);
    expect((await selected()).length).toBe(7);
    await shoot(page, 'keys-selection');
    await page.keyboard.press('Escape');
    expect(await selected()).toEqual([]);
    // With nothing to clear, Esc leaves the list (never up a folder); ↓ comes back in.
    await page.keyboard.press('Escape');
    expect(await focused()).toBe(null);
    expect(new URL(page.url()).pathname).toMatch(/\/files\/site$/);
    await page.keyboard.press('ArrowDown');
    expect(await focused()).not.toBe(null);
  });

  await step('Space previews the focused file; ← → step through the folder’s files; Esc (or Space) returns with the last one focused', async () => {
    await page.keyboard.type('rea');
    expect(await focused()).toBe('README.md');
    // While a name shows Space types on ("my file"): no preview, nothing moves.
    await page.keyboard.press('Space');
    await page.waitForTimeout(200);
    expect(await page.locator('dialog .artifact-reader-name').count()).toBe(0);
    expect(await focused()).toBe('README.md');
    expect(await jump()).toEqual({ name: 'rea ', miss: true });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Space');
    const viewer = page.locator('dialog .artifact-reader-name');
    await viewer.waitFor();
    expect(await viewer.innerText()).toBe('README.md');
    await page.locator('dialog .artifact-reader-content h1', { hasText: 'Site, changed last' }).first().waitFor();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('dialog .artifact-reader-name')?.textContent === 'logo.bin');
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    await focusIs('logo.bin');
    await page.keyboard.press('Space');
    await viewer.waitFor();
    await page.keyboard.press('Space');
    await viewer.waitFor({ state: 'detached' });
    await focusIs('logo.bin');
  });

  await step('/ filters the folder by name; ↓ goes into what is left; Esc shows everything again', async () => {
    await page.keyboard.press('/');
    const input = page.locator('#files-filter-input');
    await input.waitFor();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('files-filter-input');
    await input.type('o');
    expect(await shown()).toEqual(['docs', 'photos', 'link-to-app', 'logo.bin']);
    await input.type('g');
    expect(await shown()).toEqual(['logo.bin']);
    await shoot(page, 'keys-filter');
    await page.keyboard.press('ArrowDown');
    expect(await focused()).toBe('logo.bin');
    await page.keyboard.press('Escape');
    expect((await shown()).length).toBe(7);
    expect(await page.locator('#files-filter-input').count()).toBe(0);
    expect(await focused()).toBe('logo.bin');
    // Still on this page: / filtered rather than searching tasks.
    expect(new URL(page.url()).pathname).toMatch(/\/files\/site$/);
  });

  await step('Grid: the arrows go by the rendered columns; Home, End and typing a name', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/photos`);
    await page.locator('.files-row[data-name="notes.txt"]').waitFor();
    await page.locator('#files-layout [data-layout="grid"]').click();
    const tiles = page.locator('#files-body .files-tile');
    await tiles.first().waitFor();
    const order = await names(page);
    const columns = await tiles.evaluateAll((all: any[]) => all.filter((tile) => tile.offsetTop === all[0].offsetTop).length);
    await page.keyboard.press('ArrowDown');
    expect(await focused()).toBe(order[0]);
    await page.keyboard.press('ArrowDown');
    expect(await focused()).toBe(order[columns]);
    await page.keyboard.press('ArrowRight');
    expect(await focused()).toBe(order[columns + 1]);
    await page.keyboard.press('End');
    expect(await focused()).toBe(order.at(-1));
    await page.keyboard.press('Home');
    expect(await focused()).toBe(order[0]);
    await page.keyboard.type('no');
    expect(await focused()).toBe('notes.txt');
    await shoot(page, 'keys-grid');
  });

  await step('Photos: the arrows move between photos; Enter opens the viewer; Esc returns to the photo shown last', async () => {
    await page.locator('#files-layout [data-layout="photos"]').click();
    await page.locator('.files-photos .files-tile').first().waitFor();
    await page.keyboard.press('Home');
    expect(await focused()).toBe('new-1.svg');
    await page.keyboard.press('ArrowRight');
    expect(await focused()).toBe('new-2.svg');
    await page.keyboard.press('Enter');
    const viewer = page.locator('dialog .artifact-reader-name');
    await viewer.waitFor();
    expect(await viewer.innerText()).toBe('new-2.svg');
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('dialog .artifact-reader-name')?.textContent === 'new-3.svg');
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    await focusIs('new-3.svg');
  });

  await step('a file: j/k and →/← go to the next and previous file of its folder; Esc goes back with it focused', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/photos/mid-1.svg`);
    await page.locator('#files-body .files-image img').waitFor();
    await page.keyboard.press('j');
    await page.waitForURL(/\/photos\/mid-2\.svg$/);
    await page.locator('#files-body .files-image img[src*="mid-2.svg"]').waitFor();
    await page.keyboard.press('k');
    await page.waitForURL(/\/photos\/mid-1\.svg$/);
    await page.locator('#files-body .files-image img[src*="mid-1.svg"]').waitFor();
    await page.keyboard.press('ArrowRight');
    await page.waitForURL(/\/photos\/mid-2\.svg$/);
    await page.locator('#files-body .files-image img[src*="mid-2.svg"]').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForURL(/\/files\/site\/photos$/);
    await focusIs('mid-2.svg');
  });

  await step('(c) Tab and Esc leave the list; then n and g a work', async () => {
    expect(await focused()).toBe('mid-2.svg');
    await page.keyboard.press('Tab');
    expect(await focused()).toBe(null);
    // One row is the list's tab stop: Tab went past the rest.
    expect(await page.locator('#files-body .files-link[tabindex="0"]').count()).toBe(1);
    await page.locator('.files-row[data-name="mid-2.svg"] .files-link').focus();
    await page.keyboard.press('Escape');
    expect(await focused()).toBe(null);
    await page.keyboard.press('n');
    await page.waitForFunction(() => document.querySelector('#modal-root')!.childElementCount + document.querySelector('#overlay-root')!.childElementCount > 0);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#modal-root')!.childElementCount + document.querySelector('#overlay-root')!.childElementCount === 0);
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('g');
    await page.keyboard.press('a');
    await page.waitForURL(/\/site-builder\/files$/);
    await page.locator('.toast', { hasText: 'No artifacts here yet' }).waitFor();
  });

  await step('the organization’s Files: the same keys over its projects', async () => {
    await page.locator('#rail-files').click();
    await page.locator('.files-row[data-name="site-builder"]').waitFor();
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('ArrowDown');
    await page.keyboard.type('si');
    expect(await focused()).toBe('site-builder');
    await page.keyboard.press('ArrowRight');
    await page.locator('.files-row[data-name="site-wiki"]').waitFor();
    await page.keyboard.press('ArrowLeft');
    await page.locator('#files-body .files-row[data-name="site-builder"]').waitFor();
    await focusIs('site-builder');
    await shoot(page, 'keys-org');
  });
  expect(errors).toEqual([]);
}, 120_000);

// A large folder answers every key at once (#1342's review): a camera folder
// of 20k photos is ordinary. What the keys' own script costs is held under
// 100 ms; the frame after it is measured beside a bare focus change for
// comparison (only the rows near the screen are drawn: § Big folders).
it('keeps ↓, a typed letter and a / filter keystroke cheap in a 20k-row folder', async () => {
  const f = await viewsFixture();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  const ROWS = 20_000;
  await page.route(/\/api\/projects\/[^/]+\/files\?path=site(&|$)/, async (route) => {
    const response = await route.fetch();
    const node = await response.json();
    node.entries = Array.from({ length: ROWS }, (_, i) => ({ name: `img_${String(i).padStart(5, '0')}.jpg`, kind: 'file', size: 2_000_000 + i, modified: Date.now() - i * 60_000 }));
    delete node.modifiedPending;
    await route.fulfill({ response, json: node });
  });
  // One key: the script its keydown and input run (capture to bubble), and the time to the frame after.
  const timed = async (key: string) => {
    await page.evaluate(() => {
      const w = window as any;
      w.keyCost = null;
      let script = 0, began = 0, started = 0;
      const open = () => { began = performance.now(); started ||= began; };
      const close = () => { script += performance.now() - began; };
      for (const type of ['keydown', 'input']) {
        document.addEventListener(type, open, { capture: true });
        window.addEventListener(type, close);
      }
      document.addEventListener('keyup', () => window.requestAnimationFrame(() => setTimeout(() => {
        w.keyCost = { script, frame: performance.now() - started };
        for (const type of ['keydown', 'input']) { document.removeEventListener(type, open, { capture: true }); window.removeEventListener(type, close); }
      })), { capture: true, once: true });
    });
    await page.keyboard.press(key);
    await page.waitForFunction(() => (window as any).keyCost !== null, null, { timeout: 30_000 });
    return page.evaluate(() => (window as any).keyCost as { script: number; frame: number });
  };
  const focused = () => page.evaluate(() => document.activeElement?.closest?.('#files-body .files-row')?.dataset.name ?? null);
  const cost: Record<string, { script: number; frame: number }> = {};

  await step(`${ROWS} rows`, async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-row[data-name="img_00000.jpg"]').waitFor({ timeout: 60_000 });
    // Only the rows near the screen are in the page (§ Big folders; tests/files-big-folder.browser.test.ts goes to 100k).
    expect(await page.locator('#files-body .files-row').count()).toBeLessThan(200);
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(1100);
  });
  await step('↓ moves', async () => {
    cost.down = await timed('ArrowDown');
    expect(await focused()).toBe('img_00001.jpg');
  });
  await step('a typed letter jumps', async () => {
    await page.keyboard.press('End');
    cost.typeAhead = await timed('i');
    expect(await focused()).toBe('img_00000.jpg');
  });
  await step('a / filter keystroke narrows the rows', async () => {
    await page.keyboard.press('/');
    await page.locator('#files-filter-input').waitFor();
    cost.filter = await timed('7');
    expect(await page.locator('#files-filter-count').innerText()).toMatch(/ of 20000$/);
  });
  const floor = await page.evaluate(() => new Promise<number>((done) => {
    const links = document.querySelectorAll('#files-body .files-row:not([hidden]) .files-link') as any;
    const started = performance.now();
    links[3].focus();
    window.requestAnimationFrame(() => setTimeout(() => done(performance.now() - started)));
  }));
  // On stdout itself: a passing test's console output is not shown.
  process.stdout.write(`\nFiles keys at ${ROWS} rows (ms): ${JSON.stringify(Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, { script: Math.round(v.script), frame: Math.round(v.frame) }])))} · a bare focus change: ${Math.round(floor)}\n`);
  for (const [key, { script }] of Object.entries(cost)) expect(script, `${key}: its script`).toBeLessThan(100);
  expect(errors).toEqual([]);
}, 180_000);
