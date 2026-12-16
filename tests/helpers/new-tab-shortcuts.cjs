// The harness of web/new-tab-shortcuts*.browser.test.cjs: the full shell with
// two tasks against fixed fakes, in Chromium with trusted input. window.open is
// captured, so "a new tab" is its call: `opened()` takes the calls so far.
const assert = require('node:assert/strict');
const { fakeConsole, launch, taskView } = require('./fake-console.cjs');

/** Runs `checks(helpers)` in a fresh console, fails on any page error, and prints `<name>: ok`. */
function runNewTabShortcuts(name, checks) {
  (async () => {
    const shots = process.argv[2];
    const browser = await launch();
    try {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 }, deviceScaleFactor: shots ? 2 : 1 });
      const errors = [];
      const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
      const tasks = [
        { id: 't', projectId: 'p', num: 1, title: 'Ship it', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'review', status: 'active' }, updatedAt: 2 },
        { id: 't2', projectId: 'p', num: 2, title: 'Test it', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'review', status: 'active' }, updatedAt: 1 },
      ];
      const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'review', label: 'Review' }] }];
      await fakeConsole(context, { project, tasks, schema, async api(p) {
        if (p === '/api/organizations/o/search') return { tasks, total: tasks.length, offset: 0, limit: 200, tags: [], projects: [{ id: 'p', name: 'Workspace', organizationId: 'o' }] };
        if (p === '/api/organizations/o/views') return [];
        if (p === '/api/user/app-grants') return { grants: [], levels: [] };
        const task = tasks.find((t) => p === `/api/tasks/${t.id}`);
        if (task) return taskView(task, { transcripts: [{ role: 'do', label: 'Agent', messages: [{ id: `m-${task.id}`, role: 'user', text: task.title }] }] });
      } });
      context.setDefaultTimeout(8000);
      await context.addInitScript(() => {
        window.__opened = [];
        window.open = (...args) => { window.__opened.push(args); return null; };
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.stack); });
      const chip = page.locator('#newtab-chip');
      const tap = () => page.keyboard.press('Shift');
      await checks({
        page, shots, chip, tap,
        opened: () => page.evaluate(() => window.__opened.splice(0).map(([url, ...rest]) => [new URL(url, location.href).href, ...rest])),
        chipState: () => chip.evaluate((el) => (el.hidden ? '' : el.classList.contains('locked') ? 'locked' : 'armed')),
        doubleTap: async () => { await tap(); await tap(); },
        path: () => page.evaluate(() => location.pathname),
        blur: () => page.evaluate(() => document.activeElement?.blur()),
      });
      assert.deepEqual(errors, [], 'no page errors (runCommand reports a command that opens a place without saying where)');
      console.log(`${name}: ok`);
    } finally {
      await browser.close();
    }
  })().catch((error) => { console.error(error); process.exit(1); });
}

module.exports = { runNewTabShortcuts };
