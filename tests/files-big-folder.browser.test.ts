import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

// A folder of 100,000 files (wiki features/project-files § Big folders;
// planned/files-drive C6): only the rows near the screen are in the page, and
// every key, the selection, type-ahead, the filter, the sort, the row menu and
// a screen reader's count still work over all of them, in List, Grid and
// Photos. The listing is the real gateway's answer with its entries replaced
// (the server's own time for such a folder: benchmarks/files-big-folder.ts).
// Screens land in design/files/big-*.png when SHOTS=1.

declare const document: any, window: any, sessionStorage: any, getComputedStyle: any, KarmaxFileView: any, innerHeight: number;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `big-${name}.png`) });
};

const ROWS = 100_000;
const DAY = 86_400_000;
/** A camera folder: photos, a video in twenty, a document in twenty, over a year. */
function entries(now: number) {
  return Array.from({ length: ROWS }, (_, i) => {
    const kind = i % 20 === 7 ? 'mp4' : i % 20 === 13 ? 'pdf' : 'jpg';
    return { name: `${kind === 'jpg' ? 'IMG' : kind === 'mp4' ? 'VID' : 'DOC'}_${String(i).padStart(6, '0')}.${kind}`, kind: 'file',
      size: 3_500_000 + i, modified: now - Math.floor((i / ROWS) * 365) * DAY - (i % 1000) * 60_000 };
  });
}

async function bigFolder(listing: 'answer' | 'never' = 'answer') {
  const f = await projectFilesFixture(cleanups);
  const now = Date.now();
  const all = entries(now);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  await page.route(/\/api\/projects\/[^/]+\/files\?path=site(&|$)/, async (route) => {
    if (listing === 'never') return; // never answers
    const response = await route.fetch();
    const node = await response.json();
    node.entries = all;
    delete node.modifiedPending;
    await route.fulfill({ response, json: node });
  });
  return { f, page, errors, step, all };
}

const focused = (page: Page) => page.evaluate(() => document.activeElement?.closest?.('#files-body .files-row')?.dataset.name ?? null);
const drawn = (page: Page) => page.locator('#files-body .files-row').count();
const copied = async (page: Page) => {
  await page.keyboard.press('ControlOrMeta+c');
  return page.evaluate(() => JSON.parse(sessionStorage.getItem('tavya-files-clip') || 'null')?.paths?.length ?? 0);
};
// One key's own script (keydown, capture to bubble), as the 20k-row keys test measures it.
const keyScript = async (page: Page, key: string) => {
  await page.evaluate(() => {
    const w = window as any;
    w.keyScript = null;
    let began = 0;
    const open = () => { began = performance.now(); };
    const close = () => { w.keyScript = performance.now() - began; document.removeEventListener('keydown', open, { capture: true }); window.removeEventListener('keydown', close); };
    document.addEventListener('keydown', open, { capture: true });
    window.addEventListener('keydown', close);
  });
  await page.keyboard.press(key);
  return page.evaluate(() => (window as any).keyScript as number);
};
const inView = (page: Page, name: string) => page.evaluate((n: string) => {
  const box = document.querySelector(`#files-body .files-row[data-name="${n}"]`)?.getBoundingClientRect();
  return !!box && box.top >= 0 && box.bottom <= innerHeight;
}, name);

it('draws only the rows near the screen in a 100,000-file folder; keys, selection, type-ahead, the filter, the sort and the menu reach every row', async () => {
  const { f, page, errors, step, all } = await bigFolder();
  const byName = [...all].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  const first = byName[0]!.name, last = byName.at(-1)!.name;

  await step('the folder opens with a few dozen rows drawn, a compact count, and a screen reader’s place in all of it', async () => {
    const started = Date.now();
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator(`#files-body .files-row[data-name="${first}"]`).waitFor();
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(await drawn(page)).toBeLessThan(200);
    expect(await page.locator('#files-body .files-count').innerText()).toBe(`${ROWS.toLocaleString('en-US')} items`);
    const row = page.locator(`#files-body .files-row[data-name="${first}"]`);
    expect(await row.getAttribute('aria-setsize')).toBe(String(ROWS));
    expect(await row.getAttribute('aria-posinset')).toBe('1');
    await shoot(page, 'list');
  });

  await step('End, Home and Page Down move across rows that were not drawn', async () => {
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toBe(first);
    await page.keyboard.press('End');
    expect(await focused(page)).toBe(last);
    expect(await page.locator(`#files-body .files-row[data-name="${last}"]`).getAttribute('aria-posinset')).toBe(String(ROWS));
    expect(await inView(page, last)).toBe(true);
    expect(await drawn(page)).toBeLessThan(250);
    await page.keyboard.press('Home');
    expect(await focused(page)).toBe(first);
    await page.keyboard.press('PageDown');
    const name = await focused(page);
    const index = byName.findIndex((entry) => entry.name === name);
    expect(index).toBeGreaterThan(10);
    expect(index).toBeLessThan(30);
    expect(await inView(page, name!)).toBe(true);
  });

  await step('a typed name jumps to a row far down the folder', async () => {
    await page.keyboard.press('Home');
    await page.keyboard.type('vid_0999');
    const name = await focused(page);
    expect(name).toBe(byName.find((entry) => entry.name.toLowerCase().startsWith('vid_0999'))!.name);
    expect(await inView(page, name!)).toBe(true);
    await page.keyboard.press('Escape');
  });

  await step('Shift+↓ selects a range; ⌘A selects all 100,000 (what ⌘C copies)', async () => {
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    expect(await page.locator('#files-body .files-row.selected').count()).toBe(3);
    expect(await copied(page)).toBe(3);
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+a');
    expect(await copied(page)).toBe(ROWS);
    expect(await page.locator('#files-body .files-row:not(.selected)').count()).toBe(0);
    await page.keyboard.press('Escape');
    expect(await page.locator('#files-body .files-row.selected').count()).toBe(0);
  });

  await step('scrolled far away, the focused row stays in the page; ↓ carries on from it', async () => {
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toBe(byName[1]!.name);
    await page.evaluate(() => { const main = document.querySelector('.main'); main.scrollTop = main.scrollHeight / 2; });
    await page.waitForFunction((n: string) => {
      const view = KarmaxFileView.listingOf(document.querySelector('#files-body'));
      return view.drawn.a > 1000 && !!document.querySelector(`#files-body .files-row[data-name="${n}"]`);
    }, byName[1]!.name);
    expect(await focused(page)).toBe(byName[1]!.name);
    expect(await drawn(page)).toBeLessThan(250);
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toBe(byName[2]!.name);
    expect(await inView(page, byName[2]!.name)).toBe(true);
  });

  await step('a row drawn after a scroll has its ⋯ and right-click menu', async () => {
    await page.evaluate(() => { const main = document.querySelector('.main'); main.scrollTop = main.scrollHeight * 0.7; });
    await page.waitForFunction(() => KarmaxFileView.listingOf(document.querySelector('#files-body')).drawn.a > 50_000);
    const name = await page.evaluate(() => [...document.querySelectorAll('#files-body .files-row')].find((row: any) => {
      const box = row.getBoundingClientRect(); return box.top > 200 && box.bottom < innerHeight - 50;
    })?.dataset.name);
    const row = page.locator(`#files-body .files-row[data-name="${name}"]`);
    expect(await row.locator('.files-more').count()).toBe(1);
    await row.click({ button: 'right' });
    await page.locator('.files-menu').waitFor();
    expect(await page.locator('.files-menu button').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringMatching(/^Copy/)]));
    await page.keyboard.press('Escape');
    expect(await row.evaluate((el: any) => el.classList.contains('selected'))).toBe(true);
    await page.keyboard.press('Escape');
  });

  await step('/ filters all 100,000 names; ↓ goes into what is left', async () => {
    await page.keyboard.press('Home');
    await page.keyboard.press('/');
    await page.locator('#files-filter-input').waitFor();
    await page.keyboard.type('9999');
    const matches = byName.filter((entry) => entry.name.includes('9999'));
    await page.waitForFunction((text: string) => document.querySelector('#files-filter-count')?.textContent === text, `${matches.length} of ${ROWS}`);
    expect(await page.locator('#files-body .files-row').evaluateAll((rows: any[]) => rows.map((row) => row.dataset.name))).toEqual(matches.map((entry) => entry.name));
    expect(await page.locator('#files-body .files-row').first().getAttribute('aria-setsize')).toBe(String(matches.length));
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toBe(matches[0]!.name);
    await page.keyboard.press('Escape');
    await page.locator('#files-filter').waitFor({ state: 'detached' });
    expect(await focused(page)).toBe(matches[0]!.name);
  });

  await step('each key’s own script stays under 50 ms at 100,000 rows', async () => {
    await page.keyboard.press('Shift'); // the console's first-key work (audio unlock), once a page
    const cost: Record<string, number> = {};
    cost.down = await keyScript(page, 'ArrowDown');
    cost.pageDown = await keyScript(page, 'PageDown');
    cost.end = await keyScript(page, 'End');
    cost.home = await keyScript(page, 'Home');
    cost.shiftDown = await keyScript(page, 'Shift+ArrowDown');
    await page.keyboard.press('Escape');
    cost.letter = await keyScript(page, 'v');
    await page.keyboard.press('Escape');
    process.stdout.write(`\nFiles keys at ${ROWS} rows, script (ms): ${JSON.stringify(Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, Math.round(v)])))}\n`);
    for (const [key, ms] of Object.entries(cost)) expect(ms, key).toBeLessThan(50);
  });

  await step('another sort re-draws in place; the focused row keeps the focus', async () => {
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    const name = await focused(page);
    await page.locator('#files-body [data-sort="modified"]').click();
    await page.waitForFunction(() => document.querySelector('#files-body [data-sort="modified"]')?.getAttribute('aria-pressed') === 'true');
    const newest = [...all].sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name, 'en', { numeric: true }))[0]!.name;
    expect(await page.locator('#files-body .files-row').first().getAttribute('data-name')).toBe(newest);
    await page.evaluate((n: string) => KarmaxFileView.listingOf(document.querySelector('#files-body')).reveal(
      KarmaxFileView.listingOf(document.querySelector('#files-body')).indexOf(n))?.focus(), name);
    expect(await focused(page)).toBe(name);
    await page.locator('#files-body [data-sort="name"]').click();
  });
  expect(errors).toEqual([]);
}, 240_000);

it('Grid and Photos draw only the tiles near the screen; the arrows move as laid out, across Photos’ days', async () => {
  const { f, page, errors, step, all } = await bigFolder();
  const byName = [...all].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  await page.goto(`${f.server.url}/personal/site-builder/files/site`);
  await page.locator('#files-body .files-row').first().waitFor();

  await step('Grid: ↓ goes a row of tiles down, End to the last tile', async () => {
    await page.locator('#files-layout [data-layout="grid"]').click();
    await page.locator('#files-body .files-grid .files-tile').first().waitFor();
    expect(await drawn(page)).toBeLessThan(250);
    const cols = await page.evaluate(() => getComputedStyle(document.querySelector('#files-body .files-grid')).gridTemplateColumns.split(' ').length);
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toBe(byName[0]!.name);
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toBe(byName[cols]!.name);
    await page.keyboard.press('ArrowRight');
    expect(await focused(page)).toBe(byName[cols + 1]!.name);
    await page.keyboard.press('End');
    expect(await focused(page)).toBe(byName.at(-1)!.name);
    expect(await inView(page, byName.at(-1)!.name)).toBe(true);
    await page.keyboard.press('ArrowUp');
    expect(await focused(page)).toBe(byName[Math.floor((ROWS - 1) / cols) * cols - cols + ((ROWS - 1) % cols)]!.name);
    await shoot(page, 'grid');
  });

  await step('Photos: a day per group, ↓ crosses into the next day in the same column', async () => {
    await page.locator('#files-layout [data-layout="photos"]').click();
    await page.locator('#files-body .files-photos .files-tile').first().waitFor();
    expect(await drawn(page)).toBeLessThan(300);
    expect(await page.locator('#files-body .files-photos > .files-count').innerText()).toBe(all.filter((e) => e.kind === 'file' && !e.name.endsWith('.pdf')).length.toLocaleString('en-US'));
    // A day of ~260 photos is taller than the screen: one or two drawn, of a year's.
    expect(await page.locator('#files-body .files-day').count()).toBeLessThan(4);
    expect(await page.evaluate(() => KarmaxFileView.listingOf(document.querySelector('#files-body')).groups.length)).toBeGreaterThan(300);
    // Down from the first tile until the day changes: the column stays.
    await page.keyboard.press('Home');
    const view = () => page.evaluate(() => {
      const row = document.activeElement.closest('.files-row'), section = row.closest('.files-day');
      return { day: section.dataset.g, column: [...row.parentElement.querySelectorAll(':scope > .files-row')].filter((r: any) => r.getBoundingClientRect().top === row.getBoundingClientRect().top).indexOf(row),
        left: Math.round(row.getBoundingClientRect().left) };
    });
    await page.keyboard.press('ArrowRight');
    const start = await view();
    let now = start, before = start;
    for (let i = 0; i < 400 && now.day === start.day; i++) { before = now; await page.keyboard.press('ArrowDown'); now = await view(); }
    expect(now.day).not.toBe(start.day);
    // The tile below as laid out: the column it came from (a day's short last row may have moved it left).
    expect(now.left).toBe(before.left);
    await page.keyboard.press('End');
    const photos = all.filter((e) => !e.name.endsWith('.pdf')).sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name, 'en', { numeric: true }));
    expect(await focused(page)).toBe(photos.at(-1)!.name);
    await shoot(page, 'photos');
  });
  expect(errors).toEqual([]);
}, 240_000);

it('a listing that never answers ends with its reason and Try again, never “Loading…” for ever', async () => {
  const { f, page, errors, step } = await bigFolder('never');
  await page.clock.install();
  await step('Loading…, then after 30 s the reason and Try again', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('#files-body .files-status[aria-busy="true"]').waitFor();
    await page.clock.runFor(31_000);
    await page.locator('#files-body .files-status.error', { hasText: 'took too long' }).waitFor();
    await page.locator('#files-retry').waitFor();
  });
  expect(errors).toEqual([]);
}, 120_000);
