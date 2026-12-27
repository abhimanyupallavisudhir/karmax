// Real browser: the rail's Status card's keyboard (wiki features/task-status §
// Keyboard), on a card the size of the CEO's (~130 items): the same keys as the
// Status tab (web/status-keyboard.browser.test.cjs). The card is one Tab stop —
// 234 on master — and Tab from an item reaches its own buttons (Reply, Allow,
// Deny…) before leaving; ↑ ↓ j k Home End { } move; Enter opens the item in the
// Status tab; → ← open and close a fold; r x e o act on the item; Esc goes back
// to the item, then out. A live update keeps the focus. Phones: the card is the
// bar it was, and a tap on the tab shows no focus ring.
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
    await page.goto('http://status-card-keys.test/');
    await page.waitForFunction(() => window.todoTest);
    await page.evaluate(async (rec) => {
      const { S, openTask } = window.todoTest;
      document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
      S.tasks = [rec]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
      S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
      await openTask('t1');
    }, record);
    const card = page.locator('#task-status');
    await card.locator('.todo-text').first().waitFor();
    const shotDir = process.env.SCREENSHOT_DIR;
    const shot = async (name, target = page, clip) => { if (shotDir) { fs.mkdirSync(shotDir, { recursive: true }); await target.screenshot({ path: path.join(shotDir, name), ...(clip ? { clip } : {}) }); } };
    const at = () => page.evaluate(() => {
      const el = document.activeElement;
      if (el?.matches('.todo-text, .todo-ov-title')) return `${el.matches('.todo-ov-title') ? 'tab:' : ''}${el.closest('[data-todo-id]').dataset.todoId}`;
      if (el?.dataset.statusFold) return `fold:${el.dataset.statusFold}`;
      return el === document.body ? 'body' : `${el.tagName.toLowerCase()}.${el.className}:${el.textContent.trim().slice(0, 20)}`;
    });
    const press = async (...keys) => { for (const key of keys) await page.keyboard.press(key); };
    const settle = () => page.waitForTimeout(80);

    // ── Semantics: a named region, headings, a list per section ──
    assert.equal(await card.getAttribute('aria-label'), 'Status');
    assert.deepEqual(await card.locator('[role=heading][aria-level="3"]').allInnerTexts(), ['Needs you', 'Answers', 'Info', "Agent's work"]);
    assert.equal(await card.locator('[data-todo-id="w0"] .todo-text').getAttribute('aria-label'), 'Work item 1, Working');

    // ── One Tab stop for the items (master: 234 stops in the card) ──
    const tabbable = () => card.evaluate((el) => [...el.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')]
      .filter((x) => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length).map((x) => x.closest('[data-todo-id]')?.dataset.todoId || x.className.split(' ')[0]));
    const before = await tabbable();
    const ids = new Set(todos.items.map((x) => x.id));
    const itemStops = before.filter((stop) => ids.has(stop));
    assert.deepEqual([...new Set(itemStops)], ['form:m2:0'], `one item in the Tab order (got ${before.join(', ')})`);
    assert.ok(before.length <= 10, `the card is a handful of Tab stops (${before.length}), not one per control`);

    // ── Tab into it; ↓ j k ↑ Home End { } move ──
    await page.locator('#todo-plus').focus();
    await press('Tab');
    assert.equal(await at(), 'form:m2:0', 'Tab from the card\'s head: its first item');
    const ring = await card.locator('[data-todo-id="form:m2:0"]').evaluate((li) => getComputedStyle(li).boxShadow);
    assert.ok(ring && ring !== 'none', `the focused item is ringed (${ring})`);
    await shot('status-keys-card-focus.png', page, await card.boundingBox().then((b) => ({ x: b.x - 8, y: b.y - 8, width: b.width + 16, height: Math.min(b.height + 16, 560) })));
    await press('ArrowDown', 'j');
    assert.equal(await at(), 'redirect');
    await press('k', 'ArrowUp', 'End');
    assert.equal(await at(), 'fold:seen:work', 'End: the last stop');
    await press('Home', '}');
    assert.equal(await at(), 'ans0', '} — the next section');
    await press('}', '{');
    assert.equal(await at(), 'ans0', '{ — back a section');
    await press('{');
    assert.equal(await at(), 'form:m2:0');

    // ── Tab from an item reaches its own buttons: Allow a request without a mouse ──
    await press('Home', 'j');
    assert.equal(await at(), 'permission:p1');
    const controls = [];
    for (let i = 0; i < 3; i++) { await press('Tab'); controls.push(await at()); }
    assert.deepEqual(controls.map((c) => c.split(':').pop()), ['', 'Allow', 'Deny'], `Tab: its Reply, Allow, Deny (got ${controls.join(' | ')})`);
    await press('Shift+Tab');
    await press('Enter');
    for (let i = 0; i < 50 && !requests.some((r) => r.path === '/api/permission-requests/p1/resolve'); i++) await page.waitForTimeout(20);
    assert.deepEqual(requests.find((r) => r.path === '/api/permission-requests/p1/resolve')?.body, { action: 'approve' }, 'Enter on Allow');
    await page.waitForFunction(() => !document.querySelector('#task-status .todo-list:not(.todo-done-list) [data-todo-id="permission:p1"]'));
    await settle();
    assert.equal(await at(), 'redirect', 'answered, it folds under "N done": the focus goes to the next item, not to the page');

    // ── x ticks a step, marks an answer seen; r replies; o opens the attachments ──
    await press('x');
    for (let i = 0; i < 50 && !requests.some((r) => r.method === 'PATCH' && r.path === '/api/tasks/t1/status/redirect'); i++) await page.waitForTimeout(20);
    assert.equal(requests.find((r) => r.method === 'PATCH' && r.path === '/api/tasks/t1/status/redirect')?.body.done, true, 'x ticks the step');
    await settle();
    await page.locator('[data-todo-id="ans1"] .todo-text').focus();
    await press('x');
    await page.waitForFunction(() => !document.querySelector('#task-status .todo-list:not(.todo-done-list) [data-todo-id="ans1"]'));
    await settle();
    assert.ok(requests.some((r) => r.path === '/api/tasks/t1/status/seen' && r.body.ids[0] === 'ans1'), 'x marks it seen');
    assert.equal(await at(), 'ans2', 'x: on to the next');
    await press('r');
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('status-reply-input')), true, 'r opens the reply box');
    await press('Escape');
    await press('Escape');
    assert.equal(await at(), 'ans2', 'Esc, Esc: the box closes, then back to the item');
    await press('Escape');
    assert.equal(await at(), 'body', 'Esc on the item leaves the list');
    await page.locator('[data-todo-id="ans0"] .todo-text').focus();
    await press('o');
    await page.locator('.artifact-reader').waitFor();
    await press('Escape');
    await page.waitForFunction(() => !document.querySelector('.artifact-reader'));

    // ── A fold: → opens, → to its first item, ← up, ← closes ──
    await page.locator('#task-status [data-status-fold="seen:answers"]').focus();
    await press('ArrowRight');
    await settle();
    assert.equal(await page.locator('#task-status [data-status-fold="seen:answers"]').getAttribute('aria-expanded'), 'true');
    assert.equal(await at(), 'fold:seen:answers', 'the fold keeps the focus as it opens');
    await press('ArrowRight');
    assert.equal(await at(), 'ans1');
    await press('ArrowLeft', 'ArrowLeft');
    await settle();
    assert.equal(await page.locator('#task-status [data-status-fold="seen:answers"]').getAttribute('aria-expanded'), 'false');

    // ── A live update keeps the focus on its item (its own change, and another's) ──
    await page.locator('[data-todo-id="w20"] .todo-text').focus();
    Object.assign(find('w20'), { title: 'Work item 21 (renamed)' });
    Object.assign(find('w0'), { status: 'done', done: true, unseen: true });
    find('ans3').unseen = false; find('ans3').seenAt = Date.now();
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => document.querySelector('#task-status [data-todo-id="w20"] .todo-text')?.textContent === 'Work item 21 (renamed)');
    await settle();
    assert.equal(await at(), 'w20', 'a live update keeps the focus on the item');
    // The item itself goes (seen elsewhere): the focus goes to the one in its place.
    find('w20').status = 'done'; find('w20').done = true; find('w20').seenAt = Date.now();
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => !document.querySelector('#task-status .todo-list:not(.todo-done-list) [data-todo-id="w20"]'));
    await settle();
    assert.equal(await at(), 'w21', 'its item gone: the next one has the focus');

    // ── Enter opens it in the Status tab, expanded, with the focus ──
    await press('Enter');
    await page.locator('#status-tab').waitFor();
    await settle();
    assert.equal(await at(), 'tab:w21', 'the Status tab, on the item');
    assert.equal(await page.locator('[data-todo-id="w21"] .todo-ov-title').getAttribute('aria-expanded'), 'true');
    assert.deepEqual(errors, []);

    // ── Phones: the card is the bar it was; a tap opens an item and shows no focus ring ──
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => { window.todoTest.setTaskTab('checkin'); });
    await page.locator('#status-peek').waitFor();
    assert.equal(await page.locator('#task-status').isVisible().catch(() => false), false, 'no card on a phone: the bar');
    await page.locator('#status-peek').click();
    await page.locator('#status-tab .todo-ov-title').first().waitFor();
    await page.locator('[data-todo-id="w30"] .todo-ov-title').click();
    await settle();
    assert.equal(await page.locator('[data-todo-id="w30"] .todo-ov-title').getAttribute('aria-expanded'), 'true', 'a tap opens it');
    assert.equal(await page.locator('.todo-ov-item:has(.todo-ov-title:focus-visible)').count(), 0, 'a tap shows no ring');
    await shot('status-keys-phone.png');
    assert.deepEqual(errors, []);
    console.log('status keyboard (card): ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
