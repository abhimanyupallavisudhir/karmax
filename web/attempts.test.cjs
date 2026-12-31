// Regression coverage for the task-page attempt switcher. Attempts are selectable
// links (including the principal and drafts), with one unambiguous current marker.
// Run: node web/attempts.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extractFn(name) {
  let start = src.indexOf(`function ${name}(`);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  // Find the function body's opening brace, not a destructured parameter's.
  const signatureEnd = src.indexOf(') {', start);
  const open = signatureEnd < 0 ? -1 : signatureEnd + 2;
  if (open < 0) throw new Error(`${name} signature not found`);
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

global.esc = (s) => String(s);
global.projectBase = () => '/org/project';
global.S = {
  tasks: [{ id: 'attempt-1', title: 'Task', projectId: 'p' }],
  taskTab: 'parameters',
  attemptGroup: {
    principalAttemptId: 'attempt-1',
    attempts: [
      { id: 'attempt-1', num: 14, attemptNumber: 1, params: {}, lastView: { stage: 'do', status: 'active', state: {}, stageTransitions: [{ target: 'human', label: 'Waiting for human input' }, { target: 'done', label: 'Done' }] } },
      { id: 'attempt-2', num: 14, attemptNumber: 2, params: { draft: true }, lastView: { stage: 'setup', status: 'waiting', state: { draft: true }, stageTransitions: [{ target: 'do', label: 'Run task' }, { target: 'done', label: 'Done' }] } },
    ],
  },
};

eval(extractFn('taskRecord'));
eval(extractFn('isSeries'));
eval(extractFn('stageLabel'));
eval(extractFn('landingResolve'));
eval(extractFn('stoppedHold'));
eval(extractFn('taskStatus'));
eval(extractFn('holdWords'));
eval(extractFn('agentsAtWork'));
eval(extractFn('waitTitle'));
eval(extractFn('stageIndicator'));
eval(extractFn('taskAttempts'));
eval(extractFn('taskAddress'));
eval(extractFn('taskUrlAttempt'));
eval(extractFn('attemptCard'));
eval(extractFn('addAttemptButton'));
global.workflowLabel = (workflow) => workflow;
global.priorityFlag = () => '';
global.tagChips = () => '';
global.pipeline = () => '';
eval(extractFn('customBranch'));
global.attentionChip = () => '';
global.rowAskHtml = () => '';
global.projectLabel = () => '';
global.taskHasUnreadAsk = () => false;
global.unreadRow = () => '';
eval(extractFn('statusUnseenChip'));
global.rowAsk = () => undefined;
global.markTaskAsksRead = () => {};
global.ICON = { fork: '', trash: '', close: '' };
for (const name of ['ARCHIVE_ICON', 'UNARCHIVE_ICON']) global[name] = eval(src.match(new RegExp(`const ${name} = ('[^\\n]*');`))[1]);
for (const name of ['rowTime', 'fmtWhen', 'rowWhen', 'awaitingApproval', 'awaitingApprovalStatus', 'restingAvatar', 'archiveTitle', 'archiveButtonHtml', 'taskRow', 'taskFormTitle',
  'statusTone', 'statusHtml', 'viewStatusHtml', 'needsLabel', 'heldOnly', 'taskLabel', 'waitTitle', 'needsOnlyHtml', 'accountWaitReason']) eval(extractFn(name));
global.PARKED_WAITS = eval(src.match(/const PARKED_WAITS = ([^\n]*);/)[1]);
global.conceptText = () => '';
global.avatarChip = eval(src.match(/const avatarChip = (\(\) => [^\n]*);/)[1]);

let pass = 0, fail = 0;
const ok = (condition, message) => {
  if (condition) pass++;
  else { fail++; console.error('FAIL:', message); }
};

const html = taskAttempts({ taskId: 'attempt-2' });
ok((html.match(/data-attempt-select=/g) || []).length === 2, 'every attempt is a selectable row');
ok((html.match(/data-attempt-principal=/g) || []).length === 2, 'every attempt has a crown');
ok((html.match(/aria-pressed="true"/g) || []).length === 1, 'only the principal crown is pressed');
ok(!/<a[^>]*>[\s\S]*?<button/.test(html.split('</a>')[0]), 'crown is outside the navigation link');
ok(html.includes('data-attempt-select="attempt-1"'), 'principal can be selected again');
ok(html.includes('data-attempt-select="attempt-2"'), 'draft can be selected');
ok(html.includes('attempt-card selected') && html.includes('aria-current="true"'), 'current attempt is visibly and semantically selected');
ok(!html.includes('<details') && !html.includes('View full attempt'), 'switching needs no expansion or secondary action');
ok(!html.includes('data-stage-move='), 'attempt navigation has no nested stage mutation controls');
ok(html.includes('href="/org/project/tasks/14/parameters?attempt=1"'), 'links pin the attempt by its number and preserve the tab');
S.taskTab = 'checkin';
ok(taskAttempts({ taskId: 'attempt-2' }).includes('href="/org/project/tasks/14?attempt=1"'), 'the default tab is never spelled out');
S.taskTab = 'parameters';
ok(html.includes('href="/org/project/tasks/14?attempt=2"'), 'a draft link pins no tab: its page is its form');
const formHtml = attemptCard(S.attemptGroup.attempts[1], S.attemptGroup, { taskId: 'attempt-2' }, { form: true });
ok(!formHtml.includes('<a') && formHtml.includes('aria-current="true"'), 'the draft form marks its own attempt without linking to it');
ok(attemptCard(S.attemptGroup.attempts[0], S.attemptGroup, { taskId: 'attempt-2' }, { form: true }).includes('href="/org/project/tasks/14?attempt=1"'),
  'the draft form links other attempts without pinning a tab');
ok((html.match(/data-spa/g) || []).length === 2, 'attempts use native links and the shared router');
ok(html.includes('Working') && html.includes('Draft'), 'attempts show readable stage labels');
ok(taskRecord('attempt-2')?.params?.draft === true, 'task page resolves non-principal records from the attempt group');
global.projectById = () => ({ id: 'p' });
eval(extractFn('taskUrl'));
S.viewingAttempt = 'attempt-2';
ok(taskUrl('attempt-2', { num: 14 }) === '/org/project/tasks/14?attempt=2', 'a pinned attempt keeps its address');
ok(taskUrl('attempt-2', null, 'parameters') === '/org/project/tasks/14/parameters?attempt=2', 'with the view someone chose');
S.viewingAttempt = null;
ok(taskUrl('attempt-2') === '/org/project/tasks/14?attempt=2', 'a link to another attempt than the principal names it');
ok(taskUrl('attempt-1') === '/org/project/tasks/14', 'the principal is the task itself');
S.selected = 'attempt-2';
ok(taskUrl('attempt-2') === '/org/project/tasks/14', 'an unpinned page keeps the task address, which follows the principal');
S.selected = null;

const currentHtml = taskAttempts({ taskId: 'attempt-1', stage: 'done', status: 'done', state: {} });
const currentCard = currentHtml.match(/<a[^>]*aria-current="true"[^>]*>[\s\S]*?<\/a>/)?.[0] || '';
ok(currentCard.includes('Done') && !currentCard.includes('Working'),
  'selected attempt status comes from its current view, not the older group snapshot');

ok(stageLabel({ stage: 'setup', state: { draft: true } }) === 'Draft', 'draft stage is labelled clearly');
const archivedDraftRow = taskRow({
  id: 'attempt-2', title: 'Task', workflow: 'software-dev', num: 14,
  params: { draft: true, archived: true },
  lastView: { stage: 'setup', status: 'waiting', state: { draft: true } },
});
ok(archivedDraftRow.includes('data-id="attempt-2"') && !archivedDraftRow.includes('data-draft='),
  'an archived draft principal opens the logical task page instead of the standalone draft form');
ok(archivedDraftRow.includes('data-unarchive="attempt-2"') && archivedDraftRow.includes('archived</span>'),
  'an archived draft principal exposes its archived state and Unarchive control');

// Asked to run, held for an approval (task #716): numbered and waiting, not a draft to run.
const waitingRow = taskRow({ id: 'held', title: 'Deploy', workflow: 'software-dev', num: 15,
  params: { draft: true, _awaitingApproval: 'areq_1' } });
ok(waitingRow.includes('>Waiting for approval<') && !waitingRow.includes('>Draft<') && !waitingRow.includes('data-queue='),
  'a task waiting for approval says so and offers no Run task');
ok(taskFormTitle({ title: 'Deploy', num: 15, params: { draft: true, _awaitingApproval: 'areq_1' } }).includes('#15'),
  'its page names it by number with what it waits for');
ok(taskRow({ id: 'd', title: 'Draft', workflow: 'software-dev', params: { draft: true } }).includes('data-queue="d"'),
  'a plain draft still offers Run task');

// Native links own keyboard and modified-click navigation. The creation action
// must stay single-flight across rerenders and never pull users back after leaving.
const button = {
  disabled: false,
  addEventListener(event, handler) { this[event] = handler; },
};
global.document = { getElementById: () => button, querySelectorAll: () => [] };
const navigated = [];
global.syncTaskAddress = () => {};
global.spaNavigate = async (href) => { navigated.push(href); S.selected = 'new-draft'; };
global.refreshTasks = async () => {};
global.openTaskForm = async () => {};
global.toast = () => {};
eval(extractFn('wireAttempts'));
(async () => {
  const crown = {
    disabled: false, dataset: { attemptPrincipal: 'attempt-2' },
    getAttribute: () => 'false',
    addEventListener(event, handler) { this[event] = handler; },
  };
  document.querySelectorAll = () => [crown];
  const crownCalls = [];
  global.api = async (url, options) => { crownCalls.push([url, options.method]); };
  let refreshed = 0;
  global.refreshTask = async () => { refreshed++; };
  S.selected = 'attempt-1';
  wireAttempts({ taskId: 'attempt-1' });
  await crown.click();
  ok(crownCalls[0]?.[0] === '/api/tasks/attempt-2/principal' && crownCalls[0]?.[1] === 'POST', 'crown selects its own attempt');
  ok(S.viewingAttempt === 'attempt-1' && refreshed === 1, 'changing principal preserves the viewed attempt and refreshes');
  global.api = async () => { throw new Error('Rejected'); };
  await crown.click();
  ok(!crown.disabled, 'rejected crown selection can be retried');
  document.querySelectorAll = () => [];
  let resolve;
  let calls = 0;
  global.api = () => { calls++; return new Promise((done) => { resolve = done; }); };
  S.selected = 'attempt-2';
  wireAttempts({ taskId: 'attempt-2' });
  const first = button.click({ currentTarget: button });
  await button.click({ currentTarget: button });
  ok(calls === 1 && button.disabled, 'duplicate create clicks make one request');
  ok(taskAttempts({ taskId: 'attempt-2' }).includes('disabled'), 'pending creation remains disabled after rerender');
  S.selected = 'another-task';
  resolve({ id: 'new-draft', projectId: 'p' });
  await first;
  ok(navigated.length === 0, 'creation does not hijack navigation after leaving');
  ok(!S.addingAttempt && !button.disabled, 'creation releases its pending state');
  S.selected = 'attempt-2';
  const next = button.click({ currentTarget: button });
  resolve({ id: 'new-draft', projectId: 'p', num: 14, attemptNumber: 3 });
  await next;
  ok(navigated[0] === '/org/project/tasks/14?attempt=3', 'new draft navigates to its own attempt (its page is its form)');
  global.api = async () => { throw new Error('Failed'); };
  await button.click({ currentTarget: button });
  ok(!S.addingAttempt && !button.disabled, 'failed creation can be retried');
  S.attemptGroup.committedAttemptId = 'attempt-1';
  ok(taskAttempts({ taskId: 'attempt-2' }).includes('Selected to merge'), 'merge winner is clearly identified');
  ok(taskAttempts({ taskId: 'attempt-2' }).includes('disabled'), 'committed group disables creation');
  S.attemptGroup.attempts = [S.attemptGroup.attempts[0]];
  ok(taskAttempts({ taskId: 'attempt-1' }) === '', 'single attempt does not repeat a navigation card');
  ok(addAttemptButton('tabs-action').includes('id="add-attempt"') && addAttemptButton().includes('disabled'), 'single attempt keeps the creation action, still locked after merge');
  // Two opens of the same attempt can resolve out of order (A → B → A).
  // The old request must not overwrite the most recent page projection.
  global.term = null;
  global.DEFAULT_EXPLANATION_SETTINGS = {};
  global.renderTaskLoadingPage = () => {};
  global.renderTaskPage = () => {};
  global.pendingCancellationView = (view) => view;
  global.defaultTaskTab = () => 'checkin';
  global.taskTabOf = (key) => key;
  global.loadParamDefaults = async () => ({});
  let oldView;
  let viewCalls = 0;
  global.api = async (url) => {
    if (url.split('?')[0] === '/api/tasks/attempt-1') {
      if (++viewCalls === 1) return new Promise((resolve) => { oldView = resolve; });
      return { taskId: 'attempt-1', title: 'Latest' };
    }
    if (url.endsWith('/explanation-settings')) return { effective: {} };
    if (url.endsWith('/attempts')) return S.attemptGroup;
    return [];
  };
  global.scheduleTaskPageRender = () => {};
  global.syncLiveWatch = () => {};
  eval(extractFn('explanationsEnabled'));
  eval(extractFn('mergeTaskHistory'));
  eval(extractFn('refreshTaskHistory'));
  eval(extractFn('showDraftPage'));
  eval(extractFn('noteTriggerFired'));
  eval(extractFn('openTask'));
  eval(extractFn('fetchTaskView'));
  eval(extractFn('taskViewUrl'));
  eval(extractFn('adoptConversation'));
  global.CONVERSATION_WINDOW = 100;
  global.CONVERSATION_WINDOW_CHARS = 40000; global.FIRST_READ = { priority: 'high' }; global.LATER_READ = { priority: 'low' }; global.PAGE_LOAD = { sent: true, phases: {}, task: null }; global.taskLoadDrawn = () => {}; global.TASK_SLOW_MS = 8000; global.hostLocal = () => false;
  global.loadBrowserPages = () => Promise.resolve();
  global.statusClock = 0;
  global.withStatusPending = (v) => v;
  const staleOpen = openTask('attempt-1', 'checkin', true);
  await openTask('attempt-1', 'checkin', true);
  oldView({ taskId: 'attempt-1', title: 'Stale' });
  await staleOpen;
  ok(S.view.title === 'Latest', 'older same-attempt loads cannot replace the latest view');
  ok(S.viewingAttempt === 'attempt-1', 'explicit opening pins the selected attempt');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
