const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
function extract(name) {
  let start = src.indexOf(`function ${name}(`);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  const end = src.indexOf('\n}', start) + 2;
  return src.slice(start, end);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const steps = (events) => ({ events, turns: [], from: 0, seq: Math.max(...events.map((e) => e.seq)) });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function main() {
  const history = deferred(), sessions = deferred();
  const paints = [];
  const view = { taskId: 'task', messages: [{ role: 'user', text: 'review' }] };
  const event = { seq: 10, type: 'agent.activity', payload: { role: 'do', kind: 'message', title: 'Findings' } };
  const c = vm.createContext({ withStatusPending: v => v, statusClock: 0, automatic: (_name, run) => run(), requestsHeldUntil: 0, CONVERSATION_WINDOW: 100, CONVERSATION_WINDOW_CHARS: 40000, FIRST_READ: { priority: 'high' }, LATER_READ: { priority: 'low' }, PAGE_LOAD: { sent: true, phases: {}, task: null }, taskLoadDrawn: () => {}, TASK_SLOW_MS: 8000, hostLocal: () => true, setTimeout: () => 0,  STEP_WINDOW: 300, noteRowAskEvent: () => {}, rowAskEpoch: 0,
    document: { hidden: false }, resourceReviewCache: new Map(), resourceInventoryCache: new Map(),
    S: { tasks: [], organizationId: 'org' }, term: null,
    DEFAULT_EXPLANATION_SETTINGS: {},
    taskRecord: () => ({ projectId: 'project', params: {} }),
    projectById: () => ({ organizationId: 'org' }),
    renderTaskLoadingPage: () => {}, syncTaskAddress: () => {},
    renderTaskPage: () => { if (c.S.view) paints.push(c.S.taskEvents.length); },
    pendingCancellationView: v => v, defaultTaskTab: () => 'checkin', taskTabOf: (key) => key,
    scheduleTaskPageRender: () => c.renderTaskPage(),
    loadParamDefaults: async () => ({}), loadBrowserPages: async () => {}, syncLiveWatch: () => {}, markTaskAsksRead: () => {}, toast: message => { throw new Error(message); },
    api: async url => {
      if (url.endsWith('/events?steps=300')) return history.promise;
      if (url.split('?')[0].endsWith('/sessions')) return sessions.promise;
      if (url.split('?')[0] === '/api/tasks/task') return view;
      if (url.endsWith('/explanation-settings')) return { effective: {} };
      return [];
    },
  });
  vm.runInContext(['explanationsEnabled', 'mergeTaskHistory', 'refreshTaskHistory', 'showsTaskApprovals', 'showDraftPage', 'noteTriggerFired', 'isSeries', 'openTask', 'fetchTaskView', 'taskViewUrl', 'adoptConversation'].map(extract).join('\n'), c);
  let opened = false;
  const opening = c.openTask('task', 'checkin').then(() => { opened = true; });
  await tick();
  assert.equal(c.S.taskHistoryLoading, true);
  history.resolve(steps([event]));
  await tick();
  assert.equal(opened, false, 'unrelated session lookup is still pending');
  assert.equal(paints.at(-1), 1, 'history paints before unrelated resources finish');
  assert.equal(c.S.taskHistoryLoading, false);
  sessions.resolve({});
  await opening;
  assert.equal(c.S.taskEvents.length, 1, 'final hydration does not duplicate history');

  const older = deferred(), newer = deferred();
  let calls = 0;
  c.api = () => (++calls === 1 ? older.promise : newer.promise);
  const first = c.refreshTaskHistory('task'), second = c.refreshTaskHistory('task');
  newer.resolve(steps([{ ...event, seq: 11 }]));
  await second;
  older.resolve(steps([{ ...event, seq: 9 }]));
  await first;
  assert.equal(c.S.taskEvents.some(e => e.seq === 9), false, 'late superseded history does not overwrite a newer load');

  // The new attempt links open execution IDs. A → B → A must retain the
  // latest A transcript even when the first A history arrives last.
  const staleAttemptHistory = deferred();
  let attemptReads = 0;
  c.api = async url => {
    if (url.endsWith('/events?steps=300')) {
      if (url.includes('/attempt-a/') && ++attemptReads === 1) return staleAttemptHistory.promise;
      return steps([{ ...event, taskId: url.includes('/attempt-a/') ? 'attempt-a' : 'attempt-b', seq: 30 }]);
    }
    const path = url.split('?')[0];
    if (path === '/api/tasks/attempt-a' || path === '/api/tasks/attempt-b')
      return { ...view, taskId: path.split('/').pop() };
    if (url.endsWith('/explanation-settings')) return { effective: {} };
    return [];
  };
  const staleAttempt = c.openTask('attempt-a', 'checkin', true);
  await tick();
  await c.openTask('attempt-b', 'checkin', true);
  await c.openTask('attempt-a', 'checkin', true);
  staleAttemptHistory.resolve(steps([{ ...event, taskId: 'attempt-a', seq: 9 }]));
  await staleAttempt;
  assert.equal(c.S.view.taskId, 'attempt-a');
  assert.equal(c.S.viewingAttempt, 'attempt-a', 'the selected execution remains pinned');
  assert.equal(c.S.taskEvents.length, 1);
  assert.equal(c.S.taskEvents[0].seq, 30, 'the reopened attempt keeps its new history');
  assert.equal(c.S.taskEvents[0].taskId, 'attempt-a', 'another attempt’s conversation does not bleed through');
  c.S.selected = 'task';

  c.api = async () => { throw new Error('offline'); };
  await c.refreshTaskHistory('task');
  assert.equal(c.S.taskHistoryError, 'offline');
  assert.equal(c.S.taskHistoryLoading, false);
  assert.ok(c.S.taskEvents.length, 'a failed reload preserves already visible conversation');

  // A reconnect resumes from the page's cursor: the gateway sends what was
  // missed. Only when it cannot (hello says resync) is the page read again.
  let reloads = 0;
  Object.assign(c, {
    location: { protocol: 'https:', host: 'example.test' },
    WebSocket: function () {}, setWsOnline() {}, checkConsoleRevision() {}, announceDesktopPush() {}, reportPresence() {}, releaseHeldReads() {},
    reloadShown: () => { reloads++; }, noteNoticeCursor() {},
    wsHadDropped: true, wsReplaying: false, wsCursor: { seq: 7, notices: 'g:2' },
  });
  vm.runInContext(extract('connectWs'), c);
  c.connectWs();
  c.S.ws.onopen();
  assert.equal(reloads, 0, 'opening reads nothing by itself');
  c.S.ws.onmessage({ data: JSON.stringify({ type: 'hello', seq: 9, cursor: 'g:2' }) });
  assert.equal(reloads, 0, 'what was missed came over the socket');
  c.S.ws.onmessage({ data: JSON.stringify({ type: 'hello', seq: 9, cursor: 'h:0', resync: true }) });
  assert.equal(reloads, 1, 'the gateway could not tell what was missed: the page is read again');
  console.log('Task history loading, request races, errors, and reconnect catch-up passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
