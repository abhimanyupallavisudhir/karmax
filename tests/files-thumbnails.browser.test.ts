import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { PICTURES, photo, writeStandIns } from './helpers/derive-stand-ins.js';
import { Derivations } from '../src/platform/derivations.js';
import type { FilesActivity } from '../src/platform/files-activity.js';
import { Converters } from '../src/world/derive/converters.js';
import type { ProjectFiles } from '../src/world/project-files.js';

// Thumbnails and previews in the shipped console (wiki features/project-files
// § Thumbnails and previews), against a real gateway and converter host (with
// stand-in converters): Grid shows the thumbnails made at write time, HEIC
// and Word files included; Photos orders and groups by when a photo was
// taken; a HEIC opens as its JPEG and a document as its PDF; a file whose
// thumbnail is still being made gets it without a reload, and a document
// whose preview is not ready says so compactly, stays downloadable, and
// shows the preview once it is. Screens land in design/files/thumbnails-*.png
// when SHOTS=1.

declare const document: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

async function thumbnailsFixture() {
  const f = await projectFilesFixture(cleanups);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-thumbnails-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeStandIns(path.join(dir, 'bin'));
  const converters = new Converters({ home: path.join(dir, 'home'), hostEnv: { KARMAX_DERIVE_BIN: path.join(dir, 'bin') } });
  cleanups.push(() => converters.close());
  const gateway = f.gateway as unknown as { projectFiles(): ProjectFiles; filesActivity(): FilesActivity; derivationsService?: Derivations };
  const derivations = new Derivations({ store: f.store, objects: f.objects, files: gateway.projectFiles(), activity: gateway.filesActivity(), converters });
  gateway.derivationsService = derivations;
  const token = await f.tokenFor(['repository:read', 'project:settings:read', 'project:settings:write']);
  /** Write files as an upload through Files does. */
  const write = async (files: Record<string, Buffer>) => {
    const changes = [];
    for (const [filePath, bytes] of Object.entries(files)) {
      const staged = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/uploads`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: new Uint8Array(bytes) });
      changes.push({ op: 'write', path: filePath, upload: (await staged.json() as { upload: string }).upload });
    }
    const changed = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
    expect(changed.status, await changed.clone().text()).toBe(200);
  };
  const drain = async () => { while (await derivations.runOnce()); };
  return { ...f, write, drain };
}

const shoot = async (page: any, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `thumbnails-${name}.png`) });
};

it('shows thumbnails made at write time in Grid and Photos (by when taken), opens HEIC and Word previews, and fills in what is still being made', async () => {
  const f = await thumbnailsFixture();
  await f.write({
    'site/data/raw/album/sunset.jpg': photo(PICTURES.orange, '2021:06:01 19:30:00', 'sunset'),
    'site/data/raw/album/forest.webp': photo(PICTURES.green, '2023:03:10 09:15:00', 'forest'),
    'site/data/raw/album/lake.webp': photo(PICTURES.blue, undefined, 'lake'),
    'site/data/raw/album/phone.heic': photo(PICTURES.green, '2022:01:05 12:00:00', 'phone'),
    'site/data/raw/album/report.docx': Buffer.from('PK a document'),
  });
  await f.drain();
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  const media = (name: string) => page.locator(`.files-tile[data-name="${name}"] .files-tile-media`);

  await step('Grid shows each file\'s thumbnail, a HEIC photo and a Word document included', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw/album`);
    await page.locator('.files-row[data-name="report.docx"]').waitFor();
    await page.locator('#files-layout [data-layout="grid"]').click();
    for (const name of ['sunset.jpg', 'forest.webp', 'lake.webp', 'phone.heic', 'report.docx']) await page.locator(`.files-tile[data-name="${name}"] .files-tile-media.has-thumb`).waitFor();
    // Made at write time and cached by content: the tile asks for the thumbnail, never the file.
    expect(await media('phone.heic').locator('img').getAttribute('src')).toMatch(/derived=thumb&v=/);
    expect(await media('report.docx').locator('img').getAttribute('data-derived')).toBe('ready');
    await shoot(page, 'grid');
  });

  await step('Photos orders and groups by when each was taken (EXIF), a photo without a date by when it changed', async () => {
    await page.locator('#files-layout [data-layout="photos"]').click();
    await page.locator('.files-photos').waitFor();
    const order = await page.locator('.files-photos .files-row').evaluateAll((rows: any[]) => rows.map((row) => row.dataset.name));
    expect(order).toEqual(['lake.webp', 'forest.webp', 'phone.heic', 'sunset.jpg']);
    const days = await page.locator('.files-day-title').allInnerTexts();
    expect(days[0]).toBe('Today');
    expect(days.slice(1).join(' ')).toMatch(/2023.*2022.*2021/);
    await shoot(page, 'photos');
  });

  await step('a HEIC photo opens as the JPEG made of it', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw/album/phone.heic`);
    const img = page.locator('.files-image img');
    await img.waitFor();
    await page.waitForFunction(() => document.querySelector('.files-image img')?.naturalWidth > 0);
    expect(await img.getAttribute('src')).toMatch(/^blob:/);
  });

  await step('a Word document opens as its PDF preview', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw/album/report.docx`);
    await page.locator('.files-pdf canvas, .files-pdf .pdf-page').first().waitFor({ timeout: 20_000 });
    expect(await page.locator('.files-file-head a[download]').count()).toBe(1);
    await shoot(page, 'docx');
  });

  await step('a picture written now shows its icon, then its thumbnail once made, without a reload', async () => {
    await f.write({ 'site/data/raw/album/new.webp': photo(PICTURES.blue, '2024:02:02 10:00:00', 'new') });
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw/album`);
    await page.locator('#files-layout [data-layout="grid"]').click();
    await page.locator('.files-tile[data-name="new.webp"]').waitFor();
    expect(await media('new.webp').evaluate((el: any) => el.classList.contains('has-thumb'))).toBe(false);
    await f.drain();
    await media('new.webp').and(page.locator('.has-thumb')).waitFor({ timeout: 20_000 });
  });

  await step('a document whose preview is not ready says so, stays downloadable, and shows it once made', async () => {
    await f.write({ 'site/data/raw/album/memo.docx': Buffer.from('PK another document') });
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw/album/memo.docx`);
    const waiting = page.locator('.files-status', { hasText: 'Preview not ready yet' });
    await waiting.waitFor();
    expect(await waiting.getAttribute('title')).toMatch(/makes a preview/);
    expect(await waiting.locator('a[download]').count()).toBe(1);
    await shoot(page, 'not-ready');
    await f.drain();
    await page.locator('.files-pdf canvas, .files-pdf .pdf-page').first().waitFor({ timeout: 30_000 });
  });

  expect(errors).toEqual([]);
}, 120_000);
