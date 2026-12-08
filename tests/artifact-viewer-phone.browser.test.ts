import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture, PNG, ROOT } from './helpers/artifact-gallery-fixture.js';

// The file viewer (web/app.js showArtifactViewer, wiki features/review-artifacts)
// on a phone: a full-screen sheet with one compact header row, 44 px targets,
// the name on one line, the rest in ⋯, swipe and Back; and the same header on
// a desktop. Screens land in design/file-viewer/ with SHOTS=1 (SHOTS_TAG names them).

declare const document: any;
declare const history: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'file-viewer') : '';
const tag = process.env.SHOTS_TAG || 'after';

const LONG = 'quarterly-infrastructure-cost-and-latency-report-for-the-board.md';
const COLUMNS = ['Region', 'Provider', 'Machines', 'CPU hours', 'Memory GB·h', 'Disk GB·mo', 'Egress GB', 'Cost (USD)', 'p50 start', 'p95 start', 'Failures'];
const ROWS = ['eu-central', 'us-east', 'ap-south', 'sa-east'].map((region, i) =>
  [region, ['E2B', 'Hetzner', 'Fly.io', 'AWS'][i], 40 + i * 7, 1200 + i * 310, 4800 + i * 900, 220 + i * 40, 90 + i * 12, (3400 + i * 515).toLocaleString('en-US'), `${1.2 + i / 10}s`, `${3.4 + i / 5}s`, i]);
const REPORT = `# Board report\n\nCosts fell by $12\\%$ while median start time stayed near $1.3\\,\\mathrm{s}$.\n\n`
  + `| ${COLUMNS.join(' | ')} |\n| ${COLUMNS.map(() => '---').join(' | ')} |\n${ROWS.map((row) => `| ${row.join(' | ')} |`).join('\n')}\n\n`
  + `## Notes\n\n${'Every region kept its error budget. '.repeat(40)}\n`;

/** A one-page PDF saying `text`. */
function pdf(text: string): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    (() => { const stream = `BT /F1 28 Tf 72 700 Td (${text}) Tj ET`; return `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`; })(),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => { const at = body.length; body += `${i + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

async function viewerTask(cleanups: Array<() => Promise<void> | void>) {
  const f = await artifactGalleryFixture(cleanups);
  const files: Array<[string, Buffer, string]> = [
    [`${ROOT}/out/${LONG}`, Buffer.from(REPORT), 'Board report'],
    [`${ROOT}/out/figures.pdf`, pdf('Quarterly figures'), 'Figures'],
    [`${ROOT}/out/home.png`, PNG, 'Home page'],
    [`${ROOT}/out/notes.md`, Buffer.from('# Notes\n\nShort.\n'), 'Notes'],
  ];
  const task = await f.task('Prepare the board report', 'waiting', files.map(([target, , label]) => f.open(target, label)));
  let at = 10_000;
  for (const [target, data] of files) await f.save(task.id, target, data, at++);
  return { f, task };
}

async function shoot(page: Page, name: string) {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) });
}

/** One finger dragging from (x, y) by dx, as a phone's touch events. */
async function swipe(page: Page, x: number, y: number, dx: number) {
  const cdp = await page.context().newCDPSession(page);
  const point = (px: number) => [{ x: px, y }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(x) });
  for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(x + (dx * i) / 8) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

const box = (page: Page, selector: string) => page.locator(selector).first().evaluate((el: any) => {
  const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };
});

for (const size of [{ width: 412, height: 915 }, { width: 360, height: 800 }]) {
  it(`is a full-screen sheet with a compact header on a ${size.width}×${size.height} phone`, async () => {
    const { f, task } = await viewerTask(cleanups);
    const { page, errors, step, context } = await openConsole(browser, { viewport: size, isMobile: true, hasTouch: true });
    cleanups.push(() => context.close());
    await page.emulateMedia({ colorScheme: 'dark' });
    const viewer = page.locator('dialog.artifact-reader');
    let taskUrl = '';

    await step('a long-named Markdown report opens over the whole screen', async () => {
      await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
      await page.locator('#review-actions .review-tile', { hasText: 'Board report' }).click();
      taskUrl = page.url();
      await viewer.locator('.artifact-reader-content', { hasText: 'Every region' }).waitFor();
      await page.waitForTimeout(300);
      await shoot(page, `${size.width}-markdown`);
      expect(await box(page, 'dialog.artifact-reader')).toEqual({ x: 0, y: 0, ...size });
    });

    await step('its header is one row of 44 px targets, the name on one line, cut in the middle', async () => {
      const header = await box(page, '.artifact-reader-header');
      expect(header.height).toBeLessThanOrEqual(56);
      const buttons = await viewer.locator('.artifact-reader-header :is(button, a):not(.artifact-reader-name):visible').evaluateAll((els: any[]) =>
        els.map((el) => { const r = el.getBoundingClientRect(); return { name: el.getAttribute('aria-label') || el.textContent, width: r.width, height: r.height }; }));
      expect(buttons.map((b) => b.name)).toEqual(['Close', 'Previous', 'Next', 'More']);
      for (const button of buttons) { expect(button.width).toBeGreaterThanOrEqual(44); expect(button.height).toBeGreaterThanOrEqual(44); expect(button.height).toBeLessThanOrEqual(48); }
      const title = await box(page, '#artifact-reader-title');
      expect(title.height).toBeLessThanOrEqual(24);
      expect(await viewer.locator('#artifact-reader-title .mid-end').innerText()).toBe('board.md');
      expect(await viewer.locator('.mid-start').evaluate((el: any) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await viewer.locator('#artifact-reader-title').getAttribute('title')).toBe(`${ROOT}/out/${LONG}`);
      expect(await viewer.locator('.artifact-reader-count').innerText()).toBe('1 / 4');
      const content = await box(page, '.artifact-reader-content');
      expect(content.height).toBeGreaterThanOrEqual(size.height - 56);
    });

    await step('tapping the name shows all of it', async () => {
      await viewer.locator('#artifact-reader-title').click();
      expect((await box(page, '#artifact-reader-title')).height).toBeGreaterThan(30);
      await shoot(page, `${size.width}-name`);
      await viewer.locator('#artifact-reader-title').click();
      expect((await box(page, '#artifact-reader-title')).height).toBeLessThanOrEqual(24);
    });

    await step('⋯ holds Download and TeX', async () => {
      await viewer.getByRole('button', { name: 'More' }).click();
      const menu = viewer.locator('.artifact-reader-tools');
      await menu.locator('[data-download]').waitFor();
      expect(await menu.locator('[data-download]').innerText()).toBe('Download');
      expect(await menu.locator('.tex-toggle').isVisible()).toBe(true);
      await shoot(page, `${size.width}-menu`);
      await page.keyboard.press('Escape');
      await menu.locator('[data-download]').waitFor({ state: 'hidden' });
      expect(await viewer.isVisible()).toBe(true);
    });

    await step('a swipe across the wide table scrolls it; across the text, it turns the page', async () => {
      const table = page.locator('dialog.artifact-reader .md-table-scroll').first();
      await table.scrollIntoViewIfNeeded();
      const t = await table.boundingBox();
      await swipe(page, t!.x + t!.width - 30, t!.y + t!.height / 2, -200);
      await page.waitForTimeout(400);
      expect(await table.evaluate((el: any) => el.scrollLeft)).toBeGreaterThan(50);
      expect(await viewer.locator('.artifact-reader-count').innerText()).toBe('1 / 4');
      await shoot(page, `${size.width}-table`);
      const text = await viewer.locator('.artifact-reader-content p', { hasText: 'Every region' }).boundingBox();
      await swipe(page, size.width - 40, text!.y + 20, -220);
      await viewer.locator('.artifact-reader-count', { hasText: '2 / 4' }).waitFor();
      expect(await viewer.locator('#artifact-reader-title').innerText()).toBe('figures.pdf');
    });

    await step('a PDF fills the sheet, drawn by tavya itself (pdf.js), never the browser’s viewer', async () => {
      await viewer.locator('.pdf-view[data-state="ready"] .page canvas').first().waitFor();
      await page.waitForTimeout(300);
      await shoot(page, `${size.width}-pdf`);
      expect(await viewer.locator('iframe').count()).toBe(0);
      expect((await box(page, '.artifact-reader-content > .pdf-host')).height).toBeGreaterThanOrEqual(size.height - 56);
      expect(await viewer.locator('.textLayer').first().textContent()).toContain('Quarterly figures');
      await swipe(page, 40, size.height / 2, 220);
      await viewer.locator('.artifact-reader-count', { hasText: '1 / 4' }).waitFor();
      await page.keyboard.press('ArrowLeft');
      await viewer.locator('.artifact-reader-count', { hasText: '4 / 4' }).waitFor();
      await page.keyboard.press('ArrowLeft');
      await viewer.locator('.artifact-reader-count', { hasText: '3 / 4' }).waitFor();
      await page.waitForFunction(() => document.querySelector('dialog.artifact-reader img')?.naturalWidth === 160);
      await shoot(page, `${size.width}-image`);
    });

    await step('Back closes the viewer and stays on the task', async () => {
      await page.goBack();
      await viewer.waitFor({ state: 'detached' });
      expect(page.url()).toBe(taskUrl);
      await page.locator('#review-actions .review-tile', { hasText: 'Notes' }).click();
      await viewer.locator('.artifact-reader-content', { hasText: 'Short.' }).waitFor();
      // Closing it any other way takes its history entry with it.
      await viewer.getByRole('button', { name: 'Close' }).click();
      await viewer.waitFor({ state: 'detached' });
      await page.waitForFunction(() => !history.state?.viewer);
      expect(page.url()).toBe(taskUrl);
      expect(await page.locator('#review-actions .review-tile').count()).toBe(4);
    });
    expect(errors).toEqual([]);
  }, 120_000);
}

it('keeps one tidy header row on a desktop', async () => {
  const { f, task } = await viewerTask(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  const viewer = page.locator('dialog.artifact-reader');

  await step('a card in the middle, its tools in the header row', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
    await page.locator('#review-actions .review-tile', { hasText: 'Board report' }).click();
    await viewer.locator('.artifact-reader-content', { hasText: 'Every region' }).waitFor();
    await page.waitForTimeout(300);
    await shoot(page, 'desktop-markdown');
    const card = await box(page, 'dialog.artifact-reader');
    expect(card.x).toBeGreaterThan(40);
    expect((await box(page, '.artifact-reader-header')).height).toBeLessThanOrEqual(56);
    // Everything shows; nothing hides behind ⋯.
    expect(await viewer.getByRole('button', { name: 'More' }).isVisible()).toBe(false);
    expect(await viewer.locator('[data-download]').isVisible()).toBe(true);
    expect(await viewer.locator('.tex-toggle').isVisible()).toBe(true);
    // The name is whole when it fits.
    expect(await viewer.locator('#artifact-reader-title').textContent()).toBe(LONG);
    expect(await viewer.locator('.mid-start').evaluate((el: any) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('ArrowRight');
    await viewer.locator('.artifact-reader-count', { hasText: '2 / 4' }).waitFor();
    await viewer.locator('.pdf-view[data-state="ready"] .page canvas').first().waitFor();
    // Its page, zoom and find join the one header row.
    expect(await viewer.locator('.artifact-reader-header .pdf-page').isVisible()).toBe(true);
    expect((await box(page, '.artifact-reader-header')).height).toBeLessThanOrEqual(56);
    await page.waitForTimeout(300);
    await shoot(page, 'desktop-pdf');
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('dialog.artifact-reader img')?.naturalWidth === 160);
    await shoot(page, 'desktop-image');
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    await page.waitForFunction(() => !history.state?.viewer);
  });
  expect(errors).toEqual([]);
}, 120_000);

it('opens Files’ artifacts on a phone, and leaves for a file’s place in place of its history entry', async () => {
  const { f } = await viewerTask(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  cleanups.push(() => context.close());
  await page.emulateMedia({ colorScheme: 'dark' });
  const viewer = page.locator('dialog.artifact-reader');
  let filesUrl = '';

  await step('the gallery’s report opens; its task and place in Files are under ⋯', async () => {
    await page.goto(`${f.server.url}/projects/site-builder/files`);
    await page.locator('#files-artifacts .gallery-tile').first().waitFor();
    filesUrl = page.url();
    await page.locator('#files-artifacts .gallery-tile').filter({ has: page.locator('.review-tile-label', { hasText: /^Report$/ }) }).click();
    await viewer.locator('.artifact-reader-content', { hasText: 'Final.' }).waitFor();
    await viewer.getByRole('button', { name: 'More' }).click();
    const menu = viewer.locator('.artifact-reader-tools');
    await menu.locator('a', { hasText: `#${f.tasks.first.num}` }).waitFor();
    await shoot(page, '412-gallery-menu');
    await menu.locator('a', { hasText: 'Show in Files' }).click();
    await page.waitForURL(/\/files\/site\/docs\/report\.md$/);
    await viewer.waitFor({ state: 'detached' });
    await page.locator('.files-rendered', { hasText: 'Final.' }).waitFor();
  });

  await step('Back returns to the gallery, not to a closed viewer', async () => {
    await page.goBack();
    await page.waitForURL(filesUrl);
    await page.locator('#files-artifacts .gallery-tile').first().waitFor();
    expect(await page.evaluate(() => history.state?.viewer)).toBeUndefined();
    expect(await viewer.count()).toBe(0);
  });
  expect(errors).toEqual([]);
}, 120_000);
