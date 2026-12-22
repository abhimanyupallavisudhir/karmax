const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fn = (name) => { const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm')); return src.slice(start, src.indexOf('\n}', start) + 2); };

// A write made elsewhere (another tab, a phone, a colleague, an agent) records
// no task event for most routes — archive, tags, priority, notes, a saved view,
// reading an inbox ask — so the page kept showing what was true before. The
// gateway now says which task, project and organization each write addressed.
function page(state = {}) {
  const calls = [];
  const note = (name) => (...args) => { calls.push(args.length ? [name, ...args] : [name]); };
  const timers = [];
  const ctx = vm.createContext({ automatic: (_name, run) => run(), requestsHeldUntil: 0, noteRowAskEvent: () => {}, rowAskEpoch: 0,
    S: { tab: 'tasks', projectId: 'p', organizationId: 'o', selected: null, inbox: [], view: null, attemptGroup: null, ...state },
    api: Object.assign(async (url) => { calls.push([url]); return {}; }, { defaults: new Map([['kept', 1]]) }), calls,
    scheduleInboxReload: (notice) => note('inbox')(notice?.organizationId), refreshTaskSoon: note('task'), spaceOut: (owner, delay) => delay, scheduleHomeRefresh: note('home'), scheduleTaskListReload: note('list'),
    loadProjects: async () => { calls.push(['projects']); }, loadOrganizations: async () => {}, renderRail: note('rail'),
    isTaskListTab: () => ['tasks', 'home', 'inbox'].includes(ctx.S.tab), refreshForMeCounts: () => {}, scheduleTaskPageRender: note('task page'), loadOrg: async () => { calls.push(['tags+views']); return true; },
    loadOrgViews: async () => { calls.push(['org views']); }, bgRenderMain: note('render'),
    taskRecord: (id) => (state.records || {})[id], readAccountLinks: note('account links'),
    setTimeout: (run) => { timers.push(run); return timers.length; },
  });
  vm.runInContext(`let structureReload = null;\n${['applyChangeNotice', 'readPreferences', 'changeTouchesOpenTask', 'scheduleStructureReload', 'isCrossProjectList'].map(fn).join('\n')}`, ctx);
  return { ctx, calls, timers, notice: (notice) => { calls.length = 0; ctx.applyChangeNotice({ type: 'changed', area: 'task', organizationId: 'o', ...notice }); return calls.map((call) => call.join(' ')); } };
}

test('a task written elsewhere re-reads the list that may show it, and nothing of other projects', () => {
  const list = page();
  assert.deepEqual(list.notice({ projectId: 'p', taskId: 't' }), ['list']);
  assert.equal(list.ctx.api.defaults.size, 0, "reads kept until this tab's next write are stale after anyone's");
  assert.deepEqual(list.notice({ projectId: 'other', taskId: 'x' }), []);
  const home = page({ tab: 'home' });
  assert.deepEqual(home.notice({ projectId: 'other', taskId: 'x' }), ['home'], 'the organization home lists every project');
  assert.deepEqual(home.notice({ organizationId: 'elsewhere', projectId: 'q', taskId: 'y' }), []);
  const bell = page({ tab: 'inbox' });
  assert.deepEqual(bell.notice({ organizationId: 'elsewhere', projectId: 'q', taskId: 'y' }), ['home'], "the bell's page spans organizations");
});

test('the open task re-reads itself for a write to it, its sub-tasks, its parent or its other attempts', () => {
  const open = page({ selected: 't', view: { subTaskSummaries: [{ id: 'child' }] }, attemptGroup: { attempts: [{ id: 't' }, { id: 'sibling' }] },
    records: { t: { parentTaskId: 'parent' } } });
  // Its record (tags, priority, notes, archived) comes with its attempt group.
  for (const taskId of ['t', 'child', 'sibling', 'parent'])
    assert.deepEqual(open.notice({ projectId: 'p', taskId }), ['task changed attempt', 'list'], taskId);
  assert.deepEqual(open.notice({ projectId: 'p', taskId: 'unrelated' }), ['list']);
  assert.match(fn('refreshTask'), /has\(\/attempt\|/, 'the "attempt" reason reloads the record');
});

test('an ask the inbox holds follows a write to its task; my own read state follows me across tabs', () => {
  const holding = page({ inbox: [{ taskId: 't' }] });
  assert.deepEqual(holding.notice({ projectId: 'p', taskId: 't' }), ['inbox o', 'list']);
  assert.deepEqual(holding.notice({ projectId: 'p', taskId: 'x' }), ['list']);
  assert.deepEqual(page({ tab: 'settings' }).notice({ area: 'inbox', own: true }), ['inbox o'], 'read on my phone: the bell here follows');
  assert.deepEqual(page({ tab: 'settings' }).notice({ area: 'user', own: true }), ['/api/user/preferences', 'account links'],
    'a preference that follows me to every device, and the accounts linked with mine (#1596: a link made elsewhere alerts here at once)');
  const made = page({ tab: 'settings' });
  assert.deepEqual(made.notice({ area: 'organization', own: true, organizationId: undefined }), []);
  assert.equal(made.timers.length, 1, 'an organization I made elsewhere: the sidebar reads again');
});

test('a write to the project or organization itself re-reads the sidebar and the list chrome, coalesced', async () => {
  const list = page();
  assert.deepEqual(list.notice({ area: 'project', projectId: 'p' }), ['list']);
  list.ctx.applyChangeNotice({ type: 'changed', area: 'project', organizationId: 'o' });
  assert.equal(list.timers.length, 1, 'one reload for the burst');
  list.calls.length = 0;
  await list.timers[0]();
  assert.deepEqual(list.calls.map((call) => call.join(' ')), ['projects', 'rail', 'tags+views', 'render']);
  // A page with a form (settings) keeps what is being typed: only the sidebar moves.
  const settings = page({ tab: 'settings' });
  settings.notice({ area: 'project', projectId: 'p' });
  settings.calls.length = 0;
  await settings.timers[0]();
  assert.deepEqual(settings.calls.map((call) => call.join(' ')), ['projects', 'rail', 'tags+views']);
  const home = page({ tab: 'home' });
  home.notice({ area: 'task' });
  home.calls.length = 0;
  await home.timers[0]();
  assert.deepEqual(home.calls.map((call) => call.join(' ')), ['projects', 'rail', 'org views', 'render']);
});

test('the socket hands notices over, shown or not, names this tab, and resumes where it stopped', () => {
  const notices = [];
  const urls = [];
  const document = { hidden: false };
  let reloads = 0;
  const ctx = vm.createContext({ automatic: (_name, run) => run(), requestsHeldUntil: 0, noteRowAskEvent: () => {}, rowAskEpoch: 0, S: { clientId: 'tab_abcdefgh', projectId: 'p', selected: 't9', tab: 'tasks', tasks: [], taskEvents: [], activity: [], meta: {} },
    location: { protocol: 'https:', host: 'example.test' }, WebSocket: function (url) { urls.push(url); this.close = () => {}; }, document, URLSearchParams,
    applyChangeNotice: (notice) => notices.push(notice), noteOfflineFilesChange: () => {}, noteFinderChange: () => {}, reloadShown: () => reloads++,
    patchTaskListFromEvent: () => { throw new Error('a notice is not an event'); } });
  vm.runInContext(`let wsHadDropped = false; let wsReplaying = false; const wsCursor = { seq: 0, notices: '' }; const releaseHeldReads = () => {};\n${fn('noteNoticeCursor')}\n${fn('connectWs')}\n${fn('isCrossProjectList')}\n${fn('inboxEventChanges')}`, ctx);
  ctx.connectWs();
  assert.deepEqual(urls, ['wss://example.test/ws?client=tab_abcdefgh']);
  const hear = (message) => ctx.S.ws.onmessage({ data: JSON.stringify(message) });
  hear({ type: 'hello', seq: 40, cursor: 'g1:7' });
  assert.equal(reloads, 0, 'a first connection: the page reads what it shows itself');
  hear({ type: 'changed', area: 'task', taskId: 't', cursor: 'g1:8' });
  assert.equal(notices.length, 1);
  document.hidden = true;
  hear({ type: 'changed', area: 'task', taskId: 't', cursor: 'g1:9' });
  assert.equal(notices.length, 2, 'applied out of sight too: the reads it asks for wait (automatic)');
  assert.match(fn('fetchApi'), /'x-tavya-client': S\.clientId/, 'requests carry the tab, so it is not told of its own writes');
  // The socket drops: the next one says where this page stopped, and what it shows.
  vm.runInContext('wsHadDropped = true', ctx);
  ctx.connectWs();
  assert.equal(urls.at(-1), 'wss://example.test/ws?client=tab_abcdefgh&after=40&notices=g1%3A9&project=p&task=t9');
  assert.equal(vm.runInContext('wsReplaying', ctx), true, 'what the missed messages ask to read waits for the end of the burst');
  hear({ type: 'hello', seq: 52, cursor: 'g1:12' });
  assert.equal(vm.runInContext('wsReplaying', ctx), false);
  assert.equal(reloads, 0, 'what it missed came over the socket');
  hear({ type: 'hello', seq: 52, cursor: 'g2:0', resync: true });
  assert.equal(reloads, 1, 'the gateway could not tell: read the page again');
});

test('a page whose socket dropped before it had a cursor reads again', () => {
  const urls = [];
  let reloads = 0;
  const ctx = vm.createContext({ S: { clientId: 'tab_abcdefgh', meta: {} }, location: { protocol: 'https:', host: 'example.test' }, URLSearchParams,
    WebSocket: function (url) { urls.push(url); }, document: { hidden: false }, reloadShown: () => reloads++ });
  vm.runInContext(`let wsHadDropped = true; let wsReplaying = false; const wsCursor = { seq: 0, notices: '' }; const releaseHeldReads = () => {};\n${fn('noteNoticeCursor')}\n${fn('connectWs')}`, ctx);
  ctx.connectWs();
  assert.deepEqual(urls, ['wss://example.test/ws?client=tab_abcdefgh']);
  ctx.S.ws.onmessage({ data: JSON.stringify({ type: 'hello', seq: 3, cursor: 'g1:0' }) });
  assert.equal(reloads, 1);
});

test('coming back reads what waited and has the socket prove itself; it reads the page again only when told', () => {
  let now = 1_000_000;
  const calls = [];
  const timers = [];
  const document = { hidden: false };
  const ctx = vm.createContext({ S: { user: { id: 'u' }, selected: null, tab: 'home', onboarding: null }, document,
    Date: { now: () => now },
    checkWsLiveness: (force) => calls.push(`ping ${force}`), reconnectWs: () => calls.push('reconnect'), releaseHeldReads: () => calls.push('held reads'),
    flushBgRender: () => {}, updateLiveBubble: () => {}, readAsksOnScreen: () => calls.push('read'),
    // An outdated page going out of sight may reload (web/outdated-reload.browser.test.cjs): not this one.
    reloadWhenSafe: () => {}, clearTimeout: () => {},
    setTimeout: (run, ms) => { timers.push([run, ms]); } });
  vm.runInContext(`const AWAY_REFRESH_MS = 15_000; const RESUME_PONG_WAIT_MS = 3_000; let hiddenSince = 0; let wsPingSentAt = 0; let outdatedRetry = 0;\n${fn('resumeVisibleUpdates')}\n${fn('catchUp')}`, ctx);
  const away = (ms) => { document.hidden = true; ctx.resumeVisibleUpdates(); now += ms; document.hidden = false; calls.length = 0; timers.length = 0; ctx.resumeVisibleUpdates(); return [...calls]; };
  assert.deepEqual(away(2_000), ['ping true', 'held reads', 'read'], 'a glance away: only what waited');
  assert.equal(timers.length, 0);
  // A phone froze the page: the socket may be dead without a close.
  assert.deepEqual(away(60_000), ['ping true', 'held reads', 'read'], 'no reading the whole page again');
  assert.equal(timers.at(-1)[1], 3_000, 'the socket has three seconds to answer, not the next liveness tick');
  vm.runInContext('wsPingSentAt = 1', ctx);
  timers.at(-1)[0]();
  assert.equal(calls.at(-1), 'reconnect', 'a dead socket reconnects and is sent what it missed');
});

test('the inbox changing re-reads the list on screen, and reads what arrived about the open task first', async () => {
  const calls = [];
  let response = [{ id: 'a', kind: 'mentioned', unread: true, urgency: 'normal', taskId: 't' }];
  const ctx = vm.createContext({ automatic: (_name, run) => run(), requestsHeldUntil: 0, noteRowAskEvent: () => {}, rowAskEpoch: 0, S: { organizations: [{ id: 'o' }], tab: 'home', selected: null, inbox: [] }, Map, document: { hidden: false },
    api: async () => response, urgencyRank: (urgency) => ['low', 'normal', 'high', 'critical'].indexOf(urgency), inboxArrivals: (seen, items) => (seen ? items.filter((item) => item.unread && !seen.has(item.id)) : []), inboxListedAt: (item) => item.createdAt || 0, arrivalGroup: () => 'o',
    announceInbox: (items) => calls.push(`announce ${items.map((item) => item.id).join(',')}`), updateBell: () => {}, refreshForMeCounts: () => {},
    scheduleHomeRefresh: () => calls.push('bell page'), refreshListQuietly: () => calls.push('list'),
    checkMissedAlert: async () => {},
    readAsksOnScreen: () => { calls.push('read on screen'); if (ctx.S.selected) for (const item of ctx.S.inbox) if (item.taskId === ctx.S.selected) item.unread = false; } });
  vm.runInContext(`${fn('loadInbox')}\n${fn('inboxState')}\n${fn('linkedInboxItem')}`, ctx);
  await ctx.loadInbox();
  assert.deepEqual(calls, ['read on screen', 'announce '], 'the first load is the list’s own first read');
  calls.length = 0;
  await ctx.loadInbox();
  assert.deepEqual(calls, ['read on screen', 'announce '], 'nothing changed, nothing re-read');
  response = [{ ...response[0], unread: false }];
  calls.length = 0;
  await ctx.loadInbox();
  assert.deepEqual(calls, ['read on screen', 'announce ', 'list'], 'read elsewhere: the row leaves For me here');
  // A mention arriving for the task being looked at is read, not announced.
  ctx.S.selected = 't2';
  response = [...response, { id: 'b', kind: 'mentioned', unread: true, urgency: 'normal', taskId: 't2' }];
  calls.length = 0;
  await ctx.loadInbox();
  assert.deepEqual(calls.slice(0, 2), ['read on screen', 'announce ']);
});
