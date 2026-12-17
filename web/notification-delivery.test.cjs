// Run: node --test web/notification-delivery.test.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extractFn(name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`${name} not found`);
  let parens = 0;
  let open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')') parens--;
    else if (src[i] === '{' && parens === 0) { open = i; break; }
  }
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function browser() {
  const alerts = [];
  const timers = [];
  const reloads = [];
  const state = { organizationId: 'org', organizations: [{ id: 'org' }], inbox: [], activity: [], tab: 'inbox' };
  let response = [];
  const ctx = vm.createContext({ automatic: (_name, run) => run(), requestsHeldUntil: 0, noteRowAskEvent: () => {}, rowAskEpoch: 0,
    document: { hidden: false }, resourceReviewCache: new Map(), resourceInventoryCache: new Map(), reviewArtifactUrls: new Map(),
    S: state, Map, Set, URGENCY_LEVELS: ['low', 'normal', 'high', 'critical'],
    location: { protocol: 'https:', host: 'example.test' },
    WebSocket: function () { this.close = () => {}; },
    api: async () => { if (response instanceof Error) throw response; return response; },
    announceInbox: (items, here = new Set()) => alerts.push(...items.map((item) => ({ ...item, here: here.has(item.id) }))),
    updateBell() {}, refreshForMeCounts() {}, bgRenderMain() {}, scheduleHomeRefresh() {}, async checkMissedAlert() {},
    // The task on screen, in front of the person: its asks are read as they arrive.
    readAsksOnScreen() { for (const item of state.inbox) if (state.selected && item.taskId === state.selected) item.unread = false; }, refreshListQuietly() {}, homeEventChangesList: () => false, patchTaskListFromEvent: () => false, patchSubTaskSummaryFromEvent: () => false,
    LIST_RELOAD_EVENTS: new Set(), setWsOnline() {}, checkConsoleRevision() {}, syncLiveWatch() {}, announceDesktopPush() {}, reportPresence() {},
    refreshTasks: async () => {}, releaseHeldReads() {}, reloadShown: () => { reloads.push('page'); },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {},
  });
  // Module-level state connectWs reads: reconnect backoff and the vault-approvals repaint hook.
  vm.runInContext('let inboxRefreshTimer; let wsHadDropped = false; let wsRetryMs = 1500; let refreshVaultRequests = null; let wsReplaying = false; const wsCursor = { seq: 0, notices: \'\' };\n' +
    ['urgencyRank', 'inboxArrivals', 'loadInbox', 'inboxState', 'inboxEventChanges', 'spaceOut', 'scheduleInboxReload', 'refreshTaskSoon', 'connectWs', 'noteNoticeCursor', 'addTaskEvent', 'stepKey', 'stepTurn', 'isCrossProjectList']
      .map(extractFn).join('\n'), ctx);
  return { ctx, state, alerts, timers, reloads, respond: (value) => { response = value; } };
}
const ask = (id, urgency = 'high') => ({ id, urgency, unread: true });
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('escalation websocket event fetches and announces without navigation, and coalesces bursts', async () => {
  const b = browser();
  await b.ctx.loadInbox();
  b.ctx.connectWs();
  b.respond([ask('phone-confirmation')]);
  for (let n = 0; n < 10; n++) b.state.ws.onmessage({ data: JSON.stringify({ type: 'task.escalated' }) });
  assert.equal(b.timers.length, 1);
  b.timers.shift()();
  await flush();
  assert.equal(b.alerts.length, 1);
  assert.equal(b.alerts[0].id, 'phone-confirmation');
  await b.ctx.loadInbox();
  assert.equal(b.alerts.length, 1);
  b.respond([ask('phone-confirmation', 'critical')]);
  await b.ctx.loadInbox();
  assert.equal(b.alerts.length, 2);
});

// #1456: the owner had the task's page open when its agent asked critically,
// and nothing sounded: the ask was read on arrival, so it was never announced.
test('an urgent ask about the task on screen still announces; a routine one stays quiet', async () => {
  const b = browser();
  b.state.selected = 'task-on-screen';
  await b.ctx.loadInbox();
  b.respond([{ ...ask('routine', 'normal'), taskId: 'task-on-screen' }, { ...ask('verify-phone', 'critical'), taskId: 'task-on-screen' },
    { ...ask('elsewhere', 'high'), taskId: 'other-task' }]);
  await b.ctx.loadInbox();
  assert.deepEqual(b.alerts.map((item) => [item.id, item.here]).sort(), [['elsewhere', false], ['verify-phone', true]]);
  assert.equal(b.state.inbox.find((item) => item.id === 'verify-phone').unread, false, 'still read: it is on screen');
  // Restated without getting louder: not again. Raised to critical while on screen: again.
  b.respond([{ ...ask('verify-phone', 'critical'), taskId: 'task-on-screen' }, { ...ask('routine', 'normal'), taskId: 'task-on-screen' }]);
  await b.ctx.loadInbox();
  assert.equal(b.alerts.length, 2);
  b.respond([{ ...ask('verify-phone', 'critical'), taskId: 'task-on-screen' }, { ...ask('routine', 'critical'), taskId: 'task-on-screen' }]);
  await b.ctx.loadInbox();
  assert.deepEqual(b.alerts.slice(2).map((item) => [item.id, item.here]), [['routine', true]]);
});

test('reconnection fetches missed asks; first load and organization switches stay quiet', async () => {
  const b = browser();
  b.respond([ask('old')]);
  await b.ctx.loadInbox();
  assert.equal(b.alerts.length, 0);
  b.ctx.connectWs();
  b.state.ws.onmessage({ data: JSON.stringify({ type: 'hello', seq: 10, cursor: 'g:1' }) });
  b.state.ws.onclose();
  b.respond([ask('old'), ask('missed')]);
  b.ctx.connectWs(); // the retry: the gateway sends what was missed, then hello
  b.state.ws.onopen();
  b.state.ws.onmessage({ data: JSON.stringify({ type: 'task.escalated', taskId: 't', seq: 11, payload: {} }) });
  b.state.ws.onmessage({ data: JSON.stringify({ type: 'hello', seq: 11, cursor: 'g:1' }) });
  while (b.timers.length) b.timers.shift()();
  await flush();
  assert.equal(b.alerts[0].id, 'missed');
  assert.deepEqual(b.reloads, [], 'what was missed came over the socket: nothing else is read');
  b.state.organizationId = 'other';
  b.respond([ask('old'), ask('missed')]);
  await b.ctx.loadInbox();
  assert.equal(b.alerts.length, 1);
});

test('failed fetch preserves arrivals and inbox instead of replaying the backlog', async () => {
  const b = browser();
  b.respond([ask('old')]);
  await b.ctx.loadInbox();
  b.respond(new Error('offline'));
  await assert.rejects(b.ctx.loadInbox(), /offline/);
  assert.equal(b.state.inbox[0].id, 'old');
  b.respond([ask('old'), ask('new')]);
  await b.ctx.loadInbox();
  assert.deepEqual(b.alerts.map((item) => item.id), ['new']);
});

test('review checkpoint refreshes the selected task without clearing streaming output or notifying the inbox', () => {
  const b = browser();
  b.ctx.reviewArtifactUrls.set('task\nart_old', {}).set('other\nart_other', {});
  b.state.selected = 'task';
  b.state.taskEvents = [];
  b.state.liveOutput = 'Still working';
  let refreshes = 0;
  b.ctx.refreshTask = () => { refreshes++; };
  b.ctx.connectWs();
  b.state.ws.onmessage({ data: JSON.stringify({ type: 'review.updated', taskId: 'task', payload: {} }) });
  assert.equal(refreshes, 1);
  assert.equal(b.state.liveOutput, 'Still working');
  assert.equal(b.timers.length, 0);
  // Signed URLs are kept by the saved copy they name, whose bytes never change:
  // a republished Review names new copies, so nothing needs dropping here.
  assert.deepEqual([...b.ctx.reviewArtifactUrls.keys()], ['task\nart_old', 'other\nart_other']);
});

test('opening a task reads its asks, winning over an in-flight inbox fetch without hiding later arrivals', async () => {
  const b = browser();
  b.state.inbox = [{ ...ask('a'), taskId: 't', organizationId: 'org' }];
  let finishFetch;
  b.ctx.api = async (url, options) => options ? [] : new Promise((resolve) => { finishFetch = resolve; });
  vm.runInContext(extractFn('markTaskAsksRead'), b.ctx);
  const pending = b.ctx.loadInbox();
  b.ctx.markTaskAsksRead('t');
  finishFetch([{ ...ask('a'), taskId: 't' }]);
  await pending;
  assert.equal(b.state.inbox[0].unread, false);
  b.ctx.api = async () => [{ ...ask('a'), taskId: 't', unread: false }, ask('new')];
  await b.ctx.loadInbox();
  assert.equal(b.state.inbox[1].unread, true);
});

test('inbox and bell include every organization on all pages, even during navigation', async () => {
  const b = browser();
  b.state.organizations = [{ id: 'personal' }, { id: 'team' }];
  const requests = [];
  b.ctx.api = async (url) => {
    requests.push(url);
    const org = new URL(url, 'https://example.test').searchParams.get('organizationId');
    return [{ ...ask(org), organizationId: org }];
  };
  for (const org of ['personal', 'team', null]) {
    b.state.organizationId = org;
    await b.ctx.loadInbox();
    assert.deepEqual(Array.from(b.state.inbox, item => item.id).sort(), ['personal', 'team']);
  }
  assert.equal(b.alerts.length, 0);
  assert.equal(requests.length, 6);
  const pending = b.ctx.loadInbox();
  b.state.organizationId = 'personal';
  await pending;
  assert.equal(b.state.inbox.length, 2);
});

test("reading a task's asks uses each notification's organization and completes across navigation", async () => {
  const b = browser();
  b.state.inbox = [{ ...ask('a'), taskId: 't', organizationId: 'personal' }, { ...ask('b'), taskId: 't', organizationId: 'team' }];
  const requests = [];
  b.ctx.api = async (url) => { requests.push(url); b.state.organizationId = 'elsewhere'; return []; };
  vm.runInContext(extractFn('markTaskAsksRead'), b.ctx);
  b.ctx.markTaskAsksRead('t');
  await flush();
  assert.deepEqual(requests, ['/api/inbox?organizationId=personal', '/api/inbox?organizationId=team']);
  assert.ok(b.state.inbox.every(item => !item.unread));
});

test('an arrival in another organization still notifies after a route switch', async () => {
  const b = browser();
  b.state.organizations = [{ id: 'org' }, { id: 'other' }];
  let arrived = false;
  b.ctx.api = async url => url.endsWith('other') && arrived ? [ask('new')] : [];
  await b.ctx.loadInbox();
  b.state.organizationId = null;
  b.ctx.connectWs();
  arrived = true;
  b.state.ws.onmessage({ data: JSON.stringify({ type: 'task.escalated' }) });
  b.timers.shift()();
  await flush();
  assert.deepEqual(b.alerts.map(item => item.id), ['new']);
});

test('one failed organization request preserves the complete previous count', async () => {
  const b = browser();
  b.state.organizations = [{ id: 'org' }, { id: 'other' }];
  b.ctx.api = async url => [ask(url)];
  await b.ctx.loadInbox();
  b.ctx.api = async url => {
    if (url.endsWith('other')) throw new Error('offline');
    return [];
  };
  await assert.rejects(b.ctx.loadInbox(), /offline/);
  assert.equal(b.state.inbox.length, 2);
});

test('opening a notification marks it read in its own organization before navigating', async () => {
  const b = browser();
  // An approval opens the task itself: its conversation is where it waits, and needs no suffix.
  const item = { ...ask('a'), kind: 'approval-requested', organizationId: 'personal', task: { id: 'task', num: 7, projectId: 'project' } };
  const requests = [];
  b.ctx.api = async url => { requests.push(url); return {}; };
  b.ctx.projectById = () => ({ id: 'project' });
  b.ctx.projectBase = () => '/personal/project';
  b.ctx.go = async url => { requests.push(url); };
  vm.runInContext(['markInboxItemReadLocally', 'markInboxItemRead', 'inboxItemRoute', 'taskRecord', 'taskAddress', 'taskUrlAttempt', 'taskUrl', 'openInboxItem'].map(extractFn).join('\n'), b.ctx);
  await b.ctx.openInboxItem(item);
  assert.equal(item.unread, false);
  assert.deepEqual(requests, ['/api/inbox/a?organizationId=personal', '/personal/project/tasks/7']);
});
