// Real browser: a task's to-do card (wiki features/task-todos). Ticking and
// adding items; once nothing is open and a Review waits on the reader, the
// card's "All done — Confirm PR" runs the Review's own Confirm: the task's
// signal for one proposal, each pull request's Approve for several branches;
// someone else's Review shows "All done" with no button.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, ...over });

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const requests = [];
    const record = { id: 't1', projectId: 'p1', num: 1085, title: 'To-do card', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'waiting' } };
    const base = {
      taskId: 't1', num: 1085, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true,
      messages: [{ id: 'm0', role: 'user', text: 'Add the to-do card, and document it', ts: 1 },
        { id: 'm1', role: 'agent', text: 'On it. I need you to connect the staging DNS first.', ts: 2 }],
    };
    const doStage = { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'input' },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] };
    const reviewStage = { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] },
      actions: [{ name: 'confirm', kind: 'signal', label: 'Confirm PR', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }],
      checkouts: [{ name: 'karmax', branch: 'tavya/t1', base: 'master', target: 'master', pr: { repo: 'karmax', slug: 'o/karmax', number: 991, url: 'https://github.com/o/karmax/pull/991', state: 'open' } }] };
    let todos = { items: [
      item({ id: 'dns', title: 'Add the staging DNS record', owner: 'you' }),
      item({ id: 'card', title: 'Build the to-do card' }),
      item({ id: 'docs', title: 'Document it in the wiki' }),
      item({ id: 'plan', title: 'Read the replay wiki page', done: true, doneBy: 'agent', doneByLabel: 'Agent', doneAt: Date.now() - 600000 }),
    ], reviewsForYou: [] };
    let stage = doStage;
    let extra = {};
    const view = () => ({ ...base, ...stage, ...extra, todos });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      const method = route.request().method();
      if (p.startsWith('/api/')) {
        let data = [];
        if (p === '/api/tasks/t1') data = view();
        else if (p.startsWith('/api/tasks/') && p.includes('/todos')) {
          const body = route.request().postData() ? JSON.parse(route.request().postData()) : undefined;
          requests.push({ method, path: p, body });
          const id = decodeURIComponent(p.split('/todos/')[1] || '');
          if (method === 'PATCH') Object.assign(todos.items.find((entry) => entry.id === id), body,
            body.done ? { doneBy: 'user:ann', doneByLabel: 'Ann', doneAt: Date.now() } : {});
          if (method === 'POST') todos.items.push(item({ id: `td_${todos.items.length}`, ...body, createdBy: 'user:ann', createdByLabel: 'Ann', mine: true }));
          if (method === 'DELETE') todos.items = todos.items.filter((entry) => entry.id !== id);
          data = {};
        } else if (p.endsWith('/signal')) {
          requests.push({ method, path: p, body: JSON.parse(route.request().postData()) });
          data = {};
        } else if (p.endsWith('/attempts')) data = { intentId: 'i1', principalAttemptId: 't1', attempts: [record] };
        else if (p.endsWith('/merge-eligibility')) data = { eligible: true };
        else if (p.endsWith('/sessions')) data = {};
        else if (p.endsWith('/widgets')) data = [];
        else if (p.includes('/defaults/')) data = { task: { inherited: {} } };
        else if (p.includes('explanation-settings')) data = { effective: { enabled: false } };
        else if (p.endsWith('/credentials')) data = { credentials: [], task: { own: {}, enabled: [] } };
        else if (p.endsWith('/accounts')) data = { logins: [] };
        return route.fulfill({ json: data });
      }
      const file = path.join(root, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m,
        'window.todoTest = { S, openTask, refreshTask }; installLinkRouter(); bindKeys();');
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://todo.test/');
    await page.waitForFunction(() => window.todoTest);
    await page.evaluate(async (record) => {
      const { S, openTask } = window.todoTest;
      document.querySelector('#app').innerHTML = '<main id="main" style="height:860px;display:flex;flex-direction:column"></main>';
      S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
      S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
      await openTask('t1');
    }, record);
    const refresh = () => page.evaluate(() => window.todoTest.refreshTask());
    const shot = async (name, target = page.locator('#tp-rail')) => {
      if (!process.env.SCREENSHOT_DIR) return;
      fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
      await target.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, name) });
    };
    const card = page.locator('#task-todos');
    await card.waitFor();

    // The card heads the rail: "You" first, then "Agent"; done items folded.
    assert.match(await page.locator('#tp-rail .rail-inner > :first-child .rail-h').innerText(), /^To-do/);
    assert.deepEqual(await card.locator('.todo-gh').allInnerTexts(), ['You', 'Agent']);
    assert.deepEqual(await card.locator('.todo-group .todo-text').allInnerTexts(),
      ['Add the staging DNS record', 'Build the to-do card', 'Document it in the wiki']);
    assert.equal(await card.locator('#todo-done-toggle').innerText(), '1 done');
    assert.equal(await card.locator('.todo-done-list').count(), 0, 'done items are folded');
    assert.equal(await card.locator('#todo-alldone').count(), 0, 'nothing is done yet');
    await shot('todo-1-open-items.png', card);
    await card.locator('#todo-done-toggle').click();
    await card.locator('.todo-done-list .todo-text', { hasText: 'Read the replay wiki page' }).waitFor();
    assert.match(await card.locator('.todo-done-list .todo-item').getAttribute('title'), /^Added by Agent · Done by Agent, /);
    await card.locator('#todo-done-toggle').click();

    // Ticking: shown at once, sent as a PATCH.
    await card.locator('[data-todo-tick="dns"]').click();
    await page.waitForFunction(() => !document.querySelector('#task-todos .todo-group[data-owner="you"]'));
    assert.deepEqual(requests.at(-1), { method: 'PATCH', path: '/api/tasks/t1/todos/dns', body: { done: true } });
    assert.equal(await card.locator('#todo-done-toggle').innerText(), '2 done');

    // Adding: + opens one row; Enter saves and keeps it open for the next; the owner chip switches who does it.
    await card.locator('#todo-plus').click();
    const input = card.locator('#todo-new');
    await input.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'todo-new');
    await input.fill('Check the staging site');
    await card.locator('#todo-owner').click();
    await page.waitForFunction(() => document.getElementById('todo-owner')?.textContent === 'You');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'todo-new', 'the caret is back in the field');
    assert.equal(await card.locator('#todo-new').inputValue(), 'Check the staging site', 'switching owner keeps the text');
    await card.locator('#todo-new').press('Enter');
    await page.waitForFunction(() => /Check the staging site/.test(document.querySelector('#task-todos .todo-group[data-owner="you"]')?.textContent || ''));
    assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/tasks/t1/todos', body: { title: 'Check the staging site', owner: 'you' } });
    assert.equal(await card.locator('#todo-new').inputValue(), '');
    await card.locator('#todo-new').press('Escape');
    await card.locator('#todo-new').waitFor({ state: 'detached' });
    // One's own item can be deleted (in the overlay); the agent's cannot.
    await card.locator('[data-todo-open]', { hasText: 'Check the staging site' }).click();
    const overlay = page.locator('#todo-overlay');
    await overlay.waitFor();
    assert.equal(await overlay.locator('[data-todo-delete]').count(), 1);
    await overlay.locator('[data-todo-delete]').click();
    await page.waitForFunction(() => !/Check the staging site/.test(document.querySelector('#task-todos')?.textContent || ''));
    assert.equal(requests.at(-1).method, 'DELETE');
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });

    // The agent finishes; the task waits on this person's Review: one PR.
    for (const entry of todos.items) Object.assign(entry, { done: true, doneByLabel: entry.doneByLabel || 'Agent' });
    stage = reviewStage;
    todos = { ...todos, reviewsForYou: ['t1'] };
    await refresh();
    const confirm = card.locator('#todo-confirm');
    await confirm.waitFor();
    assert.equal(await confirm.innerText(), 'Confirm PR');
    assert.match(await card.locator('#todo-alldone').innerText(), /All done/);
    assert.equal(await card.locator('.todo-group').count(), 0);
    await shot('todo-2-all-done-one-pr.png', card);
    await confirm.click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Confirmed'));
    assert.deepEqual(requests.filter((r) => r.path.endsWith('/signal')), [{ method: 'POST', path: '/api/tasks/t1/signal', body: { signal: 'confirm' } }],
      'the same Confirm the footer sends');

    // Someone else's Review (an agent Reviewer deciding): All done, no button.
    stage = { ...reviewStage, waitingFor: { kind: 'confirm', detail: 'Reviewer is deciding' }, actions: reviewStage.actions.filter((a) => a.name !== 'confirm') };
    todos = { ...todos, reviewsForYou: [] };
    await refresh();
    await page.waitForFunction(() => !document.querySelector('#todo-confirm'));
    assert.equal((await card.locator('#todo-alldone').innerText()).trim(), 'All done');
    assert.equal(await card.locator('.todo-alldone-text').getAttribute('title'), 'Reviewer is deciding');
    await shot('todo-4-all-done-someone-else.png', card);

    // Several branches: the task's own proposal and two pull requests of their own.
    const branchPr = (id, checkout, number, lastView) => ({ id, title: `${checkout}: To-do card`, workflow: 'software-dev', lastView,
      pullRequest: { checkout, target: 'main', pr: { number, url: `https://github.com/o/${checkout}/pull/${number}`, state: 'open' } } });
    const humanReview = { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } };
    stage = reviewStage;
    extra = {
      checkouts: [...reviewStage.checkouts, { name: 'panagent', branch: 'tavya/t1', base: 'main', target: 'main' }, { name: 'wiki', branch: 'tavya/t1', base: 'main', target: 'main' }],
      shipments: [{ checkout: 'panagent', childTaskId: 'pr-pan', branch: 'tavya/pr-pan', fromBranch: 'tavya/t1', head: 'h', target: 'main', state: 'open', requestId: 'r1' },
        { checkout: 'wiki', childTaskId: 'pr-wiki', branch: 'tavya/pr-wiki', fromBranch: 'tavya/t1', head: 'h', target: 'main', state: 'open', requestId: 'r2' }],
      subTaskSummaries: [branchPr('pr-pan', 'panagent', 52, humanReview), branchPr('pr-wiki', 'wiki', 86, humanReview)],
    };
    todos = { ...todos, reviewsForYou: ['t1', 'pr-pan', 'pr-wiki'] };
    requests.length = 0;
    await refresh();
    await page.waitForFunction(() => document.querySelector('#todo-confirm')?.textContent === 'Confirm 3 PRs');
    assert.equal(await card.locator('#todo-prs').count(), 0, 'the list is folded');
    await card.locator('#todo-prs-toggle').click();
    await card.locator('#todo-prs').waitFor();
    assert.deepEqual(await card.locator('.todo-pr-name').allInnerTexts(), ['karmax', 'panagent', 'wiki']);
    assert.equal(await card.locator('[data-todo-confirm-one]').count(), 3);
    await shot('todo-3-all-done-several-prs.png', card);
    // One pull request on its own: its own Approve.
    await card.locator('[data-todo-confirm-one="pr-wiki"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-todo-target="pr-wiki"]'));
    assert.deepEqual(requests, [{ method: 'POST', path: '/api/tasks/pr-wiki/signal', body: { signal: 'confirm' } }]);
    assert.equal(await card.locator('#todo-confirm').innerText(), 'Confirm 2 PRs', 'an approved one is no longer counted');
    // The rest at once: the branch's Approve, then the task's Confirm.
    await card.locator('#todo-confirm').click();
    for (let i = 0; i < 100 && requests.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests.map((r) => r.path), ['/api/tasks/pr-wiki/signal', '/api/tasks/pr-pan/signal', '/api/tasks/t1/signal']);

    // A pull request that cannot be confirmed now (its landing needs attention): listed with why; the main button waits.
    await page.evaluate(() => { window.todoTest.S.prApprovals = {}; });
    extra = { ...extra, subTaskSummaries: [branchPr('pr-pan', 'panagent', 52, humanReview),
      branchPr('pr-wiki', 'wiki', 86, { stage: 'escalated', status: 'blocked', waitingFor: { kind: 'human', detail: 'CI failed: lint' } })] };
    await refresh();
    await page.waitForFunction(() => document.querySelector('#todo-confirm')?.disabled === true);
    assert.equal(await card.locator('.todo-confirm-wrap').getAttribute('title'), "Can't confirm yet:\nwiki: CI failed: lint");
    assert.equal(await card.locator('[data-todo-target="pr-wiki"] .chip').innerText(), 'Blocked');

    assert.deepEqual(errors, []);
    console.log('task to-do card browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
