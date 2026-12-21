// Real browser regression: a task opened in a new tab (Ctrl/⌘-click, middle click,
// Shift tapped then Enter) goes back to the list it was opened from, across its own
// reload, while its address and the row's link stay clean.
// It launches Chromium's new headless mode (tests/helpers/task-origin.cjs): the headless
// shell sometimes opened such a tab that Playwright never reported (master CI #4658,
// #4879; about 1 in 10 under load). Lists and the rest: task-origin.browser.test.cjs.
const assert = require('node:assert/strict');
const { run, ORIGIN, PROJECT, HOME } = require('../tests/helpers/task-origin.cjs');

run('task origin (new tabs) browser regression', async ({ context, page, watch, path, onList, onTask, backHref }) => {
    // A new tab opened from a list (Ctrl/⌘-click) knows where it came from; its address stays clean.
    await page.goto(`${ORIGIN}${HOME}`);
    await onList();
    // These gestures open a background tab, which a person switches to (bringToFront: a hidden page runs
    // no animation frames, so nothing waiting on one settles) and then comes back from.
    const switchTo = async (tab) => { watch(tab); await tab.bringToFront(); return tab; };
    const row = page.locator('#main [data-id="t5"] .row-link');
    const [tab] = await Promise.all([context.waitForEvent('page'), row.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })]);
    await switchTo(tab);
    await onTask(5, tab);
    assert.equal(path(tab), `${PROJECT}/tasks/5`, 'the new tab\'s address carries no ?back=');
    assert.equal(await row.getAttribute('href'), `${PROJECT}/tasks/5`, 'the row\'s own link is left as it was');
    assert.equal(await backHref(tab), HOME, 'the new tab goes back to the list it was opened from');
    await tab.reload();
    await onTask(5, tab);
    assert.equal(await backHref(tab), HOME, '…and keeps that across its own reload');
    // A middle click opens a new tab too.
    await page.bringToFront();
    const [middle] = await Promise.all([context.waitForEvent('page'), page.locator('#main [data-id="t6"] .row-link').click({ button: 'middle' })]);
    await switchTo(middle);
    await onTask(6, middle);
    assert.equal(await backHref(middle), HOME, 'a middle-clicked tab knows its origin');
    await tab.close(); await middle.close();
    await page.bringToFront();
    // Shift tapped, then Enter on a row (#1491's new tab): the same.
    await page.locator('#main [data-id="t7"]').focus();
    await page.keyboard.press('Shift');
    const [shifted] = await Promise.all([context.waitForEvent('page'), page.keyboard.press('Enter')]);
    await switchTo(shifted);
    await onTask(7, shifted);
    assert.equal(await backHref(shifted), HOME, 'a Shift-tap new tab knows its origin');
    await shifted.close();
    await page.bringToFront();
}, { newTabs: true }).catch((error) => { console.error(error); process.exit(1); });
