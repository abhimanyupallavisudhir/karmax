// The fake console Show tab is tested in (web/show-tab.browser.test.cjs, web/show-tab-answers.browser.test.cjs): a task
// that waits on its person, an agent message asking them to use a tab, and the routes Show tab calls (the pages,
// /show, the live view's socket), each answered as the test says.
const assert = require('node:assert/strict');
const { fakeConsole } = require('./fake-console.cjs');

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

/** `open(options)` opens the console on that task in a new context; `liveView` checks the live view opened, then closes it. */
async function showTabFixture(browser, shots) {
  let picture = PIXEL;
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
  return { open, liveView, picture, project, task, waiting };
}

module.exports = { showTabFixture, T0, ASK, LINKED, TRELLO, ATLASSIAN, PIXEL, BILL, ANDROID, UPDATE, IPHONE };
