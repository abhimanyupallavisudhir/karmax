// A browser ask card's Always ▾ (wiki features/autonomy § Cards): “Always
// here” and “Always this kind” apply in one click (then Done · Undo); “Switch
// to <preset>” is confirmed in place — its first click turns it into
// “Switch to Delegated? · Confirm” with what changes below, and only a second click at least 400 ms later
// applies it (a double-click only arms it); the next preset
// is never skipped: Delegated without an Authorizer is a link to choosing one.
// Run: node web/ask-card-always.browser.test.cjs   (ASK_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const shots = process.env.ASK_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.now() - 600_000;
// A Send on an email site (a sensitive place) under Balanced with an Authorizer chosen: the three shortcuts the server
// offers there (tests/autonomy-model.test.ts “shortcuts” checks shortcutsFor gives exactly these).
const ALL = [{ kind: 'here', label: 'Always allow this on mail.example' }, { kind: 'kind', label: 'Sensitive places: your Authorizer decides' },
  { kind: 'preset', label: 'Switch to Delegated', preview: 'Sensitive places, Security, Lending access: Authorizer' }];
const card = (id, shortcuts) => ({ id, taskId: 't', organizationId: 'o', status: 'open', mayDecide: true, policy: 'ask', createdAt: T0,
  source: { kind: 'browser', connectionId: 'browser-action:u', label: 'Your browser', server: 'mail.example' }, args: { kind: 'action' },
  message: 'Click **“Send”** on **mail.example** in your browser? It sends a message.', request: { mode: 'form' },
  autonomy: { row: 'sensitive', kind: 'send', place: { kind: 'site', key: 'mail.example' }, what: 'Send', shortcuts } });
// Its Status item, as the server derives it (src/platform/api.ts, case 'elicitation'): the ask's one place on the task page (#1592).
const route = (body) => ({ method: 'POST', path: '/api/autonomy/shortcut', body });
const statusItemOf = (id, shortcuts) => ({ id: `elicitation:${id}`, kind: 'elicitation', requestId: id, owner: 'you', section: 'you', mayDecide: true,
  title: 'Click “Send” on mail.example in your browser?', createdAt: T0, updatedAt: T0, changedAt: T0,
  actions: [{ label: 'Allow once', primary: true, route: { method: 'POST', path: `/api/tasks/t/elicitations/${id}`, body: { action: 'accept' } } },
    { label: 'Deny', route: { method: 'POST', path: `/api/tasks/t/elicitations/${id}`, body: { action: 'decline' } } }],
  shortcuts: shortcuts.map((s) => ({ ...s, route: route({ card: id, task: 't', kind: s.kind }) })) });

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Shop', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    // `more`: items added to the card later (a live update), read on each load.
    const open = async (shortcuts, viewport = { width: 1280, height: 900 }, more = [], statusItem = statusItemOf) => {
      const view = { taskId: 't', stage: 'do', status: 'active', workflow: 'software-dev', pendingDecisions: 1, approvalRequests: 1, messages: [{ id: 'm0', role: 'user', text: 'Buy it', ts: T0, author: 'user:u' }],
        todos: { items: [statusItem('el_1', shortcuts)], reviewsForYou: [] }, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport });
      const sent = [];
      const { sockets } = await fakeConsole(context, { project, tasks: [task], async api(p, request) {
        if (request.method() !== 'GET') {
          const body = request.postDataJSON();
          sent.push({ path: p, body });
          return p === '/api/autonomy/shortcut' && body.request ? { done: true, undo: 7, allowOnce: true } : { done: true, undo: 7, card: { status: 'accepted' } };
        }
        if (p === '/api/tasks/t') return { ...view, todos: { items: [statusItem('el_1', shortcuts), ...more], reviewsForYou: [] } };
        if (p === '/api/tasks/t/elicitations') return [card('el_1', shortcuts)];
        if (p === '/api/tasks/t/todos') return { items: [statusItem('el_1', shortcuts), ...more], reviewsForYou: [] };
        if (p.endsWith('/events')) return [];
        return undefined;
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/1');
      const ask = page.locator('[data-ask-card="el_1"]').first();
      await ask.locator('summary').waitFor();
      // A live update, as the gateway sends it when the card changes.
      const update = () => sockets.at(-1).send(JSON.stringify({ seq: 1, type: 'status.updated', taskId: 't', projectId: 'p', ts: Date.now(), payload: {} }));
      return { page, context, sent, errors, ask, update };
    };

    // With an Authorizer: Always ▾ offers all three; Switch to Delegated is confirmed in place.
    {
      const { page, context, sent, errors, ask } = await open(ALL);
      // The task page's one place for it is the Status card: no Requests box in the conversation (#1592).
      assert.equal(await ask.evaluate((el) => !!el.closest('#task-status')), true);
      assert.equal(await page.locator('#task-approval-requests').count(), 0);
      await ask.locator('summary').click();
      assert.deepEqual(await ask.getByRole('menuitem').allInnerTexts(), ALL.map((s) => s.label));
      const item = ask.locator('[data-ask-shortcut="preset"]');
      assert.equal(await item.innerText(), 'Switch to Delegated');
      await item.click();
      // Not applied yet: it names the switch, and says what changes on the line below.
      assert.equal(await item.locator(':scope > span').first().innerText(), 'Switch to Delegated? · Confirm');
      assert.equal(await item.locator('.ask-always-preview').innerText(), 'Sensitive places, Security, Lending access: Authorizer');
      assert.equal(sent.length, 0);
      assert.equal(await ask.locator('details.ask-always').evaluate((d) => d.open), true);
      if (shots) await page.screenshot({ path: `${shots}/ask-card-confirm-desktop.png` });
      await new Promise((resolve) => setTimeout(resolve, 450));
      await item.click();
      await page.waitForFunction(() => true);
      assert.deepEqual(sent.filter((s) => s.path === '/api/autonomy/shortcut').map((s) => s.body), [{ card: 'el_1', task: 't', kind: 'preset' }]);
      assert.deepEqual(errors, []);
      await context.close();
    }
    // An open Always ▾ follows its button through a resize (a phone's address bar, a window narrowed), inside the window.
    {
      const { page, context, errors, ask } = await open([ALL[0]]);
      await ask.locator('summary').click();
      assert.equal(await ask.locator('details.ask-always').evaluate((d) => d.open), true);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => {
        const menu = document.querySelector('details.ask-always[open] .ask-always-menu')?.getBoundingClientRect();
        return menu && menu.left >= 0 && menu.right <= innerWidth;
      });
      // Scrolled until its button is off the screen, it closes.
      await page.evaluate(() => {
        const at = document.querySelector('details.ask-always[open] summary');
        document.body.style.paddingBottom = '3000px';
        scrollTo(0, at.getBoundingClientRect().bottom + scrollY + 50);
      });
      await page.waitForFunction(() => !document.querySelector('details.ask-always[open]'));
      assert.deepEqual(errors, []);
      await context.close();
    }
    // With ASK_SCREENSHOTS: the same Confirm in place on a phone, where the Status card is the Status tab.
    if (shots) {
      const { page, context, errors } = await open(ALL, { width: 390, height: 844 });
      await page.goto('http://console.test/org/workspace/tasks/1/status');
      const row = page.locator('#status-tab li.todo-ov-item', { hasText: /mail\.example/ }).first();
      await row.locator('[data-todo-toggle]').click();
      const ask = row.locator('[data-ask-card="el_1"]').first();
      await ask.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await ask.locator('summary').click();
      await ask.locator('[data-ask-shortcut="preset"]').click();
      assert.equal(await ask.locator('[data-ask-shortcut="preset"] > span').first().innerText(), 'Switch to Delegated? · Confirm');
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${shots}/ask-card-confirm-phone.png` });
      assert.deepEqual(errors, []);
      await context.close();
    }
    // A fast double-click only arms it: the confirming click must come after the preview could be read.
    {
      const { page, context, sent, errors, ask } = await open([ALL[2]]);
      await ask.locator('summary').click();
      const item = ask.locator('[data-ask-shortcut="preset"]');
      await item.dblclick();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(sent.length, 0);
      assert.match((await item.innerText()).replace(/\s+/g, ' '), /^Switch to Delegated\? · Confirm /);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await item.click();
      await page.waitForFunction(() => true);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(sent.filter((s) => s.path === '/api/autonomy/shortcut').map((s) => s.body), [{ card: 'el_1', task: 't', kind: 'preset' }]);
      assert.deepEqual(errors, []);
      await context.close();
    }
    // A live update while Always ▾ is open (Switch armed) keeps it open and armed, and its next click sends once.
    {
      const more = [];
      const { page, context, sent, errors, ask, update } = await open(ALL, undefined, more);
      await ask.locator('summary').click();
      const item = ask.locator('[data-ask-shortcut="preset"]');
      await item.click();
      more.push({ id: 'w1', section: 'work', title: 'Something else', status: 'working', createdAt: T0, updatedAt: T0, changedAt: T0 });
      update();
      await page.locator('#task-status .todo-item', { hasText: 'Something else' }).waitFor();
      assert.equal(await ask.locator('details.ask-always').evaluate((d) => d.open), true);
      assert.equal(await item.locator(':scope > span').first().innerText(), 'Switch to Delegated? · Confirm');
      await new Promise((resolve) => setTimeout(resolve, 450));
      await item.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(sent.filter((s) => s.path === '/api/autonomy/shortcut').map((s) => s.body), [{ card: 'el_1', task: 't', kind: 'preset' }]);
      assert.deepEqual(errors, []);
      await context.close();
    }
    // “Always here”: one click.
    {
      const { context, sent, ask } = await open([ALL[0]]);
      await ask.locator('summary').click();
      await ask.locator('[data-ask-shortcut="here"]').click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(sent.map((s) => s.body), [{ card: 'el_1', task: 't', kind: 'here' }]);
      await context.close();
    }
    // A request kept with its card (a permission, a vault use, a spend …): “Always here” changes the table through its own
    // body, then its Allow once answers the request through the request's own route (src/platform/api.ts requestShortcuts).
    {
      const body = (kind) => ({ request: 'permission', id: 'preq_1', task: 't', organizationId: 'o', kind });
      const permission = (id, shortcuts) => ({ id: 'permission:preq_1', kind: 'permission', requestId: 'preq_1', owner: 'you', section: 'you', mayDecide: true,
        title: 'Allow review:approve', createdAt: T0, updatedAt: T0, changedAt: T0,
        actions: [{ label: 'Allow once', primary: true, route: { method: 'POST', path: '/api/permission-requests/preq_1/resolve?organizationId=o', body: { action: 'approve' } } },
          { label: 'Deny', route: { method: 'POST', path: '/api/permission-requests/preq_1/resolve?organizationId=o', body: { action: 'deny' } } }],
        shortcuts: shortcuts.map((s) => ({ ...s, route: route(body(s.kind)) })) });
      const lending = [{ kind: 'here', label: 'Always allow this for Review approvals' }, { kind: 'kind', label: 'Lending: your Authorizer decides' }];
      const { page, context, sent, errors } = await open(lending, undefined, [], permission);
      const ask = page.locator('#task-status [data-ask-card="preq_1"]').first();
      await ask.locator('summary').click();
      assert.deepEqual(await ask.getByRole('menuitem').allInnerTexts(), lending.map((s) => s.label));
      if (shots) await page.screenshot({ path: `${shots}/ask-card-permission-desktop.png` });
      await ask.locator('[data-ask-shortcut="here"]').click();
      await page.waitForFunction(() => true);
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.deepEqual(sent.map((s) => [s.path, s.body]), [['/api/autonomy/shortcut', body('here')],
        ['/api/permission-requests/preq_1/resolve', { action: 'approve' }]]);
      assert.deepEqual(errors, []);
      await context.close();
    }
    // No Authorizer: Delegated is not skipped; its entry links to choosing one.
    {
      const { page, context, sent, ask } = await open([ALL[0], { kind: 'kind', label: 'Sensitive places: always allow' },
        { kind: 'preset', label: 'Delegated needs an Authorizer · Choose…', needsAuthorizer: true }]);
      await ask.locator('summary').click();
      const link = ask.getByRole('menuitem', { name: 'Delegated needs an Authorizer · Choose…' });
      assert.match(await link.getAttribute('href'), /\/profile#autonomy$/);
      assert.equal(await ask.locator('[data-ask-shortcut="preset"]').count(), 0);
      if (shots) await page.screenshot({ path: `${shots}/ask-card-needs-authorizer.png` });
      assert.equal(sent.length, 0);
      await context.close();
    }
    console.log('ask-card-always: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
