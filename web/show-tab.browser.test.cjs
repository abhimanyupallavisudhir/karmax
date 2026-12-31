// Show tab (task #1758, wiki features/browser-extension § Show tab): admin-docs #12
// told its person to "finish signup in the open Tello tab", and he could not find
// it. Now a task that waits on its person while it has pages open in their browser
// shows Show tab on its ask in the conversation and on its Status card; an agent's
// link to one of its pages (`#tab-<page>`) is the same button. Never in a task list
// (the owner, 2026-12-29: "Show tab shouldn't be in the task lists"): the task's
// own page is where it is answered.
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
// #1833: admin-docs #15's BILL tab, in tavya's browser on the owner's ThinkPad (CLI 1.11.1), looked at from his phone.
const BILL = { page: 1, kind: 'computer', browser: 'Chrome 150 on Linux', computer: 'manyu-ThinkPad-T480', title: 'Sign in or create an account | BILL', site: 'bill.com',
  online: true, at: T0 + 2000 };
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
const UPDATE = 'npm install -g @tavya/cli@latest && tavya relay --account abhimanyu@example.com';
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
    const open = async ({ pages = [TRELLO], shown = () => ({ shown: true, page: 2, browser: 'Chrome on macOS' }), path = '/org/workspace/tasks/1', phone = false, text = ASK, attachments,
      viewOf = (query) => ({ shown: true, page: Number(query.get('page')), browser: 'tavya’s browser on ThinkPad', image: picture, title: 'Create your Trello account', site: 'trello.com', at: Date.now() }),
      userAgent = IPHONE, drive, api: more } = {}) => {
      const messages = [
        { id: 'm0', role: 'user', text: 'Sign me up for Trello', ts: T0, author: 'user:u' },
        { id: 'm1', role: 'agent', text, ts: T0 + 3000, asks: true },
      ];
      const todos = [{ id: 'question:m1', kind: 'question', owner: 'you', title: 'Finish signup in the Trello tab', done: false, createdBy: 'system:asks',
        createdAt: T0 + 3000, updatedAt: T0 + 3000, messageId: 'm1', body: text, mayDecide: true, ...(attachments ? { attachments } : {}) }];
      if (attachments) messages[1].attachments = attachments;
      const view = { taskId: 't', stage: 'do', status: 'waiting', waitingFor: waiting.waitingFor, workflow: 'software-dev', messages,
        todos: { items: todos, reviewsForYou: [] }, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
      // SHOW_TAB_SCHEME=dark: the screenshots in the dark look.
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        ...(process.env.SHOW_TAB_SCHEME ? { colorScheme: process.env.SHOW_TAB_SCHEME } : {}),
        ...(phone ? { userAgent, isMobile: true, hasTouch: true } : {}) });
      const sent = [];
      const viewed = [];
      const reads = [];
      const state = { pages };
      await fakeConsole(context, { project, tasks: [task], async api(p, request, url) {
        const answer = await more?.(p, request, url);
        if (answer !== undefined) return answer;
        if (p === '/api/user/browser/pages') reads.push(p);
        if (p === '/api/user/browser/pages') return { tasks: state.pages.length ? { t: state.pages } : {}, paths: state.pages.length ? { t: '/org/workspace/tasks/1' } : {} };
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
      // Show tab's live view (/ws/tab-view), as the gateway answers it (PersonBrowserRoutes.tabView): where it is and the last
      // picture at once (a view answer, `last`), then the page: `drive(ws, query, said)` streams it (live, frames) and takes
      // the person's input; without it, the browser's picture (a view answer), as one too old to be driven sends.
      const said = [];
      const tabViews = [];
      await context.routeWebSocket('**/ws/tab-view*', async (ws) => {
        const query = new URL(ws.url()).searchParams;
        const socket = { ws, query, closed: false };
        tabViews.push(socket);
        ws.onMessage((raw) => said.push(JSON.parse(String(raw))));
        ws.onClose(() => { socket.closed = true; });
        const at = new URLSearchParams(query);
        at.set('last', '1');
        viewed.push({ task: query.get('task'), page: Number(query.get('page')), last: true });
        ws.send(JSON.stringify({ type: 'view', ...(await viewOf(at)) }));
        if (drive) return drive(ws, query, said);
        viewed.push({ task: query.get('task'), page: Number(query.get('page')), last: false });
        const answer = await viewOf(query);
        if (!socket.closed) ws.send(JSON.stringify({ type: 'view', ...answer }));
      });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`http://console.test${path}`);
      return { context, page, errors, sent, viewed, said, tabViews, reads };
    };
    /** The live view opened on that page, then closes. */
    const liveView = async (page, viewed, n, shot) => {
      const dialog = page.locator('dialog.tab-view');
      await dialog.locator('img.tab-view-image:not([hidden])').waitFor();
      assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'Create your Trello account');
      assert.equal(viewed.at(-1).page, n);
      if (shot) await page.screenshot({ path: shot });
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
      await liveView(page, viewed, 2, shots && `${shots}/link-opened-desktop.png`);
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

    // ── Offline: the viewer says where, since when, and the fix to copy (a toast said only "offline", #1893); the button stays ──
    {
      const seenAt = Date.now() - 3 * 3600_000;
      const { context, page, errors } = await open({ shown: () => ({ shown: false, code: 'offline', reason: 'Chrome on macOS is offline.', page: 2 }),
        viewOf: () => ({ shown: false, code: 'offline', reason: 'Chrome on macOS is offline.', page: 2, kind: 'extension', browser: 'Chrome on macOS', online: false, seenAt,
          title: 'Create your Trello account', site: 'trello.com', fix: { title: 'Open Chrome', command: 'open -a "Google Chrome"' } }) });
      await page.locator('#ck-thread .msg-show-tab .show-tab').click();
      const dialog = page.locator('dialog.tab-view');
      await dialog.locator('.tab-view-message', { hasText: 'Offline: last seen 3h ago.' }).waitFor();
      assert.equal(await dialog.locator('.tab-view-fix code').innerText(), 'open -a "Google Chrome"');
      await dialog.locator('.tab-view-close').click();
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

    // ── Never in a task list: not on a row that waits on you, nor as its ask's chip; the list reads no pages ──
    for (const [where, path] of [['a project list', '/org/workspace'], ['For me', '/org']]) {
      const tab = { kind: 'open', label: 'Create your Trello account', target: 'http://console.test/org/workspace/tasks/1#tab-2' };
      const check = { kind: 'run', label: 'Check the form', command: 'echo ok' };
      const ask = { id: 'question:m1', kind: 'question', owner: 'you', title: 'Finish signup in the Trello tab', open: true, mayDecide: true, done: false,
        createdBy: 'system:asks', createdAt: T0 + 3000, updatedAt: T0 + 3000, messageId: 'm1', attachments: [tab, check] };
      const { context, page, errors, reads } = await open({ path, api: (p) => {
        if (p === '/api/organizations/o/search') return { tasks: [task], total: 1, offset: 0, limit: 200, tags: [], mine: { t: ['escalated'] },
          projects: [{ id: 'p', name: 'Workspace', organizationId: 'o' }] };
        if (p === '/api/tasks/t/status' && path === '/org') return { items: [ask], reviewsForYou: [] };
        return undefined;
      } });
      const row = page.locator('.task-row[data-id="t"]');
      await row.waitFor();
      if (path === '/org') {
        // The ask's other evidence stays on its row; its tab does not.
        await row.locator('.row-evidence .status-att-chip').waitFor();
        assert.deepEqual((await row.locator('.row-evidence .status-att-chip').allInnerTexts()).map((text) => text.replace(/\s+/g, ' ').trim()), ['⚡ Check the form'], `${where}: the ask's other evidence`);
      } else await page.waitForTimeout(500);
      if (shots) await page.screenshot({ path: `${shots}/row-${path === '/org' ? 'for-me' : 'project'}-desktop.png` });
      assert.equal(await page.locator('#main .show-tab, #main .show-tab-menu, #main .show-tab-link').count(), 0, `${where}: no Show tab`);
      assert.deepEqual(reads, [], `${where}: a list reads no browser pages`);
      // Its own page still has it.
      await row.locator('a.row-link').click({ force: true });
      await page.locator('#ck-thread .msg-show-tab .show-tab').waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }
    // An ask whose only evidence is its tab: its row offers nothing to open, so it shows no ask at all.
    {
      const tab = { kind: 'open', label: 'Create your Trello account', target: 'http://console.test/org/workspace/tasks/1#tab-2' };
      const ask = { id: 'question:m1', kind: 'question', owner: 'you', title: 'Finish signup in the Trello tab', open: true, mayDecide: true, done: false,
        createdBy: 'system:asks', createdAt: T0 + 3000, updatedAt: T0 + 3000, messageId: 'm1', attachments: [tab] };
      const statusReads = [];
      const { context, page, errors } = await open({ path: '/org', api: (p) => {
        if (p === '/api/organizations/o/search') return { tasks: [task], total: 1, offset: 0, limit: 200, tags: [], mine: { t: ['escalated'] },
          projects: [{ id: 'p', name: 'Workspace', organizationId: 'o' }] };
        if (p === '/api/tasks/t/status') { statusReads.push(p); return { items: [ask], reviewsForYou: [] }; }
        return undefined;
      } });
      await page.locator('.task-row[data-id="t"]').waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-row-decisions][data-loading]'));
      assert.ok(statusReads.length > 0, 'the row read its asks');
      assert.equal(await page.locator('.task-row[data-id="t"] .row-decision').count(), 0);
      assert.equal(await page.locator('#main .show-tab-link').count(), 0);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── An ask's `tab` (its Show tab attachment), and a link drawn away from its task's page ──
    {
      const tab = [{ kind: 'open', label: 'Create your Trello account', target: 'http://console.test/org/workspace/tasks/1#tab-2' }];
      const { context, page, errors, sent, viewed } = await open({ attachments: tab,
        shown: (body) => body.page === 9 ? { shown: false, code: 'closed', reason: 'That tab is closed, or no longer tavya’s.', fix: { title: 'Ask the agent to open it again.' }, page: 9 }
          : { shown: true, page: body.page, browser: 'Chrome on macOS' } });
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
      // A tab tavya no longer holds: tavya is asked (never a guess in the page), one line why and what to do; nothing navigates.
      const before = page.url();
      await page.evaluate(() => {
        const a = document.createElement('a');
        a.href = '/org/workspace/tasks/1#tab-9';
        a.textContent = 'old tab';
        document.body.appendChild(a);
        a.click();
      });
      await page.locator('.toast', { hasText: 'That tab is closed, or no longer tavya’s. Ask the agent to open it again.' }).waitFor();
      assert.deepEqual(sent.at(-1), { task: 't', page: 9 });
      assert.equal(page.url(), before);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── #1893: after #1884 the owner still "can't press the tab buttons". Every tab link and button now asks tavya, which
    // knows why: never the page's own guess "That tab isn't open in your browser any more", never a silent nothing. ──
    const shot = async (page, name) => { if (shots) { await page.waitForTimeout(250); await page.screenshot({ path: `${shots}/${name}.png` }); } };
    {
      // indike #96: the tab was dropped from what tavya holds (its old extension let go of it). The link asks, and says what is true.
      const { context, page, errors, sent } = await open({ text: LINKED, pages: [],
        shown: () => ({ shown: false, code: 'closed', reason: 'That tab is closed, or no longer tavya’s.', fix: { title: 'Ask the agent to open it again.' }, page: 2 }) });
      const link = page.locator('#ck-thread .msg.agent a[href*="#tab-2"]');
      await link.click();
      await page.locator('.toast', { hasText: 'That tab is closed, or no longer tavya’s. Ask the agent to open it again.' }).waitFor();
      assert.deepEqual(sent, [{ task: 't', page: 2 }], 'tavya was asked');
      assert.equal(new URL(page.url()).hash, '', 'nothing navigated');
      assert.deepEqual(errors, []);
      await context.close();
    }
    {
      // From the other account (Abhimanyu looking at a Niṣāda task): whose browser the tab is in, and which account to use.
      const elsewhere = { shown: false, code: 'elsewhere', reason: 'This task’s tabs are in Niṣāda’s browser.', fix: { title: 'Sign in to tavya as Niṣāda to see them.' } };
      const { context, page, errors, sent } = await open({ text: LINKED, pages: [], shown: () => elsewhere });
      await page.locator('#ck-thread .msg.agent a[href*="#tab-2"]').click();
      await page.locator('.toast', { hasText: 'This task’s tabs are in Niṣāda’s browser. Sign in to tavya as Niṣāda to see them.' }).waitFor();
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      await shot(page, 'elsewhere-desktop');
      assert.deepEqual(errors, []);
      await context.close();
      // On a phone: the viewer says the same (its socket answers, and closes).
      const phone = await open({ text: LINKED, pages: [], phone: true, userAgent: ANDROID, viewOf: () => elsewhere });
      await phone.page.locator('#ck-thread .msg.agent a[href*="#tab-2"]').click();
      const dialog = phone.page.locator('dialog.tab-view');
      await dialog.locator('.tab-view-message', { hasText: 'This task’s tabs are in Niṣāda’s browser. Sign in to tavya as Niṣāda to see them.' }).waitFor();
      // Titled as its link says, and never "your browser": it is not in this person's browser.
      assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'the Trello tab');
      assert.equal((await dialog.locator('.tab-view-where').innerText()).trim(), '');
      await shot(phone.page, 'elsewhere-phone');
      assert.deepEqual(phone.sent, [], 'a phone brings nothing forward');
      assert.deepEqual(phone.errors, []);
      await phone.context.close();
    }
    {
      // Abhimanyu's own tasks: their tabs were in the 1.0.0 extension he replaced with 1.10.0 (both "Chromium on Linux").
      // Never "Chromium on Linux is offline" while it is online: the viewer says that copy was replaced, and where the tab is.
      const OLD = { ...TRELLO, browser: 'Chromium on Linux', online: false, gone: 'replaced', seenAt: Date.now() - 40 * 60_000 };
      const gone = { shown: false, code: 'gone', reason: 'The tavya extension that opened it was replaced.',
        fix: { title: 'Find it in its “#1566” tab group, or ask the agent to open it again.' }, page: 2, browser: 'Chromium on Linux' };
      const viewOf = () => ({ ...gone, kind: 'extension', online: false, seenAt: OLD.seenAt, title: OLD.title, site: OLD.site });
      const { context, page, errors, sent } = await open({ pages: [OLD], shown: () => gone, viewOf });
      const chip = page.locator('#ck-thread .msg-show-tab .show-tab');
      await chip.waitFor();
      assert.match(await chip.getAttribute('title'), /in Chromium on Linux \(no longer connected\)$/);
      await chip.click();
      const dialog = page.locator('dialog.tab-view');
      await dialog.locator('.tab-view-message', { hasText: 'The tavya extension that opened it was replaced. Find it in its “#1566” tab group, or ask the agent to open it again.' }).waitFor();
      assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'Create your Trello account');
      assert.doesNotMatch(await dialog.innerText(), /offline/i);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      await shot(page, 'gone-desktop');
      assert.deepEqual(errors, []);
      await context.close();
      const phone = await open({ pages: [OLD], phone: true, userAgent: ANDROID, viewOf });
      await phone.page.locator('#ck-thread .msg-show-tab .show-tab').click();
      await phone.page.locator('dialog.tab-view .tab-view-message', { hasText: 'The tavya extension that opened it was replaced.' }).waitFor();
      await shot(phone.page, 'gone-phone');
      assert.deepEqual(phone.errors, []);
      await phone.context.close();
    }
    {
      // A tab's address opened from outside the page (an email, a notification, a pasted link): the task opens and shows
      // the tab; the address loses its #tab-, so a reload does not show it again.
      const { context, page, errors, sent, viewed } = await open({ path: '/org/workspace/tasks/1#tab-2' });
      await liveView(page, viewed, 2);
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      assert.equal(new URL(page.url()).pathname, '/org/workspace/tasks/1');
      assert.equal(new URL(page.url()).hash, '');
      assert.deepEqual(errors, []);
      await context.close();
      // On a phone too (a notification's link): the viewer opens.
      const phone = await open({ path: '/org/workspace/tasks/1#tab-2', phone: true, userAgent: ANDROID });
      await liveView(phone.page, phone.viewed, 2);
      assert.deepEqual(phone.errors, []);
      await phone.context.close();
    }
    {
      // A link to another task's tab, drawn where that task's tabs are not read (none in your browser): it opens that task,
      // which shows the tab or says why, never "isn't open any more" from a guess.
      const { context, page, errors, sent } = await open({ pages: [], shown: () => ({ shown: false, code: 'elsewhere', reason: 'This task’s tabs are in Niṣāda’s browser.',
        fix: { title: 'Sign in to tavya as Niṣāda to see them.' } }) });
      await page.locator('#ck-thread .msg.agent[data-message-id="m1"]').waitFor();
      await page.evaluate(() => {
        history.replaceState(history.state, '', '/org/other/tasks/7');
        const a = document.createElement('a');
        a.href = '/org/workspace/tasks/1#tab-2';
        a.textContent = 'the Wikipedia tab';
        document.body.appendChild(a);
        a.click();
      });
      await page.locator('.toast', { hasText: 'Sign in to tavya as Niṣāda to see them.' }).waitFor();
      assert.deepEqual(sent, [{ task: 't', page: 2 }]);
      assert.equal(new URL(page.url()).pathname, '/org/workspace/tasks/1');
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
    // ── #1833: on a phone, for a tab on another computer: where it is from the first moment, then the page or why not ──
    {
      const STALE = { image: picture, at: Date.now() - 4 * 60_000 };
      /** Show tab on admin-docs #15's ask, at phone width, with this browser behind the live view. */
      const phoneView = async (pages, view) => {
        const opened = await open({ phone: true, userAgent: ANDROID, pages, viewOf: view, text: 'Please type the code BILL texted you into the open BILL tab.' });
        await opened.page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = opened.page.locator('dialog.tab-view');
        await dialog.waitFor();
        return { ...opened, dialog };
      };
      const said = (dialog) => dialog.locator('.tab-view-message').innerText();
      const visible = async (dialog, selector) => dialog.locator(selector).evaluate((el) => el.offsetParent !== null && getComputedStyle(el).display !== 'none' && !el.closest('[hidden]'));
      const fits = async (page) => page.evaluate(() => {
        const box = document.querySelector('dialog.tab-view').getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
      });

      // A picture: the last one paints at once (dimmed, with its age), then the live one; where it is shows all along.
      {
        let release;
        const live = new Promise((resolve) => { release = resolve; });
        const { context, page, errors, dialog, viewed } = await phoneView([BILL], async (query) => query.get('last') === '1'
          ? { shown: false, code: 'pending', reason: 'Asking manyu-ThinkPad-T480 for the page…', ...BILL, last: STALE }
          : (await live, { shown: true, ...BILL, image: picture, at: Date.now() }));
        assert.equal((await dialog.locator('.tab-view-title').innerText()).trim(), 'Sign in or create an account | BILL');
        assert.equal((await dialog.locator('.tab-view-where').innerText()).trim(), 'bill.com · tavya’s browser on manyu-ThinkPad-T480');
        assert.ok(await visible(dialog, '.tab-view-where'), 'where it is shows on a phone');
        assert.equal(await said(dialog), 'Asking manyu-ThinkPad-T480 for the page…', 'never a bare Loading');
        await dialog.locator('.tab-view-figure.stale:not([hidden])').waitFor();
        assert.equal((await dialog.locator('.tab-view-age').innerText()).trim(), 'As of 4m ago');
        if (shots) await page.screenshot({ path: `${shots}/phone-first-paint.png` });
        release();
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden])').waitFor();
        assert.equal(await said(dialog), '');
        assert.ok(await fits(page), 'the viewer fits the phone');
        if (shots) await page.screenshot({ path: `${shots}/phone-picture.png` });
        assert.deepEqual(viewed.slice(0, 2).map((v) => v.last).sort(), [false, true]);
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Slow: after 2 s it says what it may mean, still waiting; then the picture.
      {
        let release;
        const live = new Promise((resolve) => { release = resolve; });
        const { context, page, errors, dialog } = await phoneView([BILL], async (query) => query.get('last') === '1'
          ? { shown: false, code: 'pending', reason: '', ...BILL } : (await live, { shown: true, ...BILL, image: picture, at: Date.now() }));
        assert.equal(await said(dialog), 'Asking manyu-ThinkPad-T480 for the page…');
        await page.waitForFunction(() => document.querySelector('.tab-view-message').textContent.startsWith('No picture yet'), null, { timeout: 4000 });
        assert.equal(await said(dialog), 'No picture yet: manyu-ThinkPad-T480 may be asleep or locked.');
        if (shots) await page.screenshot({ path: `${shots}/phone-slow.png` });
        release();
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden])').waitFor();
        assert.equal(await said(dialog), '');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // No answer: one line why, the last picture dimmed with its age.
      {
        const { context, page, errors, dialog } = await phoneView([BILL], (query) => query.get('last') === '1'
          ? { shown: false, code: 'pending', reason: '', ...BILL, last: STALE }
          : { shown: false, code: 'no_answer', reason: 'No picture from manyu-ThinkPad-T480: it may be asleep or locked.', detail: 'tavya CLI 1.15.0 sent nothing within 10 s.', ...BILL, last: STALE });
        await page.waitForFunction(() => document.querySelector('.tab-view-message').textContent.startsWith('No picture from'));
        assert.equal(await dialog.locator('.tab-view-message').getAttribute('title'), 'tavya CLI 1.15.0 sent nothing within 10 s.', 'the detail is a tooltip');
        await dialog.locator('.tab-view-figure.stale:not([hidden])').waitFor();
        assert.equal(await dialog.locator('.tab-view-fix').isHidden(), true, 'nothing to copy');
        if (shots) await page.screenshot({ path: `${shots}/phone-no-answer.png` });
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Offline: said at once (before tavya answers), since when, and how to open it again (the exact command, to copy).
      {
        const seenAt = Date.now() - 3 * 3600_000;
        const away = { ...BILL, online: false, seenAt };
        let release;
        const answer = new Promise((resolve) => { release = resolve; });
        const { context, page, errors, dialog } = await phoneView([away], async () => (await answer, { shown: false, code: 'offline',
          reason: 'tavya’s browser on manyu-ThinkPad-T480 is offline.', ...away, fix: { title: 'Open tavya’s browser on your computer', command: 'tavya relay --account abhimanyu@example.com' } }));
        assert.equal(await said(dialog), 'Offline: last seen 3h ago.');
        assert.equal((await dialog.locator('.tab-view-where').innerText()).trim(), 'bill.com · tavya’s browser on manyu-ThinkPad-T480');
        release();
        await dialog.locator('.tab-view-fix:not([hidden])').waitFor();
        assert.equal((await dialog.locator('.tab-view-fix code').innerText()).trim(), 'tavya relay --account abhimanyu@example.com');
        assert.equal((await dialog.locator('.tab-view-fix-title').innerText()).trim(), 'Open tavya’s browser on your computer:');
        assert.ok(await fits(page));
        if (shots) await page.screenshot({ path: `${shots}/phone-offline.png` });
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Too old (what the owner hit): which, why, and the exact update command for his account.
      {
        const { context, page, errors, dialog } = await phoneView([BILL], (query) => query.get('last') === '1'
          ? { shown: false, code: 'pending', reason: '', ...BILL }
          : { shown: false, code: 'update', reason: 'tavya’s browser on manyu-ThinkPad-T480 is too old to show bill.com.', ...BILL,
            fix: { title: 'Update the tavya CLI', command: UPDATE }, detail: 'tavya CLI 1.11.1 refuses to picture bill.com; 1.12.0 or later does.' });
        await page.waitForFunction(() => document.querySelector('.tab-view-message').textContent.includes('too old'));
        assert.equal(await said(dialog), 'This browser is too old to show bill.com.', 'the line above already names it');
        assert.equal((await dialog.locator('.tab-view-fix-title').innerText()).trim(), 'Update the tavya CLI:');
        assert.equal((await dialog.locator('.tab-view-fix code').innerText()).trim(), UPDATE);
        assert.ok(await visible(dialog, '.tab-view-fix button'), 'a copy button');
        assert.equal(await dialog.locator('.tab-view-figure').isHidden(), true, 'no picture, no empty frame');
        assert.ok(await fits(page));
        if (shots) await page.screenshot({ path: `${shots}/phone-too-old.png` });
        assert.deepEqual(errors, []);
        await context.close();
      }
    }
    // ── #1840: the live view is the tab itself. The owner, at the ThinkPad where tavya's browser runs, got only a picture
    // (and the real window stayed behind), though the agent had asked him to click on that page. ──
    {
      // A page as the browser streams it: 1000×640 CSS pixels, painted as a JPEG.
      const painter = await browser.newPage({ viewport: { width: 1000, height: 640 } });
      await painter.setContent(shots
        // For screenshots, a page as it would be: a sign-in step the agent handed over.
        ? `<body style="margin:0;font:16px system-ui;background:#fff"><div style="background:#232f3e;color:#fff;padding:12px 24px;font-weight:700">store</div>
          <div style="max-width:420px;margin:48px auto;border:1px solid #ddd;border-radius:10px;padding:24px"><h2 style="margin:0 0 8px">Verify it’s you</h2>
          <p style="color:#555">We sent a code to your phone ending in 21.</p><div style="border:1px solid #999;border-radius:6px;padding:10px;margin:12px 0">Enter code</div>
          <div style="background:#ffd814;border-radius:20px;padding:10px;text-align:center">Continue</div></div></body>`
        : '<body style="margin:0;background:#fff"><div style="position:absolute;left:100px;top:100px;width:200px;height:60px;background:#2563eb"></div></body>');
      const frameImage = `data:image/jpeg;base64,${(await painter.screenshot({ type: 'jpeg', quality: 60 })).toString('base64')}`;
      await painter.close();
      const AMAZON = { page: 13, kind: 'computer', browser: 'Chromium 153 on Linux', computer: 'manyu-ThinkPad-T480', title: 'Choose a Profile', site: 'amazon.com', online: true, at: T0 + 2000 };
      /** The gateway's live view: where it is (and no picture yet), then live, then a frame; the person's input is `said`. */
      const streaming = ({ seq = 1, where = AMAZON } = {}) => async (ws) => {
        ws.send(JSON.stringify({ type: 'live', ...where, width: 1000, height: 640 }));
        ws.send(JSON.stringify({ type: 'frame', seq, image: frameImage, w: 1000, h: 640, at: Date.now() }));
      };
      const pending = () => ({ shown: false, code: 'pending', reason: 'Asking manyu-ThinkPad-T480 for the page…', ...AMAZON });
      // Hovering is sent too (a menu that opens on hover); these cases look at the rest.
      const inputs = (said) => said.filter((m) => m.type === 'input').flatMap((m) => m.events).filter((e) => !(e.t === 'mouse' && e.type === 'move'));
      /** Where on the screen the page's CSS point (x, y) is drawn. */
      const at = async (page, x, y) => page.locator('dialog.tab-view img.tab-view-image').evaluate((img, [px, py]) => {
        const box = img.getBoundingClientRect();
        return { x: box.left + img.clientLeft + px / 1000 * img.clientWidth, y: box.top + img.clientTop + py / 640 * img.clientHeight };
      }, [x, y]);

      // At the computer itself (desktop): one click on Show tab, the page live and usable here; the window is named.
      {
        const { context, page, errors, said, tabViews } = await open({ pages: [AMAZON], text: 'Please choose your profile on [the Amazon Health tab](http://console.test/org/workspace/tasks/1#tab-13).',
          shown: () => ({ shown: true, page: 13, browser: AMAZON.browser, raised: false, window: 'tavya — Abhimanyu' }), viewOf: pending, drive: streaming() });
        await page.locator('#ck-thread a[href*="#tab-13"]').click();
        const dialog = page.locator('dialog.tab-view');
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden]) img').waitFor();
        assert.equal((await dialog.locator('.tab-view-where').innerText()).trim(), 'amazon.com · tavya’s browser on manyu-ThinkPad-T480', 'never “in Chromium on Linux”');
        await dialog.locator('.tab-view-live:not([hidden])').waitFor();
        assert.equal((await dialog.locator('.tab-view-live').innerText()).trim(), 'Live');
        assert.match(await dialog.locator('.tab-view-live').getAttribute('title'), /what you click, scroll and type here happens there/);
        assert.equal((await dialog.locator('.tab-view-hint').innerText()).trim(), 'Click and type here, or switch to “tavya — Abhimanyu” on manyu-ThinkPad-T480');
        assert.equal(await dialog.locator('.tab-view-message').innerText(), '', 'nothing else to say');
        // The socket asked for a picture as wide as this screen shows it, and acknowledged the frame it painted.
        const query = tabViews[0].query;
        assert.equal(query.get('task'), 't');
        assert.equal(query.get('page'), '13');
        assert.ok(Number(query.get('w')) >= 320 && Number(query.get('w')) <= 1600);
        await page.waitForFunction(() => true);
        for (let i = 0; i < 20 && !said.some((m) => m.type === 'ack'); i++) await page.waitForTimeout(50);
        assert.deepEqual(said.find((m) => m.type === 'ack'), { type: 'ack', seq: 1 });
        if (shots) await page.screenshot({ path: `${shots}/live-driven-desktop.png` });
        // A click on the page's button lands where it is on the page (its CSS pixels), not where it is on this screen.
        const button = await at(page, 200, 130);
        await page.mouse.click(button.x, button.y);
        await page.waitForFunction(() => true);
        for (let i = 0; i < 20 && inputs(said).length < 2; i++) await page.waitForTimeout(25);
        const [pressed, released] = inputs(said);
        assert.equal(pressed.t, 'mouse'); assert.equal(pressed.type, 'down'); assert.equal(pressed.button, 'left'); assert.equal(pressed.clicks, 1);
        assert.ok(Math.abs(pressed.x - 200) < 3 && Math.abs(pressed.y - 130) < 3, `the page's point (${pressed.x}, ${pressed.y})`);
        assert.equal(released.type, 'up');
        // A double click and the right button.
        said.length = 0;
        await page.mouse.dblclick(button.x, button.y);
        await page.mouse.click(button.x, button.y, { button: 'right' });
        for (let i = 0; i < 20 && inputs(said).filter((e) => e.type === 'down').length < 3; i++) await page.waitForTimeout(25);
        assert.deepEqual(inputs(said).filter((e) => e.type === 'down').map((e) => `${e.button}:${e.clicks}`), ['left:1', 'left:2', 'right:1']);
        // Keys: what types, types (with its key events); Enter, Backspace and Tab are keys; Control+A a shortcut.
        said.length = 0;
        await page.keyboard.type('ab');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Control+a');
        for (let i = 0; i < 20 && inputs(said).length < 12; i++) await page.waitForTimeout(25);
        const keys = inputs(said).filter((e) => e.t === 'key' && e.type === 'down').map((e) => `${e.key}${e.text ? `=${JSON.stringify(e.text)}` : ''}${e.mods ? `+${e.mods}` : ''}`);
        assert.deepEqual(keys, ['a="a"', 'b="b"', 'Enter', 'Backspace', 'Tab', 'a+2']);
        assert.ok(await dialog.evaluate((d) => d.open), 'Tab stays in the page');
        // A paste is one text (the clipboard's), as the page would get it.
        said.length = 0;
        await page.locator('dialog.tab-view .tab-view-keys').evaluate((field) => {
          const data = new DataTransfer();
          data.setData('text/plain', '482 913');
          field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        assert.deepEqual(inputs(said), [{ t: 'text', text: '482 913' }]);
        // An IME: what it composes shows composed in the page, then what it commits is typed.
        said.length = 0;
        const cdp = await context.newCDPSession(page);
        await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
        await cdp.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
        await cdp.send('Input.insertText', { text: '日本' });
        for (let i = 0; i < 20 && !inputs(said).some((e) => e.t === 'text'); i++) await page.waitForTimeout(25);
        assert.deepEqual(inputs(said), [{ t: 'compose', text: 'にほ' }, { t: 'compose', text: '日本' }, { t: 'text', text: '日本' }]);
        assert.equal(await page.locator('dialog.tab-view .tab-view-keys').inputValue(), '', 'nothing stays in the field');
        // The wheel scrolls the page as far as it moves the picture.
        said.length = 0;
        await page.mouse.move(button.x, button.y);
        await page.mouse.wheel(0, 100);
        for (let i = 0; i < 20 && !inputs(said).some((e) => e.t === 'wheel'); i++) await page.waitForTimeout(25);
        const wheel = inputs(said).find((e) => e.t === 'wheel');
        const scale = await page.locator('dialog.tab-view img.tab-view-image').evaluate((img) => 1000 / img.clientWidth);
        assert.ok(Math.abs(wheel.dy - 100 * scale) <= 1, `scrolled ${wheel.dy}, scale ${scale}`);
        // Escape closes the viewer (not sent to the page), and its socket with it.
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog.tab-view'));
        for (let i = 0; i < 20 && !tabViews[0].closed; i++) await page.waitForTimeout(25);
        assert.ok(tabViews[0].closed, 'the stream stops with it');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Its desktop let the window come to the front there: said, in the same one line.
      {
        const { context, page, errors } = await open({ pages: [AMAZON], shown: () => ({ shown: true, page: 13, browser: AMAZON.browser, raised: true, window: 'tavya — Abhimanyu' }),
          viewOf: pending, drive: streaming() });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const hint = page.locator('dialog.tab-view .tab-view-hint:not([hidden])');
        await hint.waitFor();
        assert.equal((await hint.innerText()).trim(), 'Click and type here · also in front on manyu-ThinkPad-T480');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // The extension: the tab group to open there.
      {
        const { context, page, errors } = await open({ pages: [{ ...TRELLO }], shown: () => ({ shown: true, page: 2, browser: 'Chrome on macOS', raised: false, group: 'Workspace #1' }),
          viewOf: () => ({ shown: false, code: 'pending', reason: '', ...TRELLO }), drive: streaming({ where: TRELLO }) });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const hint = page.locator('dialog.tab-view .tab-view-hint:not([hidden])');
        await hint.waitFor();
        assert.equal((await hint.innerText()).trim(), 'Click and type here, or open the tab group “Workspace #1” in Chrome on macOS');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // On a phone: a tap clicks, a drag scrolls; ⌨ brings the keyboard, and what it types goes to the page.
      {
        const { context, page, errors, said } = await open({ phone: true, userAgent: ANDROID, pages: [AMAZON], viewOf: pending, drive: streaming() });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = page.locator('dialog.tab-view');
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden]) img').waitFor();
        await dialog.locator('.tab-view-hint:not([hidden])').waitFor();
        assert.equal((await dialog.locator('.tab-view-hint').innerText()).trim(), 'Tap to use it here');
        const type = dialog.locator('.tab-view-type');
        assert.ok(await type.isVisible(), 'a keyboard button');
        if (shots) await page.screenshot({ path: `${shots}/live-driven-phone.png` });
        const button = await at(page, 200, 130);
        await page.touchscreen.tap(button.x, button.y);
        for (let i = 0; i < 20 && inputs(said).length < 2; i++) await page.waitForTimeout(25);
        const [down, up] = inputs(said);
        assert.equal(`${down.type}/${up.type}`, 'down/up');
        assert.ok(Math.abs(down.x - 200) < 4 && Math.abs(down.y - 130) < 4, `tapped at (${down.x}, ${down.y})`);
        // A finger's drag (pointer events, as a phone sends them): the page scrolls, nothing is clicked.
        said.length = 0;
        await page.locator('dialog.tab-view img.tab-view-image').evaluate((img, [x, y]) => {
          const event = (type, dy) => img.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y - dy, bubbles: true, cancelable: true }));
          event('pointerdown', 0); event('pointermove', 20); event('pointermove', 60); event('pointerup', 60);
        }, [button.x, button.y]);
        for (let i = 0; i < 20 && !inputs(said).length; i++) await page.waitForTimeout(25);
        assert.ok(inputs(said).length && inputs(said).every((e) => e.t === 'wheel' && e.dy > 0), JSON.stringify(inputs(said)));
        // The phone's keyboard: its keys are Unidentified; what it types and deletes comes as input.
        said.length = 0;
        await type.click();
        await page.locator('dialog.tab-view .tab-view-keys').evaluate((field) => {
          field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: '7', bubbles: true, cancelable: true }));
          field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
        });
        assert.deepEqual(inputs(said).map((e) => e.t === 'text' ? e.text : `${e.key}:${e.type}`), ['7', 'Backspace:down', 'Backspace:up']);
        assert.ok(await page.evaluate(() => { const d = document.querySelector('dialog.tab-view').getBoundingClientRect(); return d.left >= 0 && d.right <= innerWidth; }), 'fits the phone');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // A browser too old to be driven: its pictures, saying so in one line with the exact update command; clicks go nowhere.
      {
        const note = { reason: 'Picture only: update the tavya CLI to use it here.', fix: { title: 'Update the tavya CLI', command: UPDATE }, detail: '1.17.0 sends pictures only; 1.18.0 or later takes your clicks and typing.' };
        const { context, page, errors, said } = await open({ pages: [AMAZON], viewOf: pending,
          drive: async (ws) => ws.send(JSON.stringify({ type: 'view', shown: true, ...AMAZON, image: frameImage, at: Date.now(), note })) });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = page.locator('dialog.tab-view');
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden]) img').waitFor();
        await page.waitForFunction(() => document.querySelector('.tab-view-message').textContent.startsWith('Picture only'));
        assert.equal((await dialog.locator('.tab-view-fix code').innerText()).trim(), UPDATE);
        assert.equal(await dialog.locator('.tab-view-message').getAttribute('title'), note.detail);
        assert.equal(await dialog.locator('.tab-view-live').isHidden(), true, 'not said to be live');
        assert.equal(await dialog.locator('.tab-view-hint').isHidden(), true);
        const spot = await at(page, 200, 130);
        await page.mouse.click(spot.x, spot.y);
        await page.waitForTimeout(150);
        assert.deepEqual(inputs(said), []);
        if (shots) await page.screenshot({ path: `${shots}/live-picture-only.png` });
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Opened on the person's other device: said; the picture stays, dimmed, and no longer takes input.
      {
        const { context, page, errors } = await open({ pages: [AMAZON], viewOf: pending,
          drive: async (ws) => {
            await streaming()(ws);
            setTimeout(() => ws.send(JSON.stringify({ type: 'ended', code: 'replaced', reason: 'Opened on another device.' })), 300);
          } });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = page.locator('dialog.tab-view');
        await page.waitForFunction(() => document.querySelector('.tab-view-message')?.textContent === 'Opened on another device.');
        assert.equal(await dialog.locator('.tab-view-live').isHidden(), true);
        await dialog.locator('.tab-view-figure.stale').waitFor();
        assert.deepEqual(errors, []);
        await context.close();
      }
    }
    console.log('show-tab: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
