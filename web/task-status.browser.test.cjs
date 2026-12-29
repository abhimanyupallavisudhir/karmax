// Real browser: a task's Status card (wiki features/task-status). The Now
// line; Needs you, Answers, Info and Agent's work, headings only; work by its
// status; what is new to the reader, marked seen one by one or a section at a
// time, folded under "N seen", the Archive; ticking a step; the message an
// item came from, and its "In Status" link back. Once nothing is open and a
// Review waits on the reader, the card's "All done — Finish" runs the
// Review's own Finish: the task's signal for one proposal, each pull
// request's Approve for several branches; someone else's Review shows "All
// done" with no button.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ section: 'work', owner: over.section === 'you' ? 'you' : 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
const DAY = 24 * 3600 * 1000;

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
      messages: [{ id: 'm0', role: 'user', text: 'Turn the to-do card into a Status card. Why does the CEO card look old?', ts: Date.now() - 3600000 },
        { id: 'm1', role: 'agent', text: 'On it. The CEO card is the same component: its items just never showed what changed.', ts: Date.now() - 1800000 }],
    };
    const doStage = { stage: 'do', status: 'active', agentTurn: { turnId: 'turn1', role: 'do', state: 'running' },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] };
    const reviewStage = { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] },
      actions: [{ name: 'confirm', kind: 'signal', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }],
      checkouts: [{ name: 'karmax', branch: 'tavya/t1', base: 'master', target: 'master', pr: { repo: 'karmax', slug: 'o/karmax', number: 991, url: 'https://github.com/o/karmax/pull/991', state: 'open' } }] };
    let todos = { items: [
      item({ id: 'dns', title: 'Add the staging DNS record', section: 'you', body: 'At your registrar: `TXT _verify abc`.' }),
      item({ id: 'why-old', title: 'Why does the CEO card look old?', section: 'answers', body: 'Same component; its items never changed look.', unseen: true, updated: true, from: { messageId: 'm1', at: Date.now() - 1800000 } }),
      item({ id: 'design', title: 'Status card design', section: 'info', body: 'Now line, four sections.', seenAt: Date.now() - DAY }),
      item({ id: 'tradeoffs', title: 'Seen is per person', section: 'info', group: 'Trade-offs', unseen: true }),
      item({ id: 'card', title: 'Status card', status: 'working' }),
      item({ id: 'deploy', title: 'Deploy to staging', status: 'blocked', note: 'Waits on the DNS record', waitsOn: 'dns' }),
      item({ id: 'docs', title: 'Document it in the wiki', status: 'todo' }),
      item({ id: 'replay', title: 'Run the replay tests', status: 'done', done: true, doneBy: 'agent', doneByLabel: 'Agent', doneAt: Date.now() - 600000, unseen: true }),
      item({ id: 'old', title: 'Read the old to-do code', status: 'done', done: true, seenAt: Date.now() - 20 * DAY, archived: true }),
    ], reviewsForYou: [], unseen: 3, now: { text: 'Writing the overlay', at: Date.now(), state: 'do/active/' } };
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
        else if (p.startsWith('/api/tasks/') && p.includes('/status')) {
          const body = route.request().postData() ? JSON.parse(route.request().postData()) : undefined;
          requests.push({ method, path: p, body });
          const id = decodeURIComponent(p.split('/status/')[1] || '');
          if (id === 'seen') {
            for (const seen of body.ids) Object.assign(todos.items.find((entry) => entry.id === seen), body.seen === false ? { unseen: true, seenAt: undefined } : { unseen: false, updated: false, seenAt: Date.now() });
          } else if (method === 'PATCH') Object.assign(todos.items.find((entry) => entry.id === id), body,
            body.done ? { doneBy: 'user:ann', doneByLabel: 'Ann', doneAt: Date.now() } : {});
          else if (method === 'POST' && !id) todos.items.push(item({ id: `td_${todos.items.length}`, ...body, createdBy: 'user:ann', createdByLabel: 'Ann', mine: true }));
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
    const card = page.locator('#task-status');
    await card.waitFor();

    // The card heads the rail: its Now line, then its sections, headings only.
    assert.match(await page.locator('#tp-rail .rail-inner > :first-child .rail-h').innerText(), /^Status/);
    assert.equal(await card.locator('.status-now').innerText(), 'Writing the overlay', 'the agent\'s own line, while the task is as it was');
    assert.equal(await card.locator('.status-now').getAttribute('data-tone'), 'working');
    assert.equal(await card.locator('.status-new').innerText(), '3');
    assert.deepEqual(await card.locator('.status-sh > span:first-child').allInnerTexts(), ['Needs you', 'Answers', 'Info', "Agent's work"]);
    assert.deepEqual(await card.locator('.status-sec[data-section="work"] > .todo-list .todo-text').allInnerTexts(),
      ['Status card', 'Deploy to staging', 'Document it in the wiki', 'Run the replay tests']);
    assert.deepEqual(await card.locator('.status-sec[data-section="work"] > .todo-list .status-glyph').evaluateAll((els) => els.map((el) => el.title)),
      ['Working', 'Blocked', 'Not started', 'Done']);
    assert.equal(await card.locator('[data-todo-id="deploy"] .status-note').innerText(), 'Waits on the DNS record');
    assert.equal(await card.locator('[data-todo-id="why-old"] .status-tag.updated').innerText(), 'Updated');
    assert.equal(await card.locator('.todo-item .todo-md').count(), 0, 'no bodies in the sidebar');
    // Only what is new to the reader and finished can be seen: not open work, not steps.
    assert.deepEqual(await card.locator('[data-status-seen]').evaluateAll((els) => els.map((el) => el.dataset.statusSeen)), ['why-old', 'tradeoffs', 'replay']);
    // Seen ones are folded, the Archive below.
    assert.equal(await card.locator('[data-status-fold="seen:info"]').innerText(), '1 seen');
    assert.equal(await card.locator('[data-status-fold="archive"]').innerText(), 'Archive 1');
    await shot('status-1-card.png', card);
    await card.locator('[data-status-fold="seen:info"]').click();
    await card.locator('.todo-done-list .todo-text', { hasText: 'Status card design' }).waitFor();
    assert.match(await card.locator('.todo-done-list .todo-item').first().getAttribute('title'), /^Added by Agent · Seen /);
    assert.equal(await card.locator('.todo-done-list .todo-item.done').count(), 1, 'seen items are crossed out');
    await shot('status-2-seen-fold.png', card);
    await card.locator('[data-status-fold="seen:info"]').click();

    // The message an item came from links to it.
    const back = page.locator('.msg-status-link[data-status-item="why-old"]');
    await back.waitFor();
    assert.equal(await back.innerText(), 'In Status');

    // Mark as seen: one, then a whole section.
    await card.locator('[data-status-seen="replay"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-status-seen="replay"]'));
    assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/tasks/t1/status/seen', body: { ids: ['replay'], seen: true } });
    await card.locator('[data-status-seen-all="info"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-status-seen-all="info"]'));
    assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/tasks/t1/status/seen', body: { ids: ['tradeoffs'], seen: true } });
    assert.equal(await card.locator('[data-status-fold="seen:info"]').innerText(), '2 seen');

    // Ticking a step: shown at once, sent as a PATCH.
    await card.locator('[data-todo-tick="dns"]').click();
    await page.waitForFunction(() => document.querySelector('#task-status [data-status-fold="seen:you"]')?.textContent === '1 done');
    assert.deepEqual(requests.at(-1), { method: 'PATCH', path: '/api/tasks/t1/status/dns', body: { done: true } });

    // + opens the Status tab with a new item's fields, for the agent's work by default.
    await card.locator('#todo-plus').click();
    await page.waitForFunction(() => document.getElementById('tp-body')?.dataset.tab === 'status');
    const pane = page.locator('#status-tab');
    await pane.locator('[data-todo-editor="add"] [data-todo-field="title"]').waitFor();
    assert.equal(await pane.locator('[data-todo-add-section]').innerText(), "Agent's work");
    await pane.locator('[data-todo-add-section]').click();
    await page.waitForFunction(() => document.querySelector('[data-todo-add-section]')?.textContent === 'Info');
    await pane.locator('[data-todo-editor="add"] [data-todo-field="title"]').fill('Check the staging site');
    await pane.locator('[data-todo-editor="add"] [data-todo-field="title"]').press('Enter');
    await page.waitForFunction(() => /Check the staging site/.test([...document.querySelectorAll('#status-tab .todo-ov-item[data-section="info"]')].map((el) => el.textContent).join(' ')));
    assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/tasks/t1/status', body: { title: 'Check the staging site', section: 'info' } });
    // One's own item can be deleted; the agent's cannot.
    await pane.locator('[data-todo-toggle]', { hasText: 'Check the staging site' }).click();
    assert.equal(await pane.locator('[data-todo-delete]').count(), 1);
    await pane.locator('[data-todo-delete]').click();
    await page.waitForFunction(() => !/Check the staging site/.test(document.querySelector('#status-tab')?.textContent || ''));
    assert.equal(requests.at(-1).method, 'DELETE');
    await page.locator('[data-tasktab="checkin"]').click();
    await pane.waitFor({ state: 'detached' });
    await card.waitFor();

    // The Now line says the task's state once it is no longer what the agent wrote it in.
    stage = { ...doStage, status: 'waiting', agentTurn: undefined, waitingFor: { kind: 'job', summary: 'Waiting for tests until 15:20' } };
    await refresh();
    await page.waitForFunction(() => document.querySelector('#task-status .status-now')?.textContent.trim() === 'Waiting for tests until 15:20');
    stage = doStage;
    await refresh();

    // The agent finishes; the task waits on this person's Review: one PR.
    for (const entry of todos.items) Object.assign(entry, entry.section === 'work' ? { status: 'done', done: true, doneByLabel: entry.doneByLabel || 'Agent' } : entry.section === 'you' ? { done: true } : {});
    stage = reviewStage;
    todos = { ...todos, reviewsForYou: ['t1'] };
    await refresh();
    const confirm = card.locator('#todo-confirm');
    await confirm.waitFor();
    assert.equal(await confirm.innerText(), 'Finish');
    assert.equal(await confirm.getAttribute('title'), 'Approve and merge the PR', 'what Finish does, on hover');
    assert.match(await card.locator('#todo-alldone').innerText(), /All done/);
    await shot('status-3-all-done-one-pr.png', card);
    await confirm.click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Finished'));
    assert.deepEqual(requests.filter((r) => r.path.endsWith('/signal')), [{ method: 'POST', path: '/api/tasks/t1/signal', body: { signal: 'confirm' } }],
      'the same Finish the footer sends');

    // Someone else's Review (an agent Reviewer deciding): All done, no button.
    stage = { ...reviewStage, waitingFor: { kind: 'confirm', detail: 'Reviewer is deciding' }, actions: reviewStage.actions.filter((a) => a.name !== 'confirm') };
    todos = { ...todos, reviewsForYou: [] };
    await refresh();
    await page.waitForFunction(() => !document.querySelector('#todo-confirm'));
    assert.equal((await card.locator('#todo-alldone').innerText()).trim(), 'All done');
    assert.equal(await card.locator('.todo-alldone-text').getAttribute('title'), 'Reviewer is deciding');
    await shot('status-5-all-done-someone-else.png', card);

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
    await page.waitForFunction(() => document.querySelector('#todo-confirm')?.title === 'Approve and merge the 3 PRs');
    assert.equal(await card.locator('#todo-confirm').innerText(), 'Finish');
    assert.equal(await card.locator('#todo-prs').count(), 0, 'the list is folded');
    await card.locator('#todo-prs-toggle').click();
    await card.locator('#todo-prs').waitFor();
    assert.deepEqual(await card.locator('.todo-pr-name').allInnerTexts(), ['karmax', 'panagent', 'wiki']);
    assert.equal(await card.locator('[data-todo-confirm-one]').count(), 3);
    await shot('status-4-all-done-several-prs.png', card);
    // One pull request on its own: its own Approve.
    await card.locator('[data-todo-confirm-one="pr-wiki"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-todo-target="pr-wiki"]'));
    assert.deepEqual(requests, [{ method: 'POST', path: '/api/tasks/pr-wiki/signal', body: { signal: 'confirm' } }]);
    assert.equal(await card.locator('#todo-confirm').getAttribute('title'), 'Approve and merge the 2 PRs', 'an approved one is no longer counted');
    // The rest at once: the branch's Approve, then the task's Finish.
    await card.locator('#todo-confirm').click();
    for (let i = 0; i < 100 && requests.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests.map((r) => r.path), ['/api/tasks/pr-wiki/signal', '/api/tasks/pr-pan/signal', '/api/tasks/t1/signal']);

    // A pull request that cannot be finished now (its landing needs attention): listed with why; the main button waits.
    await page.evaluate(() => { window.todoTest.S.prApprovals = {}; });
    extra = { ...extra, subTaskSummaries: [branchPr('pr-pan', 'panagent', 52, humanReview),
      branchPr('pr-wiki', 'wiki', 86, { stage: 'escalated', status: 'blocked', waitingFor: { kind: 'human', detail: 'CI failed: lint' } })] };
    await refresh();
    await page.waitForFunction(() => document.querySelector('#todo-confirm')?.disabled === true);
    assert.equal(await card.locator('.todo-confirm-wrap').getAttribute('title'), "Can't finish yet:\nwiki: CI failed: lint");
    assert.equal(await card.locator('[data-todo-target="pr-wiki"] .chip').innerText(), 'Blocked');

    assert.deepEqual(errors, []);
    console.log('task Status card browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
