// Real browser: a task's to-do list v2 (wiki features/task-todos). The rail's
// card shows titles only, what the task waits on from people first ("You":
// questions and requests, read from the asks themselves), then the agent's.
// Clicking one opens the whole list in an overlay with it expanded: its
// markdown (sanitised), a form answered in place, ticking, adding, editing,
// dragging to reorder, the keyboard, Ignore / Not now; a full-screen sheet on
// a phone. Waiting cards in the conversation get the same ✕.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, ...over });
const HOWTO = [
  'In [Google Cloud → Credentials](https://console.cloud.google.com/apis/credentials), open the **tavya-staging** OAuth client and add:',
  '',
  '```',
  'https://staging.tavya.io/oauth/google/callback',
  '```',
  '',
  '1. Save.',
  '2. Tick this when it is done.',
].join('\n');
// What a body must never do: run a script, carry a handler, link to javascript:.
const HOSTILE = 'Logs:\n\n<script>window.__xss = 1</script><img src="x" onerror="window.__xss = 2"> [a link](javascript:window.__xss=3) **bold**';

function fixture() {
  return { items: [
    item({ id: 'question:wait', kind: 'question', owner: 'you', title: 'Reminder: Apple and Google take days to verify you', createdBy: 'system:asks',
      body: 'Start the **Apple** and **Google** developer sign-ups now; I carry on with the rest meanwhile.', wait: true, mayDecide: true,
      dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/todos/question%3Await/dismiss' }, path: '/personal/tavya/tasks/1120' }),
    item({ id: 'form:m2:0', kind: 'question', owner: 'you', title: 'Which region should staging use?', createdBy: 'system:asks', messageId: 'm2',
      body: 'I need it to create the database.', form: '{"label": "Which region should staging use?", "options": ["eu-west", "us-east"]}', mayDecide: true,
      dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/todos/form%3Am2%3A0/dismiss' }, path: '/personal/tavya/tasks/1120' }),
    item({ id: 'permission:preq1', kind: 'permission', owner: 'you', title: 'Allow github:actions:write', createdBy: 'system:asks', requestId: 'preq1',
      body: 'To re-run the failed deploy workflow.', mayDecide: false, waitingOn: 'Grace Admin', dismiss: 'ignore',
      dismissRoute: { method: 'POST', path: '/api/permission-requests/preq1/resolve?organizationId=o1', body: { action: 'dismiss' } }, path: '/personal/tavya/tasks/1120' }),
    item({ id: 'redirect', owner: 'you', title: 'Add the redirect URI in Google Cloud', body: HOWTO, position: 1 }),
    ...Array.from({ length: 14 }, (_, i) => item({ id: `a${i + 1}`, title: ['Build the to-do overlay', 'Render bodies as markdown', 'Answer forms in place',
      'Drag to reorder', 'Keyboard: arrows, Enter, Space, Esc', 'Full-screen sheet on phones', 'Ignore and Not now', 'API: title and body',
      'CLI: tavya todo --body', 'Migrate long items', 'Tests that fail on the old code', 'Screenshots', 'Wiki page', 'Open the PR'][i], position: i + 2 })),
    item({ id: 'hostile', title: 'Attach the deploy logs', body: HOSTILE, done: true, doneBy: 'agent', doneByLabel: 'Agent', doneAt: Date.now() - 300000, position: 19 }),
    item({ id: 'plan', title: 'Read the #1085 wiki page', done: true, doneBy: 'agent', doneByLabel: 'Agent', doneAt: Date.now() - 600000, position: 20 }),
  ], reviewsForYou: [] };
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (dialog) => { errors.push(`dialog: ${dialog.message()}`); dialog.dismiss(); });
    const requests = [];
    const record = { id: 't1', projectId: 'p1', num: 1120, title: 'To-do v2', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'waiting' } };
    const base = {
      taskId: 't1', num: 1120, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', reason: 'input', detail: 'Reminder: Apple and Google take days to verify you. Start both sign-ups now.', until: Date.now() + 3600000 },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }],
      messages: [{ id: 'm0', role: 'user', text: 'Ship the to-do v2', ts: 1 },
        { id: 'm2', role: 'agent', text: 'I need it to create the database.\n\n```form\n{"label": "Which region should staging use?", "options": ["eu-west", "us-east"]}\n```', ts: 2 }],
    };
    let todos = fixture();
    const view = () => ({ ...base, todos });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      const method = route.request().method();
      if (p.startsWith('/api/')) {
        let data = [];
        const body = route.request().postData() ? JSON.parse(route.request().postData()) : undefined;
        if (p === '/api/tasks/t1') data = view();
        else if (p.startsWith('/api/tasks/t1/todos') || p.startsWith('/api/permission-requests/')) {
          requests.push({ method, path: p + url.search, body });
          const id = decodeURIComponent(p.split('/todos/')[1] || '').replace(/\/dismiss$/, '');
          if (p.endsWith('/dismiss')) Object.assign(todos.items.find((entry) => entry.id === id), { dismissed: { by: 'user:ann', byLabel: 'Ann', at: Date.now() } });
          else if (method === 'PATCH') Object.assign(todos.items.find((entry) => entry.id === id), body,
            body.done ? { doneBy: 'user:ann', doneByLabel: 'Ann', doneAt: Date.now() } : {});
          else if (method === 'POST' && !id) todos.items.push(item({ id: `td_${todos.items.length}`, ...body, createdBy: 'user:ann', createdByLabel: 'Ann', mine: true, createdAt: Date.now() }));
          else if (method === 'PUT') body.order.forEach((oid, index) => { todos.items.find((entry) => entry.id === oid).position = index + 1; });
          data = method === 'PUT' ? todos : {};
        } else if (p.endsWith('/signal') || p.endsWith('/messages')) {
          requests.push({ method, path: p, body });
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
    const boot = async (target) => {
      await target.goto('http://todo.test/');
      await target.waitForFunction(() => window.todoTest);
      await target.evaluate(async (record) => {
        const { S, openTask } = window.todoTest;
        document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
        S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
        S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
        S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
        await openTask('t1');
      }, record);
    };
    await boot(page);
    const shotDir = process.env.SCREENSHOT_DIR;
    const shot = async (name, target) => {
      if (!shotDir) return;
      fs.mkdirSync(shotDir, { recursive: true });
      await target.screenshot({ path: path.join(shotDir, name) });
    };
    const card = page.locator('#task-todos');
    await card.waitFor();

    // The card: titles only, "You" first — what the task waits on, then the steps — then "Agent"; done folded.
    assert.deepEqual(await card.locator('.todo-gh').allInnerTexts(), ['You', 'Agent']);
    assert.deepEqual((await card.locator('.todo-group[data-owner="you"] .todo-text').allInnerTexts()).slice(0, 4),
      ['Reminder: Apple and Google take days to verify you', 'Which region should staging use?', 'Allow github:actions:write', 'Add the redirect URI in Google Cloud']);
    assert.equal(await card.locator('.todo-md').count(), 0, 'no bodies in the card');
    assert.equal(await card.locator('#todo-done-toggle').innerText(), '2 done');
    // A request someone else decides: muted, whom it waits on in its tooltip; no checkbox for a derived item.
    const waiting = card.locator('.todo-item[data-todo-id="permission:preq1"]');
    assert.match(await waiting.getAttribute('class'), /\bmuted\b/);
    assert.match(await waiting.getAttribute('title'), /Waiting on Grace Admin/);
    assert.equal(await waiting.locator('input[type=checkbox]').count(), 0);
    assert.equal(await waiting.locator('.todo-kind').getAttribute('title'), 'Permission request');
    // An agent's step for a person is ticked with "I did it".
    assert.equal(await card.locator('[data-todo-tick="redirect"]').getAttribute('title'), 'I did it');
    await page.locator('#tp-rail').evaluate((el) => { el.scrollTop = 0; });
    await shot('sidebar-card.png', page.locator('#tp-rail'));

    // Clicking an item opens the overlay on it: that item expanded, focused, in view.
    await card.locator('[data-todo-open="a14"]').click();
    const overlay = page.locator('#todo-overlay');
    await overlay.waitFor();
    const last = overlay.locator('.todo-ov-item[data-todo-id="a14"]');
    assert.equal(await last.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.todoId), 'a14');
    const inView = await page.evaluate(() => {
      const list = document.getElementById('todo-ov-list').getBoundingClientRect();
      const row = document.querySelector('.todo-ov-item[data-todo-id="a14"]').getBoundingClientRect();
      return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
    });
    assert.ok(inView, 'the clicked item is scrolled into view');
    assert.equal(await overlay.locator('.todo-ov-item[aria-expanded="true"]').count(), 1, 'only that one is expanded');
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });

    // Its body is markdown, rendered and sanitised: list, code, a link; no script runs, no handler, no javascript: link.
    await card.locator('[data-todo-open="redirect"]').click();
    await overlay.waitFor();
    const md = overlay.locator('.todo-ov-item[data-todo-id="redirect"] .todo-md');
    await md.waitFor();
    assert.equal(await md.locator('ol li').count(), 2);
    assert.match(await md.locator('pre').innerText(), /staging\.tavya\.io\/oauth\/google\/callback/);
    assert.equal(await md.locator('a[href^="https://console.cloud.google.com"]').count(), 1);
    // A hostile body: drawn as text, nothing runs.
    await overlay.locator('#todo-ov-done').click();
    await overlay.locator('[data-todo-toggle="hostile"]').click();
    const hostile = overlay.locator('.todo-ov-item[data-todo-id="hostile"] .todo-md');
    await hostile.locator('strong', { hasText: 'bold' }).waitFor();
    assert.equal(await overlay.locator('script').count(), 0);
    assert.equal(await overlay.locator('[onerror]').count(), 0);
    assert.equal(await overlay.locator('a[href^="javascript:"]').count(), 0);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'nothing in a body runs');
    await overlay.locator('[data-todo-toggle="hostile"]').click();
    await overlay.locator('#todo-ov-done').click();
    // Not one's own: no Edit/Delete; it says who added it.
    assert.equal(await overlay.locator('[data-todo-edit="redirect"]').count(), 0);
    assert.match(await overlay.locator('.todo-ov-item[data-todo-id="redirect"] .todo-meta').innerText(), /Added by Agent/);

    // A form the agent asked is answered in place, exactly as in the conversation.
    await overlay.locator('[data-todo-toggle="form:m2:0"]').click();
    const form = overlay.locator('.todo-ov-item[data-todo-id="form:m2:0"] form.ask-form.live');
    await form.waitFor();
    if (shotDir) await shot('overlay-desktop.png', page);
    await form.getByRole('button', { name: 'eu-west' }).click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Sent'));
    const reply = requests.find((r) => r.path.endsWith('/signal') || r.path.endsWith('/messages'));
    assert.ok(reply, 'the answer was sent');
    assert.equal(reply.body.text, 'eu-west');

    // A request someone else decides: Waiting on, no ✕, no action.
    await overlay.locator('[data-todo-toggle="permission:preq1"]').click();
    const preq = overlay.locator('.todo-ov-item[data-todo-id="permission:preq1"]');
    assert.match(await preq.locator('.todo-detail').innerText(), /Waiting on Grace Admin/);
    assert.equal(await preq.locator('[data-todo-dismiss]').count(), 0);
    assert.equal(await preq.locator('[data-todo-go]').count(), 0);

    // Not now on a question: the route the server named, then it folds as "Not now".
    const notNow = overlay.locator('[data-todo-dismiss="question:wait"]');
    assert.match(await notNow.getAttribute('title'), /^Not now: /);
    requests.length = 0;
    await notNow.click();
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list .todo-ov-item[data-todo-id="question:wait"]'));
    assert.deepEqual(requests[0], { method: 'POST', path: '/api/tasks/t1/todos/question%3Await/dismiss', body: {} });
    await page.waitForFunction(() => document.getElementById('todo-done-toggle')?.textContent === '3 done');

    // Keyboard: ↑/↓ move, Enter opens, Space ticks, Alt+↑ moves an item; Esc closes.
    await overlay.locator('.todo-ov-item[data-todo-id="a1"]').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.todoId), 'a2');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.todoId), 'a1');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.todo-ov-item[data-todo-id="a1"]')?.getAttribute('aria-expanded') === 'true');
    requests.length = 0;
    await page.keyboard.press(' ');
    // Done items are hidden: it goes, and the next one has the focus.
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list .todo-ov-item[data-todo-id="a1"]'));
    assert.deepEqual(requests[0], { method: 'PATCH', path: '/api/tasks/t1/todos/a1', body: { done: true } });
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.todoId), 'a2', 'focus moves to the next item');

    // Drag to reorder: a4 by its grip onto a2 (before it); the order is saved and the card follows.
    requests.length = 0;
    const grip = overlay.locator('.todo-ov-item[data-todo-id="a4"] .todo-grip');
    const onto = overlay.locator('.todo-ov-item[data-todo-id="a2"] .todo-ov-row');
    await grip.hover();
    await grip.dragTo(onto, { targetPosition: { x: 40, y: 3 } });
    await page.waitForFunction(() => document.querySelector('#todo-ov-list .todo-ov-item[data-owner="agent"]:not(.done)')?.dataset.todoId === 'a4');
    const put = requests.find((r) => r.method === 'PUT');
    assert.ok(put, 'the new order was saved');
    assert.deepEqual(put.body.order.slice(0, 3), ['redirect', 'a4', 'a2']);
    assert.ok(!put.body.order.some((id) => id.includes(':')), 'derived items keep their place');
    await page.waitForFunction(() => [...document.querySelectorAll('#task-todos .todo-group[data-owner="agent"] .todo-text')].slice(0, 2).map((el) => el.textContent).join('|')
      === 'Drag to reorder|Render bodies as markdown');
    // …and with the keyboard: Alt+↓ moves the focused item one down.
    await overlay.locator('.todo-ov-item[data-todo-id="a4"]').focus();
    requests.length = 0;
    await page.keyboard.press('Alt+ArrowDown');
    await page.waitForFunction(() => [...document.querySelectorAll('#todo-ov-list .todo-ov-item[data-owner="agent"]:not(.done)')].map((el) => el.dataset.todoId).slice(0, 2).join() === 'a2,a4');
    assert.deepEqual(requests.find((r) => r.method === 'PUT').body.order.slice(0, 3), ['redirect', 'a2', 'a4']);

    // Add with a body (Write/Preview), then edit one's own title and body.
    await overlay.locator('#todo-ov-add').click();
    const add = overlay.locator('[data-todo-editor="add"]');
    await add.locator('[data-todo-field="title"]').fill('Check the staging site');
    await add.locator('[data-todo-field="body"]').fill('Open **staging** and sign in.');
    await add.locator('[data-todo-preview="1"]').click();
    await add.locator('.todo-preview strong', { hasText: 'staging' }).waitFor();
    await add.locator('[data-todo-add-owner]').click();
    requests.length = 0;
    await add.locator('[data-todo-save]').click();
    await page.waitForFunction(() => /Check the staging site/.test(document.querySelector('#task-todos .todo-group[data-owner="you"]')?.textContent || ''));
    assert.deepEqual(requests.find((r) => r.method === 'POST').body, { title: 'Check the staging site', owner: 'you', body: 'Open **staging** and sign in.' });
    const mine = todos.items.find((entry) => entry.title === 'Check the staging site').id;
    await overlay.locator(`[data-todo-toggle="${mine}"]`).click();
    await overlay.locator(`[data-todo-edit="${mine}"]`).click();
    const edit = overlay.locator('[data-todo-editor="edit"]');
    await edit.locator('[data-todo-field="title"]').fill('Check the staging site works');
    // Esc while editing cancels the edit, not the overlay.
    await edit.locator('[data-todo-field="body"]').press('Escape');
    await edit.waitFor({ state: 'detached' });
    assert.equal(await overlay.count(), 1);
    await overlay.locator(`[data-todo-edit="${mine}"]`).click();
    await edit.locator('[data-todo-field="title"]').fill('Check the staging site works');
    requests.length = 0;
    await edit.locator('[data-todo-field="title"]').press('Enter');
    await page.waitForFunction(() => /Check the staging site works/.test(document.querySelector('#task-todos')?.textContent || ''));
    assert.deepEqual(requests.find((r) => r.method === 'PATCH').body, { title: 'Check the staging site works' });

    // Show / hide done.
    assert.equal(await overlay.locator('#todo-ov-done').innerText(), 'Show 4 done');
    await overlay.locator('#todo-ov-done').click();
    await overlay.locator('.todo-ov-item.done[data-todo-id="plan"]').waitFor();
    assert.equal(await overlay.locator('.todo-ov-item[data-todo-id="question:wait"] .todo-tag').innerText(), 'Not now');
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });

    // The waiting card in the conversation has the same ✕ (Not now) while it asks.
    todos = fixture();
    await page.evaluate(() => window.todoTest.refreshTask());
    const waitCard = page.locator('.msg.input-request');
    await waitCard.waitFor();
    const cardX = waitCard.locator('[data-wait-dismiss="question:wait"]');
    assert.match(await cardX.getAttribute('title'), /^Not now: /);
    requests.length = 0;
    await cardX.click();
    await page.waitForFunction(() => !document.querySelector('[data-wait-dismiss="question:wait"]'));
    assert.deepEqual(requests[0], { method: 'POST', path: '/api/tasks/t1/todos/question%3Await/dismiss', body: {} });
    // The agent's message that holds the open form has its own ✕.
    assert.equal(await page.locator('.msg.agent [data-wait-dismiss="form:m2:0"]').count(), 1);
    assert.deepEqual(errors, []);

    // A phone: the overlay is a full-screen sheet.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    phone.on('pageerror', (e) => errors.push(e.message));
    todos = fixture();
    await phone.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p.startsWith('/api/')) {
        if (p === '/api/tasks/t1') return route.fulfill({ json: view() });
        if (p.endsWith('/attempts')) return route.fulfill({ json: { intentId: 'i1', principalAttemptId: 't1', attempts: [record] } });
        return route.fulfill({ json: p.endsWith('/sessions') || p.endsWith('/merge-eligibility') ? {} : [] });
      }
      const file = path.join(root, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m,
        'window.todoTest = { S, openTask, refreshTask, openTodoOverlay }; installLinkRouter(); bindKeys();');
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await boot(phone);
    await phone.waitForFunction(() => window.todoTest.S.view?.todos);
    await phone.evaluate(() => window.todoTest.openTodoOverlay(window.todoTest.S.view, 'redirect'));
    const sheet = phone.locator('#todo-overlay .todo-dialog');
    await sheet.waitFor();
    const box = await sheet.boundingBox();
    assert.deepEqual([Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)], [0, 0, 390, 844], 'a full-screen sheet');
    assert.equal(await phone.locator('#todo-overlay').evaluate((el) => el.classList.contains('sheet')), true);
    await phone.locator('.todo-ov-item[data-todo-id="redirect"] .todo-md').waitFor();
    await shot('overlay-mobile.png', phone);
    await phone.close();

    assert.deepEqual(errors, []);
    console.log('task to-do overlay browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
