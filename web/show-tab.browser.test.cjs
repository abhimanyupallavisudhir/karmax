// Show tab (task #1758, wiki features/browser-extension § Show tab): admin-docs #12
// told its person to "finish signup in the open Tello tab", and he could not find
// it. Now a task that waits on its person while it has pages open in their browser
// shows Show tab on its ask in the conversation, on its Status card and on its For
// you row; an agent's link to one of its pages (`#tab-<page>`) is the same button.
// A click asks tavya to bring that tab to the front and shows it live here (a
// window can stay behind others: Linux and Wayland let no program raise its own;
// on a phone the computer is elsewhere); when it cannot, it says why in one line
// (closed, offline), and a closed tab goes away. #1812: the owner's click on
// admin-docs #12's link showed him nothing.
// Run: node web/show-tab.browser.test.cjs   (SHOW_TAB_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const shots = process.env.SHOW_TAB_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.now() - 3600_000;
// What admin-docs #12 said: no link, so Show tab comes from tavya alone.
const ASK = 'I filled in everything I could on Trello’s sign-up. Please finish signup in the open Trello tab (it needs the code they texted you), then tell me here.';
// An agent that links the page (person_browser gives it the link): the link is the button.
const LINKED = 'I filled in everything I could on Trello’s sign-up. Please finish signup in [the Trello tab](http://console.test/org/workspace/tasks/1#tab-2) '
  + '(it needs the code they texted you), then tell me here.';
const TRELLO = { page: 2, kind: 'extension', browser: 'Chrome on macOS', title: 'Create your Trello account', site: 'trello.com', online: true, at: T0 + 2000 };
const ATLASSIAN = { page: 3, kind: 'extension', browser: 'Chrome on macOS', title: 'Atlassian account', site: 'atlassian.com', online: true, at: T0 + 1000 };
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

(async () => {
  const browser = await launch();
  let picture = PIXEL;
  try {
    // For screenshots, the live view shows a page as a browser would paint it.
    if (shots) {
      const painter = await browser.newPage({ viewport: { width: 1000, height: 640 } });
      await painter.setContent(`<body style="font:16px system-ui;margin:0;background:#f6f7fb"><div style="background:#16a34a;color:#fff;padding:14px 24px;font-weight:700">tello</div>
        <div style="max-width:420px;margin:40px auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 2px 10px #0001"><h2 style="margin-top:0">Checkout</h2>
        <p>Unlimited talk &amp; text, 1 month · <b>$6.85</b></p><div style="border:1px solid #ccd;border-radius:8px;padding:12px;margin:8px 0">Card number&nbsp;&nbsp;•••• •••• •••• ••••</div>
        <div style="display:flex;gap:8px"><div style="flex:1;border:1px solid #ccd;border-radius:8px;padding:12px">MM / YY</div><div style="flex:1;border:1px solid #ccd;border-radius:8px;padding:12px">CVC</div></div>
        <button style="margin-top:16px;width:100%;padding:12px;border:0;border-radius:8px;background:#16a34a;color:#fff;font-size:16px">Finalize Order</button></div></body>`);
      picture = `data:image/png;base64,${(await painter.screenshot()).toString('base64')}`;
      await painter.close();
    }
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const waiting = { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Finish signup in the Trello tab' } };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Sign up for Trello', workflow: 'software-dev', params: {}, tags: [], lastView: waiting };
    const open = async ({ pages = [TRELLO], shown = () => ({ shown: true, page: 2, browser: 'Chrome on macOS' }), path = '/org/workspace/tasks/1', phone = false, text = ASK, attachments } = {}) => {
      const messages = [
        { id: 'm0', role: 'user', text: 'Sign me up for Trello', ts: T0, author: 'user:u' },
        { id: 'm1', role: 'agent', text, ts: T0 + 3000, asks: true },
      ];
      const todos = [{ id: 'question:m1', kind: 'question', owner: 'you', title: 'Finish signup in the Trello tab', done: false, createdBy: 'system:asks',
        createdAt: T0 + 3000, updatedAt: T0 + 3000, messageId: 'm1', body: text, mayDecide: true, ...(attachments ? { attachments } : {}) }];
      if (attachments) messages[1].attachments = attachments;
      const view = { taskId: 't', stage: 'do', status: 'waiting', waitingFor: waiting.waitingFor, workflow: 'software-dev', messages,
        todos: { items: todos, reviewsForYou: [] }, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        ...(phone ? { userAgent: IPHONE, isMobile: true, hasTouch: true } : {}) });
      const sent = [];
      const viewed = [];
      const state = { pages };
      await fakeConsole(context, { project, tasks: [task], async api(p, request) {
        if (p === '/api/user/browser/pages') return { tasks: state.pages.length ? { t: state.pages } : {}, paths: state.pages.length ? { t: '/org/workspace/tasks/1' } : {} };
        if (p.startsWith('/api/user/browser/pages/view')) {
          const query = new URL(request.url()).searchParams;
          viewed.push({ task: query.get('task'), page: Number(query.get('page')) });
          return { shown: true, page: Number(query.get('page')), browser: 'tavya’s browser on ThinkPad', image: picture, title: 'Create your Trello account', site: 'trello.com', at: Date.now() };
        }
        if (p === '/api/user/browser/pages/show') {
          const body = request.postDataJSON();
          sent.push(body);
          const answer = shown(body);
          if (answer.code === 'closed') state.pages = state.pages.filter((page) => page.page !== answer.page);
          return answer;
        }
        if (p === '/api/tasks/t') return view;
        if (p === '/api/tasks/t/todos' || p === '/api/tasks/t/status') return { items: todos, reviewsForYou: [] };
        if (p.endsWith('/events')) return [];
        return undefined;
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`http://console.test${path}`);
      return { context, page, errors, sent, viewed };
    };
    /** The live view opened on that page, then closes. */
    const liveView = async (page, viewed, n) => {
      const dialog = page.locator('dialog.tab-view');
      await dialog.locator('img.tab-view-image:not([hidden])').waitFor();
      assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'Create your Trello account');
      assert.equal(viewed.at(-1).page, n);
      await dialog.locator('.tab-view-close').click();
      await page.waitForFunction(() => !document.querySelector('dialog.tab-view'));
    };

    // ── The ask in the conversation and its Status item, with no help from the agent: one tab, one click ──
    {
      const { context, page, errors, sent, viewed } = await open();
      const thread = page.locator('#ck-thread');
      const chip = thread.locator('.msg.agent .msg-show-tab .show-tab');
      await chip.waitFor();
      assert.equal((await chip.innerText()).trim(), 'Show tab');
      assert.equal(await chip.getAttribute('title'), 'Create your Trello account · trello.com — in Chrome on macOS', 'its page and site in the tooltip');
      // Only on the ask: the person's own message has none.
      assert.equal(await thread.locator('.msg.user .show-tab').count(), 0);
      // The Status card's Needs-you item has it too.
      const card = page.locator('#task-status');
      await card.locator('.todo-item .show-tab').waitFor();
      if (shots) await page.screenshot({ path: `${shots}/ask-desktop.png` });
      await chip.click();
      // Brought to the front there, and live here.
      await page.locator('dialog.tab-view img:not([hidden])').waitFor();
      if (shots) await page.screenshot({ path: `${shots}/live-view-desktop.png` });
      await liveView(page, viewed, 2);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      await card.locator('.todo-item .show-tab').click();
      await page.waitForTimeout(150);
      assert.deepEqual(sent[1], { task: 't', page: 2 });
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── The agent linked the page: the link is the button (no second one under it), and it goes nowhere ──
    {
      const { context, page, errors, sent, viewed } = await open({ text: LINKED });
      const thread = page.locator('#ck-thread');
      const link = thread.locator('.msg.agent a[href*="#tab-2"]');
      await link.waitFor();
      await page.locator('#task-status .todo-item .show-tab').waitFor();
      assert.equal(await thread.locator('.msg-show-tab').count(), 0, 'one button: the link');
      if (shots) await page.screenshot({ path: `${shots}/link-desktop.png` });
      assert.equal((await link.innerText()).trim(), 'the Trello tab');
      const before = page.url();
      await link.hover();
      assert.equal(await link.getAttribute('title'), 'Create your Trello account · trello.com — in Chrome on macOS');
      await link.click();
      await liveView(page, viewed, 2);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      assert.equal(page.url(), before, 'the link does not navigate');
      assert.equal(context.pages().length, 1, 'nor opens a tab');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── The tab was closed: said in one line, and the button goes ──
    {
      const { context, page, errors } = await open({ shown: () => ({ shown: false, code: 'closed', reason: 'That tab was closed.', page: 2, browser: 'Chrome on macOS' }) });
      const chip = page.locator('#ck-thread .msg-show-tab .show-tab');
      await chip.click();
      await page.locator('.toast', { hasText: 'That tab was closed.' }).waitFor();
      await page.waitForFunction(() => !document.querySelector('#ck-thread .msg-show-tab'));
      assert.equal(await page.locator('#task-status .show-tab').count(), 0, 'nor on the Status card');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Too old to bring it forward: it still shows live here ──
    {
      const { context, page, errors, viewed } = await open({ shown: () => ({ shown: false, code: 'update', reason: 'Update the tavya extension to show its tabs.', page: 2 }) });
      await page.locator('#ck-thread .msg-show-tab .show-tab').click();
      await liveView(page, viewed, 2);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Offline: why, in one line; the button stays ──
    {
      const { context, page, errors } = await open({ shown: () => ({ shown: false, code: 'offline', reason: 'Chrome on macOS is offline.', page: 2 }) });
      await page.locator('#ck-thread .msg-show-tab .show-tab').click();
      await page.locator('.toast', { hasText: 'Chrome on macOS is offline.' }).waitFor();
      assert.equal(await page.locator('#ck-thread .msg-show-tab .show-tab').count(), 1);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Several pages: a small menu, one item each ──
    {
      const { context, page, errors, sent, viewed } = await open({ pages: [TRELLO, ATLASSIAN], shown: (body) => ({ shown: true, page: body.page, browser: 'Chrome on macOS' }) });
      const menu = page.locator('#ck-thread .msg-show-tab details.show-tab-menu');
      await menu.locator('summary').click();
      const items = menu.locator('[data-show-tab]');
      assert.deepEqual((await items.allInnerTexts()).map((text) => text.replace(/\s+/g, ' ').trim()),
        ['Create your Trello account trello.com', 'Atlassian account atlassian.com']);
      if (shots) await page.screenshot({ path: `${shots}/ask-menu-desktop.png` });
      await items.nth(1).click();
      await liveView(page, viewed, 3);
      assert.deepEqual(sent, [{ task: 't', page: 3 }]);
      assert.equal(await menu.evaluate((element) => element.open), false, 'the menu closes');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── On a phone: the tab live, here; nothing is brought forward on a computer nobody is at ──
    {
      const { context, page, errors, sent, viewed } = await open({ phone: true });
      const chip = page.locator('#ck-thread .msg-show-tab .show-tab');
      await chip.waitFor();
      if (shots) { await chip.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/ask-phone.png` }); }
      await chip.click();
      await page.locator('dialog.tab-view img:not([hidden])').waitFor();
      if (shots) await page.screenshot({ path: `${shots}/live-view-phone.png` });
      await liveView(page, viewed, 2);
      assert.deepEqual(sent, []);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── A task row that waits on you (For you, any list) ──
    {
      const { context, page, errors, sent, viewed } = await open({ path: '/org/workspace' });
      const row = page.locator('.task-row[data-id="t"]');
      await row.locator('.show-tab').waitFor();
      if (shots) await page.screenshot({ path: `${shots}/row-desktop.png` });
      await row.locator('.show-tab').click();
      await liveView(page, viewed, 2);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      assert.ok(!/\/tasks\//.test(page.url()), 'the row did not open');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── An ask's `tab` (its Show tab attachment), and a link drawn away from its task's page ──
    {
      const tab = [{ kind: 'open', label: 'Create your Trello account', target: 'http://console.test/org/workspace/tasks/1#tab-2' }];
      const { context, page, errors, sent, viewed } = await open({ attachments: tab });
      const chip = page.locator('#task-status a.show-tab-link').first();
      await chip.waitFor();
      // One Show tab per place: the ask's own, no second one beside it.
      assert.equal((await chip.innerText()).trim(), 'Show tab');
      assert.equal(await chip.getAttribute('title'), 'Create your Trello account');
      assert.equal(await page.locator('#task-status .show-tab').count(), 0);
      assert.equal(await page.locator('#ck-thread .msg-show-tab').count(), 0);
      assert.equal(await page.locator('#ck-thread a.show-tab-link').count(), 1);
      assert.equal(await chip.getAttribute('target'), null, 'not a new browser tab');
      if (shots) await page.screenshot({ path: `${shots}/ask-tab-attachment.png` });
      await chip.click();
      await liveView(page, viewed, 2);
      assert.deepEqual(sent.at(-1), { task: 't', page: 2 });
      // The same link anywhere else in tavya (a list, another task) is that task's tab: S.browserPagePaths maps it.
      const calls = sent.length;
      await page.evaluate(() => {
        history.replaceState(history.state, '', '/org/other/tasks/7');
        const a = document.createElement('a');
        a.href = '/org/workspace/tasks/1#tab-2';
        a.textContent = 'the Trello tab';
        document.body.appendChild(a);
        a.click();
      });
      await liveView(page, viewed, 2);
      assert.deepEqual(sent.slice(calls), [{ task: 't', page: 2 }]);
      // A tab nobody has open: one line, and nothing navigates.
      const before = page.url();
      await page.evaluate(() => {
        const a = document.createElement('a');
        a.href = '/org/workspace/tasks/1#tab-9';
        a.textContent = 'old tab';
        document.body.appendChild(a);
        a.click();
      });
      await page.locator('.toast', { hasText: 'isn’t open in your browser any more' }).waitFor();
      assert.equal(page.url(), before);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── No pages in your browser: no button anywhere ──
    {
      const { context, page, errors } = await open({ pages: [] });
      await page.locator('#ck-thread .msg.agent[data-message-id="m1"]').waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.show-tab').count(), 0);
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('show-tab: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
