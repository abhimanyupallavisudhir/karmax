// Real browser: the Status tab's keyboard (wiki features/task-status § Keyboard),
// on a card the size of the CEO's (~130 items). The list is one Tab stop (roving
// tabindex: the focused item's title, with the controls on its own line); ↓ from
// the page goes into it; ↑ ↓ j k Home End move, { } jump between sections; Enter,
// Space, → and ← open and close (→ again goes into an open item, ← up to its
// fold); r replies, x marks seen (or ticks a step), e puts away, o opens the
// attachments, Alt+↑/↓ moves an item; Esc goes back to the item, then out. An
// item is a disclosure button under real headings (no tree: its items hold forms
// and buttons). A live update never takes the focus away, and a key costs
// little on 134 items. The rail's card: web/status-keyboard-card.browser.test.cjs.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ section: 'work', status: over.section && over.section !== 'work' ? undefined : 'todo', owner: over.section === 'you' ? 'you' : 'agent', done: false,
  createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
const EVIDENCE = [
  { kind: 'open', label: 'Landed per week', target: 'out/report.md', artifact: 'review-report1' },
];
// The CEO's card, in size: 3 asks, 20 answers, 20 notes in groups, 91 work items.
function fixture() {
  const items = [
    item({ id: 'form:m2:0', kind: 'question', section: 'you', title: 'Which region should staging use?', createdBy: 'system:asks', messageId: 'm2',
      body: 'I need it to create the database.', form: '{"label": "Which region should staging use?", "options": ["eu-west", "us-east"]}', mayDecide: true,
      dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/status/form%3Am2%3A0/dismiss' } }),
    item({ id: 'permission:p1', kind: 'permission', section: 'you', title: 'Allow github:actions:write', createdBy: 'system:asks', requestId: 'p1', mayDecide: true,
      body: 'To re-run the failed deploy workflow.', dismiss: 'ignore', dismissRoute: { method: 'POST', path: '/api/permission-requests/p1/resolve', body: { action: 'dismiss' } },
      actions: [{ label: 'Allow', primary: true, route: { method: 'POST', path: '/api/permission-requests/p1/resolve', body: { action: 'approve' } } },
        { label: 'Deny', route: { method: 'POST', path: '/api/permission-requests/p1/resolve', body: { action: 'deny' } } }] }),
    item({ id: 'redirect', section: 'you', title: 'Add the redirect URI in Google Cloud', body: 'In Google Cloud → Credentials, add the URI.', position: 1 }),
  ];
  for (let i = 0; i < 20; i++) items.push(item({ id: `ans${i}`, section: 'answers', title: `Answer ${i + 1}`, body: `Because of reason **${i + 1}**.`, position: 10 + i,
    ...(i < 10 ? { unseen: true } : { seenAt: Date.now() - 60000 }), ...(i === 0 ? { attachments: EVIDENCE } : {}) }));
  for (let i = 0; i < 20; i++) items.push(item({ id: `info${i}`, section: 'info', title: `Note ${i + 1}`, body: `Detail ${i + 1}.`,
    group: i < 6 ? undefined : i < 13 ? 'Design' : 'Trade-offs', position: 40 + i, ...(i < 8 ? { unseen: true } : { seenAt: Date.now() - 60000 }) }));
  for (let i = 0; i < 91; i++) {
    const status = i < 5 ? 'working' : i < 8 ? 'blocked' : i < 50 ? 'todo' : 'done';
    items.push(item({ id: `w${i}`, title: `Work item ${i + 1}`, status, done: status === 'done', position: 100 + i, body: i % 4 === 0 ? `Steps for item ${i + 1}.` : undefined,
      ...(status === 'blocked' ? { note: 'Waiting on CI' } : {}),
      ...(status === 'done' ? (i < 70 ? { unseen: true, doneByLabel: 'Agent', doneAt: Date.now() - 1000 } : { seenAt: Date.now() - 60000 }) : {}) }));
  }
  return { items, reviewsForYou: [], unseen: items.filter((x) => x.unseen).length };
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (dialog) => { errors.push(`dialog: ${dialog.message()}`); dialog.dismiss(); });
    const requests = [];
    const record = { id: 't1', projectId: 'p1', num: 2, title: 'CEO', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'waiting' } };
    const base = {
      taskId: 't1', num: 2, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', reason: 'input', detail: 'Which region?', until: Date.now() + 3600000 },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }],
      messages: [{ id: 'm0', role: 'user', text: 'Run the company', ts: 1 },
        { id: 'm2', role: 'agent', text: 'I need it.\n\n```form\n{"label": "Which region should staging use?", "options": ["eu-west", "us-east"]}\n```', ts: 2 }],
    };
    let todos = fixture();
    const find = (id) => todos.items.find((x) => x.id === id);
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      const method = route.request().method();
      if (p.startsWith('/saved/')) return route.fulfill({ body: '# Landed\n\n12 this week.', contentType: 'text/markdown' });
      if (p.startsWith('/api/')) {
        let data = [];
        const body = route.request().postData() ? JSON.parse(route.request().postData()) : undefined;
        if (p === '/api/tasks/t1') data = { ...base, todos };
        else if (p.startsWith('/api/tasks/t1/status') || p.startsWith('/api/permission-requests/') || p.endsWith('/messages') || p.endsWith('/signal')) {
          requests.push({ method, path: p, body });
          const id = decodeURIComponent(p.split('/status/')[1] || '').replace(/\/(dismiss|attachment)$/, '');
          if (p.endsWith('/attachment')) return route.fulfill({ json: { kind: 'open', url: '/saved/report.md', external: false, name: 'report.md', mediaType: 'text/markdown', bytes: 24, artifact: 'review-report1' } });
          if (p === '/api/permission-requests/p1/resolve' && body.action === 'approve') find('permission:p1').done = true;
          if (id === 'seen') { for (const seen of body.ids) Object.assign(find(seen), body.seen ? { unseen: false, updated: false, seenAt: Date.now() } : { unseen: true, seenAt: undefined }); data = todos; }
          else if (p.endsWith('/dismiss')) Object.assign(find(id), id.includes(':') ? { dismissed: { byLabel: 'Ann', at: Date.now() } } : { putAway: true, archived: true, seenAt: Date.now(), unseen: false });
          else if (method === 'PATCH' && id) Object.assign(find(id), body);
          else if (method === 'PUT' && body?.order) { body.order.forEach((oid, index) => { const x = find(oid); if (x) x.position = index + 1; }); data = todos; }
          else if (p.endsWith('/messages')) data = { message: { id: `m${requests.length + 10}`, role: 'user', text: body.text, ts: Date.now() } };
          else data = {};
          if (p.endsWith('/dismiss') && !id.includes(':')) data = todos;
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
      let text = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') text = text.replace(/^boot\(\)\.catch\(.*$/m,
        'window.todoTest = { S, openTask, refreshTask, setTaskTab, paintStatusTab }; installLinkRouter(); bindKeys();');
      return route.fulfill({ body: text, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://status-keys.test/');
    await page.waitForFunction(() => window.todoTest);
    await page.evaluate(async (rec) => {
      const { S, openTask } = window.todoTest;
      document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
      S.tasks = [rec]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
      S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
      await openTask('t1');
      window.todoTest.setTaskTab('status');
    }, record);
    const pane = page.locator('#status-tab');
    await pane.locator('.todo-ov-title').first().waitFor();
    const shotDir = process.env.SCREENSHOT_DIR;
    const shot = async (name) => { if (shotDir) { fs.mkdirSync(shotDir, { recursive: true }); await page.screenshot({ path: path.join(shotDir, name) }); } };
    // Where the focus is: the item's id (its title), a fold's key, or what else.
    const at = () => page.evaluate(() => {
      const el = document.activeElement;
      if (el?.matches('.todo-ov-title')) return el.closest('[data-todo-id]').dataset.todoId;
      if (el?.dataset.statusFold) return `fold:${el.dataset.statusFold}`;
      return el === document.body ? 'body' : `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${el.className}`;
    });
    const press = async (...keys) => { for (const key of keys) await page.keyboard.press(key); };
    const settle = () => page.waitForTimeout(60);
    const title = (id) => pane.locator(`.todo-ov-item[data-todo-id="${id}"] .todo-ov-title`);

    // ── Semantics: headings and disclosure buttons, no tree ──
    assert.equal(await pane.locator('[role=tree], [role=treeitem]').count(), 0, 'no tree: its items hold forms and buttons');
    assert.deepEqual(await pane.locator('[role=heading][aria-level="2"]').allInnerTexts(), ['Needs you', 'Answers', 'Info', "Agent's work"]);
    assert.deepEqual(await pane.locator('.todo-ov-sub[role=heading]').allInnerTexts(), ['Design'], 'Info\'s groups are headings too');
    assert.equal(await title('w0').getAttribute('aria-expanded'), 'false');
    assert.equal(await title('w0').getAttribute('aria-label'), 'Work item 1, Working', 'the name says what its mark shows');
    assert.equal(await title('ans0').getAttribute('aria-label'), 'Answer 1, New, 1 attachment');
    assert.equal(await title('permission:p1').getAttribute('aria-label'), 'Allow github:actions:write, Access request');

    // ── One Tab stop: the list is one stop; the page's other stops are its own ──
    const tabbable = () => pane.locator('#todo-ov-list').evaluate((list) => [...list.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')]
      .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length).map((el) => el.closest('[data-todo-id]')?.dataset.todoId || el.closest('.todo-ov-gh')?.dataset.section || el.className));
    const stops = await tabbable();
    // A section's "Mark all as seen" stays a stop of its own (one per section with news).
    assert.deepEqual(stops.filter((stop) => !['answers', 'info', 'work'].includes(stop)), ['form:m2:0', 'form:m2:0'],
      `one item is in the Tab order, with its line's ✕ (got ${stops.join(', ')}; 89 stops on master)`);

    // ── Into the list: ↓ from the page (the tab's body has the focus) ──
    await page.locator('#tp-body').focus();
    await press('ArrowDown');
    assert.equal(await at(), 'form:m2:0', '↓ from the page goes into the list');
    await shot('status-keys-tab-first.png');
    await press('ArrowDown', 'j');
    assert.equal(await at(), 'redirect', '↓ and j: the next item');
    await press('k', 'ArrowUp');
    assert.equal(await at(), 'form:m2:0', '↑ and k: the previous');
    await press('End');
    assert.equal(await at(), 'fold:seen:work', 'End: the last stop (the work section\'s "N seen")');
    await press('Home');
    assert.equal(await at(), 'form:m2:0', 'Home: the first');
    // { } jump between sections: the first item of the next; { goes to this section's first, then the previous one's.
    await press('}');
    assert.equal(await at(), 'ans0', '} — the first answer');
    await press('}');
    assert.equal(await at(), 'info0', '} — the first note');
    await press('j', 'j', '{');
    assert.equal(await at(), 'info0', '{ — back to the first of this section');
    await press('{');
    assert.equal(await at(), 'ans0', '{ — then the previous section');
    // Tab leaves the list (the item's own controls first), Shift+Tab comes back to the same item.
    await press('Tab');
    assert.match(await at(), /status-att-clip|status-seen-btn|todo-delete/, 'Tab: the item\'s own controls');
    await press('Shift+Tab');
    assert.equal(await at(), 'ans0', 'Shift+Tab: back to the item');

    // ── Open and close: Enter, Space, → ← — the focus stays on the item through the redraw ──
    await press('Enter');
    await settle();
    assert.equal(await at(), 'ans0', 'Enter opens it and the focus stays on it (it was lost on master)');
    assert.equal(await title('ans0').getAttribute('aria-expanded'), 'true');
    assert.equal(await title('ans0').getAttribute('aria-controls'), 'status-detail-ans0');
    assert.equal(await page.locator('#status-detail-ans0[role=group]').count(), 1);
    await press(' ');
    await settle();
    assert.equal(await title('ans0').getAttribute('aria-expanded'), 'false', 'Space closes it');
    assert.equal(await at(), 'ans0');
    await press('ArrowRight');
    await settle();
    assert.equal(await title('ans0').getAttribute('aria-expanded'), 'true', '→ opens');
    await press('ArrowRight');
    assert.match(await at(), /status-att|btn/, '→ on an open item goes into it');
    await press('Escape');
    assert.equal(await at(), 'ans0', 'Esc: back to the item');
    await press('ArrowLeft');
    await settle();
    assert.equal(await title('ans0').getAttribute('aria-expanded'), 'false', '← closes');

    // ── A request answered without a mouse: → opens, → goes in (Allow), Enter allows ──
    await press('Home', 'j');
    assert.equal(await at(), 'permission:p1');
    await press('ArrowRight');
    await settle();
    await press('ArrowRight');
    assert.match(await at(), /btn/, 'into the request: its first button');
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Allow');
    await press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Deny', 'Tab: its next button');
    await press('Shift+Tab', 'Enter');
    await page.waitForFunction(() => true);
    await settle();
    const allow = requests.find((r) => r.path === '/api/permission-requests/p1/resolve');
    assert.deepEqual(allow?.body, { action: 'approve' }, 'Enter on Allow answers the request');
    // Answered, it folds under "N done": the focus, which its disabled button dropped, goes to the item now in its place.
    assert.equal(await at(), 'redirect', 'the focus is not lost when the request leaves the list');

    // ── A form answered without a mouse: → opens the question, → goes into its form, Enter picks ──
    await press('Home');
    assert.equal(await at(), 'form:m2:0');
    await press('ArrowRight');
    await settle();
    await press('ArrowRight');
    const option = await page.evaluate(() => document.activeElement.closest('form.ask-form') ? document.activeElement.textContent.trim() : null);
    assert.equal(option, 'eu-west', 'into the form: its first option');
    await press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'us-east');
    await press('Escape');
    assert.equal(await at(), 'form:m2:0', 'Esc from the form: back to its item');
    await press('ArrowRight', 'Tab', 'Enter');
    for (let i = 0; i < 50 && !requests.some((r) => r.path.endsWith('/signal')); i++) await page.waitForTimeout(20);
    const answer = requests.find((r) => r.path.endsWith('/signal') && /Re: Question · form:m2:0/.test(r.body.text));
    assert.match(answer?.body?.text || '', /us-east$/, 'Enter on an option answers the form');
    // The answer closes the question (the live update folds it under "N done"): the focus goes on to the next.
    find('form:m2:0').done = true;
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list .todo-ov-item[data-todo-id="form:m2:0"]'));
    await settle();
    assert.equal(await at(), 'redirect', 'the focus is not lost when the answered question folds');

    // ── x marks seen, e puts away: the item leaves, the focus goes to the one now in its place ──
    await press('}');
    assert.equal(await at(), 'ans0');
    await press('j');
    assert.equal(await at(), 'ans1');
    await press('x');
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list > .todo-ov-item[data-todo-id="ans1"]:not(.done)'));
    await settle();
    assert.ok(requests.some((r) => r.path === '/api/tasks/t1/status/seen' && r.body.ids[0] === 'ans1' && r.body.seen), 'x marks it seen');
    assert.equal(await at(), 'ans2', 'x: the focus goes on to the next (it folded into "N seen")');
    await press('e');
    await page.waitForFunction(() => !document.querySelector('#todo-ov-list .todo-ov-item[data-todo-id="ans2"]'));
    await settle();
    assert.ok(requests.some((r) => r.path === '/api/tasks/t1/status/ans2/dismiss'), 'e puts it away');
    assert.equal(await at(), 'ans3', 'e: the focus goes on to the next');
    // x on a step of yours ticks it.
    await press('Home');
    assert.equal(await at(), 'redirect', 'the asks answered above folded under "2 done"');
    await press('x');
    await page.waitForFunction(() => document.querySelector('[data-todo-tick="redirect"]')?.checked !== false || !document.querySelector('[data-todo-tick="redirect"]'));
    assert.ok(requests.some((r) => r.method === 'PATCH' && r.path === '/api/tasks/t1/status/redirect' && r.body.done === true), 'x ticks a step');

    // ── r replies: its box opens under the item with the keyboard; Esc gives it back ──
    await page.locator('#tp-body').focus();
    await press('ArrowDown');
    const back = await at();
    await press('}');
    assert.equal(await at(), 'ans0');
    await press('r');
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('status-reply-input')), true, 'r: the reply box has the keyboard');
    await press('Escape');
    assert.equal(await at(), 'ans0', 'Esc: back to the item');
    void back;

    // ── o opens the attachments in the viewer ──
    await press('o');
    await page.locator('.artifact-reader').waitFor();
    await press('Escape');
    await page.waitForFunction(() => !document.querySelector('.artifact-reader'));

    // ── Folds: → opens "N seen", → goes to its first item, ← back up to the fold, ← closes it ──
    await title('ans0').focus();
    await press('}');
    await press('{');
    for (let i = 0; i < 12 && (await at()) !== 'fold:seen:answers'; i++) await press('j');
    assert.equal(await at(), 'fold:seen:answers', 'the "N seen" fold is a stop of its own');
    await press('ArrowRight');
    await settle();
    assert.equal(await page.locator('[data-status-fold="seen:answers"]').getAttribute('aria-expanded'), 'true', '→ opens the fold');
    assert.equal(await at(), 'fold:seen:answers', 'the focus stays on it');
    await press('ArrowRight');
    assert.equal(await at(), 'ans1', '→ again: its first item');
    await press('ArrowLeft');
    assert.equal(await at(), 'fold:seen:answers', '← on an item under a fold: up to the fold');
    await press('ArrowLeft');
    await settle();
    assert.equal(await page.locator('[data-status-fold="seen:answers"]').getAttribute('aria-expanded'), 'false', '← closes it');

    // ── Alt+↓ moves an item down its section ──
    await title('w10').focus();
    await press('Alt+ArrowDown');
    await page.waitForFunction(() => true);
    await settle();
    const order = requests.filter((r) => r.method === 'PUT').at(-1)?.body.order || [];
    assert.ok(order.indexOf('w10') === order.indexOf('w11') + 1, 'Alt+↓ moves it one down');
    assert.equal(await at(), 'w10', 'and the focus moves with it');

    // ── A live update keeps the focus: on the item that changed, and on another ──
    await title('w20').focus();
    Object.assign(find('w20'), { title: 'Work item 21 (renamed)', updatedAt: 2 });
    Object.assign(find('w21'), { status: 'working' });
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => document.querySelector('[data-todo-id="w20"] .todo-ov-title')?.textContent === 'Work item 21 (renamed)');
    await settle();
    assert.equal(await at(), 'w20', 'its own row redrawn: the focus is on the new one');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Work item 21 (renamed)');
    // The focus inside an open item: another item's update leaves it where it is.
    await press('Enter');
    await settle();
    await press('ArrowRight');
    const inside = await page.evaluate(() => document.activeElement.outerHTML.slice(0, 60));
    Object.assign(find('w30'), { title: 'Work item 31 (renamed)' });
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => document.querySelector('[data-todo-id="w30"] .todo-ov-title')?.textContent === 'Work item 31 (renamed)');
    assert.equal(await page.evaluate(() => document.activeElement.outerHTML.slice(0, 60)), inside, 'a control inside an open item keeps the focus');
    // The focused item itself changes while a control in it has the focus: the same control again.
    Object.assign(find('w20'), { body: 'New steps.' });
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => document.querySelector('#status-detail-w20')?.textContent.includes('New steps.'));
    await settle();
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('#status-detail-w20')), true, 'its redraw keeps the focus inside it');
    await press('Escape');
    assert.equal(await at(), 'w20');
    await shot('status-keys-tab-focus.png');

    // ── The shortcut help lists Status ──
    await page.locator('#tp-body').focus();
    await press('?');
    const help = page.locator('.help-panel');
    await help.waitFor();
    const statusHelp = await help.locator('.help-section').filter({ has: page.locator('.section-h', { hasText: /^Status$/ }) }).innerText();
    for (const words of ['Previous, next item', 'Previous / next section', 'Reply', 'mark as seen', 'Put away', 'Open attachments', 'Back to the item'])
      assert.ok(statusHelp.includes(words), `? lists “${words}”`);
    if (shotDir) {
      await help.locator('.help-section').filter({ has: page.locator('.section-h', { hasText: /^Status$/ }) }).scrollIntoViewIfNeeded();
      await help.locator('.help-section').filter({ has: page.locator('.section-h', { hasText: /^Status$/ }) }).screenshot({ path: path.join(shotDir, 'status-keys-help.png') });
    }
    await press('Escape');

    // ── Cost on 134 items: a key's own script, and a live update's repaint ──
    await title('w5').focus();
    const keyCost = await page.evaluate(() => {
      const times = [];
      for (let i = 0; i < 40; i++) {
        const started = performance.now();
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: i < 20 ? 'ArrowDown' : 'ArrowUp', bubbles: true, cancelable: true }));
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      return { median: times[20], max: times.at(-1) };
    });
    assert.ok(keyCost.median < 8 && keyCost.max < 50, `a move costs little on 134 items (median ${keyCost.median.toFixed(1)} ms, max ${keyCost.max.toFixed(1)} ms)`);
    const paintCost = await page.evaluate(() => {
      const { S, paintStatusTab } = window.todoTest;
      const times = [];
      for (let i = 0; i < 10; i++) {
        S.view.todos.items.find((x) => x.id === 'w40').title = `Work item 41 · ${i}`;
        const started = performance.now();
        paintStatusTab();
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      return { median: times[5], max: times.at(-1) };
    });
    assert.ok(paintCost.median < 40, `a live update repaints 134 items quickly (median ${paintCost.median.toFixed(1)} ms)`);
    if (process.env.STATUS_KEYS_COST) console.log(JSON.stringify({ keyCost, paintCost }));

    assert.deepEqual(errors, []);
    console.log('status keyboard (tab): ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
