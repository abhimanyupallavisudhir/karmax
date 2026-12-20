// "Authorizer first" (task #1632): a request an Authorizer is deciding, drawn
// by the real console (web/, through tests/helpers/fake-console.cjs), at
// 1280 px and 390 px, in each state:
//   deciding   — the Authorizer was called in; people's notifications are held
//   open       — the same, after a click on "Decide yourself"
//   decided    — the Authorizer approved: what it decided, why behind an ⓘ
//   escalated  — the Authorizer left it to people: the normal ask, notified
//   timeout    — 5 minutes passed undecided: the normal ask (today's card), notified
// on the task page (conversation card + the rail's Status card; on a phone the
// conversation and the Status tab) and in For you (the organization home).
// Run: node design/authorizer-first/shoot.cjs [outDir=design/authorizer-first]
// ONLY=<states> and SIZE=desktop|phone narrow it; CONSOLE_APP_JS=<file> draws
// another console build on the same fixture (the "before" shots: master's app.js).
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || __dirname);
fs.mkdirSync(out, { recursive: true });
const NOW = Date.parse('2026-12-18T20:42:00Z');
const T0 = NOW - 6 * 60_000;

const organization = { id: 'o', name: 'Personal', slug: 'personal' };
const project = { id: 'p', organizationId: 'o', name: 'tavya', slug: 'tavya', config: {} };
const task = { id: 't1', projectId: 'p', num: 1566, title: 'Card spend on Insights', workflow: 'software-dev', params: {}, tags: [], createdAt: T0,
  lastView: { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'approval' } } };
const review = { id: 't2', projectId: 'p', num: 1570, title: 'Pricing page copy', workflow: 'software-dev', params: {}, tags: [], createdAt: T0 - 1,
  lastView: { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } } };
const authorizer = { avatarId: 'task_atlas', taskId: 'task_1567', num: 1567, projectId: 'p' };
const REASON = 'Reading card charges is how it charts spend, which is what this task is for.';
const ESCALATED = 'Card data is Ada’s to share; I can’t tell if she wants this chart to show it.';

const STATES = {
  deciding: { decision: { ...authorizer, state: 'deciding', hold: { until: NOW + 4 * 60_000 + 40_000 } }, hold: true, pending: true },
  open: { decision: { ...authorizer, state: 'deciding', hold: { until: NOW + 4 * 60_000 + 40_000 } }, hold: true, pending: true, click: true },
  decided: { decision: { ...authorizer, state: 'approved', scope: 'for this task', reason: REASON }, pending: false },
  escalated: { decision: { ...authorizer, state: 'escalated', reason: ESCALATED }, pending: true, asked: true },
  timeout: { decision: { ...authorizer, state: 'deciding', released: true }, pending: true, asked: true },
};

function fixture(state) {
  const s = STATES[state];
  const request = { id: 'preq1', taskId: 't1', organizationId: 'o', status: s.pending ? 'pending' : 'granted', capabilities: ['payment:read'],
    ask: { question: 'Let #1566 read payments (payment:read)?', detail: 'See the organization’s cards, budgets and charges. Nothing is paid.' },
    reason: 'To chart this month’s card charges on Insights.', audience: ['@creator', 'avatar:task_atlas'], avatarRecipients: ['task_atlas'],
    requestedBy: 'task:t1', createdAt: NOW - 20_000, avatarDecision: s.decision,
    ...(s.pending ? { mayApprove: true, mayDeny: true, decider: { who: 'you', why: 'You hold payment:read here.' } } : { settledHere: true,
      resolution: { action: 'approve', by: 'avatar:task_atlas', at: NOW - 2000 }, decidedBy: { by: 'avatar:task_atlas', label: 'Authorizer Atlas', taskId: 'task_1567', num: 1567 } }) };
  const ask = { id: 'permission:preq1', kind: 'permission', section: 'you', owner: 'you', title: 'Let #1566 read payments?', requestId: 'preq1',
    createdBy: 'system:asks', createdAt: NOW - 20_000, updatedAt: NOW - 20_000, changedAt: NOW - 20_000, avatarDecision: s.decision,
    body: 'To chart this month’s card charges on Insights.',
    ...(s.pending ? { done: false, mayDecide: true } : { done: true, doneBy: 'avatar:task_atlas', doneByLabel: 'Authorizer Atlas', doneAt: NOW - 2000 }) };
  const work = (id, title, status, position) => ({ id, section: 'work', owner: 'agent', status, title, done: status === 'done', createdBy: 'agent',
    createdByLabel: 'Agent', createdAt: T0, updatedAt: T0, changedAt: T0, position });
  const todos = { items: [ask, work('chart', 'Card spend chart on Insights', 'working', 1), work('tests', 'Tests for the spend rollup', 'todo', 2)],
    reviewsForYou: [], unseen: 0 };
  const messages = [
    { id: 'm0', role: 'user', author: 'user:u', text: 'Show what each card spent this month on Insights, next to the budgets.', ts: T0 },
    { id: 'm1', role: 'agent', text: 'The rollup and the chart are in place. To fill them I need to read the cards’ charges, so I asked for `payment:read`.', ts: NOW - 21_000 },
  ];
  // task_needs: a held request is still open, counted as held until its hold ends.
  const needs = !s.pending ? {} : { open: 1, kinds: ['permission'], urgency: 2, ...(s.hold ? { held: 1, heldUntil: NOW + 4 * 60_000 + 40_000 } : {}) };
  const view = { taskId: 't1', num: 1566, projectId: 'p', title: task.title, workflow: 'software-dev', state: {}, stage: 'do',
    status: s.pending ? 'waiting' : 'active', ...(s.pending ? { waitingFor: { kind: 'human', reason: 'approval' } } : {}),
    pendingDecisions: s.pending ? 1 : 0, needs, approvalRequests: 1, messages, todos, agents: {}, worldAvailable: true, editableParams: [],
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true, args: [{ name: 'text' }] }] };
  // For you: only what waits on you. Held or decided, #1566 asks nothing of you.
  const forMe = s.asked ? [task, review] : [review];
  const reasons = { t2: ['review-requested'], ...(s.asked ? { t1: ['approval-requested'] } : {}) };
  const inbox = [
    { id: 'i2', organizationId: 'o', kind: 'review-requested', unread: false, actionable: true, urgency: 'normal', createdAt: NOW - 3_600_000, taskId: 't2',
      task: { id: 't2', num: 1570, title: review.title, projectId: 'p', status: 'waiting' } },
    ...(s.asked ? [{ id: 'i1', organizationId: 'o', kind: 'approval-requested', unread: true, actionable: true, urgency: 'high', createdAt: NOW, taskId: 't1',
      task: { id: 't1', num: 1566, title: task.title, projectId: 'p', status: 'waiting' } }] : []),
  ];
  return { request, view, forMe, reasons, inbox, needs };
}

async function console_(browser, state, size) {
  const f = fixture(state);
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2,
    isMobile: size.mobile, hasTouch: size.mobile, locale: 'en-US', timezoneId: 'UTC' });
  const errors = [];
  const search = () => ({ tasks: f.forMe, total: f.forMe.length, offset: 0, limit: 200, tags: [], reasons: f.reasons, needs: { t1: f.needs },
    mine: Object.fromEntries(Object.entries(f.reasons)), projects: [{ id: 'p', name: 'tavya', slug: 'tavya', organizationId: 'o' }] });
  await fakeConsole(context, { project, tasks: [task, review], async api(p, request, url) {
    if (p === '/api/organizations') return [organization];
    if (p === '/api/session') return { authenticated: true, user: { id: 'u', name: 'Ada' } };
    if (p === '/api/inbox' && request.method() === 'GET') return f.inbox;
    if (p === '/api/search' && url.searchParams.get('countBy') === 'project') return { total: f.forMe.length, counts: { p: f.forMe.length }, organizations: { o: f.forMe.length } };
    if (p === '/api/organizations/o/search' || p === '/api/search') return /for:me/.test(url.searchParams.get('q') || '') ? search() : { ...search(), tasks: [task, review], total: 2 };
    if (p === '/api/permission-requests') return url.searchParams.get('taskId') === 't1' ? [f.request] : [];
    if (p === '/api/tasks/t1') return f.view;
    if (p === '/api/tasks/t1/status' || p === '/api/tasks/t1/todos') return f.view.todos;
    if (p === '/api/tasks/t1/attempts') return { principalAttemptId: 't1', attempts: [task] };
    if (p.endsWith('/approval-budgets')) return {};
    if (p.endsWith('/events')) return [];
    return undefined;
  } });
  context.setDefaultTimeout(20_000);
  const page = await context.newPage();
  page.on('pageerror', (error) => { errors.push(error.message); console.error(`[${state} ${size.name}] page:`, error.message); });
  await page.clock.install({ time: NOW });
  return { context, page, errors };
}

const SIZES = [{ name: 'desktop', width: 1280, height: 860 }, { name: 'phone', width: 390, height: 844, mobile: true }];

(async () => {
  const browser = await launch();
  const made = [];
  try {
    for (const size of SIZES.filter((size) => !process.env.SIZE || size.name === process.env.SIZE)) for (const state of (process.env.ONLY || Object.keys(STATES).join(',')).split(',')) {
      const { context, page, errors } = await console_(browser, state, size);
      // ── the task page ──
      await page.goto(`http://console.test/personal/tavya/tasks/1566${size.mobile ? '/checkin' : ''}`);
      await page.locator('#ck-thread .msg.agent').first().waitFor().catch(async (e) => { await page.screenshot({ path: path.join(out, `FAILED-${size.name}-${state}.png`) }); throw e; });
      if (STATES[state].pending || STATES[state].decision) await page.locator('#task-approval-requests').waitFor();
      if (STATES[state].click) {
        await page.locator('#task-approval-requests .decide-yourself').click();
        await page.locator('#task-approval-requests [data-preq-act="approve"]').waitFor();
      }
      // Decided: open the rail's folded "1 done" so the decision shows there too.
      if (state === 'decided' && !size.mobile) await page.locator('#task-status').getByText('1 done').click().catch(() => {});
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(500);
      const file = (where) => path.join(out, `${size.name}-${state}-${where}.png`);
      await page.locator('#task-approval-requests').scrollIntoViewIfNeeded();
      await page.screenshot({ path: file('task') }); made.push(file('task'));
      // The rail's Status card alone (the before/after of the change the owner asked for).
      if (!size.mobile) { await page.locator('#task-status').screenshot({ path: file('status') }); made.push(file('status')); }
      if (size.mobile) {
        // The phone's Status bar opens the Status tab: the rail's card on a phone.
        await page.goto('http://console.test/personal/tavya/tasks/1566/status');
        await page.waitForTimeout(800);
        if (state === 'decided') await page.getByText('1 done').first().click().catch(() => {});
        await page.waitForTimeout(400);
        await page.screenshot({ path: file('status') }); made.push(file('status'));
      }
      // ── For you (the organization home) ── the same for deciding / open / decided: nothing waits on you.
      if (['deciding', 'escalated', 'timeout'].includes(state)) {
        await page.goto('http://console.test/personal');
        await page.locator('#main .task-row[data-id="t2"]').waitFor();
        if (STATES[state].asked) await page.locator('[data-row-decisions="t1"] [data-preq]').waitFor();
        await page.waitForTimeout(500);
        await page.screenshot({ path: file('for-you') }); made.push(file('for-you'));
      }
      if (errors.length) console.error(`[${state} ${size.name}]`, errors);
      await context.close();
    }
    console.log(made.map((f) => path.relative(process.cwd(), f)).join('\n'));
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
