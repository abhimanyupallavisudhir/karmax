import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture, ROOT } from './helpers/artifact-gallery-fixture.js';

// #1368 (2026-12-11): the portrait launch film in Review showed no scrubber,
// the landscape one did. The viewer let a video be calc(100dvh - 120px) tall
// in a box clipped at calc(100dvh - 150px), so a video that reached that height
// lost its bottom 30 px: Chrome's timeline (under its buttons), Safari's whole
// control bar. Every player must lie whole inside what shows it, with nothing
// over its controls. SHOTS=<dir> saves a screenshot of each.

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
  return { box: { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height },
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
