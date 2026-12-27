// The sidebar's CEO opens the organization's CEO itself, not the CEO project's
// list (owner, 2026-12-27, #1776): GET /api/projects names it on the CEO project
// (`ceo: {id, num}`), and its project stays behind it — the task page's ←
// leads to the CEO project's list, wherever the click came from.
// - desktop: the row links the CEO task; a click opens it, the row stays current; ← lands on the CEO project;
// - from another project's list, ← still lands on the CEO project (not where the click came from);
// - a phone (390 px): the menu's CEO opens the task, ← lands on the CEO project;
// - with no CEO recorded (just retired), the row opens the project's list as before.
// Run: node web/sidebar-ceo.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const errors = [];
    const ceoProject = { id: 'c', organizationId: 'o', name: 'CEO', coordinator: true, config: {}, ceo: { id: 'task_ceo', num: 2 } };
    const web = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
    const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Do' }] }];
    const waiting = { stage: 'do', status: 'waiting' };
    const ceoTask = { id: 'task_ceo', projectId: 'c', num: 2, title: 'CEO (Organization Co-ordinator)', workflow: 'software-dev', params: { coordinator: { wakeHours: 24 } }, lastView: waiting, createdAt: 1 };
    const decision = { id: 'task_d', projectId: 'c', num: 9, title: 'Authorizer: Let #41’s agent use the deploy key?', workflow: 'software-dev', params: {}, lastView: { stage: 'done', status: 'done' }, createdAt: 2 };
    const site = { id: 'task_w', projectId: 'p', num: 41, title: 'Pricing page', workflow: 'software-dev', params: {}, lastView: { stage: 'do', status: 'running' }, createdAt: 3 };
    const tasks = [ceoTask, decision, site];
    const empty = { tasks: [], total: 0, offset: 0, limit: 200, projects: [], tags: [] };
    const listed = (projectId) => { const own = tasks.filter((task) => task.projectId === projectId); return { ...empty, tasks: own, total: own.length }; };
    const open = async (viewport, projects = [ceoProject, web]) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, ...(viewport.width < 600 ? { isMobile: true, hasTouch: true } : {}) });
      await fakeConsole(context, { project: web, schema, tasks, async api(p) {
        if (p === '/api/projects') return projects;
        if (p === '/api/projects/c') return projects[0];
        if (p === '/api/organizations/o/search') return { ...empty, tasks, total: tasks.length };
        const searched = p.match(/^\/api\/projects\/([cp])\/search$/)?.[1];
        if (searched) return listed(searched);
        const own = p.match(/^\/api\/projects\/([cp])\/tasks$/)?.[1];
        if (own) return tasks.filter((task) => task.projectId === own);
        const numbered = p.match(/^\/api\/projects\/([cp])\/tasks\/by-num\/(\d+)$/);
        if (numbered) return tasks.find((task) => task.projectId === numbered[1] && task.num === Number(numbered[2])) || undefined;
        const task = tasks.find((candidate) => p === `/api/tasks/${candidate.id}`);
        if (task) return taskView(task, task.lastView);
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
      return { context, page };
    };
    const ceoLink = (page) => page.locator('#rail .ceo-project .project-link');
    const onCeoTask = async (page) => {
      await page.waitForURL((url) => url.pathname === '/org/ceo/tasks/2');
      await page.getByText('CEO (Organization Co-ordinator)').first().waitFor();
    };
    const backToCeoProject = async (page) => {
      assert.equal(new URL(await page.locator('#tp-back').getAttribute('href'), 'http://console.test').pathname, '/org/ceo', '← leads to the CEO project');
      await page.locator('#tp-back').click();
      await page.waitForURL((url) => url.pathname === '/org/ceo');
      // The CEO project's list, the CEO project still reachable with all its tasks.
      await page.getByText('Authorizer: Let #41’s agent use the deploy key?').waitFor();
    };

    // ── desktop: from the organization home
    let { context, page } = await open({ width: 1280, height: 800 });
    await page.goto('http://console.test/org');
    await ceoLink(page).waitFor();
    assert.equal(await ceoLink(page).getAttribute('href'), '/org/ceo/tasks/2', 'the row links the CEO task');
    assert.equal(await ceoLink(page).getAttribute('title'), 'Your organization’s CEO');
    if (shots) await page.screenshot({ path: `${shots}/sidebar.png` });
    await ceoLink(page).click();
    await onCeoTask(page);
    assert.ok(await page.locator('#rail .ceo-project.active').count(), 'the CEO row stays current on its task');
    if (shots) await page.screenshot({ path: `${shots}/ceo-click-desktop.png` });
    await backToCeoProject(page);
    if (shots) await page.screenshot({ path: `${shots}/back-to-ceo-project.png` });

    // ── from another project's list, ← still goes to the CEO project, not back where the click came from
    await page.goto('http://console.test/org/website');
    await ceoLink(page).waitFor();
    await ceoLink(page).click();
    await onCeoTask(page);
    await backToCeoProject(page);
    await context.close();

    // ── a phone: the menu's CEO opens the task; ← lands on the CEO project
    ({ context, page } = await open({ width: 390, height: 844 }));
    await page.goto('http://console.test/org');
    await page.locator('#mobile-menu').click();
    await ceoLink(page).waitFor({ state: 'visible' });
    if (shots) await page.screenshot({ path: `${shots}/phone-menu.png` });
    await ceoLink(page).click();
    await onCeoTask(page);
    // The menu closes over the task it opened.
    await page.waitForFunction(() => !document.querySelector('#rail')?.classList.contains('mobile-open'));
    if (shots) { await page.waitForTimeout(400); await page.screenshot({ path: `${shots}/ceo-phone.png` }); }
    await backToCeoProject(page);
    await context.close();

    // ── no CEO recorded (a moment after one is retired): the row opens the project's list, as before
    ({ context, page } = await open({ width: 1280, height: 800 }, [{ ...ceoProject, ceo: undefined }, web]));
    await page.goto('http://console.test/org');
    await ceoLink(page).waitFor();
    assert.equal(await ceoLink(page).getAttribute('href'), '/org/ceo');
    assert.equal(await ceoLink(page).getAttribute('data-origin'), null);
    await context.close();

    assert.deepEqual(errors, []);
    console.log('sidebar CEO: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
