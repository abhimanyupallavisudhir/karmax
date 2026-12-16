// Creating tasks from the organization home, and the bell's page: Home creates
// a task in any of the organization's projects (Home's New task asks which, then
// the task form's "← New task" bar can still change it), the topbar has no second
// search, and the bell opens one Home-like list of what waits on you in every
// organization, each row naming its organization and project as a slug.
// Run: node web/for-you.browser.test.cjs   (FOR_YOU_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  const shots = process.env.FOR_YOU_SCREENSHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 760 } });
    const errors = [];
    const organizations = [{ id: 'o', name: 'Organization', slug: 'org' }, { id: 'o2', name: 'Side Gig', slug: 'side-gig' }];
    const web = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
    const mobile = { id: 'q', organizationId: 'o', name: 'Mobile App', config: {} };
    const landing = { id: 'r', organizationId: 'o2', name: 'Landing', config: {} };
    const projects = [web, mobile, landing];
    const task = (n, projectId, title, lastView, extra = {}) =>
      ({ id: `t${n}`, projectId, num: n, title, workflow: 'software-dev', params: {}, tags: [], createdAt: 100 - n, lastView, ...extra });
    const tasks = [
      task(1, 'p', 'Checkout page: keep the cart when signing in', { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }),
      task(2, 'q', 'Offline mode for the reading list', { stage: 'do', status: 'active' }),
      task(3, 'r', 'Pricing page copy', { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'input' } }),
    ];
    const reasons = { t1: ['review-requested'], t3: ['escalated'] };
    const slug = { p: 'website', q: 'mobile-app', r: 'landing' };
    const inbox = {
      o: [{ id: 'i1', organizationId: 'o', kind: 'review-requested', unread: true, actionable: true, urgency: 'high', createdAt: Date.now(), taskId: 't1',
        task: { id: 't1', num: 1, title: tasks[0].title, projectId: 'p', status: 'waiting' } }],
      o2: [
        { id: 'i3', organizationId: 'o2', kind: 'escalated', unread: false, actionable: true, urgency: 'normal', createdAt: Date.now(), taskId: 't3',
          task: { id: 't3', num: 3, title: tasks[2].title, projectId: 'r', status: 'waiting' } },
        { id: 'i4', organizationId: 'o2', kind: 'approval-requested', unread: true, actionable: true, urgency: 'normal', createdAt: Date.now(),
          subject: { kind: 'credential', provider: 'claude', account: 'ops', reason: 'signed-out' } },
      ],
    };
    const schema = [{ name: 'software-dev', label: 'Software development',
      params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }];
    const searches = [], created = [], patched = [];
    const evaluate = (q, scope) => {
      const forMe = /(^|\s)for:me\b/.test(q);
      const project = q.match(/project:(\S+)/)?.[1];
      const listed = tasks.filter((t) => scope.includes(t.projectId) && (!forMe || reasons[t.id]) && (!project || slug[t.projectId] === project));
      return { tasks: listed, total: listed.length, offset: 0, limit: 200, tags: [],
        projects: projects.filter((p) => scope.includes(p.id)).map((p) => ({ id: p.id, name: p.name, slug: slug[p.id], organizationId: p.organizationId })),
        ...(forMe ? { reasons: Object.fromEntries(listed.map((t) => [t.id, reasons[t.id]])) } : {}) };
    };
    await fakeConsole(context, { project: web, tasks, schema, async api(p, req, url) {
      if (p === '/api/organizations') return organizations;
      if (p === '/api/projects') return projects;
      if (p === '/api/projects/q') return mobile;
      if (p === '/api/inbox' && req.method() === 'GET') return inbox[url.searchParams.get('organizationId')] || [];
      if (p === '/api/inbox' && req.method() === 'PATCH') {
        const ids = req.postDataJSON().ids;
        patched.push(...ids);
        return inbox[url.searchParams.get('organizationId')].filter((item) => ids.includes(item.id)).map((item) => ({ ...item, unread: false }));
      }
      if (p === '/api/organizations/o/search') { searches.push(`o:${url.searchParams.get('q')}`); return evaluate(url.searchParams.get('q') || '', ['p', 'q']); }
      // For me's count: one count-only search over every organization, by project and organization.
      if (p === '/api/search' && url.searchParams.get('countBy') === 'project') {
        const { tasks: listed } = evaluate(url.searchParams.get('q') || '', ['p', 'q', 'r']);
        const counts = {}, byOrganization = {};
        for (const t of listed) {
          counts[t.projectId] = (counts[t.projectId] || 0) + 1;
          const organizationId = projects.find((project) => project.id === t.projectId).organizationId;
          byOrganization[organizationId] = (byOrganization[organizationId] || 0) + 1;
        }
        return { total: listed.length, counts, organizations: byOrganization };
      }
      if (p === '/api/search') { searches.push(`all:${url.searchParams.get('q')}`); return evaluate(url.searchParams.get('q') || '', ['p', 'q', 'r']); }
      if (p === '/api/search/fields') return [{ key: 'for', label: 'For', type: 'text' }, { key: 'project', label: 'Project', type: 'text', groupable: true }];
      const create = p.match(/^\/api\/projects\/([pqr])\/tasks$/);
      if (create && req.method() === 'POST') {
        const body = req.postDataJSON();
        created.push({ projectId: create[1], body });
        return { id: `new${created.length}`, num: 10 + created.length, projectId: create[1], title: body.title || body.params?.prompt, params: body.params || {} };
      }
      const view = p.match(/^\/api\/tasks\/(t\d)$/)?.[1];
      if (view) return taskView(tasks.find((t) => t.id === view));
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    const rows = async () => (await page.locator('#main .task-row[data-id]').evaluateAll((els) => els.map((el) => el.dataset.id))).sort();
    const settle = () => page.waitForFunction(() => !document.querySelector('.search-box.searching'));

    // ── Home: one search, and a composer that picks its project ──────────────
    await page.goto('http://console.test/org');
    await page.locator('[data-id="t1"]').waitFor();
    await settle();
    assert.equal(await page.locator('#topbar-search').count(), 0, 'Home is the search: no second one in the topbar');
    assert.equal(await page.getByText('Search everything').count(), 0);
    const label = page.locator('[data-id="t1"] .task-project');
    assert.equal(await label.innerText(), 'website', 'a row names its project by slug');
    assert.equal(await page.locator('[data-id="t1"] .chip.task-project').count(), 0, 'a project label is not a status chip');
    const style = await label.evaluate((el) => { const s = getComputedStyle(el); return { font: s.fontFamily, border: s.borderTopWidth, background: s.backgroundColor }; });
    assert.match(style.font, /^Inter/, 'the slug reads in the UI face: monospace is for code (owner, 2026-11-04)');
    assert.equal(style.border, '0px');
    assert.equal(style.background, 'rgba(0, 0, 0, 0)', 'no pill behind it');

    // ── New task: a stand-in field that asks for the project, then opens the full form ──
    assert.equal(await page.locator('#new-task-project').count(), 0, 'the composer has no project picker of its own');
    assert.equal(await page.locator('#expand-task').evaluate((el) => el.tagName), 'BUTTON', 'the field is a stand-in, not an input');
    await page.locator('#expand-task').click();
    await page.locator('#pp-in').waitFor();
    assert.equal(await page.locator('#pp-list .opt.active .tpl-name').innerText(), 'Website', 'Enter takes the current project');
    await page.keyboard.press('Enter');
    const formPick = page.locator('#tf-project');
    await formPick.waitFor();
    assert.equal(await formPick.innerText(), 'Website');
    await formPick.click();
    const menu = page.locator('.project-pick-menu:not([hidden])');
    assert.deepEqual(await menu.locator('[role="option"]').allInnerTexts(), ['Website', 'Mobile App'], 'the organization\'s projects, by name');
    if (shots) await page.screenshot({ path: path.join(shots, 'task-form-project-picker.png') });
    await menu.locator('[data-project="q"]').click();
    await page.waitForFunction(() => document.querySelector('#tf-project')?.innerText === 'Mobile App');
    await page.locator('#tf-page textarea[data-field="prompt"]').fill('Dark mode');
    await page.locator('#tf-queue').click();
    await page.waitForFunction(() => !document.querySelector('#tf-page'));
    assert.deepEqual(created.at(-1).projectId, 'q', 'the form runs the task in the chosen project');
    assert.equal(created.at(-1).body.params.prompt, 'Dark mode');
    // The sidebar's New task asks the same, the project chosen last highlighted.
    await page.reload();
    await page.locator('[data-id="t1"]').waitFor();
    await page.locator('#rail-new-task').click();
    await page.locator('#pp-in').waitFor();
    await page.keyboard.press('Enter');
    await page.locator('#tf-project').waitFor();
    assert.equal(await page.locator('#tf-project').innerText(), 'Mobile App', 'the choice is remembered');
    await page.locator('#tf-close').click();
    await page.waitForFunction(() => !document.querySelector('#tf-page'));
    // A project's own list opens the form in that project.
    await page.goto('http://console.test/org/website');
    await page.locator('#expand-task').waitFor();
    assert.equal(await page.locator('#new-task-project').count(), 0);

    // ── the bell: what waits on you in every organization ─────────────────────
    assert.equal(await page.locator('#bell').getAttribute('href'), '/inbox');
    await page.locator('#bell').click();
    await page.waitForFunction(() => location.pathname === '/inbox');
    await page.locator('[data-id="t3"]').waitFor();
    await settle();
    assert.ok(searches.includes('all:for:me -is:archived'), `searches every organization for:me: ${searches}`);
    assert.deepEqual(await rows(), ['t1', 't3']);
    assert.equal(await page.locator('.view-chip.active').getAttribute('data-view'), '__for_me__');
    assert.equal(await page.locator('[data-id="t3"] .task-project').innerText(), 'side-gig/landing', 'rows name organization and project');
    assert.equal(await page.locator('[data-id="t1"] .task-project').innerText(), 'org/website');
    assert.equal(await page.locator('#new-task').count(), 0, 'tasks are created on an organization\'s Home');
    assert.ok(await page.locator('[data-id="t1"]').evaluate((el) => el.classList.contains('unread')), 'a new ask stands out');
    assert.ok(!(await page.locator('[data-id="t3"]').evaluate((el) => el.classList.contains('unread'))));
    const notice = page.locator('.inbox-row[data-inbox="i4"]');
    assert.match(await notice.innerText(), /claude:ops/, 'asks that are not tasks are listed too');
    // One count rule (CC-4): the bell is every organization's For me — its tasks
    // (t1 in Organization, t3 in Side Gig) and its open notices (i4) — read or not.
    assert.equal(await page.locator('#bell-badge').innerText(), '3', 'the bell counts the tasks for you in every organization and the notices');
    assert.equal(await page.locator('#bell').getAttribute('aria-label'), 'For me, 3');
    // The sidebar's Home counts its own organization's: t1 only.
    assert.equal(await page.locator('#rail-home .count').innerText(), '1', 'Home counts what waits in its organization');
    if (shots) await page.screenshot({ path: path.join(shots, 'for-you.png') });

    // Every query works here; Active is one click away.
    await page.locator('.view-chip[data-view="__active__"]').click();
    await page.waitForFunction(() => location.pathname === '/inbox' && location.search === '?q=-is:archived');
    await page.locator('[data-id="t2"]').waitFor();
    await settle();
    assert.deepEqual(await rows(), ['t1', 't2', 't3']);
    assert.equal(await page.locator('.inbox-row[data-inbox="i4"]').count(), 0, 'notices belong to For me');

    // Opening a task reads its asks: read only unbolds its row, the task still waits on you.
    await page.goto('http://console.test/inbox');
    await page.locator('[data-id="t1"]').waitFor();
    await page.locator('[data-id="t1"] .row-link').click();
    await page.waitForFunction(() => location.pathname === '/org/website/tasks/1');
    for (let i = 0; i < 40 && !patched.length; i++) await page.waitForTimeout(50);
    assert.deepEqual(patched, ['i1']);
    assert.equal(await page.locator('#bell-badge').innerText(), '3', 'reading an ask does not change what waits on you');
    await page.goBack();
    await page.waitForFunction(() => location.pathname === '/inbox');
    await page.locator('[data-id="t1"]').waitFor();
    assert.ok(!(await page.locator('[data-id="t1"]').evaluate((el) => el.classList.contains('unread'))), 'once read, its row is no longer bold');

    // The old organization-scoped address still lands here.
    await page.goto('http://console.test/org/inbox/review-requested');
    await page.waitForFunction(() => location.pathname === '/inbox');
    await page.locator('[data-id="t3"]').waitFor();
    assert.deepEqual(errors, []);
    console.log('for-you.browser: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
