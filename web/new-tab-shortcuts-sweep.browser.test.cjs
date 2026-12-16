// Every key the ? panel lists, pressed with new tabs locked (Shift Shift), on the
// home and on a task page: a place opens in a new tab and this page never moves
// (wiki features/keyboard-shortcuts § New tab). The tap, the lock and their
// edges: web/new-tab-shortcuts.browser.test.cjs.
// Run: node web/new-tab-shortcuts-sweep.browser.test.cjs
const assert = require('node:assert/strict');
const { runNewTabShortcuts } = require('../tests/helpers/new-tab-shortcuts.cjs');

runNewTabShortcuts('new-tab shortcuts sweep', async ({ page, doubleTap, opened, chipState, path, blur }) => {
  // ── every key the ? panel lists, locked ──
  // A command that adds a page to the history without declaring `href` is reported
  // by runCommand's guard (a page error here), so a new one cannot slip through.
  const covered = () => page.evaluate(() => !!document.querySelector('#modal-root > *, #overlay-root > *, body > .modal-overlay, dialog[open]'));
  for (const at of ['http://console.test/org', 'http://console.test/org/workspace/tasks/1']) {
    await page.goto(at);
    await page.locator(at.endsWith('/org') ? '#main .task-row' : '#ck-thread').first().waitFor();
    await blur();
    await page.keyboard.press('Shift+?');
    await page.locator('.help-panel').waitFor();
    const keys = (await page.locator('.help-panel .help-row .key').allInnerTexts())
      .filter((k) => /^[A-Za-z./?[\]{}](?: [A-Za-z./])?$/.test(k) && k !== '?');
    await page.keyboard.press('Escape');
    assert.ok(keys.includes('g A') && keys.includes('n'), `the panel's keys: ${keys}`);
    const here = await path();
    let swept = 0;
    for (const k of keys) {
      // `/` moves to the list to search there (inPlace); `a n` creates an attempt and then shows it (an action, not a place).
      if (k === '/' || k === 'a n') continue;
      if (await chipState() !== 'locked') await doubleTap();
      const opens = await page.evaluate(() => window.__opened.length);
      for (const step of k.split(' ')) await page.keyboard.press(/^[A-Z]$/.test(step) ? `Shift+${step}` : step);
      // A key that opened its place in a new tab did so at once (runCommand) and ran
      // nothing here; only one that runs in place needs a moment to show whether it moved this page.
      if (await page.evaluate((n) => window.__opened.length === n, opens)) await page.waitForTimeout(150);
      assert.equal(await path(), here, `locked, ${k} leaves ${at} where it was`);
      if (await covered()) await page.keyboard.press('Escape');
      await blur();
      swept++;
    }
    assert.ok(swept > 15, `swept ${swept} keys on ${at}`);
    const tabs = (await opened()).map(([url]) => new URL(url).pathname);
    assert.ok(tabs.includes('/profile') && tabs.includes('/inbox'), `the g keys opened new tabs: ${tabs}`);
  }
});
