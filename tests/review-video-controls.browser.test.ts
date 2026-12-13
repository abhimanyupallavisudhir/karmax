import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture, PNG, ROOT } from './helpers/artifact-gallery-fixture.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

// #1368 (2026-12-11): the portrait launch film in Review showed no scrubber,
// the landscape one did. The viewer let a video be calc(100dvh - 120px) tall
// in a box clipped at calc(100dvh - 150px), so a video that reached that height
// lost its bottom 30 px: Chrome's timeline (under its buttons), Safari's whole
// control bar. Every player must lie whole inside what shows it, with nothing
// over its controls. SHOTS=<dir> saves a screenshot of each.
//
// #1419 (2026-12-12): the same film, in #1337's Review of ten files, still
// showed no bar. A gallery's card is wider than a tall film, and the player's
// box was only its picture: the pointer rested on the black beside it, where a
// playing video hides its whole bar (Chrome and Safari alike). So the player's
// box is the whole stage, its picture fitted inside: the bar spans the card and
// shows wherever the pointer is on it. And Files keeps a video's bar in the window.

declare const document: any;
declare const getComputedStyle: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });

const video = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'video', name));
const PORTRAIT = 'portrait-4x5.mp4', LANDSCAPE = 'landscape-16x9.mp4';

/** Where the open viewer's player is drawn against every box that clips it. */
const placement = (page: Page) => page.evaluate(() => {
  const player = document.querySelector('dialog.artifact-reader video');
  const box = player.getBoundingClientRect();
  const clips: Array<{ element: string; top: number; bottom: number; left: number; right: number }> = [];
  for (let element = player.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (style.overflowY === 'visible' && style.overflowX === 'visible' && element.tagName !== 'DIALOG') continue;
    const r = element.getBoundingClientRect();
    clips.push({ element: `${element.tagName.toLowerCase()}.${[...element.classList].join('.')}`, top: r.top, bottom: r.bottom, left: r.left, right: r.right });
  }
  const viewport = { element: 'viewport', top: 0, left: 0, bottom: document.documentElement.clientHeight, right: document.documentElement.clientWidth };
  // What sits over the controls' strip: the player itself, or something covering it.
  const strip = [0.1, 0.5, 0.9].map((x) => document.elementFromPoint(box.left + box.width * x, box.bottom - 6) === player);
  // A pointer anywhere across the stage, beside the picture too, is on the player (its bar shows).
  const stage = player.parentElement.getBoundingClientRect();
  const across = [stage.left + 4, stage.left + stage.width / 2, stage.right - 4].map((x) => document.elementFromPoint(x, box.top + box.height / 2) === player);
  return { box: { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height },
    stage: { left: stage.left, right: stage.right }, across,
    clips: [...clips, viewport], strip, duration: player.duration, seekable: player.seekable.length ? player.seekable.end(0) : 0, size: [player.videoWidth, player.videoHeight] };
});

async function expectWholePlayer(page: Page, name: string, natural: [number, number]) {
  const player = page.locator('dialog.artifact-reader video');
  await player.waitFor();
  await expect.poll(() => player.evaluate((v: any) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(200); // the dialog settles at the player's size
  const at = await placement(page);
  expect(at.size, name).toEqual(natural);
  expect(at.duration, name).toBeCloseTo(4, 0);
  expect(at.seekable, name).toBeCloseTo(4, 0);
  // Big enough to fill the viewer (else the test proves nothing): limited by the viewer, not its own size.
  expect(at.box.height, name).toBeLessThan(natural[1]);
  for (const clip of at.clips) {
    const where = `${name}: player ${JSON.stringify(at.box)} inside ${clip.element} ${JSON.stringify(clip)}`;
    expect(at.box.bottom, where).toBeLessThanOrEqual(clip.bottom + 0.5);
    expect(at.box.top, where).toBeGreaterThanOrEqual(clip.top - 0.5);
    expect(at.box.left, where).toBeGreaterThanOrEqual(clip.left - 0.5);
    expect(at.box.right, where).toBeLessThanOrEqual(clip.right + 0.5);
  }
  expect(at.strip, `${name}: the controls' strip is the player's own`).toEqual([true, true, true]);
  const spans = `${name}: player ${JSON.stringify(at.box)} spans the stage ${JSON.stringify(at.stage)}`;
  expect(Math.abs(at.box.left - at.stage.left), spans).toBeLessThanOrEqual(0.5);
  expect(Math.abs(at.box.right - at.stage.right), spans).toBeLessThanOrEqual(0.5);
  expect(at.across, `${name}: the pointer beside the picture is on the player`).toEqual([true, true, true]);
}

async function shoot(page: Page, name: string) {
  const dir = process.env.SHOTS;
  if (!dir) return;
  const player = page.locator('dialog.artifact-reader video');
  const box = (await player.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); // the controls show on hover
  await page.waitForTimeout(500);
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 412, height: 915 }]) {
  it(`shows a portrait and a landscape video whole, controls included, at ${size.width}×${size.height}`, async () => {
    const f = await artifactGalleryFixture(cleanups);
    // As #1368 attached them: a landscape and a portrait cut, viewed as a gallery of two.
    const targets = [`${ROOT}/web/media/${LANDSCAPE}`, `${ROOT}/web/media/${PORTRAIT}`];
    const task = await f.task('Launch film', 'waiting', targets.map((target) => f.open(target)));
    let at = 10_000;
    for (const target of targets) await f.save(task.id, target, video(path.posix.basename(target)), at++);
    const phone = size.width < 640;
    const { page, errors, step, context } = await openConsole(browser, { viewport: size, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    cleanups.push(() => context.close());
    await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
    for (const [name, natural] of [[LANDSCAPE, [1920, 1080]], [PORTRAIT, [1080, 1350]]] as const) {
      await step(name, async () => {
        await page.locator('#review-actions .review-tile', { hasText: name }).click();
        await expectWholePlayer(page, name, [...natural]);
        await shoot(page, `${size.width}x${size.height}-${name.replace('.mp4', '')}`);
        await page.keyboard.press('Escape');
        await page.locator('dialog.artifact-reader').waitFor({ state: 'detached' });
      });
    }
    expect(errors).toEqual([]);
  }, 60_000);
}

const FILM = (label: string) => `Final tavya.io film · ${label} (1:32, 60 fps)`;

// #1337's Review as the owner opened it: ten files (two films, audio, images), the portrait film opened from its tile.
for (const size of [{ width: 1920, height: 969 }, { width: 1440, height: 900 }, { width: 1366, height: 657 }, { width: 1280, height: 480 }]) {
  it(`shows a portrait film in a gallery of ten with its bar across the card at ${size.width}×${size.height} (#1419)`, async () => {
    const f = await artifactGalleryFixture(cleanups);
    const files: Array<[string, string, Buffer]> = [[FILM('Landscape'), 'tavya-launch.mp4', video(LANDSCAPE)], [FILM('Portrait'), 'tavya-launch-portrait.mp4', video(PORTRAIT)],
      ['Final narration', 'narration.mp3', Buffer.from('ID3')], ...['landscape-watermark', 'portrait-watermark', 'landscape-grid', 'portrait-grid', 'landscape-end', 'portrait-end', 'domain-compare']
        .map((name): [string, string, Buffer] => [name, `${name}.png`, PNG])];
    const target = (file: string) => `${ROOT}/scratch/review-final/${file}`;
    const task = await f.task('Launch film', 'waiting', files.map(([label, file]) => f.open(target(file), label)));
    let at = 10_000;
    for (const [, file, data] of files) await f.save(task.id, target(file), data, at++);
    const { page, errors, step, context } = await openConsole(browser, { viewport: size });
    cleanups.push(() => context.close());
    await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
    await step('opened from its tile', async () => {
      await page.locator('#review-actions .review-tile', { hasText: FILM('Portrait') }).click();
      await expect.poll(() => page.locator('dialog.artifact-reader').getAttribute('class')).toContain('artifact-gallery');
      await expectWholePlayer(page, PORTRAIT, [1080, 1350]);
      await shoot(page, `${size.width}x${size.height}-gallery-of-ten-portrait`);
    });
    await step('stepped to from the landscape film', async () => {
      await page.keyboard.press('ArrowLeft');
      await expect.poll(() => page.locator('.artifact-reader-count').innerText()).toBe('1 / 10');
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => page.locator('.artifact-reader-count').innerText()).toBe('2 / 10');
      await expectWholePlayer(page, PORTRAIT, [1080, 1350]);
    });
    expect(errors).toEqual([]);
  }, 60_000);
}

it('shows a portrait video alone across its card when the card is wider than the picture (a short window)', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const target = `${ROOT}/out/${PORTRAIT}`;
  const task = await f.task('Short', 'waiting', [f.open(target)]);
  await f.save(task.id, target, video(PORTRAIT), 10_000);
  const { page, errors, context } = await openConsole(browser, { viewport: { width: 1280, height: 520 } });
  cleanups.push(() => context.close());
  await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
  await page.locator('#review-actions .review-tile', { hasText: PORTRAIT }).click();
  await expectWholePlayer(page, PORTRAIT, [1080, 1350]);
  expect(errors).toEqual([]);
}, 60_000);

// Files shows a video in the page: its bar is in the window without scrolling, whatever the window.
for (const size of [{ width: 1440, height: 900 }, { width: 1366, height: 657 }, { width: 1280, height: 480 }, { width: 390, height: 844 }]) {
  it(`keeps a portrait video's bar in the window in Files at ${size.width}×${size.height}`, async () => {
    const f = await projectFilesFixture(cleanups, { files: { [`film/${PORTRAIT}`]: video(PORTRAIT) } });
    const phone = size.width < 640;
    const { page, errors, context } = await openConsole(browser, { viewport: size, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    cleanups.push(() => context.close());
    await page.goto(`${f.server.url}/projects/site-builder/files`);
    await page.locator('.files-row', { hasText: 'site-wiki' }).waitFor();
    await page.goto(page.url().replace(/\/files$/, `/files/site/film/${PORTRAIT}`));
    const player = page.locator('.files-file video');
    await player.waitFor();
    await expect.poll(() => player.evaluate((v: any) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    const at = await player.evaluate((v: any) => { const r = v.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height, window: document.documentElement.clientHeight,
      strip: document.elementFromPoint(r.left + r.width / 2, r.bottom - 6) === v }; });
    expect(at.bottom, JSON.stringify(at)).toBeLessThanOrEqual(at.window);
    expect(at.height, 'still a sizeable player').toBeGreaterThanOrEqual(Math.min(200, at.window - at.top));
    expect(at.strip, JSON.stringify(at)).toBe(true);
    if (process.env.SHOTS) { fs.mkdirSync(process.env.SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.SHOTS, `${size.width}x${size.height}-files-portrait.png`) }); }
    expect(errors).toEqual([]);
  }, 60_000);
}

it('shows a landscape video alone whole at 1440×900 (the widest card)', async () => {
  const f = await artifactGalleryFixture(cleanups);
  const target = `${ROOT}/out/${LANDSCAPE}`;
  const task = await f.task('Explainer', 'waiting', [f.open(target)]);
  await f.save(task.id, target, video(LANDSCAPE), 10_000);
  const { page, errors, context } = await openConsole(browser, { viewport: { width: 1440, height: 900 } });
  cleanups.push(() => context.close());
  await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
  await page.locator('#review-actions .review-tile', { hasText: LANDSCAPE }).click();
  await expectWholePlayer(page, LANDSCAPE, [1920, 1080]);
  await shoot(page, '1440x900-landscape-alone');
  expect(errors).toEqual([]);
}, 60_000);
