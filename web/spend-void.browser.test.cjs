// Real browser: a payment that didn't go through (wiki features/payments §
// Payments that didn't go through). A decided spend's Status item still offers
// its decider Void, which asks what happened and sends it as the reason; a
// spend its agent reported offers Void and "It went through" (no prompt,
// {charged: true}). The console's own page, the gateway stubbed.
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
    const route = (id) => `/api/payments/requests/${id}/void`;
    const decided = item({ id: 'spend:sr1', requestId: 'sr1', title: 'Pay $165.00 at example.co.uk with “Company”?', done: true, status: 'done',
      doneBy: 'user:abhi', doneByLabel: 'Abhimanyu', doneAt: Date.now() - 60_000,
      actions: [{ label: 'Void', route: { method: 'POST', path: route('sr1'), body: {} }, tip: 'It didn’t go through', reason: 'What happened?' }] });
    const reported = item({ id: 'spend:sr2', requestId: 'sr2', title: 'It didn’t go through: void $9.00 with “Company”?', done: false, mayDecide: true,
      body: 'The agent reports: “3-D Secure failed”.',
      actions: [{ label: 'Void', primary: true, route: { method: 'POST', path: route('sr2'), body: {} }, reason: 'Why? The agent said: 3-D Secure failed' },
        { label: 'It went through', route: { method: 'POST', path: route('sr2'), body: { charged: true } } }] });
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
          posted.push({ path: p, body: JSON.parse(route.request().postData() || '{}') });
          data = { status: 'voided' };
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
      if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, 'window.voidTest = { S, openTask }; installLinkRouter(); bindKeys();');
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://void.test/');
    await page.waitForFunction(() => window.voidTest);
    await page.evaluate(async (record) => {
      const { S, openTask } = window.voidTest;
      document.querySelector('#app').innerHTML = '<main id="main" style="height:860px;display:flex;flex-direction:column"></main>';
      S.user = { id: 'abhi' }; S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
      S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
      await openTask('t1');
    }, record);
    const card = page.locator('#task-status');
    await card.waitFor();

    // The decided payment: Void asks what happened; Cancel sends nothing, an answer is the reason.
    // A decided item folds under "1 done"; opened, it still offers Void.
    await card.locator('[data-status-fold="seen:you"]').click();
    await card.locator('[data-todo-open="spend:sr1"]').click();
    const decidedRow = page.locator('.todo-ov-item[data-todo-id="spend:sr1"]').last();
    const voidButton = decidedRow.locator('[data-todo-action="0"]');
    assert.equal((await voidButton.textContent()).trim(), 'Void');
    await voidButton.click();
    const prompt = page.locator('dialog.text-prompt');
    await prompt.waitFor();
    assert.match(await prompt.getAttribute('aria-label'), /What happened\?/);
    await prompt.locator('button[type="button"]', { hasText: 'Cancel' }).click();
    await page.waitForTimeout(200);
    assert.deepEqual(posted, [], 'a cancelled prompt voids nothing');
    await page.locator('.todo-ov-item[data-todo-id="spend:sr1"] [data-todo-action="0"]').last().click();
    await prompt.waitFor();
    await prompt.locator('.text-prompt-value').fill('3-D Secure cancelled; no charge on the statement');
    await prompt.locator('button[value="submit"]').click();
    await page.waitForFunction(() => document.querySelectorAll('dialog.text-prompt[open]').length === 0);
    await new Promise((done) => setTimeout(done, 300));
    assert.deepEqual(posted.shift(), { path: '/api/payments/requests/sr1/void', body: { reason: '3-D Secure cancelled; no charge on the statement' } });

    // The reported one: "It went through" keeps it, with no prompt.
    await page.locator('[data-todo-toggle="spend:sr2"]').click();
    const reportedRow = page.locator('.todo-ov-item[data-todo-id="spend:sr2"]').last();
    const labels = await reportedRow.locator('[data-todo-action]').allTextContents();
    assert.deepEqual(labels.map((label) => label.trim()), ['Void', 'It went through']);
    await reportedRow.locator('[data-todo-action="1"]').click();
    for (let i = 0; i < 30 && !posted.length; i++) await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(posted.shift(), { path: '/api/payments/requests/sr2/void', body: { charged: true } });
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, 'spend-void.png') });
    assert.deepEqual(errors, []);
    console.log('spend-void.browser: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
