// Real browser: a payment the merchant never charged (wiki features/payments §
// Payments that didn't go through). A decided spend's Status item still offers
// whoever may release it "No charge", which asks what happened and sends it
// as the reason to …/release; a spend its agent reported asks whether the card
// was charged, the agent's words under it, and offers "No charge" (its box
// already says "No charge on the statement": one Enter) and "Charged" (no
// prompt: DELETE …/failed). The console's own page, the gateway stubbed.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ owner: 'you', section: 'you', kind: 'spend', createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, unseen: true, ...over });

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const posted = [];
    const record = { id: 't1', projectId: 'p1', num: 1566, title: 'Pay the formation fee', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'active' } };
    const route = (id) => `/api/payments/requests/${id}`;
    const decided = item({ id: 'spend:sr1', requestId: 'sr1', title: 'Pay $165.00 at example.co.uk with “Company”?', done: true, status: 'done',
      doneBy: 'user:abhi', doneByLabel: 'Abhimanyu', doneAt: Date.now() - 60_000,
      actions: [{ label: 'No charge', route: { method: 'POST', path: `${route('sr1')}/release`, body: {} }, tip: 'Returns $165.00 to the task’s budget', reason: 'What did the statement show?' }] });
    const reported = item({ id: 'spend:sr2', requestId: 'sr2', title: 'Was “Company” charged $9.00 at fal.ai?', done: false, mayDecide: true,
      line: 'The agent says it failed: “3-D Secure failed”. Check your statement.',
      actions: [{ label: 'No charge', primary: true, route: { method: 'POST', path: `${route('sr2')}/release`, body: {} }, tip: 'Returns $9.00 to the task’s budget',
        reason: 'What did the statement show?', reasonInitial: 'No charge on the statement' },
        { label: 'Charged', route: { method: 'DELETE', path: `${route('sr2')}/failed` }, tip: 'Keeps it counted as spent' }] });
    const todos = { items: [decided, reported], reviewsForYou: [], unseen: 2 };
    const view = { taskId: 't1', num: 1566, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true, messages: [], stage: 'do', status: 'active', actions: [], todos };
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p.startsWith('/api/')) {
        let data = [];
        if (p === '/api/tasks/t1') data = view;
        else if (p.startsWith('/api/payments/requests/')) {
          posted.push({ method: route.request().method(), path: p, body: JSON.parse(route.request().postData() || '{}') });
          data = { status: 'reversed' };
        } else if (p.includes('/status')) data = {};
        else if (p.endsWith('/attempts')) data = { intentId: 'i1', principalAttemptId: 't1', attempts: [record] };
        else if (p.endsWith('/merge-eligibility')) data = { eligible: true };
        else if (p.endsWith('/sessions')) data = {};
        else if (p.includes('/defaults/')) data = { task: { inherited: {} } };
        else if (p.includes('explanation-settings')) data = { effective: { enabled: false } };
        else if (p.endsWith('/credentials')) data = { credentials: [], task: { own: {}, enabled: [] } };
        else if (p.endsWith('/accounts')) data = { logins: [] };
        return route.fulfill({ json: data });
      }
      const file = path.join(root, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, 'window.releaseTest = { S, openTask }; installLinkRouter(); bindKeys();');
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://release.test/');
    await page.waitForFunction(() => window.releaseTest);
    await page.evaluate(async (record) => {
      const { S, openTask } = window.releaseTest;
      document.querySelector('#app').innerHTML = '<main id="main" style="height:860px;display:flex;flex-direction:column"></main>';
      S.user = { id: 'abhi' }; S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
      S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
      await openTask('t1');
    }, record);
    const card = page.locator('#task-status');
    await card.waitFor();

    // The decided payment: No charge asks what happened; Cancel sends nothing, an answer is the reason.
    // A decided item folds under "1 done"; opened, it still offers No charge.
    await card.locator('[data-status-fold="seen:you"]').click();
    await card.locator('[data-todo-open="spend:sr1"]').click();
    const decidedRow = page.locator('.todo-ov-item[data-todo-id="spend:sr1"]').last();
    const voidButton = decidedRow.locator('[data-todo-action="0"]');
    assert.equal((await voidButton.textContent()).trim(), 'No charge');
    await voidButton.click();
    const prompt = page.locator('dialog.text-prompt');
    await prompt.waitFor();
    assert.match(await prompt.getAttribute('aria-label'), /What did the statement show\?/);
    await prompt.locator('button[type="button"]', { hasText: 'Cancel' }).click();
    await page.waitForTimeout(200);
    assert.deepEqual(posted, [], 'a cancelled prompt releases nothing');
    await page.locator('.todo-ov-item[data-todo-id="spend:sr1"] [data-todo-action="0"]').last().click();
    await prompt.waitFor();
    await prompt.locator('.text-prompt-value').fill('3-D Secure cancelled; no charge on the statement');
    await prompt.locator('button[value="submit"]').click();
    await page.waitForFunction(() => document.querySelectorAll('dialog.text-prompt[open]').length === 0);
    await new Promise((done) => setTimeout(done, 300));
    assert.deepEqual(posted.shift(), { method: 'POST', path: '/api/payments/requests/sr1/release', body: { reason: '3-D Secure cancelled; no charge on the statement' } });

    // The reported one: its question, the agent's words under it; No charge's box already holds the usual answer.
    await page.locator('[data-todo-toggle="spend:sr2"]').click();
    const reportedRow = page.locator('.todo-ov-item[data-todo-id="spend:sr2"]').last();
    assert.equal((await reportedRow.locator('.ask-line').first().textContent()).trim(), 'The agent says it failed: “3-D Secure failed”. Check your statement.');
    const labels = await reportedRow.locator('[data-todo-action]').allTextContents();
    assert.deepEqual(labels.map((label) => label.trim()), ['No charge', 'Charged']);
    assert.equal(await reportedRow.locator('[data-todo-action="0"]').getAttribute('title'), 'Returns $9.00 to the task’s budget');
    await reportedRow.locator('[data-todo-action="0"]').click();
    await prompt.waitFor();
    assert.equal(await prompt.locator('.text-prompt-value').inputValue(), 'No charge on the statement');
    await prompt.locator('button[value="submit"]').click();
    for (let i = 0; i < 30 && !posted.length; i++) await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(posted.shift(), { method: 'POST', path: '/api/payments/requests/sr2/release', body: { reason: 'No charge on the statement' } });
    // "Charged" keeps it, with no prompt.
    await reportedRow.locator('[data-todo-action="1"]').click();
    for (let i = 0; i < 30 && !posted.length; i++) await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(posted.shift(), { method: 'DELETE', path: '/api/payments/requests/sr2/failed', body: {} });
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, 'spend-release.png') });
    assert.deepEqual(errors, []);
    console.log('spend-release.browser: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
