import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture } from './helpers/artifact-gallery-fixture.js';
import { Derivations } from '../src/platform/derivations.js';
import { putFileText } from '../src/store/file-search.js';

// Search in Files in the shipped console (wiki planned/files-drive D10;
// features/project-files § Search): the address bar's search mode, its
// scopes, results opening in place, the keyboard, contents with the match
// marked, loading that always ends, the organization's page, the phone, and
// the project's setting. Real gateway, Git remotes and restic data. Screens
// land in design/files/ when SHOTS=1.

declare const document: any;
declare const window: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

it('searches from the address bar: this folder, the project, every project; opens results in place; keys; contents; never loads for ever', async () => {
  const f = await artifactGalleryFixture(cleanups);
  // The index walks what existed before it once: done here so every step below reads a finished index.
  const indexer = (f.gateway as any).filesSearch().indexer as { runUntilIdle(): Promise<number> };
  const token = (await f.tokens.mintPrincipal('user:alice', ['repository:read', 'project:settings:read'], f.project.id)).token;
  await fetch(`${f.server.url}/api/projects/${f.project.id}/files/search?q=x`, { headers: { authorization: `Bearer ${token}` } });
  await indexer.runUntilIdle();
  // Texts are read on the derivation queue (C5b), by the worker a server runs beside the gateway.
  const reach = f.gateway as any;
  const derivations = new Derivations({ store: f.store, objects: f.objects, files: reach.projectFiles(), activity: reach.filesActivity() });
  while (await derivations.runOnce());
  // A picture whose words OCR read (the deriver container's work, stood in for here: its text as OCR keeps it).
  const chart = await f.store.db.prepare("SELECT source FROM file_index_entries WHERE name = 'chart.png'").get() as { source: string };
  await putFileText(f.store.db, { organizationId: f.project.organizationId!, source: chart.source, extractor: 'ocr', text: 'Quarterly sales chart, total 4711 units' });
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string, target = page) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await target.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); } };
  const root = `${f.server.url}/projects/site-builder/files`;
  const input = page.locator('#files-search-input');
  const rows = page.locator('#files-search .files-search-row');

  await step('⇧S turns the address bar into a search field (no new tab), the listing gives way to results', async () => {
    await page.goto(root);
    await page.locator('#files-body .files-row').first().waitFor();
    expect(await page.locator('#files-search-open').getAttribute('title')).toMatch(/Search files/);
    await page.locator('#files-body .files-link').first().focus();
    await page.keyboard.press('Shift+S');
    await input.waitFor();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('files-search-input');
    expect(await page.locator('.tabs .tab').allInnerTexts()).toEqual(['Tasks', 'Queues', 'Files', 'Memory', 'Settings']);
    // At the project's root: the project, or every project.
    expect(await page.locator('.files-search-scope').allInnerTexts()).toEqual(['Project', 'All projects']);
    expect(await page.locator('.files-search-scope[aria-checked="true"]').innerText()).toBe('Project');
    expect(await page.locator('#files-body').isHidden()).toBe(true);
    expect(await page.locator('#files-recent').isHidden()).toBe(true);
  });

  await step('typing searches names: the exact name, then names starting so, holding it, by path; the match marked', async () => {
    await input.fill('report');
    await rows.first().waitFor();
    expect(await rows.first().locator('.files-recent-file').innerText()).toBe('report.md');
    expect(await rows.first().locator('.files-recent-file mark').innerText()).toBe('report');
    expect(await rows.first().locator('.files-recent-where').innerText()).toBe('site / docs');
    expect(await rows.first().getAttribute('data-match')).toBe('prefix');
    await shoot('search-results');
  });

  await step('↓ goes into the results, ↵ opens one where it is', async () => {
    await input.press('ArrowDown');
    expect(await page.evaluate(() => document.activeElement?.classList.contains('files-search-row'))).toBe(true);
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/files\/site\/docs\/report\.md$/);
    await page.locator('.files-rendered', { hasText: 'Final.' }).waitFor();
  });

  await step('in a folder, it searches that folder first; Project looks everywhere', async () => {
    await page.locator('.files-crumb', { hasText: /^docs$/ }).click();
    await page.locator('#files-body .files-row').first().waitFor();
    await page.locator('#files-search-open').click();
    expect(await page.locator('.files-search-scope').allInnerTexts()).toEqual(['This folder', 'Project', 'All projects']);
    expect(await page.locator('.files-search-scope[aria-checked="true"]').innerText()).toBe('This folder');
    expect(await input.getAttribute('placeholder')).toBe('Search in docs');
    await input.fill('a');
    await rows.first().waitFor();
    const inFolder = await rows.evaluateAll((all: any[]) => all.map((row) => row.dataset.path));
    expect(inFolder.length).toBeGreaterThan(0);
    expect(inFolder.every((where: string) => where.startsWith('site/docs/'))).toBe(true);
    await page.locator('.files-search-scope[data-scope="project"]').click();
    await page.waitForFunction(() => [...document.querySelectorAll('#files-search .files-search-row')].some((row: any) => !row.dataset.path.startsWith('site/docs/')));
  });

  await step('words inside text files: a content match shows its words, the match marked', async () => {
    await input.fill('final');
    const content = page.locator('#files-search .files-search-row[data-match="content"]');
    await content.first().waitFor();
    expect(await content.first().locator('.files-recent-file').innerText()).toBe('report.md');
    expect((await content.first().locator('.files-search-snippet mark').allInnerTexts()).map((text) => text.toLowerCase())).toEqual(['final', 'final']);
    await shoot('search-contents');
  });

  await step('words read from a picture (OCR): found like any, and said only in the tooltip', async () => {
    await input.fill('4711');
    // The previous query's rows stay until this one answers: wait for the picture's.
    const recognized = page.locator('#files-search .files-search-row[data-match="content"][data-path$="chart.png"]');
    await recognized.first().waitFor();
    expect(await rows.evaluateAll((all: any[]) => all.map((row) => row.dataset.path.split('/').pop()))).toEqual(['chart.png']);
    expect(await recognized.first().locator('.files-search-snippet').getAttribute('title')).toBe('Found in text read from the picture');
    expect(await recognized.first().getAttribute('title')).toMatch(/Found in text read from the picture/);
    // Nothing in the row says so in words: the snippet is the picture's text, the match marked.
    expect(await recognized.first().innerText()).not.toMatch(/OCR|read from/);
    expect(await recognized.first().locator('.files-search-snippet mark').innerText()).toBe('4711');
    await recognized.first().locator('.files-search-snippet').hover();
    await shoot('search-recognized');
  });

  await step('nothing found says so; Esc clears the field, Esc again puts the folder back with the focus in it', async () => {
    await input.fill('zzzz-nothing');
    await page.locator('#files-search .files-status', { hasText: 'No files match' }).waitFor();
    await input.press('Escape');
    expect(await input.inputValue()).toBe('');
    await input.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#files-search'));
    expect(await page.locator('#files-body').isVisible()).toBe(true);
    expect(await page.locator('.files-crumb', { hasText: /^docs$/ }).count()).toBe(1);
    expect(await page.evaluate(() => !!document.activeElement?.closest('#files-body'))).toBe(true);
  });

  await step('a search that fails ends in words and Try again, never in Searching… for ever', async () => {
    let fail = true;
    await page.route('**/files/search?*', (route) => fail ? route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"The index is busy"}' }) : route.continue());
    await page.keyboard.press('Shift+S');
    await input.fill('guide');
    const retry = page.locator('#files-search-retry');
    await retry.waitFor();
    expect(await page.locator('#files-search .files-status').innerText()).toMatch(/busy/i);
    fail = false;
    await retry.click();
    await page.locator('#files-search .files-status', { hasText: 'No files match' }).or(rows.first()).first().waitFor();
    await page.unroute('**/files/search?*');
    await input.press('Escape');
    await input.press('Escape');
  });

  await step('the organization’s Files page searches every project you can open, naming each', async () => {
    await page.goto(`${f.server.url}/personal/files`);
    await page.locator('#files-search-open').click();
    expect(await page.locator('.files-search-scope').count()).toBe(0);
    await input.fill('report');
    await rows.first().waitFor();
    expect(await rows.first().locator('.files-recent-where').innerText()).toBe('site-builder / site / docs');
    await rows.first().click();
    await page.waitForURL(/\/files\/site-builder\/site\/docs\/report\.md$/);
  });

  await step('the project’s setting: Search inside files, in project settings → Data, its cost in the tooltip', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/settings#project-data`);
    const select = page.locator('#files-search-contents');
    await page.waitForFunction(() => document.querySelector('#files-search-contents') && !document.querySelector('#files-search-contents').disabled);
    expect(await select.inputValue()).toBe('auto');
    const tip = await page.locator('.files-search-setting .info-dot').getAttribute('title');
    expect(tip).toMatch(/20–35 KB for a typical document/);
    expect(tip).toMatch(/10 GB/);
    expect(tip).toMatch(/PDFs, Word, Excel and PowerPoint, and the words in pictures and scans/);
    await select.selectOption('off');
    await page.locator('.toast', { hasText: 'Saved' }).waitFor();
    const saved: any = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/search/settings`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(saved.contents).toBe('off');
    await shoot('search-setting', page.locator('#project-data-box') as any);
  });
  expect(errors).toEqual([]);
}, 180_000);

it('fits a phone: the field and its scopes in the bar, results without the size column', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const indexer = (f.gateway as any).filesSearch().indexer as { runUntilIdle(): Promise<number> };
  const token = (await f.tokens.mintPrincipal('user:alice', ['repository:read', 'project:settings:read'], f.project.id)).token;
  await fetch(`${f.server.url}/api/projects/${f.project.id}/files/search?q=x`, { headers: { authorization: `Bearer ${token}` } });
  await indexer.runUntilIdle();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  cleanups.push(() => context.close());
  await step('search on a phone', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/files/site`);
    await page.locator('#files-body .files-row').first().waitFor();
    await page.locator('#files-search-open').tap();
    await page.locator('#files-search-input').fill('md');
    await page.locator('#files-search .files-search-row').first().waitFor();
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(fits).toBe(true);
    expect(await page.locator('#files-search .files-recent-size').first().isHidden()).toBe(true);
    if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, 'search-phone.png') }); }
  });
  expect(errors).toEqual([]);
}, 120_000);
