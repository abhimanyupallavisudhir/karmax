// Real browser regression: a task page's ← and `u` go back to the page the person
// opened it from, else the organization home — never the task's own project home
// by guess. Here: lists (with their query and scroll), task-to-task steps, a
// reload, Ask tavya, typed URLs, the browser's own Back, new tabs and a phone.
// Other pages (Insights, Files, Memory, settings): task-origin-pages.browser.test.cjs.
const assert = require('node:assert/strict');
const { run, ORIGIN, PROJECT, HOME } = require('../tests/helpers/task-origin.cjs');

run('task origin browser regression', async ({ context, page, watch, path, onList, onTask, openRow, pressU, backHref }) => {
    // 1. Project home → task → u: the project home.
    await page.goto(`${ORIGIN}${PROJECT}`);
    await onList();
    await openRow(1);
    assert.equal(await backHref(), PROJECT, '← links to the project home it was opened from');
    await pressU();
    assert.equal(path(), PROJECT, 'project home → task → u returns to the project home');

    // 2. Organization home → task → u: the organization home, not the task's project.
    await page.goto(`${ORIGIN}${HOME}`);
    await onList();
    await openRow(1);
    assert.equal(await backHref(), HOME);
    await pressU();
    assert.equal(path(), HOME, 'organization home → task → u returns to the organization home');

    // 3. A typed URL: no origin, so the organization home (the old code guessed the project home).
    await page.goto(`${ORIGIN}${PROJECT}/tasks/1`);
    await onTask(1);
    assert.equal(await backHref(), HOME, 'a task reached by URL goes back to the organization home');
    await pressU();
    assert.equal(path(), HOME, 'direct URL → u lands on the organization home');

    // 4. Ask tavya from the project home: not the list → the organization home.
    await page.goto(`${ORIGIN}${PROJECT}`);
    await onList();
    await page.locator('#rail-ask').click();
    await page.locator('dialog.ask-dialog textarea[name="ask"]').fill('Summarise the week');
    await page.locator('dialog.ask-dialog button[value="submit"]').click();
    await onTask(99);
    await pressU();
    assert.equal(path(), HOME, 'Ask tavya → task → u lands on the organization home');

    // 5. Project home → task → its sub-task → u: still the project home.
    await page.goto(`${ORIGIN}${PROJECT}`);
    await onList();
    await openRow(1);
    await page.locator('.subtask-row[data-open="t2"]').click();
    await onTask(2);
    assert.equal(await backHref(), PROJECT, 'the sub-task carries the origin on');
    await pressU();
    assert.equal(path(), PROJECT, 'project home → task → sub-task → u returns to the project home');

    // 6. A filtered list, scrolled: the task page keeps its origin across a reload,
    // and u brings back the same view and scroll.
    const filtered = `${PROJECT}?q=-is:archived`;
    await page.goto(`${ORIGIN}${filtered}`);
    await onList();
    await page.locator('#main [data-id="t40"]').waitFor();
    const top = await page.evaluate(() => {
      const scroller = document.querySelector('#main').closest('.main');
      const row = document.querySelector('#main [data-id="t40"]');
      scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 200;
      return scroller.scrollTop;
    });
    assert.ok(top > 300, `the list scrolled (${top}px)`);
    await page.locator('#main [data-id="t40"] .row-link').click();
    await onTask(40);
    await page.reload();
    await onTask(40);
    assert.equal(await backHref(), filtered, 'a reload keeps the origin, query included');
    await pressU();
    assert.equal(path(), filtered, 'u returns to the filtered view');
    await page.waitForFunction((want) => Math.abs(document.querySelector('#main').closest('.main').scrollTop - want) <= 2, top);

    // 7. The browser's Back stays native: it steps through history, origin intact.
    await page.goto(`${ORIGIN}${HOME}`);
    await onList();
    await openRow(3);
    await page.goBack();
    await onList();
    assert.equal(path(), HOME, 'Back from the task is the previous page');
    await page.goForward();
    await onTask(3);
    assert.equal(await backHref(), HOME, 'Forward to the task finds its origin in its history entry');

    // 8. A new tab opened from a list (Ctrl/⌘-click) knows where it came from; its address stays clean.
    await page.goto(`${ORIGIN}${HOME}`);
    await onList();
    // Whatever the page still loads can move the rows under the pointer: a click that lands on another
    // spot opens no tab (CI #4658, about 1 in 20 under load). Click once it is done.
    await page.waitForLoadState('networkidle');
    const row = page.locator('#main [data-id="t5"] .row-link');
    const [tab] = await Promise.all([context.waitForEvent('page'), row.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })]);
    watch(tab);
    await onTask(5, tab);
    assert.equal(path(tab), `${PROJECT}/tasks/5`, 'the new tab\'s address carries no ?back=');
    assert.equal(await row.getAttribute('href'), `${PROJECT}/tasks/5`, 'the row\'s own link is left as it was');
    assert.equal(await backHref(tab), HOME, 'the new tab goes back to the list it was opened from');
    await tab.reload();
    await onTask(5, tab);
    assert.equal(await backHref(tab), HOME, '…and keeps that across its own reload');
    // A middle click opens a new tab too.
    const [middle] = await Promise.all([context.waitForEvent('page'), page.locator('#main [data-id="t6"] .row-link').click({ button: 'middle' })]);
    watch(middle);
    await onTask(6, middle);
    assert.equal(await backHref(middle), HOME, 'a middle-clicked tab knows its origin');
    await tab.close(); await middle.close();
    // Shift tapped, then Enter on a row (#1491's new tab): the same.
    await page.locator('#main [data-id="t7"]').focus();
    await page.keyboard.press('Shift');
    const [shifted] = await Promise.all([context.waitForEvent('page'), page.keyboard.press('Enter')]);
    watch(shifted);
    await onTask(7, shifted);
    assert.equal(await backHref(shifted), HOME, 'a Shift-tap new tab knows its origin');
    await shifted.close();

    // 9. A phone's back control follows the same rule.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${ORIGIN}${PROJECT}`);
    await onList();
    await openRow(8);
    await page.locator('#tp-back').click();
    await onList();
    assert.equal(path(), PROJECT, 'the phone\'s ← returns to the project home it came from');
    await page.goto(`${ORIGIN}${PROJECT}/tasks/8`);
    await onTask(8);
    await page.locator('#tp-back').click();
    await onList();
    assert.equal(path(), HOME, 'and from a typed URL, to the organization home');

}).catch((error) => { console.error(error); process.exit(1); });
