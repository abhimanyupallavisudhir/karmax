// Real browser regression: any console page is where a task's ← and `u` go back
// to — Insights, Files, a Memory entry (its #entry kept), settings — with its
// scroll; a link outside the page's content (the sidebar) hands on none.
// Lists, new tabs and the rest: task-origin.browser.test.cjs.
const assert = require('node:assert/strict');
const { run, ORIGIN, PROJECT, HOME } = require('../tests/helpers/task-origin.cjs');

run('task origin (pages) browser regression', async ({ page, onTask, backHref }) => {
    // 10. Any console page is where a task was opened from — Insights, Files, a
    // Memory entry, a settings page — through a task link in its content (as an
    // Insights row, a file or an entry writes one); its scroll comes back too.
    const followTaskLink = (num) => page.evaluate((n) => {
      const a = document.createElement('a');
      a.dataset.spa = ''; a.href = `/org/workspace/tasks/${n}`; a.textContent = `#${n}`;
      document.querySelector('#main').append(a);
      a.click();
    }, num);
    for (const from of ['/org/insights', `${PROJECT}/files`, `${PROJECT}/memory#features/task-page`, '/org/settings']) {
      await page.goto(`${ORIGIN}${from}`);
      await page.waitForFunction(() => document.querySelector('#main')?.children.length);
      await page.waitForTimeout(300); // the page settles (Memory resolves its entry)
      const here = await page.evaluate(() => location.pathname + location.search + location.hash);
      assert.equal(here, from, `${from} is on screen`);
      await followTaskLink(9);
      await onTask(9);
      assert.equal(await backHref(), here, `← links back to ${here}`);
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press('u');
      await page.waitForFunction((want) => location.pathname + location.search + location.hash === want, here);
    }
    // A long page (settings) gets its scroll back.
    await page.goto(`${ORIGIN}${PROJECT}/settings`);
    // How far it can scroll depends on the machine's fonts: ask for a distance every run has.
    await page.waitForFunction(() => { const m = document.querySelector('#main')?.closest('.main'); return m && m.scrollHeight - m.clientHeight > 300; });
    const settingsTop = await page.evaluate(() => { const m = document.querySelector('#main').closest('.main'); m.scrollTop = 250; return m.scrollTop; });
    assert.equal(settingsTop, 250, `settings scrolled (${settingsTop}px)`);
    await followTaskLink(9);
    await onTask(9);
    await page.reload();
    await onTask(9);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('u');
    await page.waitForFunction(() => location.pathname === '/org/workspace/settings');
    await page.waitForFunction((want) => Math.abs(document.querySelector('#main').closest('.main').scrollTop - want) <= 2, settingsTop);
    // The sidebar is no page content: a task reached from it starts afresh.
    await page.goto(`${ORIGIN}/org/insights`);
    await page.waitForFunction(() => document.querySelector('#main')?.children.length);
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.dataset.spa = ''; a.href = '/org/workspace/tasks/9'; a.textContent = '#9';
      document.querySelector('#rail').append(a);
      a.click();
    });
    await onTask(9);
    assert.equal(await backHref(), HOME, 'a link outside the page content hands on no origin');

}).catch((error) => { console.error(error); process.exit(1); });
