// Real browser regression: a task page's ← and `u` go back to the page the person
// opened it from — a list (with its query), Insights, Files, Memory, settings —
// with its scroll, carried through task-to-task steps and kept across a reload
// and into a new tab; reached any other way (a URL, Ask tavya), the organization
// home. Never the task's own project home by guess. The browser's Back stays its own.
const assert = require('node:assert/strict');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const ORIGIN = 'http://console.test';
const PROJECT = '/org/workspace';
const HOME = '/org';

(async () => {
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1400, height: 900 } });
    context.setDefaultTimeout(8000);
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const record = (n, extra = {}) => ({ id: `t${n}`, projectId: 'p', num: n, title: `Task ${n}`, workflow: 'software-dev', params: {}, tags: [],
      updatedAt: 10_000 - n, lastView: { stage: 'do', status: 'active' }, ...extra });
    // Enough rows that the list scrolls; #2 is #1's sub-task, #99 is what Ask tavya starts.
    const tasks = Array.from({ length: 60 }, (_, i) => record(i + 1));
    tasks.push(record(99, { title: 'Asked' }));
    const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }];
    await fakeConsole(context, { project, tasks, schema, api(p, _req, url) {
      if (p === '/api/tasks/t1') return taskView(tasks[0], { num: 1, subTasks: ['t2'] });
      const view = tasks.find((task) => p === `/api/tasks/${task.id}`);
      if (view) return taskView(view, { num: view.num });
      if (p === '/api/organizations/o/ask-settings') return { target: 'ceo', canAsk: true, projectId: 'p' };
      if (p === '/api/organizations/o/ask') return { id: 't99', projectId: 'p', num: 99 };
      // A Memory with one entry, so its #entry stays in the address.
      if (p === '/api/projects/p/wiki') return url.searchParams.get('path')
        ? { page: { path: 'features/task-page', name: 'Task page', kind: 'fact', content: 'The task page.', labels: [] }, view: { writable: false } }
        : { toc: { children: [{ kind: 'section', name: 'features', path: 'features', children: [{ kind: 'fact', name: 'Task page', path: 'features/task-page' }] }] },
          unconditional: [], tocText: '', view: { writable: false } };
      // Insights with nothing yet: its empty page.
      if (p === '/api/organizations/o/insights') return { totals: {}, previous: {}, pipeline: { drafts: 0, stages: {} } };
      if (p === '/api/organizations/o/search') return { tasks, total: tasks.length, offset: 0, limit: 200, projects: [], tags: [] };
    } });

    const errors = [];
    const watch = (page) => page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    const page = await context.newPage();
    watch(page);
    const path = (p = page) => { const url = new URL(p.url()); return url.pathname + url.search; };
    const onList = async (p = page) => { await p.locator('#main [data-id="t1"]').waitFor(); };
    const onTask = async (num, p = page) => {
      await p.waitForFunction((n) => location.pathname.endsWith(`/tasks/${n}`), num);
      await p.locator('#tp-body').waitFor();
      await p.locator('#tp-back').waitFor();
    };
    const openRow = async (num, p = page) => { await p.locator(`#main [data-id="t${num}"] .row-link`).click(); await onTask(num, p); };
    // `u` with nothing focused that takes letters, as a person would press it.
    const pressU = async (p = page) => {
      await p.evaluate(() => document.activeElement?.blur?.());
      await p.keyboard.press('u');
      await onList(p);
    };
    const backHref = (p = page) => p.locator('#tp-back').getAttribute('href');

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
    await page.waitForFunction(() => document.querySelector('#main')?.closest('.main')?.scrollHeight > 1000);
    const settingsTop = await page.evaluate(() => { const m = document.querySelector('#main').closest('.main'); m.scrollTop = 500; return m.scrollTop; });
    assert.ok(settingsTop >= 400, `settings scrolled (${settingsTop}px)`);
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

    assert.deepEqual(errors, []);
    console.log('task origin browser regression passed');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
