// An outdated console says so until it is reloaded (#1623): once the server
// serves a newer console, a compact "Outdated · Reload" chip stands at the top
// of the page (the sidebar's head; ↻ under the folded sidebar's button; a
// phone's bar, or a task's top line where that bar gives way). It replaces the
// passing "Update available" toast, never reloads by itself, and its
// explanation is its tooltip. Each request and the event socket say which
// build the tab runs, so the gateway can count outdated tabs.
// Run: node web/outdated-console.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const BUILD = '0123456789abcdef';
const stamped = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8').replaceAll('__CONSOLE_BUILD__', BUILD);

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const open = async (name, { viewport, folded = false, route }) => {
      const phone = viewport.width <= 720;
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
      if (folded) await context.addInitScript(() => localStorage.setItem('karmax-rail-collapsed', '1'));
      const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
      const task = { id: 't7', projectId: 'p', num: 7, title: 'Pricing page', workflow: 'software-dev', tags: [],
        params: { prompt: 'Rebuild the pricing page' }, lastView: { stage: 'do', status: 'waiting' } };
      const state = { revision: 'one', headers: [] };
      const fake = await fakeConsole(context, { project, tasks: [task], async api(p, request) {
        state.headers.push(request.headers()['x-tavya-build'] ?? p);
        if (p === '/api/meta') return { siteName: 'tavya', hostLocal: true, consoleRevision: state.revision, agent: { provider: 'mock' }, worldProviders: [], messageForms: [] };
      } });
      // The console as the gateway serves it: script and stylesheet stamped with their build.
      await context.route(/\/app\.js(\?.*)?$/, (r) => r.fulfill({ contentType: 'text/javascript', body: stamped('app.js') }));
      await context.route(/\/styles\.css(\?.*)?$/, (r) => r.fulfill({ contentType: 'text/css', body: stamped('styles.css') }));
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.clock.install();
      await page.goto(`http://console.test/org/workspace${route}`);
      await page.locator(route ? '.tp-topline' : '.task-row').first().waitFor();
      return { context, page, state, fake, errors, name,
        async deploy() {
          state.revision = 'two';
          await page.clock.fastForward(61_000); // the console checks once a minute
          await page.locator('.outdated-chip:visible').first().waitFor();
        } };
    };
    const visibleChips = (page) => page.locator('.outdated-chip:visible');
    const shoot = async (t) => { if (shots) await t.page.screenshot({ path: `${shots}/outdated-${t.name}.png` }); };

    // ── Desktop: in the sidebar's head, where the name gives way; stays; no toast ──
    {
      const t = await open('desktop', { viewport: { width: 1280, height: 800 }, route: '' });
      await shoot({ ...t, name: 'desktop-current' });
      assert.equal(await t.page.locator('.outdated-chip').count(), 0, 'a current console shows no chip');
      assert.match(t.fake.sockets[0].url(), new RegExp(`[?&]build=${BUILD}(&|$)`), 'the event socket says which build the tab runs');
      assert.ok(t.state.headers.length && t.state.headers.every((h) => h === BUILD), 'every API request carries x-tavya-build');
      await t.deploy();
      const chip = visibleChips(t.page);
      assert.equal(await chip.count(), 1, 'one chip');
      assert.equal(await chip.innerText(), 'Outdated · Reload');
      assert.equal(await t.page.locator('.rail-head .outdated-chip').isVisible(), true, 'in the sidebar head');
      assert.equal(await t.page.locator('.rail-head .wordmark').isVisible(), false, 'the name gives way to it');
      assert.match(await chip.getAttribute('title'), /updated since this page opened.*Reload/, 'its explanation is the tooltip');
      assert.equal(await t.page.locator('.toast', { hasText: 'Update available' }).count(), 0, 'no passing toast');
      await shoot(t);
      // It stays: minutes later, and on another page.
      await t.page.clock.fastForward(10 * 60_000);
      assert.equal(await visibleChips(t.page).count(), 1, 'it stays');
      await t.page.locator('.task-row').first().click();
      await t.page.locator('.tp-topline').waitFor();
      assert.equal(await visibleChips(t.page).count(), 1, 'and on the next page');
      await t.page.goto('http://console.test/org/workspace');
      await t.page.locator('.task-row').first().waitFor();
      await t.page.goto('http://console.test/org/workspace');
      assert.equal(await t.page.locator('.outdated-chip').count(), 0, 'a reloaded page is current again');
      await t.context.close();
    }
    {
      const t = await open('desktop-task', { viewport: { width: 1280, height: 800 }, route: '/tasks/7' });
      await t.deploy();
      await t.page.locator('.tp-chrome').getByText('Status', { exact: true }).click();
      await t.page.clock.runFor(500);
      assert.equal(await visibleChips(t.page).count(), 1, 'still one chip after the task page redraws');
      await shoot(t);
      // Clicking it reloads, and the reloaded page is current.
      await Promise.all([t.page.waitForEvent('load'), visibleChips(t.page).click()]);
      await t.page.locator('.tp-topline').waitFor();
      assert.equal(await t.page.locator('.outdated-chip').count(), 0, 'reloaded: no chip');
      assert.deepEqual(t.errors, []);
      await t.context.close();
    }
    // ── Sidebar folded: ↻ under its button; a task page keeps the words in its top line ──
    {
      const t = await open('desktop-folded', { viewport: { width: 1280, height: 800 }, folded: true, route: '' });
      await t.deploy();
      const chip = visibleChips(t.page);
      assert.equal(await chip.count(), 1);
      assert.equal((await chip.innerText()).trim(), '↻');
      const box = await chip.boundingBox(), tabs = await t.page.locator('.tabs').first().boundingBox();
      assert.ok(box.x + box.width <= tabs.x, 'it stays in the folded sidebar\'s gutter, clear of the page');
      await shoot(t);
      await t.context.close();
    }
    {
      const t = await open('desktop-folded-task', { viewport: { width: 1280, height: 800 }, folded: true, route: '/tasks/7' });
      await t.deploy();
      assert.equal(await t.page.locator('.tp-topline .outdated-chip').isVisible(), true, 'in the task\'s top line');
      assert.equal(await visibleChips(t.page).count(), 1);
      await shoot(t);
      await t.context.close();
    }
    // ── Phone: in the bar; on a task page (no bar) in its top line ──
    for (const [name, route, where] of [['phone', '', '.mobile-bar'], ['phone-task', '/tasks/7', '.tp-topline']]) {
      const t = await open(name, { viewport: { width: 390, height: 780 }, route });
      await t.deploy();
      assert.equal(await visibleChips(t.page).count(), 1, `${name}: one chip`);
      assert.equal(await t.page.locator(`${where} .outdated-chip`).isVisible(), true, `${name}: in ${where}`);
      const box = await visibleChips(t.page).boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 390, `${name}: fits the screen`);
      await shoot(t);
      await t.context.close();
    }
    console.log('outdated console: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
