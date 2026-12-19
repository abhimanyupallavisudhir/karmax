// A browser ask card's Always ▾ (wiki features/autonomy § Cards): “Always
// here” and “Always this kind” apply in one click (then Done · Undo); “Switch
// to <preset>” is confirmed in place — its first click turns it into
// “Confirm · <what changes>”, and only a second click at least 400 ms later
// applies it (a double-click only arms it); the next preset
// is never skipped: Delegated without an Authorizer is a link to choosing one.
// Run: node web/ask-card-always.browser.test.cjs   (ASK_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const shots = process.env.ASK_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.now() - 600_000;
const card = (id, shortcuts) => ({ id, taskId: 't', organizationId: 'o', status: 'open', mayDecide: true, policy: 'ask', createdAt: T0,
  source: { kind: 'browser', connectionId: 'browser-action:u', label: 'Your browser', server: 'shop.example' }, args: { kind: 'action' },
  message: 'Click **“Send”** on **shop.example** in your browser? It sends a message.', request: { mode: 'form' },
  autonomy: { row: 'act', kind: 'send', place: { kind: 'site', key: 'shop.example' }, what: 'Send', shortcuts } });

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Shop', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    const open = async (shortcuts, viewport = { width: 1280, height: 900 }) => {
      const view = { taskId: 't', stage: 'do', status: 'active', workflow: 'software-dev', pendingDecisions: 1, approvalRequests: 1, messages: [{ id: 'm0', role: 'user', text: 'Buy it', ts: T0, author: 'user:u' }],
        todos: { items: [], reviewsForYou: [] }, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport });
      const sent = [];
      await fakeConsole(context, { project, tasks: [task], async api(p, request) {
        if (request.method() !== 'GET') { sent.push({ path: p, body: request.postDataJSON() }); return { done: true, undo: 7, card: { status: 'accepted' } }; }
        if (p === '/api/tasks/t') return view;
        if (p === '/api/tasks/t/elicitations') return [card('el_1', shortcuts)];
        if (p === '/api/tasks/t/todos') return { items: [], reviewsForYou: [] };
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
      return { page, context, sent, errors, ask };
    };

    // With an Authorizer: Switch to Delegated, confirmed in place.
    {
      const { page, context, sent, errors, ask } = await open([{ kind: 'here', label: 'Always allow this on shop.example' },
        { kind: 'preset', label: 'Switch to Delegated', preview: 'Sensitive places, Security, Lending access: Authorizer' }]);
      await ask.locator('summary').click();
      const item = ask.locator('[data-ask-shortcut="preset"]');
      assert.equal(await item.innerText(), 'Switch to Delegated');
      await item.click();
      // Not applied yet: it says what changes.
      assert.equal((await item.innerText()).replace(/\s+/g, ' '), 'Confirm · Sensitive places, Security, Lending access: Authorizer');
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
    // A resize closes an open Always ▾: it was placed for the old size (as a scroll does).
    {
      const { page, context, errors, ask } = await open([{ kind: 'here', label: 'Always allow this on shop.example' }]);
      await ask.locator('summary').click();
      assert.equal(await ask.locator('details.ask-always').evaluate((d) => d.open), true);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => !document.querySelector('details.ask-always[open]'));
      assert.deepEqual(errors, []);
      await context.close();
    }
    // With ASK_SCREENSHOTS: the same Confirm in place on a phone.
    if (shots) {
      const { page, context, ask } = await open([{ kind: 'here', label: 'Always allow this on shop.example' },
        { kind: 'preset', label: 'Switch to Delegated', preview: 'Sensitive places, Security, Lending access: Authorizer' }], { width: 390, height: 844 });
      await ask.scrollIntoViewIfNeeded();
      await ask.locator('summary').click();
      await ask.locator('[data-ask-shortcut="preset"]').click();
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${shots}/ask-card-confirm-phone.png` });
      await context.close();
    }
    // A fast double-click only arms it: the confirming click must come after the preview could be read.
    {
      const { page, context, sent, errors, ask } = await open([{ kind: 'preset', label: 'Switch to Delegated', preview: 'Sensitive places, Security, Lending access: Authorizer' }]);
      await ask.locator('summary').click();
      const item = ask.locator('[data-ask-shortcut="preset"]');
      await item.dblclick();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(sent.length, 0);
      assert.match((await item.innerText()).replace(/\s+/g, ' '), /^Confirm · /);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await item.click();
      await page.waitForFunction(() => true);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(sent.filter((s) => s.path === '/api/autonomy/shortcut').map((s) => s.body), [{ card: 'el_1', task: 't', kind: 'preset' }]);
      assert.deepEqual(errors, []);
      await context.close();
    }
    // “Always here”: one click.
    {
      const { context, sent, ask } = await open([{ kind: 'here', label: 'Always allow this on shop.example' }]);
      await ask.locator('summary').click();
      await ask.locator('[data-ask-shortcut="here"]').click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(sent.map((s) => s.body), [{ card: 'el_1', task: 't', kind: 'here' }]);
      await context.close();
    }
    // No Authorizer: Delegated is not skipped; its entry links to choosing one.
    {
      const { page, context, sent, ask } = await open([{ kind: 'here', label: 'Always allow this on shop.example' },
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
