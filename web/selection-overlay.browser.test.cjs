// Screenshot opens the image large (web/selection-share.js): it says "Copied"
// only once the clipboard took the image; where it could not (a refused
// write) or cannot (no image clipboard: older Firefox, some phones) it says so
// and offers Download, and Share on a phone. It takes the focus, keeps it while
// it shows, closes on ×, Esc or a click beside it, and gives the focus back.
// A selection running from a message across a tool group to a card gets the
// toolbar, on a phone too. Run: node web/selection-overlay.browser.test.cjs
// (SHOTS=dir also saves the toolbar and the overlay at 1280×800 and 390 px).
const assert = require('node:assert/strict');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const SHOTS = process.env.SHOTS || '';
const T0 = Date.parse('2026-12-21T10:00:00Z');
const at = (minutes) => T0 + minutes * 60_000;
const messages = [
  { id: 'm0', role: 'user', author: 'user:u', text: 'Why did the login fail?', ts: at(0) },
  { id: 'a1', role: 'agent', text: 'Looking into it.', ts: at(1) },
  { id: 'a2', role: 'agent', text: 'The `session` cookie was set on the wrong path, so every request after sign-in arrived **without it**.\n\nFixed and tested: $\\le 1$ redirect now.', ts: at(9) },
];
const step = (seq, minutes, id, kind, title) => ({ seq, type: 'agent.activity', taskId: 't', projectId: 'p', ts: at(minutes),
  payload: { role: 'do', turnId: 'turn-1', attempt: 1, id, kind, phase: 'completed', title } });
const events = [step(1, 2, 'c1', 'command', 'npm test -- login'), step(2, 4, 'f1', 'file', 'Edited src/session.ts'), step(3, 6, 'c2', 'command', 'npm test')];

async function open(browser, { width, height, phone = false }) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, locale: 'en-US', timezoneId: 'UTC',
    deviceScaleFactor: SHOTS ? 2 : 1, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://tavya.io' });
  const project = { id: 'p', organizationId: 'o', name: 'Research', config: {} };
  const task = { id: 't', projectId: 'p', num: 1682, title: 'Login fails after sign-in', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'review', status: 'waiting' } };
  const view = taskView(task, { num: 1682, messages, stage: 'review', status: 'waiting', waitingFor: { kind: 'human' },
    reviewInfo: { caption: 'Sign in, reload, still signed in' }, actions: [{ name: 'followUp', label: 'Send', enabled: true }, { name: 'confirm', label: 'Confirm', enabled: true }] });
  await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], api(p) {
    if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
    if (p === '/api/tasks/t') return view;
    if (p === '/api/tasks/t/events') return { events, turns: [], from: 0, seq: 3 };
    return undefined;
  } });
  // MathJax comes from a CDN: offline here, math shows as its TeX.
  await context.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('https://tavya.io/org/research');
  if (phone) await page.goto('https://tavya.io/org/research/tasks/1682');
  else await page.locator('[data-id="t"] .row-link').click();
  await page.locator('#ck-thread .review-info').waitFor();
  return { context, page, errors };
}

/** Select from the start of `from` in the agent's first answer, over the tool group, to the end of the review card. */
const selectAcross = (page) => page.evaluate(() => {
  const thread = document.getElementById('ck-thread');
  const first = [...thread.querySelectorAll('.msg.agent .msg-text')].find((el) => el.textContent.includes('Looking'));
  const card = thread.querySelector('.review-info .review-info-caption');
  first.scrollIntoView({ block: 'start' });
  const range = document.createRange();
  range.setStart(first.querySelector('p').firstChild, 0);
  range.setEnd(card.firstChild, card.firstChild.length);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
});
const menuShown = (page) => page.locator('.sel-menu:not([hidden])').waitFor({ state: 'visible' });
const overlay = (page) => page.locator('.shot-overlay');
const status = (page) => overlay(page).locator('.shot-status');
const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  return el?.dataset.shot || el?.dataset.sel || el?.id || el?.tagName;
});

(async () => {
  const browser = await launch();
  try {
    // ── Desktop, 1280×800.
    {
      const { context, page, errors } = await open(browser, { width: 1280, height: 800 });
      await selectAcross(page);
      await menuShown(page);
      assert.equal(await page.evaluate(() => globalThis.TavyaSelection.markdown()), [
        '**Agent** · Dec 21, 2026, 10:01 AM', '', 'Looking into it.', '',
        'Worked 4 min · 3 steps', '',
        '**Agent** · Dec 21, 2026, 10:09 AM', '', messages[2].text, '',
        'Review · Sign in, reload, still signed in',
      ].join('\n'), 'the toolbar acts on the whole cross-item selection');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'toolbar-1280.png') });

      // Keyboard: Tab into the toolbar, → to Screenshot, Enter. The overlay takes the focus; Esc gives it back.
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      assert.equal(await focused(page), 'shot');
      await page.keyboard.press('Enter');
      await status(page).waitFor({ timeout: 20000 });
      assert.equal(await status(page).innerText(), 'Copied', 'it says Copied once the clipboard has the image');
      const png = await page.evaluate(async () => (await (await navigator.clipboard.read())[0].getType('image/png')).type);
      assert.equal(png, 'image/png', '…and the clipboard has it');
      const box = await overlay(page).locator('.shot-dialog').evaluate((el) => {
        const r = el.getBoundingClientRect(), img = el.querySelector('.shot-view img').getBoundingClientRect();
        return { w: r.width, h: r.height, imgW: img.width, label: el.getAttribute('aria-labelledby'), modal: el.getAttribute('aria-modal') };
      });
      assert.ok(box.imgW >= 380 && box.w <= 1280 && box.h <= 800, `large, inside the window (${JSON.stringify(box)})`);
      assert.equal(box.modal, 'true', 'a modal dialog');
      // It covers the selection menu, and toasts (an error while it is open) still show above it.
      const layers = await page.evaluate(() => {
        const menu = document.querySelector('.sel-menu').getBoundingClientRect();
        const hit = document.elementFromPoint(menu.left + menu.width / 2, menu.top + menu.height / 2);
        const z = (el) => Number(getComputedStyle(el).zIndex);
        return { covered: !!hit?.closest('.shot-overlay'), overlay: z(document.querySelector('.shot-overlay')), toasts: z(document.getElementById('toasts')) };
      });
      assert.ok(layers.covered, 'the overlay covers the selection menu');
      assert.ok(layers.overlay < layers.toasts, `toasts stack above it (${JSON.stringify(layers)})`);
      assert.equal(await focused(page), 'close', 'the focus moves into it');
      await page.keyboard.press('Tab');
      assert.equal(await focused(page), 'download');
      await page.keyboard.press('Tab');
      assert.equal(await focused(page), 'close', 'Tab stays inside it');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await focused(page), 'download', 'Shift+Tab too');
      if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, 'overlay-copied-1280.png') }); }
      // It is modal to the console's shortcuts too: u (back), j/k (next/previous task), i (details) do nothing behind it.
      const behind = () => page.evaluate(() => ({ path: location.pathname, rail: document.body.className, thread: !!document.getElementById('ck-thread') }));
      const before = await behind();
      for (const key of ['u', 'j', 'k', 'i']) await page.keyboard.press(key);
      await page.waitForTimeout(150);
      assert.deepEqual(await behind(), before, 'u, j, k and i leave the page behind the overlay alone');
      assert.equal(await overlay(page).count(), 1, 'and the overlay stays');
      await page.keyboard.press('Escape');
      assert.equal(await overlay(page).count(), 0, 'Esc closes it');
      assert.equal(await focused(page), 'shot', 'and gives the focus back to where it was');
      assert.ok(await page.evaluate(() => !getSelection().isCollapsed), 'the selection stays');

      // × closes it, and the focus returns to the thread it was on.
      await page.locator('#ck-thread').focus();
      await selectAcross(page);
      await menuShown(page);
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await status(page).waitFor({ timeout: 20000 });
      await overlay(page).locator('.shot-close').click();
      assert.equal(await overlay(page).count(), 0, '× closes it');
      assert.equal(await focused(page), 'ck-thread', 'the focus is back on the thread');

      // A click beside it closes it; a drag that starts inside it and ends beside it does not.
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await status(page).waitFor({ timeout: 20000 });
      const bar = await overlay(page).locator('.shot-status').boundingBox();
      await page.mouse.move(bar.x + 4, bar.y + bar.height / 2);
      await page.mouse.down();
      await page.mouse.move(8, 790, { steps: 4 });
      await page.mouse.up();
      assert.equal(await overlay(page).count(), 1, 'a drag from inside to the backdrop leaves it open');
      await page.mouse.click(8, 790);
      assert.equal(await overlay(page).count(), 0, 'a click on the backdrop closes it');

      // The Screenshot button gone meanwhile (the page drew the conversation again): the focus goes to the thread, not the page.
      await selectAcross(page);
      await menuShown(page);
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      await status(page).waitFor({ timeout: 20000 });
      await page.evaluate(() => { document.querySelector('.sel-menu').hidden = true; });
      await page.keyboard.press('Escape');
      assert.equal(await focused(page), 'ck-thread', 'the focus goes back to the thread when what had it is gone');

      // A write the browser refuses: no "Copied" anywhere; Download first.
      await page.evaluate(() => { navigator.clipboard.write = () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError')); });
      // The menu was hidden by hand above: select again so it shows before it is used.
      await selectAcross(page);
      await menuShown(page);
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await status(page).waitFor({ timeout: 20000 });
      assert.equal(await status(page).innerText(), 'Couldn’t copy', 'a refused write says so');
      assert.doesNotMatch(await overlay(page).innerText(), /Copied/, 'and never says Copied');
      assert.equal(await focused(page), 'download', 'Download has the focus: it is what to do instead');
      assert.match(await overlay(page).locator('a[download]').getAttribute('class'), /primary/);
      await page.keyboard.press('Escape');

      // No image clipboard at all (Firefox before 127, browsers whose ClipboardItem has no image/png).
      await page.evaluate(() => { window.ClipboardItem.supports = (type) => type !== 'image/png'; });
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await status(page).waitFor({ timeout: 20000 });
      assert.equal(await status(page).innerText(), 'Can’t copy images here', 'it says the browser cannot');
      assert.doesNotMatch(await overlay(page).innerText(), /Copied/);
      assert.equal(await overlay(page).locator('a[download]').getAttribute('download'), 'tavya-1682.png', 'Download, named after the task');
      assert.equal(await overlay(page).locator('[data-shot="share"]').count(), 0, 'no Share on a desktop');
      if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, 'overlay-unsupported-1280.png') }); }
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── A phone, 390 px: the toolbar for a touch selection across items, the overlay inside the screen, Share.
    {
      const { context, page, errors } = await open(browser, { width: 390, height: 844, phone: true });
      await selectAcross(page);
      await menuShown(page);
      const size = await page.locator('.sel-menu .sel-btn').first().evaluate((b) => [b.offsetWidth, b.offsetHeight]);
      assert.deepEqual(size, [44, 44], 'touch-sized buttons');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'toolbar-390.png') });
      await page.locator('.sel-menu [data-sel="shot"]').tap();
      await status(page).waitFor({ timeout: 20000 });
      assert.equal(await status(page).innerText(), 'Copied');
      const fits = await overlay(page).locator('.shot-dialog').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, scroll: document.documentElement.scrollWidth };
      });
      assert.ok(fits.left >= 0 && fits.right <= 390 && fits.top >= 0 && fits.bottom <= 844 && fits.scroll <= 390, `fits a 390 px screen (${JSON.stringify(fits)})`);
      if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, 'overlay-copied-390.png') }); }
      await overlay(page).locator('.shot-close').tap();

      // A phone browser that cannot copy images: it says so, and Share and Download are there instead.
      await page.evaluate(() => {
        delete window.ClipboardItem;
        navigator.canShare = () => true;
        navigator.share = (data) => { window.__shared = data.files.map((f) => f.name); return Promise.resolve(); };
      });
      await selectAcross(page);
      await menuShown(page);
      await page.locator('.sel-menu [data-sel="shot"]').tap();
      await status(page).waitFor({ timeout: 20000 });
      assert.equal(await status(page).innerText(), 'Can’t copy images here');
      assert.equal(await focused(page), 'share', 'Share first on a phone');
      if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, 'overlay-unsupported-390.png') }); }
      await overlay(page).locator('[data-shot="share"]').tap();
      assert.deepEqual(await page.evaluate(() => window.__shared), ['tavya-1682.png'], 'Share hands the image to the system share sheet');
      assert.equal(await overlay(page).locator('a[download]').count(), 1, 'Download beside it');
      const tight = await overlay(page).locator('.shot-dialog').evaluate((el) => el.getBoundingClientRect().right);
      assert.ok(tight <= 390, 'still inside the screen');
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log('selection overlay: ok');
})().catch((error) => { console.error(error); process.exit(1); });
