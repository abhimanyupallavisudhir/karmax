import fs from 'node:fs';
import { chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

// A For me row that asks for several decisions while its agent keeps working
// (a granted request resumes it; the others still wait). Every event of the
// working agent repaints the list and moves the task's view on, and the row's
// answers must survive that: the buttons stay put, and a click is a decision.
let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

const TASK = 'task_live';
type Pending = { id: string; itemId: string; status: string; mode: string; mayApprove?: boolean; mayDeny?: boolean };

async function openList(page: Page, requests: Pending[], { slowLoads = 0, slowAnswer = 0, forMe = true, asks = [] as any[] } = {}) {
  const resolved: string[] = [];
  await page.route('http://rows.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="main"></div>' });
    if (url.pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(`web${url.pathname}`) });
    const resolve = url.pathname.match(/^\/api\/vault\/requests\/([^/]+)\/resolve$/);
    if (resolve) {
      const request = requests.find((candidate) => candidate.id === resolve[1])!;
      if (slowAnswer) await new Promise((done) => setTimeout(done, slowAnswer));
      request.status = 'granted';
      resolved.push(request.id);
      return route.fulfill({ json: { ...request, resume: { resumed: true } } });
    }
    // A Status ask's answer (its item's `actions`): the request's own route, which settles it.
    const answered = asks.find((item) => item.open && item.actions?.some((action: any) => action.route.path === url.pathname));
    if (answered && route.request().method() === 'POST') {
      resolved.push(`${url.pathname} ${route.request().postData()}`);
      answered.open = false; answered.done = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (slowLoads) await new Promise((done) => setTimeout(done, slowLoads));
    if (url.pathname === `/api/tasks/${TASK}/status`) return route.fulfill({ json: { items: asks } });
    if (url.pathname === '/api/vault/requests') return route.fulfill({ json: requests });
    if (url.pathname === '/api/vault/items') return route.fulfill({ json: [
      { id: 'one', label: 'one.com' }, { id: 'github', label: 'GitHub' }, { id: 'r2', label: 'R2' }] });
    if (['/api/permission-requests', '/api/authorization-requests', '/api/repository-access-requests', '/api/connections'].includes(url.pathname))
      return route.fulfill({ json: [] });
    return route.fulfill({ json: {} });
  });
  await page.goto('http://rows.test/');
  await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
  const app = fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '');
  await page.addScriptTag({ content: fs.readFileSync('web/totp-qr.js', 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/markdown.js', 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/recipients.js', 'utf8') });
  await page.addScriptTag({ content: app });
  await page.evaluate(({ taskId, forMe }) => (globalThis as any).eval(`
    const task = { id: ${JSON.stringify(taskId)}, num: 904, title: 'Implement this', projectId: 'p',
      lastView: { taskId: ${JSON.stringify(taskId)}, stage: 'do', status: 'active', pendingDecisions: 3, updatedAt: 1 } };
    Object.assign(S, { user: { id: 'user' }, projects: [{ id: 'p', organizationId: 'org', name: 'P' }],
      organizationId: 'org', tab: 'tasks', meta: {},
      // What the server says of every list: the asks the row makes of the caller;
      // and of For me alone, why each row is in it.
      searchResult: { tasks: [task], mine: { [task.id]: ['approval-requested'] },
        ...(${JSON.stringify(forMe)} ? { reasons: { [task.id]: ['approval-requested'] } } : {}) } });
    toast = () => {};
    loadInbox = async () => {};
    // A press holds off repaints until its click, as in the console.
    installRepaintGuard();
    // The list as renderMain paints it: every row rebuilt, then wired.
    renderMain = () => { document.getElementById('main').innerHTML = taskRow(task); wireRowAsks(); };
    // A refresh reads the requests again, as the server would report them.
    refreshTasks = async () => {
      const pending = (await (await fetch('/api/vault/requests')).json()).filter((r) => r.status === 'pending').length;
      task.lastView = { ...task.lastView, pendingDecisions: pending, updatedAt: task.lastView.updatedAt + 1 };
      bgRenderMain();
    };
    // The working agent: each event moves its view on and repaints the list.
    window.agentWorks = () => setInterval(() => {
      task.lastView = { ...task.lastView, updatedAt: task.lastView.updatedAt + 1 };
      bgRenderMain();
    }, 60);
    renderMain();
  `), { taskId: TASK, forMe });
  return resolved;
}

// Click as a person does: press where the button is. A repaint every 60 ms
// replaces the row's buttons with identical ones in the same place, so the
// press lands on whichever is there, and the press holds off repaints until
// its click (installRepaintGuard). Playwright's own click waits for one element
// to stay put and, on a loaded CI runner, a repaint replaced it every time
// (CI #2787: "element was detached from the DOM" until its timeout).
async function press(page: Page, selector: string) {
  // A repaint between finding the button and measuring it detaches it: measure again.
  let box: Awaited<ReturnType<ReturnType<Page['locator']>['boundingBox']>> = null;
  for (const deadline = Date.now() + 5000; !box && Date.now() < deadline;)
    box = await page.locator(selector).boundingBox().catch(() => null);
  if (!box) throw new Error(`${selector} is not on screen`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

const pendingRequests = (): Pending[] => [
  { id: 'vreq_one', itemId: 'one', status: 'pending', mayApprove: true, mayDeny: true, mode: 'use' },
  { id: 'vreq_github', itemId: 'github', status: 'pending', mayApprove: true, mayDeny: true, mode: 'use' },
  { id: 'vreq_r2', itemId: 'r2', status: 'pending', mayApprove: true, mayDeny: true, mode: 'reveal' },
];

it('answers from a row in any list, not only For me', async () => {
  // #925: the Active list said "Needs approval" with no way to answer from it.
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const resolved = await openList(page, pendingRequests(), { forMe: false });
  await press(page, '[data-vreq="vreq_one"] [data-vreq-act="task"]');
  await expect.poll(() => resolved).toEqual(['vreq_one']);
  expect(errors).toEqual([]);
  await page.close();
});

it('keeps a working task’s asks on screen while its view moves on', async () => {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await openList(page, pendingRequests(), { slowLoads: 150 });
  const first = page.locator('[data-vreq="vreq_one"]');
  await first.waitFor();
  await page.evaluate(() => (globalThis as any).agentWorks());
  // Sample the row for a second: a decision must never blink out of it.
  const seen = await page.evaluate(async () => {
    const samples: boolean[] = [];
    for (let i = 0; i < 40; i++) {
      samples.push(!!(globalThis as any).document.querySelector('[data-vreq="vreq_one"] [data-vreq-act="task"]'));
      await new Promise((done) => setTimeout(done, 25));
    }
    return samples;
  });
  expect(seen.every(Boolean)).toBe(true);
  expect(errors).toEqual([]);
  await page.close();
});

it('answers each of several asks from the row while the agent works', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const requests = pendingRequests();
  const resolved = await openList(page, requests, { slowLoads: 150 });
  await page.locator('[data-vreq="vreq_one"]').waitFor();
  await page.evaluate(() => (globalThis as any).agentWorks());
  for (const id of ['vreq_one', 'vreq_github', 'vreq_r2']) {
    await press(page, `[data-vreq="${id}"] [data-vreq-act="task"]`);
    await expect.poll(() => resolved.includes(id)).toBe(true);
    await page.locator(`[data-vreq="${id}"]`).waitFor({ state: 'detached' });
  }
  expect(resolved).toEqual(['vreq_one', 'vreq_github', 'vreq_r2']);
  expect(errors).toEqual([]);
  await page.close();
});

it('keeps an answer on its way pressed through repaints, then drops it from the row', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const resolved = await openList(page, pendingRequests(), { slowAnswer: 800 });
  await page.locator('[data-vreq="vreq_one"]').waitFor();
  await page.evaluate(() => (globalThis as any).agentWorks());
  await press(page, '[data-vreq="vreq_one"] [data-vreq-act="task"]');
  // The list repaints many times before the server answers: the ask never offers itself again.
  const states = await page.evaluate(async () => {
    const seen: string[] = [];
    for (let i = 0; i < 24; i++) {
      const buttons: { disabled: boolean }[] = [...(globalThis as any).document.querySelectorAll('[data-vreq="vreq_one"] button')];
      seen.push(!buttons.length ? 'gone' : buttons.every((button) => button.disabled) ? 'pressed' : 'open');
      await new Promise((done) => setTimeout(done, 50));
    }
    return seen;
  });
  expect(states).not.toContain('open');
  expect(states.at(-1)).toBe('gone');
  expect(resolved).toEqual(['vreq_one']);
  // The asks left keep their answers.
  expect(await page.locator('[data-vreq="vreq_github"] [data-vreq-act="task"]').isEnabled()).toBe(true);
  expect(errors).toEqual([]);
  await page.close();
});

it('shows an ask that replaced an answered one, though the count is the same', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const requests = pendingRequests();
  await openList(page, requests);
  await page.locator('[data-vreq="vreq_one"]').waitFor();
  // Answered elsewhere, and the agent asks for another: still three.
  requests[0]!.status = 'granted';
  requests.push({ id: 'vreq_new', itemId: 'r2', status: 'pending', mayApprove: true, mayDeny: true, mode: 'use' });
  await page.evaluate(() => (globalThis as any).eval(`
    noteRowAskEvent({ type: 'credential.approval-resolved', taskId: 'task_live' });
    noteRowAskEvent({ type: 'credential.approval-requested', taskId: 'task_live' });
    bgRenderMain();
  `));
  await page.locator('[data-vreq="vreq_one"]').waitFor({ state: 'detached' });
  expect(await page.locator('.row-ask .task-sub').innerText()).toBe('1 more — open the task');
  await page.close();
});

it('answers a spend or a request to browse through the person’s computer with its Status item’s answers (task #1567)', async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const route = (path: string, body: unknown = {}) => ({ method: 'POST', path, body });
  const asks = [
    { id: 'relay:rrq_1', kind: 'relay', open: true, done: false, mayDecide: true, title: 'Let Dev’s task #904 browse through your computer?', body: 'The shop blocks cloud servers',
      actions: [{ label: 'Allow', primary: true, tip: 'For this task', route: route('/api/relay/requests/rrq_1/allow') },
        { label: 'Always', route: route('/api/relay/requests/rrq_1/allow', { always: true }) }, { label: 'Decline', route: route('/api/relay/requests/rrq_1/deny') }] },
    { id: 'spend:psr_1', kind: 'spend', open: true, done: false, mayDecide: true, title: 'Approve $12.00 at Fly.io',
      actions: [{ label: 'Approve', primary: true, route: route('/api/payments/requests/psr_1/approve') }, { label: 'Deny', route: route('/api/payments/requests/psr_1/deny') }] },
    // Not the reader's to decide: not on their row.
    { id: 'environment:env_1', kind: 'environment', open: true, done: false, mayDecide: false, waitingOn: 'Ann', title: 'Apply an environment change' },
  ];
  const resolved = await openList(page, [], { asks });
  await page.locator('[data-ask="spend:psr_1"]').waitFor();
  expect(await page.locator('[data-ask]').evaluateAll((rows) => rows.map((row) => [row.querySelector('.row-ask-q')!.textContent!.trim(),
    [...row.querySelectorAll('button')].map((button) => button.textContent)]))).toEqual([
    ['Let Dev’s task #904 browse through your computer?', ['Allow', 'Always', 'Decline']],
    ['Approve $12.00 at Fly.io', ['Approve', 'Deny']],
  ]);
  await page.evaluate(() => (globalThis as any).agentWorks());
  await press(page, '[data-ask="relay:rrq_1"] [data-ask-act="1"]');
  await expect.poll(() => resolved).toEqual(['/api/relay/requests/rrq_1/allow {"always":true}']);
  await page.locator('[data-ask="relay:rrq_1"]').waitFor({ state: 'detached' });
  await press(page, '[data-ask="spend:psr_1"] [data-ask-act="0"]');
  await expect.poll(() => resolved.at(-1)).toBe('/api/payments/requests/psr_1/approve {}');
  await page.locator('[data-ask="spend:psr_1"]').waitFor({ state: 'detached' });
  expect(errors).toEqual([]);
  await page.close();
});
