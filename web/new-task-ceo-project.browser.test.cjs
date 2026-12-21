// The organization's CEO project never stands in for the project a new task
// goes in: from its page, or from one of its tasks (the CEO's own page), New
// task asks exactly as the organization home does — the same numbered list in
// the sidebar's order, nothing chosen for you as the CEO project — and the CEO
// project stays in that list, for a task you really want there. An ordinary
// project's page still creates there without asking.
// - New task…, the sidebar's +, N and n ask on the CEO project's page and task;
// - Enter takes an ordinary project, never the CEO project, even after it was chosen;
// - choosing the CEO project opens the form there;
// - a project's CEO (a coordinator task in an ordinary project) is that project's: no picker;
// - the phone layout asks too (its task page has ←, not the sidebar: New task… is on the list).
// Run: node web/new-task-ceo-project.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const errors = [];
    const ceo = { id: 'c', organizationId: 'o', name: 'CEO', coordinator: true, config: {} };
    const web = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
    const mobile = { id: 'q', organizationId: 'o', name: 'Mobile App', config: {} };
    const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Do' }] }];
    const running = { stage: 'do', status: 'running' };
    // The organization's CEO, in the CEO project; and a project's own CEO, in Website.
    const ceoTask = { id: 'task_ceo', projectId: 'c', num: 1, title: 'CEO (Organization Co-ordinator)', workflow: 'software-dev', params: { coordinator: { wakeHours: 6 } }, lastView: running, createdAt: 1 };
    const webCeo = { id: 'task_webceo', projectId: 'p', num: 7, title: 'Website CEO', workflow: 'software-dev', params: { coordinator: { wakeHours: 6 } }, lastView: running, createdAt: 2 };
    const tasks = [ceoTask, webCeo];
    const templates = { c: [], p: [], q: [{ id: 'tmpl_q', organizationId: 'o', projectId: 'q', name: 'Store listing', workflow: 'software-dev', params: { prompt: 'Refresh the store listing' }, createdAt: 1 }] };
    const empty = { tasks: [], total: 0, offset: 0, limit: 200, projects: [], tags: [] };
    const listed = (projectId) => { const own = tasks.filter((task) => task.projectId === projectId); return { ...empty, tasks: own, total: own.length }; };
    const open = async (viewport) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, ...(viewport.width < 600 ? { isMobile: true, hasTouch: true } : {}) });
      await fakeConsole(context, { project: web, schema, tasks, async api(p) {
        if (p === '/api/projects') return [ceo, web, mobile];
        if (p === '/api/projects/c') return ceo;
        if (p === '/api/projects/q') return mobile;
        if (p === '/api/organizations/o/search') return empty;
        const searched = p.match(/^\/api\/projects\/([cpq])\/search$/)?.[1];
        if (searched) return listed(searched);
        const own = p.match(/^\/api\/projects\/([cpq])\/tasks$/)?.[1];
        if (own) return tasks.filter((task) => task.projectId === own);
        const numbered = p.match(/^\/api\/projects\/([cpq])\/tasks\/by-num\/(\d+)$/);
        if (numbered) return tasks.find((task) => task.projectId === numbered[1] && task.num === Number(numbered[2])) || undefined;
        const task = tasks.find((candidate) => p === `/api/tasks/${candidate.id}`);
        if (task) return taskView(task, { stage: 'do', status: 'running' });
        const template = p.match(/^\/api\/projects\/([cpq])\/templates$/)?.[1];
        if (template) return templates[template];
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
      return { context, page };
    };

    const { context, page } = await open({ width: 1280, height: 800 });
    const options = () => page.locator('#pp-list .opt').evaluateAll((rows) => rows.map((row) =>
      `${row.querySelector('.tpl-num').textContent} ${row.querySelector('.tpl-name').textContent}`));
    const highlighted = () => page.locator('#pp-list .opt.active .tpl-name').innerText();
    const formProject = () => page.locator('#tf-project').innerText();
    const closeForm = async () => { await page.keyboard.press('Escape'); await page.locator('#tf-page').waitFor({ state: 'detached' }); };
    const dismissPicker = async () => { await page.keyboard.press('Escape'); await page.locator('#pp-in').waitFor({ state: 'detached' }); };
    const visit = async (path) => {
      await page.goto(`http://console.test${path}`);
      await page.locator('#rail-new-task').waitFor();
      await page.evaluate(() => document.activeElement?.blur());
    };

    // What the organization home asks, to compare against.
    await visit('/org');
    await page.locator('#expand-task').click();
    await page.locator('#pp-in').waitFor();
    const homeOptions = await options();
    const homeDefault = await highlighted();
    assert.ok(homeOptions.some((option) => option.endsWith(' CEO')), 'the home lists the CEO project');
    assert.notEqual(homeDefault, 'CEO', 'the home never chooses the CEO project for you');
    await dismissPicker();

    // ── the CEO project's page asks as the home does ──
    await visit('/org/ceo');
    await page.locator('#expand-task').click();
    await page.locator('#pp-in').waitFor();
    assert.equal(await page.locator('#tf-page').count(), 0, 'no form before a project is chosen');
    assert.deepEqual(await options(), homeOptions, 'the same list, in the same order');
    assert.equal(await highlighted(), homeDefault, 'the same default: not the CEO project');
    assert.equal(await page.locator('#pp-in').getAttribute('placeholder'), 'New task in…');
    await dismissPicker();
    // The sidebar's + and N ask too.
    await page.locator('#rail-new-task').click();
    await page.locator('#pp-in').waitFor();
    await dismissPicker();
    await page.keyboard.press('Shift+N');
    await page.locator('#pp-in').waitFor();
    // A number picks at once, as on the home.
    const mobileNumber = homeOptions.find((option) => option.endsWith(' Mobile App')).split(' ')[0];
    await page.keyboard.press(mobileNumber);
    await page.locator('#tf-page').waitFor();
    assert.equal(await formProject(), 'Mobile App', 'the form opens in the project picked');
    await closeForm();
    // n asks for the project, then lists that project's templates.
    await page.keyboard.press('n');
    await page.locator('#pp-in').waitFor();
    assert.equal(await highlighted(), 'Mobile App', 'the last choice, as on the home');
    await page.keyboard.press('Enter');
    await page.locator('#tpl-in').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#tpl-list .opt').length === 2);
    await page.keyboard.press('Escape');
    await page.locator('#tpl-in').waitFor({ state: 'detached' });

    // ── choosing the CEO project explicitly still works, and is not remembered as the default ──
    await page.locator('#expand-task').click();
    await page.locator('#pp-in').waitFor();
    await page.keyboard.type('ceo');
    assert.equal(await highlighted(), 'CEO');
    await page.keyboard.press('Enter');
    await page.locator('#tf-page').waitFor();
    assert.equal(await formProject(), 'CEO', 'a task there when you choose it');
    await closeForm();
    await page.locator('#expand-task').click();
    await page.locator('#pp-in').waitFor();
    assert.equal(await highlighted(), 'Mobile App', 'the CEO project does not become the default');
    await dismissPicker();

    // ── the CEO's own task page asks too ──
    await visit('/org/ceo/tasks/1');
    await page.locator('#rail-new-task').click();
    await page.locator('#pp-in').waitFor();
    assert.deepEqual(await options(), homeOptions);
    assert.equal(await highlighted(), 'Mobile App');
    if (shots) await page.screenshot({ path: `${shots}/ceo-task-new-task-desktop.png` });
    await dismissPicker();
    await page.keyboard.press('Shift+N');
    await page.locator('#pp-in').waitFor();
    await dismissPicker();

    // ── the home after the CEO project: still not chosen for you ──
    await visit('/org');
    await page.locator('#expand-task').click();
    await page.locator('#pp-in').waitFor();
    assert.equal(await highlighted(), 'Mobile App');
    await dismissPicker();

    // ── an ordinary project's page, and its own CEO's task, create there ──
    await visit('/org/website');
    await page.locator('#expand-task').click();
    await page.locator('#tf-page').waitFor();
    assert.equal(await page.locator('#pp-in').count(), 0, 'no picker');
    assert.equal(await formProject(), 'Website');
    await closeForm();
    await visit('/org/website/tasks/7');
    await page.locator('#rail-new-task').click();
    await page.locator('#tf-page').waitFor();
    assert.equal(await page.locator('#pp-in').count(), 0, 'a project’s CEO is that project’s');
    assert.equal(await formProject(), 'Website');
    await closeForm();
    await context.close();

    // ── the phone layout asks the same ──
    // A phone's task page has ← instead of the sidebar, so New task… is on the project's list.
    const phone = await open({ width: 390, height: 844 });
    await phone.page.goto('http://console.test/org/ceo');
    await phone.page.locator('#expand-task').click();
    await phone.page.locator('#pp-in').waitFor();
    assert.equal(await phone.page.locator('#tf-page').count(), 0, 'no form before a project is chosen');
    assert.notEqual(await phone.page.locator('#pp-list .opt.active .tpl-name').innerText(), 'CEO');
    if (shots) await phone.page.screenshot({ path: `${shots}/ceo-project-new-task-phone.png` });
    await phone.context.close();

    assert.deepEqual(errors, []);
    console.log('new-task-ceo-project: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
