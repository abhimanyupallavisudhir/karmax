// The fixture behind web/task-origin*.browser.test.cjs: the console shell with one
// project of 60 tasks (#2 is #1's sub-task, #99 what Ask tavya starts), a Memory
// entry and an empty Insights, and the steps those tests take. `run(label, steps)`
// runs `steps(t)` and fails on any page error; `{ newTabs: true }` launches the browser
// that reliably reports tabs the page opens (tests/helpers/fake-console.cjs launch).
const assert = require('node:assert/strict');
const { fakeConsole, launch, taskView } = require('./fake-console.cjs');

const ORIGIN = 'http://console.test';
const PROJECT = '/org/workspace';
const HOME = '/org';

async function run(label, steps, { newTabs = false } = {}) {
  const browser = await launch({ newTabs });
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
    await steps({ context, page, errors, watch, path, onList, onTask, openRow, pressU, backHref });
    assert.deepEqual(errors, []);
    console.log(`${label} passed`);
  } finally {
    await browser.close();
  }
}

module.exports = { run, ORIGIN, PROJECT, HOME };
