const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fn = (name) => { const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm')); return src.slice(start, src.indexOf('\n}', start) + 2); };
// RQ-11: a hidden tab spends nothing on what nobody sees. It used to drop
// every live message instead and read its whole page again when shown, so
// whatever a message did besides asking for a read (a cache it voided, a
// review file's address) was lost (#1108, #1111). It now applies every message
// and holds the reads they ask for, each until it is shown, then once.
function heldReads(document, now = () => 0) {
  const ctx = vm.createContext({ document, Map, Set, Date: { now } });
  vm.runInContext(`let requestsHeldUntil = 0;\n${src.match(/^const heldReads = new Map\(\);[\s\S]*?^function releaseHeldReads\(\) \{[\s\S]*?^\}/m)[0]}`, ctx);
  return ctx;
}
test('RQ-11: a hidden tab holds the reads live messages ask for, and reads each once when shown', () => {
  const document = { hidden: true };
  const ctx = heldReads(document);
  const reads = [];
  for (const name of ['task', 'counts', 'task', 'home', 'task']) ctx.automatic(name, () => reads.push(name));
  ctx.automatic('inbox', () => reads.push('inbox'));
  assert.deepEqual(reads, ['counts', 'inbox'], 'only the inbox and For me\'s count are read out of sight: the title count, the notification');
  document.hidden = false;
  ctx.releaseHeldReads();
  assert.deepEqual(reads, ['counts', 'inbox', 'task', 'home'], 'each held read once, the latest of its kind');
  ctx.releaseHeldReads();
  assert.equal(reads.length, 4);
  ctx.automatic('task', () => reads.push('task'));
  assert.equal(reads.at(-1), 'task', 'shown, reads go at once');
});
// The same rule once left a background tab deaf to what asks for its person:
// no count in the tab title, no notification, no sound until they came back.
test('a hidden tab applies every message, and reads at once only what asks for its person', () => {
  let inboxReloads = 0;
  const notices = [];
  const ctx = vm.createContext({ noteRowAskEvent: () => {}, rowAskEpoch: 0, S: { meta: {}, inbox: [], tasks: [] }, document: { hidden: true }, location: { protocol: 'http:', host: 'test' }, WebSocket: function () {},
    URLSearchParams, scheduleInboxReload: () => inboxReloads++, applyChangeNotice: (notice) => notices.push(notice), noteOfflineFilesChange: () => {}, noteFinderChange: () => {},
    patchTaskListFromEvent: () => false, noteTriggerFired: () => false, isCrossProjectList: () => false, LIST_RELOAD_EVENTS: new Set(),
    scheduleTaskListReload: () => {}, liveOnlyEvent: () => false });
  vm.runInContext(`let wsHadDropped = false; let wsReplaying = false; const wsCursor = { seq: 0, notices: '' }; const releaseHeldReads = () => {};\n${fn('noteNoticeCursor')}\n${fn('connectWs')}\n${fn('inboxEventChanges')}`, ctx); ctx.connectWs();
  const hear = (event) => ctx.S.ws.onmessage({ data: JSON.stringify(event) });
  hear({ type: 'view.updated', taskId: 't', payload: { status: 'waiting', waitingFor: 'human' } });
  hear({ type: 'task.mentioned', taskId: 't', payload: {} });
  assert.equal(inboxReloads, 2);
  hear({ type: 'changed', area: 'task', taskId: 't', projectId: 'p' });
  assert.equal(notices.length, 1, 'a notice is applied out of sight too: what it asks to read waits (automatic)');
  // The inbox's reload keeps the bell and its alerts; the sidebar and the list go through automatic, so they wait.
  const loadInbox = fn('loadInbox');
  assert.doesNotMatch(loadInbox, /document\.hidden/);
  assert.match(fn('refreshForMeCounts'), /automatic\('counts'/);
});
test('RQ-12/UI-9: minimized onboarding does not poll', () => {
  let timers = 0;
  const ctx = vm.createContext({ noteRowAskEvent: () => {}, rowAskEpoch: 0, S: { onboarding: { display: 'minimized' } }, document: { hidden: false }, clearTimeout: () => {}, setTimeout: () => timers++ });
  vm.runInContext(fn('pollOnboarding'), ctx); ctx.pollOnboarding(); assert.equal(timers, 0);
});
test('RQ-10: retained payment controls are not fetched during every render', () => {
  assert.doesNotMatch(fn('wireTaskPage'), /refreshSpent/);
  assert.doesNotMatch(src, /\)\) payments\?\.refreshSpent/);
});
test('RQ-13: unchanged resource inventories survive view refreshes', async () => {
  let reads = 0;
  const ctx = vm.createContext({ noteRowAskEvent: () => {}, rowAskEpoch: 0, resourceReviewCache: new Map(), resourceInventoryCache: new Map(), api: async () => { reads++; return []; } });
  vm.runInContext(fn('loadResourceReview'), ctx);
  await ctx.loadResourceReview({ taskId: 't', stage: 'review', updatedAt: 1 }, false, true);
  await ctx.loadResourceReview({ taskId: 't', stage: 'review', updatedAt: 2 }, false, true);
  assert.equal(reads, 1);
  await ctx.loadResourceReview({ taskId: 't', stage: 'review', updatedAt: 2 }, true, true); assert.equal(reads, 2);
});
test('RQ-16: only the activity tab retains general event history', () => {
  const body = fn('connectWs');
  assert.match(body, /if \(S\.tab === 'activity'/);
  assert.ok(body.indexOf("if (S.tab === 'activity'") < body.indexOf('S.activity.unshift'));
});
