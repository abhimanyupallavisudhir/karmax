// Real browser: a task's Status tab (wiki features/task-status). The rail's
// card shows headings only, Needs you first (questions and requests, read from
// the asks themselves, then steps outside tavya). Clicking one switches the
// task to its Status tab — beside Chat and Parameters, [ and ] cycle to it —
// with that item expanded, and the rail stops repeating the card: its markdown (sanitised), a
// form answered in place, ticking, a work item's status (Blocked and Dropped
// with a line), marking seen, putting away, adding to a section, editing,
// dragging to reorder, the keyboard, Ignore / Not now, the message an item
// came from; at its foot the Review's caption and actions, the changed files
// and the resources to include. On a phone (360 px) and in the desktop app's
// narrowest window (380 px) the card is a bar at the foot of the conversation
// that opens the tab, through the same switcher. Waiting cards in the
// conversation get the same ✕.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ section: 'work', status: over.section && over.section !== 'work' ? undefined : 'todo', owner: over.section === 'you' ? 'you' : 'agent', done: false,
  createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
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
    item({ id: 'question:wait', kind: 'question', section: 'you', title: 'Reminder: Apple and Google take days to verify you', createdBy: 'system:asks',
      body: 'Start the **Apple** and **Google** developer sign-ups now; I carry on with the rest meanwhile.', wait: true, mayDecide: true,
      dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/status/question%3Await/dismiss' }, path: '/personal/tavya/tasks/1120' }),
    item({ id: 'form:m2:0', kind: 'question', section: 'you', title: 'Which region should staging use?', createdBy: 'system:asks', messageId: 'm2',
      body: 'I need it to create the database.', form: '{"label": "Which region should staging use?", "options": ["eu-west", "us-east"]}', mayDecide: true,
      dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/status/form%3Am2%3A0/dismiss' }, path: '/personal/tavya/tasks/1120' }),
    item({ id: 'permission:preq1', kind: 'permission', section: 'you', title: 'Allow github:actions:write', createdBy: 'system:asks', requestId: 'preq1',
      body: 'To re-run the failed deploy workflow.', mayDecide: false, waitingOn: 'Grace Admin', dismiss: 'ignore',
      dismissRoute: { method: 'POST', path: '/api/permission-requests/preq1/resolve?organizationId=o1', body: { action: 'dismiss' } }, path: '/personal/tavya/tasks/1120' }),
    item({ id: 'redirect', section: 'you', title: 'Add the redirect URI in Google Cloud', body: HOWTO, position: 1 }),
    item({ id: 'why', section: 'answers', title: 'Why did the CEO card look old?', unseen: true, position: 2,
      body: 'The same component drew it; its items had **no bodies and no asks open**, so it looked exactly like the first card.\n\n| Task | Open asks |\n|---|---|\n| ceo #2 | 0 |\n| #1120 | 3 |',
      from: { messageId: 'm2', at: 2 } }),
    item({ id: 'plan', section: 'info', title: 'How seen works', group: 'Design', unseen: true, position: 3, body: 'Per person; a change makes it new again.' }),
    item({ id: 'cost', section: 'info', title: 'A list read per task row', group: 'Trade-offs', unseen: true, position: 4, body: 'One query per list.' }),
    ...Array.from({ length: 12 }, (_, i) => item({ id: `a${i + 1}`, title: ['Build the Status tab', 'Render bodies as markdown', 'Answer forms in place',
      'Drag to reorder', 'Keyboard: arrows, Enter, Space, Esc', 'Full-screen sheet on phones', 'Ignore and Not now', 'API: sections and statuses',
      'CLI: tavya task status', 'Migrate the old items', 'Tests that fail on the old code', 'Open the PR'][i], position: i + 5, status: i === 0 ? 'working' : 'todo' })),
    item({ id: 'deploy', title: 'Deploy to staging', status: 'blocked', note: 'Needs the redirect URI', waitsOn: 'redirect', position: 17,
      task: 'task_deploy', taskLink: { num: 1301, path: '/personal/tavya/tasks/1301' } }),
    item({ id: 'hostile', title: 'Attach the deploy logs', body: HOSTILE, status: 'done', done: true, doneBy: 'agent', doneByLabel: 'Agent', doneAt: Date.now() - 300000, position: 19, unseen: true }),
    item({ id: 'read', title: 'Read the #1120 wiki page', status: 'done', done: true, doneBy: 'agent', doneByLabel: 'Agent', doneAt: Date.now() - 600000, position: 20, seenAt: Date.now() - 60000 }),
  ], reviewsForYou: [], unseen: 4 };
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
    let extra = {};
    const resources = [{ resource: { id: 'r1', name: 'release-assets', publish: 'review', target: { kind: 'path', path: 'dist/' } },
      summary: { added: 3, modified: 1, deleted: 0, changedPaths: ['dist/app.js'] }, excluded: false }];
    const view = () => ({ ...base, ...extra, todos });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      const method = route.request().method();
      if (p.startsWith('/api/')) {
        let data = [];
        const body = route.request().postData() ? JSON.parse(route.request().postData()) : undefined;
        if (p === '/api/tasks/t1') data = view();
        else if (p.startsWith('/api/tasks/t1/resources')) {
          data = p.endsWith('/inventory') ? { entries: [] } : resources;
          if (method === 'PUT') { requests.push({ method, path: p, body }); resources[0].excluded = body.excluded; data = {}; }
        } else if (p.startsWith('/api/tasks/t1/status') || p.startsWith('/api/permission-requests/')) {
          requests.push({ method, path: p + url.search, body });
          const id = decodeURIComponent(p.split('/status/')[1] || '').replace(/\/dismiss$/, '');
          if (id === 'seen') for (const seen of body.ids) Object.assign(todos.items.find((entry) => entry.id === seen), { unseen: false, seenAt: Date.now() });
          else if (p.endsWith('/dismiss')) Object.assign(todos.items.find((entry) => entry.id === id), id.includes(':') ? { dismissed: { by: 'user:ann', byLabel: 'Ann', at: Date.now() } }
            : { putAway: true, archived: true, seenAt: Date.now(), unseen: false });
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
    const card = page.locator('#task-status');
    await card.waitFor();

    // The card: headings only, Needs you first — what the task waits on, then the steps — then Answers, Info, the agent's work.
    assert.deepEqual(await card.locator('.status-sh > span:first-child').allInnerTexts(), ['Needs you', 'Answers', 'Info', "Agent's work"]);
    assert.deepEqual((await card.locator('.status-sec[data-section="you"] .todo-text').allInnerTexts()),
      ['Reminder: Apple and Google take days to verify you', 'Which region should staging use?', 'Allow github:actions:write', 'Add the redirect URI in Google Cloud']);
    assert.equal(await card.locator('.todo-md').count(), 0, 'no bodies in the card');
    assert.equal(await card.locator('[data-status-fold="seen:work"]').innerText(), '1 seen');
    // A request someone else decides: muted, whom it waits on in its tooltip; no checkbox for a derived item.
    const waiting = card.locator('.todo-item[data-todo-id="permission:preq1"]');
    assert.match(await waiting.getAttribute('class'), /\bmuted\b/);
    assert.match(await waiting.getAttribute('title'), /Waiting on Grace Admin/);
    assert.equal(await waiting.locator('input[type=checkbox]').count(), 0);
    assert.equal(await waiting.locator('.todo-kind').getAttribute('title'), 'Access request');
    // An agent's step for a person is ticked with "I did it".
    assert.equal(await card.locator('[data-todo-tick="redirect"]').getAttribute('title'), 'I did it');
    await page.locator('#tp-rail').evaluate((el) => { el.scrollTop = 0; });
    await shot('sidebar-card.png', page.locator('#tp-rail'));

    // The tabs: Chat, Status, Parameters; Status counts what is new to the reader.
    const tabs = page.locator('.tp-views [data-tasktab]');
    const tabKeys = () => tabs.evaluateAll((els) => els.map((el) => el.dataset.tasktab));
    assert.deepEqual(await tabKeys(), ['checkin', 'status', 'parameters']);
    const statusTab = page.locator('.tp-views [data-tasktab="status"]');
    assert.equal(await statusTab.locator('.tab-count').innerText(), '4');
    assert.equal(await statusTab.getAttribute('aria-label'), 'Status, 4 new');
    const showing = () => page.evaluate(() => document.getElementById('tp-body')?.dataset.tab);
    const shows = async (tab) => { await page.waitForFunction((t) => document.getElementById('tp-body')?.dataset.tab === t, tab); };

    // Clicking an item switches to the Status tab on it: that item expanded, focused, in view.
    await card.locator('[data-todo-open="a12"]').click();
    await shows('status');
    const pane = page.locator('#status-tab');
    await pane.waitFor();
    assert.equal(await statusTab.getAttribute('aria-current'), 'page');
    // The rail no longer repeats the card.
    assert.equal(await page.locator('#tp-rail #task-status').count(), 0, 'no card beside its own tab');
    assert.equal(await page.locator('#status-overlay, .todo-scrim').count(), 0, 'no overlay');
    // The item's title is its disclosure button and the keyboard's place (wiki features/task-status § Keyboard).
    const last = pane.locator('.todo-ov-item[data-todo-id="a12"] .todo-ov-title');
    const focusedItem = () => page.evaluate(() => document.activeElement?.closest?.('.todo-ov-title') && document.activeElement.closest('[data-todo-id]').dataset.todoId);
    assert.equal(await last.getAttribute('aria-expanded'), 'true');
    assert.equal(await focusedItem(), 'a12');
    const inView = await page.evaluate(() => {
      const list = document.getElementById('tp-body').getBoundingClientRect();
      const row = document.querySelector('.todo-ov-item[data-todo-id="a12"]').getBoundingClientRect();
      return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
    });
    assert.ok(inView, 'the clicked item is scrolled into view');
    assert.equal(await pane.locator('.todo-ov-title[aria-expanded="true"]').count(), 1, 'only that one is expanded');
    // Info's own sub-sections, under their names.
    assert.deepEqual(await pane.locator('.todo-ov-sub').allInnerTexts(), ['Design', 'Trade-offs']);
    // A repaint of the page (a refresh) keeps the tab's rows, the expanded item and the focus.
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForTimeout(100);
    assert.equal(await last.getAttribute('aria-expanded'), 'true');
    assert.equal(await focusedItem(), 'a12', 'focus stays on the row');

    // [ and ] cycle Chat → Status → Parameters, wrapping at the ends; the rail's card comes back off the tab.
    await page.keyboard.press(']');
    await shows('parameters');
    await card.waitFor();
    await page.keyboard.press(']');
    await shows('checkin');
    await page.keyboard.press('[');
    await shows('parameters');
    await page.keyboard.press('[');
    await shows('status');
    await page.keyboard.press('[');
    await shows('checkin');
    await page.keyboard.press(']');
    await shows('status');
    // The tab keeps what was open in it.
    assert.equal(await last.getAttribute('aria-expanded'), 'true');
    await statusTab.click();
    assert.equal(await showing(), 'status');
    await page.locator('[data-tasktab="checkin"]').click();
    await shows('checkin');

    // Its body is markdown, rendered and sanitised: list, code, a link; no script runs, no handler, no javascript: link.
    await card.locator('[data-todo-open="redirect"]').click();
    await shows('status');
    const md = pane.locator('.todo-ov-item[data-todo-id="redirect"] .todo-md');
    await md.waitFor();
    assert.equal(await md.locator('ol li').count(), 2);
    assert.match(await md.locator('pre').innerText(), /staging\.tavya\.io\/oauth\/google\/callback/);
    assert.equal(await md.locator('a[href^="https://console.cloud.google.com"]').count(), 1);
    // A hostile body: drawn as text, nothing runs.
    await pane.locator('[data-todo-toggle="hostile"]').click();
    const hostile = pane.locator('.todo-ov-item[data-todo-id="hostile"] .todo-md');
    await hostile.locator('strong', { hasText: 'bold' }).waitFor();
    assert.equal(await pane.locator('script').count(), 0);
    assert.equal(await pane.locator('[onerror]').count(), 0);
    assert.equal(await pane.locator('a[href^="javascript:"]').count(), 0);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'nothing in a body runs');
    await pane.locator('[data-todo-toggle="hostile"]').click();
    // Not one's own: no Edit/Delete; it says who added it.
    assert.equal(await pane.locator('[data-todo-edit="redirect"]').count(), 0);
    assert.match(await pane.locator('.todo-ov-item[data-todo-id="redirect"] .todo-meta').innerText(), /Added by Agent/);

    // An answer: its table, and Mark as seen.
    await pane.locator('[data-todo-toggle="why"]').click();
    const why = pane.locator('.todo-ov-item[data-todo-id="why"]');
    await why.locator('.todo-md table').waitFor();
    if (shotDir) await shot('tab-desktop.png', page);
    requests.length = 0;
    await why.locator('.todo-detail [data-status-seen="why"]').click();
    await page.waitForFunction(() => !document.querySelector('.todo-ov-item[data-todo-id="why"]'));
    assert.deepEqual(requests[0], { method: 'POST', path: '/api/tasks/t1/status/seen', body: { ids: ['why'], seen: true } });
    // Seen: folded under "1 seen", crossed out when opened.
    await pane.locator('[data-status-fold="seen:answers"]').click();
    await pane.locator('.todo-ov-item.done[data-todo-id="why"]').waitFor();
    if (shotDir) await shot('tab-seen-fold.png', pane);
    // Mark all of Info as seen.
    requests.length = 0;
    await pane.locator('[data-status-seen-all="info"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-status-seen-all="info"]'));
    assert.deepEqual(requests[0].body, { ids: ['plan', 'cost'], seen: true });
    // Put away (for me): to the Archive.
    await pane.locator('[data-status-fold="seen:info"]').click();
    requests.length = 0;
    await pane.locator('[data-todo-dismiss="cost"]').click();
    await page.waitForFunction(() => /Archive 1/.test(document.querySelector('[data-status-fold="archive"]')?.textContent || ''));
    assert.deepEqual(requests[0], { method: 'POST', path: '/api/tasks/t1/status/cost/dismiss', body: {} });

    // A form the agent asked is answered in place, exactly as in the conversation.
    await pane.locator('[data-todo-toggle="form:m2:0"]').click();
    const form = pane.locator('.todo-ov-item[data-todo-id="form:m2:0"] form.ask-form.live');
    await form.waitFor();
    await form.getByRole('button', { name: 'eu-west' }).click();
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Sent'));
    const reply = requests.find((r) => r.path.endsWith('/signal') || r.path.endsWith('/messages'));
    assert.ok(reply, 'the answer was sent');
    // Named by its Needs-you id (the server heads it with what it asked: the CEO's "Nothing for now" came bare from here).
    assert.equal(reply.body.text, '> Re: Question · form:m2:0\n\neu-west');

    // A request someone else decides: Waiting on, no ✕, no action.
    await pane.locator('[data-todo-toggle="permission:preq1"]').click();
    const preq = pane.locator('.todo-ov-item[data-todo-id="permission:preq1"]');
    assert.match(await preq.locator('.todo-detail').innerText(), /Waiting on Grace Admin/);
    assert.equal(await preq.locator('[data-todo-dismiss]').count(), 0);
    assert.equal(await preq.locator('[data-todo-go]').count(), 0);

    // Not now on a question: the route the server named, then it folds as "Not now".
    const notNow = pane.locator('[data-todo-dismiss="question:wait"]');
    assert.match(await notNow.getAttribute('title'), /^Not now \(e\): /, 'its key in its tooltip');
    requests.length = 0;
    await notNow.click();
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list .todo-ov-item[data-todo-id="question:wait"]'));
    assert.deepEqual(requests[0], { method: 'POST', path: '/api/tasks/t1/status/question%3Await/dismiss', body: {} });
    await page.waitForFunction(() => /1 done/.test(document.querySelector('#status-tab [data-status-fold="seen:you"]')?.textContent || ''));

    // A blocked item says on what, and links it.
    await pane.locator('[data-todo-toggle="deploy"]').click();
    const deploy = pane.locator('.todo-ov-item[data-todo-id="deploy"]');
    assert.equal(await deploy.locator('.status-detail-note').innerText(), 'Needs the redirect URI');
    assert.equal(await deploy.locator('.status-waits-item').innerText(), 'Add the redirect URI in Google Cloud');
    // The task doing it, linked: its end closes the item (wiki features/task-status § Work that ends by itself).
    const by = deploy.locator('.status-waits a[href="/personal/tavya/tasks/1301"]');
    assert.equal(await by.innerText(), '#1301');
    assert.match(await by.locator('xpath=..').getAttribute('title'), /when it ends, this item is closed/);

    // A work item's status: Done at once; Dropped asks why first.
    await pane.locator('[data-todo-toggle="a2"]').click();
    requests.length = 0;
    await pane.locator('[data-status-set="a2"]').selectOption('done');
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list > .todo-ov-item[data-todo-id="a2"]:not(.done)') || document.querySelector('.todo-ov-item[data-todo-id="a2"] .status-glyph')?.title === 'Done');
    assert.deepEqual(requests[0], { method: 'PATCH', path: '/api/tasks/t1/status/a2', body: { status: 'done' } });
    await pane.locator('[data-todo-toggle="a3"]').click();
    requests.length = 0;
    await pane.locator('[data-status-set="a3"]').selectOption('dropped');
    const why3 = pane.locator('[data-status-note="a3"]');
    await why3.waitFor();
    assert.equal(requests.length, 0, 'nothing is sent before the reason');
    await why3.fill('Forms already answer in place');
    await why3.press('Enter');
    await page.waitForFunction(() => document.querySelector('.todo-ov-item[data-todo-id="a3"] .status-glyph')?.title === 'Dropped');
    assert.deepEqual(requests[0], { method: 'PATCH', path: '/api/tasks/t1/status/a3', body: { status: 'dropped', note: 'Forms already answer in place' } });

    // Keyboard on a row: ↑/↓ move, Enter opens, x ticks a step; Alt+↑/↓ moves an item (the whole keymap: web/status-keyboard.browser.test.cjs).
    await pane.locator('.todo-ov-item[data-todo-id="a4"] .todo-ov-title').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await focusedItem(), 'a5');
    await page.keyboard.press('ArrowUp');
    assert.equal(await focusedItem(), 'a4');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.todo-ov-item[data-todo-id="a4"] .todo-ov-title')?.getAttribute('aria-expanded') === 'true');
    await pane.locator('.todo-ov-item[data-todo-id="redirect"] .todo-ov-title').focus();
    requests.length = 0;
    await page.keyboard.press('x');
    await page.waitForFunction(() => /2 done/.test(document.querySelector('#status-tab [data-status-fold="seen:you"]')?.textContent || ''));
    assert.deepEqual(requests[0], { method: 'PATCH', path: '/api/tasks/t1/status/redirect', body: { done: true } });

    // Drag to reorder: a6 by its grip onto a4 (before it); the order is saved and the card follows.
    requests.length = 0;
    const grip = pane.locator('.todo-ov-item[data-todo-id="a6"] .todo-grip');
    const onto = pane.locator('.todo-ov-item[data-todo-id="a4"] .todo-ov-row');
    // Both rows on screen (the tab scrolls with the page, under its toolbar).
    await onto.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await grip.hover();
    await grip.dragTo(onto, { targetPosition: { x: 40, y: 3 } });
    const put = await (async () => { for (let i = 0; i < 100; i++) { const found = requests.find((r) => r.method === 'PUT'); if (found) return found; await page.waitForTimeout(20); } })();
    assert.ok(put, 'the new order was saved');
    assert.ok(put.body.order.indexOf('a6') === put.body.order.indexOf('a4') - 1, 'a6 just before a4');
    assert.ok(!put.body.order.some((id) => id.includes(':')), 'derived items keep their place');
    // …and with the keyboard: Alt+↓ moves the focused item one down.
    await pane.locator('.todo-ov-item[data-todo-id="a6"] .todo-ov-title').focus();
    requests.length = 0;
    await page.keyboard.press('Alt+ArrowDown');
    const moved = await (async () => { for (let i = 0; i < 100; i++) { const found = requests.find((r) => r.method === 'PUT'); if (found) return found; await page.waitForTimeout(20); } })();
    assert.ok(moved.body.order.indexOf('a4') < moved.body.order.indexOf('a6'), 'Alt+↓ moved it after a4');

    // Add with a body (Write/Preview) to a section of one's choosing, then edit one's own title.
    await pane.locator('#todo-ov-add').click();
    const add = pane.locator('[data-todo-editor="add"]');
    await add.locator('[data-todo-field="title"]').fill('Check the staging site');
    await add.locator('[data-todo-field="body"]').fill('Open **staging** and sign in.');
    await add.locator('[data-todo-preview="1"]').click();
    await add.locator('.todo-preview strong', { hasText: 'staging' }).waitFor();
    await add.locator('[data-todo-add-section]').click();
    await add.locator('[data-todo-add-section]').click();
    assert.equal(await add.locator('[data-todo-add-section]').innerText(), 'Needs you');
    requests.length = 0;
    await add.locator('[data-todo-save]').click();
    await page.waitForFunction(() => /Check the staging site/.test([...document.querySelectorAll('#status-tab .todo-ov-item[data-section="you"]')].map((el) => el.textContent).join(' ')));
    assert.deepEqual(requests.find((r) => r.method === 'POST').body, { title: 'Check the staging site', section: 'you', body: 'Open **staging** and sign in.' });
    const mine = todos.items.find((entry) => entry.title === 'Check the staging site').id;
    await pane.locator(`[data-todo-toggle="${mine}"]`).click();
    await pane.locator(`[data-todo-edit="${mine}"]`).click();
    const edit = pane.locator('[data-todo-editor="edit"]');
    await edit.locator('[data-todo-field="title"]').fill('Check the staging site works');
    // Esc while editing cancels the edit, and only that: the task stays open on its Status tab.
    await edit.locator('[data-todo-field="body"]').press('Escape');
    await edit.waitFor({ state: 'detached' });
    assert.equal(await pane.count(), 1);
    assert.equal(await showing(), 'status');
    await pane.locator(`[data-todo-edit="${mine}"]`).click();
    await edit.locator('[data-todo-field="title"]').fill('Check the staging site works');
    requests.length = 0;
    await edit.locator('[data-todo-field="title"]').press('Enter');
    await page.waitForFunction(() => /Check the staging site works/.test(document.querySelector('#status-tab')?.textContent || ''));
    assert.deepEqual(requests.find((r) => r.method === 'PATCH').body, { title: 'Check the staging site works' });

    // From the message it came from: Chat, on that message.
    await pane.locator('[data-status-fold="seen:answers"]').waitFor();
    const answer = pane.locator('.todo-ov-item[data-todo-id="why"]');
    if (!(await answer.count())) await pane.locator('[data-status-fold="seen:answers"]').click();
    if ((await answer.locator('.todo-ov-title').getAttribute('aria-expanded')) !== 'true') await pane.locator('[data-todo-toggle="why"]').click();
    await answer.locator('[data-status-from="m2"]').click();
    await shows('checkin');
    await pane.waitFor({ state: 'detached' });
    // …and the message's "In Status" opens it again.
    await page.locator('.msg-status-link[data-status-item="why"]').click();
    await shows('status');
    await pane.locator('.todo-ov-item[data-todo-id="why"] .todo-ov-title[aria-expanded="true"]').waitFor();
    await page.locator('[data-tasktab="checkin"]').click();
    await shows('checkin');

    // The tab's foot in Review: the caption and its actions, the PR, the resources to include or exclude.
    extra = { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] },
      reviewInfo: { caption: 'Check the card in the screenshots.', actions: [{ kind: 'open', label: 'Screenshots', target: 'shots/card.png' }], changedFiles: ['web/app.js'], changedFileCount: 1 },
      actions: [{ name: 'confirm', kind: 'signal', label: 'Confirm PR', enabled: true }],
      checkouts: [{ name: 'karmax', branch: 'tavya/t1', base: 'master', target: 'master', pr: { repo: 'karmax', slug: 'o/karmax', number: 1020, url: 'https://github.com/o/karmax/pull/1020', state: 'open' } }] };
    for (const entry of todos.items) if (entry.section === 'work') Object.assign(entry, { status: 'done', done: true });
    for (const entry of todos.items) if (entry.section === 'you') Object.assign(entry, { done: true });
    todos = { ...todos, reviewsForYou: ['t1'] };
    await page.evaluate(() => window.todoTest.refreshTask());
    await card.locator('#todo-confirm').waitFor();
    // The card's full-size button is the way to the tab.
    assert.equal(await card.locator('#todo-expand').getAttribute('title'), 'Open the Status tab');
    await card.locator('#todo-expand').click();
    await shows('status');
    const foot = pane.locator('#status-foot');
    await foot.locator('.status-foot-caption', { hasText: 'Check the card in the screenshots.' }).waitFor();
    // One Confirm: the task's own, docked below the tab; the foot just says All done.
    assert.equal(await foot.locator('.todo-alldone-text').innerText(), 'All done');
    assert.equal(await page.locator('#tp-body #todo-confirm, #tp-rail #todo-confirm').count(), 0, 'no second Confirm on the Status tab');
    assert.equal(await page.locator('.tp-foot [data-act="confirm"]').count(), 1);
    assert.equal(await foot.locator('.review-action', { hasText: 'Screenshots' }).count(), 1);
    const exclude = foot.locator('.resource-exclude');
    await exclude.waitFor();
    assert.equal(await exclude.innerText(), 'Exclude');
    requests.length = 0;
    await exclude.click();
    await page.waitForFunction(() => document.querySelector('#status-foot .resource-exclude')?.textContent === 'Include');
    assert.deepEqual(requests.find((r) => r.method === 'PUT'), { method: 'PUT', path: '/api/tasks/t1/resources/r1/selection', body: { excluded: true } });
    if (shotDir) await shot('tab-review-foot.png', pane);
    await page.locator('[data-tasktab="checkin"]').click();
    await shows('checkin');
    extra = {};

    // #1592: no "Input requested" card repeats the wait in the conversation:
    // its Status item (with its Not now, above) is its one place.
    todos = fixture();
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.locator('#ck-thread').waitFor();
    assert.equal(await page.locator('.msg.input-request').count(), 0);
    // The agent's message that holds the open form has its own ✕.
    assert.equal(await page.locator('.msg.agent [data-wait-dismiss="form:m2:0"]').count(), 1);
    assert.deepEqual(errors, []);

    // A phone (360 px) and the desktop app's narrowest window (380 px): the card is a bar at
    // the foot of the conversation; it opens the Status tab, in the same switcher as Chat and Parameters.
    for (const [name, size, mobile] of [['phone', { width: 360, height: 780 }, true], ['desktop-app', { width: 380, height: 700 }, false]]) {
      const phone = await browser.newPage({ viewport: size, isMobile: mobile, hasTouch: mobile });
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
          'window.todoTest = { S, openTask, refreshTask, openStatusTab }; installLinkRouter(); bindKeys();');
        return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
      });
      await boot(phone);
      await phone.waitForFunction(() => window.todoTest.S.view?.todos);
      // The wait's question is said by no agent message (question:wait), and the rail is
      // folded away: the task opens on the Status tab at that item (revealSilentAsk).
      await phone.waitForFunction(() => document.getElementById('tp-body')?.dataset.tab === 'status');
      await phone.locator('#status-tab .todo-ov-item[data-todo-id="question:wait"]').waitFor();
      await phone.locator('.tp-views [data-tasktab="checkin"]').click();
      await phone.waitForFunction(() => document.getElementById('tp-body')?.dataset.tab === 'checkin');
      const peek = phone.locator('#status-peek');
      await peek.waitFor();
      assert.match(await peek.innerText(), /3 need you/);
      assert.match(await peek.innerText(), /4 new/);
      if (name === 'phone') await shot('phone-peek.png', phone);
      if (mobile) await peek.tap(); else await peek.click();
      await phone.waitForFunction(() => document.getElementById('tp-body')?.dataset.tab === 'status');
      const tab = phone.locator('#status-tab');
      await tab.waitFor();
      assert.equal(await phone.locator('#status-overlay, .todo-scrim').count(), 0, 'no overlay');
      // The same switcher: three tabs, all on screen, Status current with its count.
      const switcher = phone.locator('.tp-views [data-tasktab]');
      assert.deepEqual(await switcher.evaluateAll((els) => els.map((el) => el.dataset.tasktab)), ['checkin', 'status', 'parameters']);
      for (const box of await switcher.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON())))
        assert.ok(box.left >= 0 && box.right <= size.width && box.width >= 28, `${name}: every tab fits (${JSON.stringify(box)})`);
      assert.equal(await phone.locator('.tp-views [data-tasktab="status"]').getAttribute('aria-current'), 'page');
      assert.equal(await phone.locator('.tp-views [data-tasktab="status"] .tab-count').innerText(), '4');
      // An item opened with its details: nothing spills sideways, Reply and Mark as seen fit.
      await phone.evaluate(() => window.todoTest.openStatusTab(window.todoTest.S.view, 'why'));
      const why = tab.locator('.todo-ov-item[data-todo-id="why"]');
      await why.locator('.todo-md table').waitFor();
      const overflow = await phone.evaluate(() => ({ page: document.documentElement.scrollWidth, body: document.getElementById('tp-body').scrollWidth,
        view: document.getElementById('tp-body').clientWidth }));
      assert.ok(overflow.page <= size.width && overflow.body <= overflow.view + 1, `${name}: no sideways scroll (${JSON.stringify(overflow)})`);
      for (const box of await why.locator('.todo-detail-foot .btn').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON())))
        assert.ok(box.left >= 0 && box.right <= size.width, `${name}: the item's buttons fit`);
      await phone.locator('#tp-body').evaluate((el) => { el.scrollTop = 0; });
      await phone.evaluate(() => window.todoTest.openStatusTab(window.todoTest.S.view, 'redirect'));
      await tab.locator('.todo-ov-item[data-todo-id="redirect"] .todo-md').waitFor();
      await phone.locator('#tp-body').evaluate((el) => { el.scrollTop = 0; });
      await shot(`tab-${name}.png`, phone);
      // Back to Chat through the switcher.
      await phone.locator('.tp-views [data-tasktab="checkin"]').click();
      await phone.waitForFunction(() => document.getElementById('tp-body')?.dataset.tab === 'checkin');
      await phone.close();
    }

    assert.deepEqual(errors, []);
    console.log('task Status tab browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
