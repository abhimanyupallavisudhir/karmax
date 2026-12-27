// Real browser: in a task's details rail, Attempts sits directly above
// Branches (the owner, 2026-12-02), on a wide window and in the phone's
// floating rail, for a task with several attempts (the list) and with one (its
// New attempt button), forked from another task. Everything else keeps its order.
// Run: node web/rail-attempts-order.browser.test.cjs   (SCREENSHOT_DIR=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const lastView = { stage: 'do', status: 'active' };
    const first = { id: 't1', projectId: 'p', num: 81, title: 'Split the importer', workflow: 'software-dev', attemptNumber: 1, params: {}, tags: [], lastView };
    const second = { ...first, id: 't1b', attemptNumber: 2, lastView: { stage: 'review', status: 'waiting' } };
    const source = { id: 'src', projectId: 'p', num: 64, title: 'Importer design', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'done', status: 'done' } };
    const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
    const view = (task) => taskView(task, {
      num: task.num, branch: `tavya/${task.id}`, targetBranch: 'main', worldAvailable: true,
      messages: [{ id: 'm0', role: 'user', text: 'Split the importer into readers and writers.', ts: 1 },
        { id: 'm1', role: 'agent', text: 'Split it; both repositories have a branch.', ts: 2 }],
      actions: [{ name: 'followUp', enabled: true, args: ['text'] }],
      checkouts: [{ name: 'api', branch: `tavya/${task.id}`, base: 'main', target: 'main' },
        { name: 'web', branch: `tavya/${task.id}`, base: 'main', target: 'main' }],
      subTaskSummaries: [{ id: 'kid', num: 82, title: 'Port the CSV reader', workflow: 'software-dev', lastView: { stage: 'do', status: 'active' } }],
      forkSourceSummaries: [{ id: source.id, num: source.num, title: source.title, lastView: source.lastView }],
    });

    // The rail's sections, top to bottom, by what each one is (a heading's ⓘ and count left out).
    const railOrder = (page) => page.locator('#tp-rail .rail-inner > *').evaluateAll((sections) => sections.map((el) => {
      if (el.matches('.rail-links')) return 'links';
      if (el.querySelector('.attempts, #add-attempt')) return 'Attempts';
      if (el.querySelector('.checkout-list')) return 'Branches';
      return el.querySelector('.rail-h')?.textContent.replace(/ⓘ/g, '').replace(/\s*\d+\/\d+\s*$/, '').trim() || (el.querySelector('.rail-meta, .org-priority') ? 'meta' : el.className);
    }).filter((name) => name));
    const expectOrder = async (page, label) => {
      const order = await railOrder(page);
      const at = order.indexOf('Attempts');
      assert.ok(at >= 0, `${label}: the rail has Attempts (${order})`);
      assert.equal(order[at + 1], 'Branches', `${label}: Attempts sits directly above Branches (${order})`);
      assert.deepEqual(order.filter((name) => ['Attempts', 'Branches', 'Sub-tasks', 'Forked from', 'links'].includes(name)),
        ['Attempts', 'Branches', 'Sub-tasks', 'Forked from', 'links'], `${label}: the rest keeps its order (${order})`);
    };

    const open = async ({ viewport, attempts, mobile = false }) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
      await fakeConsole(context, { project, tasks: [first, second, source], schema, api(p) {
        if (p === '/api/tasks/t1') return view(first);
        if (p === '/api/tasks/t1/attempts') return { intentId: 'i1', principalAttemptId: 't1', attempts };
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/81');
      await page.locator('.followup-input').waitFor();
      return { context, page, errors };
    };
    const shot = async (page, name, selector) => {
      if (!shots) return;
      await (selector ? page.locator(selector) : page).screenshot({ path: path.join(shots, name) });
    };

    // A wide window, several attempts: the list, then the branches.
    {
      const { context, page, errors } = await open({ viewport: { width: 1400, height: 900 }, attempts: [first, second] });
      await page.locator('#tp-rail .attempt-card').nth(1).waitFor();
      await page.locator('#tp-rail .checkout-row').first().waitFor();
      await shot(page, 'rail-desktop.png');
      await expectOrder(page, 'desktop, two attempts');
      assert.deepEqual(errors, []);
      await context.close();
    }
    // One attempt: its New attempt button holds the same place.
    {
      const { context, page, errors } = await open({ viewport: { width: 1400, height: 900 }, attempts: [first] });
      await page.locator('#tp-rail #add-attempt').waitFor();
      await page.locator('#tp-rail .checkout-row').first().waitFor();
      await expectOrder(page, 'desktop, one attempt');
      assert.deepEqual(errors, []);
      await context.close();
    }
    // A phone: the rail floats over the conversation when asked for, in the same order.
    {
      const { context, page, errors } = await open({ viewport: { width: 390, height: 664 }, attempts: [first, second], mobile: true });
      // A phone's toolbar has it in ⋯: Details.
      await page.locator('#task-tools-more').click();
      await page.locator('.tp-more-menu [role="menuitem"]', { hasText: 'Details' }).click();
      await page.locator('#tp-rail .attempt-card').nth(1).waitFor({ state: 'visible' });
      await page.locator('#tp-rail .checkout-row').first().waitFor({ state: 'visible' });
      const [attempts, branches] = await Promise.all(['#tp-rail .attempts', '#tp-rail .checkout-list']
        .map((selector) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().top)));
      assert.ok(attempts < branches, 'on a phone, Attempts shows above Branches');
      await shot(page, 'rail-phone.png');
      await expectOrder(page, 'phone, two attempts');
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('rail attempts order browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
