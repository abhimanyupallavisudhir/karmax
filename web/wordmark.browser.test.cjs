// The wordmark beside the mark reads "tavya.io" — the console's sidebar head
// and the public site's top bar — with the ".io" a quieter tone of the same
// ink; an installation renamed by its admin keeps its own name. It stays on one
// line and never crowds the top bar, down to a 320px phone.
// Run: node web/wordmark.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };

(async () => {
  const shots = process.argv[2];
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const browser = await launch();
  const errors = [];
  const open = async ({ siteName = 'tavya', signedIn = true, viewport = { width: 1280, height: 800 }, colorScheme = 'light' } = {}) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme });
    await fakeConsole(context, { project, async api(p) {
      if (p === '/api/meta') return { siteName, hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
      if (!signedIn && p === '/api/session') return { authRequired: true, authenticated: false };
      if (!signedIn && p === '/api/launch') return { policyVersion: '1', policies: [], pricingCatalog: [] };
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    await page.goto(signedIn ? 'http://console.test/org/workspace' : 'http://console.test/');
    return { context, page };
  };
  // One line, nothing cut off by its ellipsis.
  const fits = (locator) => locator.evaluate((el) => {
    const lines = Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).fontSize));
    return { lines, clipped: el.scrollWidth > el.clientWidth + 0.5 };
  });
  const tone = (locator) => locator.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el.querySelector('.wordmark-tld')).color]);
  try {
    // ── the console's sidebar head, light and dark ──
    for (const colorScheme of ['light', 'dark']) {
      const { context, page } = await open({ colorScheme });
      const wordmark = page.locator('#brand-home .wordmark');
      await wordmark.waitFor();
      assert.equal(await wordmark.textContent(), 'tavya.io');
      assert.deepEqual(await fits(wordmark), { lines: 1, clipped: false });
      const [name, tld] = await tone(wordmark);
      assert.notEqual(name, tld, `the .io is a quieter tone (${colorScheme})`);
      assert.equal(await page.title().then((title) => /tavya\.io/.test(title)), false, 'the page title keeps the product name');
      assert.equal(await page.locator('#rail-ask').textContent(), 'Ask tavya', 'prose keeps the product name');
      if (shots) await page.screenshot({ path: `${shots}/console-desktop-${colorScheme}.png`, clip: { x: 0, y: 0, width: 1280, height: 420 } });
      await context.close();
    }

    // ── the narrowest console with a sidebar, and a phone, whose top bar
    // carries the mark and the project's name but no wordmark ──
    for (const colorScheme of ['light', 'dark']) {
      const { context, page } = await open({ viewport: { width: 721, height: 640 }, colorScheme });
      const wordmark = page.locator('#brand-home .wordmark');
      await wordmark.waitFor({ state: 'visible' });
      assert.deepEqual(await fits(wordmark), { lines: 1, clipped: false });
      await page.setViewportSize({ width: 390, height: 640 });
      await page.locator('.mobile-bar').waitFor({ state: 'visible' });
      assert.equal(await page.locator('.mobile-bar .wordmark').count(), 0);
      if (shots) await page.screenshot({ path: `${shots}/console-mobile-${colorScheme}.png`, clip: { x: 0, y: 0, width: 390, height: 240 } });
      await context.close();
    }

    // ── the public site's top bar, wide and at 320px ──
    for (const [width, colorScheme] of [[1280, 'light'], [1280, 'dark'], [390, 'light'], [390, 'dark'], [360, 'light'], [320, 'light'], [320, 'dark']]) {
      const { context, page } = await open({ signedIn: false, viewport: { width, height: 700 }, colorScheme });
      const wordmark = page.locator('.landing-nav .landing-brand > span');
      await wordmark.waitFor();
      assert.equal(await wordmark.textContent(), 'tavya.io');
      assert.deepEqual(await fits(wordmark), { lines: 1, clipped: false });
      const crowd = await page.locator('.landing-nav-inner').evaluate((bar) => {
        const brand = bar.querySelector('.landing-brand').getBoundingClientRect();
        const actions = bar.querySelector('.landing-nav-actions').getBoundingClientRect();
        return { overflow: bar.scrollWidth > bar.clientWidth, gap: Math.round(actions.left - brand.right), height: Math.round(bar.getBoundingClientRect().height) };
      });
      assert.equal(crowd.overflow, false, `the top bar does not overflow at ${width}px`);
      assert.ok(crowd.gap >= 8, `the wordmark keeps clear of the buttons at ${width}px (${crowd.gap}px)`);
      assert.ok(crowd.height <= 64, `the top bar stays one row at ${width}px`);
      assert.equal(await page.locator('.landing-footer .landing-brand > span').textContent(), 'tavya.io');
      // Sign in is always one tap away: in the bar, or in the menu where the bar is too narrow.
      const signIn = page.locator('#landing-sign-in');
      if (!await signIn.isVisible()) {
        assert.ok(width < 375, `Sign in shows in the bar at ${width}px`);
        await page.locator('.landing-menu summary').click();
        assert.equal(await page.locator('.landing-menu-sign-in').isVisible(), true);
        if (shots) await page.screenshot({ path: `${shots}/site-mobile-${width}-${colorScheme}-menu.png`, clip: { x: 0, y: 0, width, height: 400 } });
        await page.locator('.landing-menu summary').click();
      } else assert.equal(await page.locator('.landing-menu-sign-in').isVisible(), false);
      if (width === 390 && colorScheme === 'light') { // the sign-in card's mark, the same lockup
        await page.goto('http://console.test/login');
        await page.locator('.auth-brand').waitFor();
        assert.match(await page.locator('.auth-brand').innerText(), /tavya\.io/);
        if (shots) await page.screenshot({ path: `${shots}/sign-in-mobile-${colorScheme}.png` });
        await page.goto('http://console.test/');
        await wordmark.waitFor();
      }
      if (shots) await page.screenshot({ path: `${shots}/site-${width < 800 ? 'mobile' : 'desktop'}-${width}-${colorScheme}.png`, clip: { x: 0, y: 0, width, height: 120 } });
      await context.close();
    }

    // ── a renamed installation keeps its own name ──
    {
      const { context, page } = await open({ siteName: 'Acme Agents' });
      const wordmark = page.locator('#brand-home .wordmark');
      await wordmark.waitFor();
      assert.equal(await wordmark.textContent(), 'Acme Agents');
      assert.equal(await wordmark.locator('.wordmark-tld').count(), 0);
      await context.close();
    }
    {
      const { context, page } = await open({ siteName: '<b>x</b>', signedIn: false });
      const wordmark = page.locator('.landing-nav .landing-brand > span');
      await wordmark.waitFor();
      assert.equal(await wordmark.textContent(), '<b>x</b>', 'a site name is text, never markup');
      await context.close();
    }
    assert.deepEqual(errors, []);
    console.log('wordmark: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
