// Capture the public pages at 2x. Keep the site's text, controls and generated
// plots intact, but collapse unused Lab options to fit the two small frames.
const { chromium } = require('playwright');
const { mkdirSync } = require('node:fs');
const out = process.argv[2] || '/tmp/demo/ws-assets';
const base = 'https://indike.org/pramana/';
const compact = `
  .lab { padding: 8px 12px !important; margin: 0 !important; width: 100% !important;
    display: grid; grid-template-columns: auto 1fr; gap: 6px 18px; align-items: center; }
  .lab h1, .lab .tabs { margin: 0; }
  .lab h1 { font-size: 36px; }
  .lab .tabs button { padding: 6px 0; font-size: 19px; }
  .lab .presets, .lab .mrow button, .lab .blk > button:not(.run),
  .lab .blk:nth-child(2) > :nth-child(n+3), .lab .blk:nth-child(2) .tipwrap,
  .lab .blk:nth-child(3) > :not(.run), .lab .out > :not(.charts), .lab details { display: none; }
  .lab .builder, .lab .out { grid-column: 1 / -1; margin: 0; }
  .lab .builder { display: flex; align-items: center; gap: 14px; padding: 6px 10px; }
  .lab .blk, .lab .mrow { display: flex; align-items: center; gap: 4px; margin: 0; }
  .lab .blk:first-child { flex: 1; }
  .lab .blk h2 { margin: 0 4px 0 0; white-space: nowrap; }
  .lab .builder .field { width: 96px; font-size: 16px; padding: 2px; height: 27px; min-width: 0; }
  .lab .builder .num { width: 48px; }
  .lab .run { margin: 0; padding: 4px 14px; }
  .lab .charts { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 8px; }
  .lab .cc svg { font-size: 11.5px !important; }
  .lab .cc { padding: 5px; min-width: 0; }
  .lab figcaption { font-size: 20px; margin: 0; }
  @media (max-width: 650px) {
    .lab { gap: 6px 12px; }
    .lab .tabs { gap: 12px; }
    .lab .tabs button { font-size: 16px; }
    .lab .builder { display: grid; grid-template-columns: 1fr auto; gap: 4px; }
    .lab .blk:first-child { grid-column: 1/-1; }
    .lab .blk h2 { min-width: 74px; }
  }`;

(async () => {
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    async function visit(path) {
      const response = await page.goto(base + path, { waitUntil: 'networkidle', timeout: 90000 });
      if (!response.ok()) throw new Error(response.status() + ' ' + page.url());
      await page.evaluate(() => document.fonts.ready);
    }
    await visit('');
    await page.locator('main h1').first().waitFor();
    await page.screenshot({ path: out + '/pramana.png' });
    await visit('in.niti.artha.kautilya.1.1');
    await page.locator('.reader .text').first().waitFor();
    await page.addStyleTag({ content: '.top:has(.crumbs) { visibility: hidden } .dh h1 { font-size: 26px !important }' });
    async function capture(name, selector) {
      for (const [layout, w, h] of [['wide', 770, 320], ['tall', 484, 344]]) {
        // Lab plots have fixed height. Frame them with room for both time axes.
        const width = name === 'lab' ? (layout === 'wide' ? 1010 : 640) : w;
        const height = Math.round(width * h / w);
        await page.setViewportSize({ width, height: 1050 });
        await page.waitForTimeout(500);
        const top = name === 'chapter' ? (layout === 'wide' ? 18 : 28) : 0;
        const { y } = await page.locator(selector).first().boundingBox();
        await page.screenshot({ path: out + '/pramana-' + name + '-' + layout + '.png',
          clip: { x: 0, y: Math.floor(y) - top, width, height } });
      }
    }
    await capture('chapter', '.dh');
    await visit('lab');
    await page.locator('.charts svg').first().waitFor();
    await page.getByLabel('Group by', { exact: true }).selectOption('date');
    await page.locator('.builder input[type=number]').fill('100');
    await page.getByPlaceholder('-800').fill('-2000');
    await page.getByPlaceholder('400', { exact: true }).fill('1000');
    await page.locator('.run').click();
    await page.locator('.charts').getByText('2000 BCE', { exact: true }).nth(1).waitFor({ timeout: 90000 });
    await page.mouse.move(0, 0);
    await page.addStyleTag({ content: compact });
    await capture('lab', '.lab');
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
