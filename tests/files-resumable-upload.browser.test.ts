import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Route } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';

// A big file into data from the console (wiki features/project-files §
// Resumable uploads): in parts (tus), with its own row (progress, pause), on
// through a dropped connection, and after a reload from what the server has
// once the same file is chosen again. A file too large for Git says why on
// hover. Real Chromium, real gateway, real repository. Screens land in
// design/files/ when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const MiB = 1024 * 1024;
/** `promise`, or a failure naming what never happened. */
const within = <T>(promise: Promise<T>, what: string, ms = 30_000) => Promise.race([promise,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms))]);

async function setup() {
  const f = await projectFilesFixture(cleanups);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 860 } });
  cleanups.push(() => context.close());
  if (process.env.DEBUG_UPLOADS) {
    page.on('request', (request) => { if (request.url().includes('/files/')) console.log('>>', request.method(), request.url().replace(f.server.url, ''), request.headers()['upload-offset'] ?? ''); });
    page.on('response', (response) => { if (response.url().includes('/files/')) console.log('<<', response.status(), response.request().method(), response.url().replace(f.server.url, '')); });
    page.on('console', (message) => console.log('console:', message.text()));
  }
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  let base = '';
  const open = async (where: string) => {
    if (!base) {
      await page.goto(`${f.server.url}/projects/site-builder/files`);
      await page.locator('.files-row[data-name="site-wiki"]').waitFor();
      base = new URL(page.url()).pathname;
    }
    await page.goto(`${f.server.url}${base}${where ? `/${where.split('/').map(encodeURIComponent).join('/')}` : ''}`);
    await page.locator('#files-body .files-row').first().waitFor();
  };
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'files-resumable-'));
  cleanups.push(() => fs.rmSync(local, { recursive: true, force: true }));
  const file = (name: string, size: number) => { const at = path.join(local, name); fs.writeFileSync(at, crypto.randomBytes(size)); return at; };
  const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
  const stored = async (where: string) => sha(Buffer.from(await (await f.get(where, maintainer, true)).arrayBuffer()));
  const choose = async (files: string | string[]) => {
    await page.locator('#files-upload').click();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('.files-menu button', { hasText: 'Files' }).click();
    await (await chooser).setFiles(files);
  };
  return { ...f, maintainer, page, errors, step, context, shoot, open, file, sha, stored, choose };
}

it('sends a big file into data in parts: its own row, pause and resume, on through a dropped connection', async () => {
  const s = await setup();
  const { page, step } = s;
  const source = s.file('clip.mp4', 40 * MiB + 123);
  const parts: number[] = [];
  let dropped = false, holding: Route | undefined, held!: () => void;
  const heldPart = new Promise<void>((resolve) => { held = resolve; });
  await page.route('**/files/uploads/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const offset = Number(route.request().headers()['upload-offset']);
    parts.push(offset);
    // The second part's connection drops; the next (the rest: parts grow with the rate) waits for the test.
    if (parts.length === 2 && !dropped) { dropped = true; return route.abort('connectionreset'); }
    if (parts.length === 3 && !holding) { holding = route; held(); return; }
    return route.continue();
  });
  await step('a row of its own, with progress and a pause button', async () => {
    await s.open('site/data/raw');
    await s.choose(source);
    await within(heldPart, 'the part after the drop');
    const row = page.locator('.files-tray-file');
    await row.waitFor();
    expect(await row.locator('.files-tray-file-name').innerText()).toBe('clip.mp4');
    expect(await row.locator('.files-tray-file-state').innerText()).toMatch(/^\d+%$/);
    await s.shoot('resumable-upload-row');
  });
  await step('paused, it sends nothing; resumed, it goes on from what the server has', async () => {
    await page.locator('.files-tray-file-pause').click();
    await page.locator('.files-tray-file-state', { hasText: 'Paused' }).waitFor();
    await s.shoot('resumable-upload-paused');
    await holding!.abort('aborted').catch(() => undefined);
    const before = parts.length;
    await page.waitForTimeout(500);
    expect(parts.length).toBe(before);
    expect(await page.locator('.files-tray-file-pause').getAttribute('title')).toBe('Resume');
    await page.locator('.files-tray-file-pause').click();
    await page.locator('.files-tray.done').waitFor({ timeout: 60_000 });
    expect(await page.locator('.files-tray.done').innerText()).toContain('Uploaded clip.mp4');
  });
  await step('every byte landed in data, and parts resumed where the server was', async () => {
    expect(await s.stored('site/data/raw/clip.mp4')).toBe(s.sha(fs.readFileSync(source)));
    expect(parts[0]).toBe(0);
    // After the drop and the pause, a part started at an offset the server reported, never past it.
    expect(parts.slice(2).every((offset) => offset >= parts[1]!)).toBe(true);
    await page.locator('#files-body .files-row[data-name="clip.mp4"]').waitFor();
    expect(s.errors).toEqual([]);
  });
}, 180_000);

it('after a reload, offers to resume; choosing the same file again goes on from where it stopped', async () => {
  const s = await setup();
  const { page, step } = s;
  const source = s.file('disk.img', 30 * MiB);
  const parts: number[] = [];
  let reached!: () => void;
  const second = new Promise<void>((resolve) => { reached = resolve; });
  await page.route('**/files/uploads/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    parts.push(Number(route.request().headers()['upload-offset']));
    if (parts.length === 2) { reached(); return; } // never answered: the page goes away meanwhile
    return route.continue();
  });
  await step('the page goes away mid-upload', async () => {
    await s.open('site/data/raw');
    await s.choose(source);
    await within(second, 'the second part');
  });
  await page.unroute('**/files/uploads/*');
  const sent: number[] = [];
  await page.route('**/files/uploads/*', async (route) => {
    if (route.request().method() === 'PATCH') sent.push(Number(route.request().headers()['upload-offset']));
    return route.continue();
  });
  await step('back on Files, the upload that did not finish is offered', async () => {
    await page.reload();
    const tray = page.locator('.files-tray', { hasText: 'disk.img didn’t finish' });
    await tray.waitFor();
    await page.waitForTimeout(300); // its entry animation
    await s.shoot('resumable-upload-offer');
    const chooser = page.waitForEvent('filechooser');
    await tray.locator('.files-tray-action', { hasText: 'Resume…' }).click();
    await (await chooser).setFiles(source);
    await page.locator('.files-tray.done', { hasText: 'Uploaded disk.img' }).waitFor({ timeout: 60_000 });
  });
  await step('it went on from what the server had, and landed whole', async () => {
    // From what the server kept: the parts before, and what of the cut one arrived.
    expect(sent[0]).toBeGreaterThanOrEqual(parts[1]!);
    expect(await s.stored('site/data/raw/disk.img')).toBe(s.sha(fs.readFileSync(source)));
    expect(await page.evaluate(() => localStorage.getItem('tavya.resumableUploads.v1'))).toBeNull();
  });
}, 180_000);

it('a file too large for Git is left out, saying on hover that large files belong in data', async () => {
  const s = await setup();
  const { page, step } = s;
  const huge = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'files-huge-')), 'weights.bin');
  cleanups.push(() => fs.rmSync(path.dirname(huge), { recursive: true, force: true }));
  // Sparse: 600 MB on paper, nothing on disk.
  fs.closeSync(fs.openSync(huge, 'w'));
  fs.truncateSync(huge, 600 * 1024 * 1024);
  await step('chosen for Git anyway, it is left out with the reason under ⓘ', async () => {
    await s.open('site/src');
    await s.choose(huge);
    const dialog = page.locator('dialog.files-upload-dialog');
    await dialog.waitFor();
    await dialog.locator('.files-upload-row [data-keep="git"]').click();
    await dialog.locator('.files-upload-go').click();
    const tray = page.locator('.files-tray.failed');
    await tray.waitFor({ timeout: 30_000 });
    expect(await tray.innerText()).toContain('Too large for Git');
    expect(await tray.locator('.files-tray-list .info-dot').getAttribute('title')).toMatch(/Large files belong in data/);
    await s.shoot('resumable-upload-too-large-for-git');
  });
}, 120_000);
