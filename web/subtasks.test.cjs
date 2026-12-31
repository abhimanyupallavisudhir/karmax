// Focused checks for the task page's parent/child hierarchy. A parent shows useful
// delegated-work state (not opaque ids), and a child keeps a direct path home.
// Run: node web/subtasks.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  const open = src.indexOf('{', start);
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

global.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
global.S = {
  cancelling: new Set(),
  attemptGroup: null,
  attention: [],
  schema: [],
  tasks: [
    { id: 'parent', num: 10, title: 'Ship the new workspace', workflow: 'software-dev' },
    { id: 'child-a', num: 11, title: 'Polish navigation', workflow: 'software-dev', parentTaskId: 'parent', lastView: { stage: 'do', status: 'active' } },
    { id: 'child-b', num: 12, title: 'Verify keyboard access', workflow: 'software-dev', parentTaskId: 'parent', lastView: { stage: 'done', status: 'done' } },
    { id: 'child-c', num: 13, title: 'Resolve visual regression', workflow: 'software-dev', parentTaskId: 'parent', lastView: { stage: 'escalated', status: 'blocked' } },
  ],
};
global.pipeline = (v) => `<i class="test-pipeline">${esc(v.stage || 'setup')}</i>`;
global.PARKED_WAITS = new Set(['timer', 'job', 'subtask', 'collaboration', 'parent']);
global.waitDeadline = () => '4:00 PM';
global.taskUrl = (id, rec) => `/acme/web/tasks/${rec?.num ?? id}`;
Object.assign(global, require('../tests/helpers/console-glossary.cjs')());

// The real stage vocabulary, not a stub: a child must read exactly as it does in
// the task list and on its own page.
for (const name of ['taskRecord', 'numLabel', 'parentTaskContext', 'stoppedHold', 'taskStatus', 'holdWords', 'agentsAtWork', 'resumesTip', 'stageLabel', 'landingResolve', 'needsYou', 'waitingLabel', 'accountWaitReason', 'waitingText', 'statusTone', 'statusHtml', 'waitTitle', 'needsLabel', 'heldOnly', 'taskLabel', 'viewStatusHtml', 'subTaskState', 'subTaskStateHtml', 'subTasksSection', 'pullRequestLanes', 'listState', 'patchLifecycleView', 'pendingCancellationView', 'patchSubTaskSummaryFromEvent', 'subTaskSummaryEventNeedsRefresh']) eval(extractFn(name));

let pass = 0, fail = 0;
const ok = (condition, message) => {
  if (condition) pass++;
  else { fail++; console.error('FAIL:', message); }
};

const parentLink = parentTaskContext({ taskId: 'child-a', parentTaskId: 'parent' });
ok(parentLink.includes('#10 Ship the new workspace') && parentLink.includes('aria-label="Open parent task #10 Ship the new workspace"'), 'child names its parent in the masthead');
ok(parentLink.includes('data-open="parent"') && parentLink.startsWith('<a ') && parentLink.includes('href="/acme/web/tasks/10"'), 'parent context is one link, so it opens in a new tab too');
ok(parentTaskContext({ taskId: 'parent' }) === '', 'top-level tasks do not render empty parent chrome');
// A finished parent is archived out of the live list; the view still names it.
const archivedParent = parentTaskContext({ taskId: 'orphan', parentTaskId: 'gone', parentTask: { id: 'gone', num: 7, title: 'Finished parent' } });
ok(archivedParent.includes('#7 Finished parent') && archivedParent.includes('data-open="gone"'), 'an archived parent keeps its number and title');
// A pull request's page names the task it is part of, not a "parent task" (pramana#102).
const prCrumb = parentTaskContext({ taskId: 'pr-docs', parentTaskId: 'parent', parentTask: { id: 'parent', num: 10, title: 'Ship the new workspace', pullRequest: 'docs' } });
ok(prCrumb.includes('pull request “docs”') && !prCrumb.includes('Parent task') && prCrumb.includes('data-open="parent"'),
  "a pull request's page names its task and which pull request of it this is");

ok(subTaskState(S.tasks[1]).label === 'Working', 'active work reads as it does in the task list');
ok(subTaskState(S.tasks[2]).complete === true, 'done work contributes to completion');
ok(subTaskState(S.tasks[3]).label === 'Needs you' && subTaskState(S.tasks[3]).tone === 'human', 'escalated work is called out as waiting on a person');

// Faithfulness: every state a real child passes through (tasks #429, #456) gets
// the same label the task list gives it, never a second invented vocabulary that
// contradicts it ("Waiting · working", "Ready to return" for an approved child,
// "In progress" for a child that is landing or needs a person).
const state = (lastView, extra = {}) => subTaskState({ lastView, ...extra });
const cases = [
  // The tone follows who has the ball, as the label says it (statusTone): a
  // passing wait inside a stage is still that stage, working.
  [{ stage: 'do', status: 'waiting', waitingFor: { kind: 'agentSlot', detail: 'Starting agent' } }, 'Working', 'working'],
  [{ stage: 'do', status: 'waiting', waitingFor: { kind: 'timer', until: 1 } }, 'Waiting until 4:00 PM', 'waiting'],
  [{ stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: 'Approve the sandbox keys' } }, 'Needs you: an answer', 'human'],
  [{ stage: 'do', status: 'waiting', waitingFor: { kind: 'subtask' } }, 'Waiting for sub-tasks', 'waiting'],
  [{ stage: 'review', status: 'waiting', waitingFor: { kind: 'parent' } }, 'Review', 'working'],
  [{ stage: 'review', status: 'active' }, 'Review', 'working'],
  [{ stage: 'merge', status: 'active' }, 'Landing', 'working'],
  [{ stage: 'merge', status: 'waiting', waitingFor: { kind: 'github', detail: 'waiting for required checks' } }, 'Landing', 'working'],
  [{ stage: 'done', status: 'done' }, 'Done', 'done'],
  [{ stage: 'failed', status: 'failed' }, 'Failed', 'failed'],
  [{ stage: 'cancelled', status: 'cancelled' }, 'Cancelled', 'stopped'],
  [{ stage: 'setup', status: 'active', state: { draft: true } }, 'Draft', 'draft'],
];
for (const [view, label, tone] of cases) {
  const s = state(view);
  ok(s.label === label, `${JSON.stringify(view)} reads "${label}", got "${s.label}"`);
  ok(s.tone === tone, `${JSON.stringify(view)} has tone ${tone}, got ${s.tone}`);
}
ok(state({ stage: 'done', status: 'done' }).complete && !state({ stage: 'merge', status: 'active' }).complete, 'only finished work is complete');
// #1592: from its requests' own records (needs), as the task list and its page say it.
const need = { kinds: ['spend'], open: 1, urgency: 1 };
ok(subTaskStateHtml(state({ stage: 'do', status: 'waiting', waitingFor: { kind: 'timer', until: 1 }, needs: need }), 'x').includes('>Needs you: approval<'),
  'a child paused on an approval request says so, as the task list does');
ok(!subTaskStateHtml(state({ stage: 'do', status: 'active', approvalRequests: 2 }), 'x').includes('approval'), 'no approval chip without an open request record');

const panel = subTasksSection({
  taskId: 'parent',
  workflow: 'software-dev',
  subTasks: ['child-a', 'child-b', 'child-c'],
});
ok(panel.includes('Polish navigation') && panel.includes('Verify keyboard access') && panel.includes('Resolve visual regression'), 'rows use human titles instead of only ids');
ok(panel.includes('>1/3<') && panel.includes('title="1 of 3 done"') && !panel.includes('progressbar'), 'the heading counts finished children; no second progress bar');
ok((panel.match(/class="subtask-row"/g) || []).length === 3, 'every child is one large navigation row');
ok(/<a class="subtask-row" data-open="child-a" data-spa href="\/acme\/web\/tasks\/11"/.test(panel), 'and a link to the child, so it opens in a new tab too');
ok(!/In progress|Ready to return|Needs direction/.test(panel), 'no second state vocabulary beside the real one');
ok(/<span class="status working">.*?>Working<\/span>/.test(panel) && /<span class="status human">.*?>Needs you<\/span>/.test(panel), 'each row carries its task-list label and status');
ok(!panel.includes('subtask-state'), 'one status signal per row: no dot beside the status');
ok(panel.includes('aria-label="Open Polish navigation — Working"'), 'the accessible name carries the same label');

// A finished child is archived out of the live task list, and a replaced parent
// run forgets children that had already settled. Neither may fall back to
// "setup" (task #367): the parent's view carries every child the
// store records, and a child's own events keep that summary current.
const summaries = {
  taskId: 'parent',
  workflow: 'software-dev',
  subTasks: ['child-a'],
  subTaskSummaries: [
    { id: 'child-a', num: 11, title: 'Polish navigation', workflow: 'software-dev', lastView: { stage: 'do', status: 'active' } },
    { id: 'archived-done', num: 14, title: 'Land the migration', workflow: 'software-dev', lastView: { stage: 'done', status: 'done' } },
    { id: 'settled-before-replacement', num: 15, title: 'Tenant isolation', workflow: 'software-dev', lastView: { stage: 'cancelled', status: 'cancelled' } },
  ],
};
const archived = subTasksSection(summaries);
ok((archived.match(/class="subtask-row"/g) || []).length === 3, 'children missing from the run and the live list still appear');
ok(archived.includes('Land the migration') && /<span class="status done">.*?>Done<\/span>/.test(archived),
  'an archived child shows its real finished state, not setup');
ok(archived.includes('>Cancelled<') && !archived.includes('>Setup<'), 'no child falls back to the setup placeholder');
ok(archived.includes('>1/3<'), 'archived children count towards completion');

// The parent's summary is the authority: a stale copy of the child elsewhere in
// the console (an old search result) must not override it.
S.searchResult = { tasks: [{ id: 'archived-done', num: 14, title: 'Land the migration', lastView: { stage: 'do', status: 'active' } }] };
ok(subTasksSection(summaries).includes('>1/3<'), 'the summary wins over a stale search-result copy');
S.searchResult = null;

const approval = subTasksSection({ taskId: 'parent', workflow: 'software-dev', subTaskSummaries: [
  { id: 'needs-key', num: 16, title: 'Paddle storage packs', workflow: 'software-dev',
    lastView: { stage: 'do', status: 'waiting', waitingFor: { kind: 'timer', until: 1 }, needs: { kinds: ['spend'], open: 1, urgency: 1 } } },
] });
// An open ask outranks its timer (#1782): the ask is its status, the timer its tooltip.
ok(approval.includes('>Needs you: approval<') && approval.includes('title="Resumes by itself 4:00 PM"') && !approval.includes('>Waiting until'),
  'a child waiting on an approval shows it in the parent');

// pramana#102: a pull request of the task is part of it (shown under Branches),
// never a sub-task — even when the task's run no longer lists it among its own.
const withPullRequest = subTasksSection({ taskId: 'parent', workflow: 'software-dev', subTasks: ['child-a', 'pr-docs'], subTaskSummaries: [
  { id: 'child-a', num: 11, title: 'Polish navigation', workflow: 'software-dev', lastView: { stage: 'do', status: 'active' } },
  { id: 'pr-docs', title: 'Breadcrumbs fix', workflow: 'software-dev', pullRequest: { checkout: 'docs', target: 'main' },
    lastView: { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } } },
] });
ok(withPullRequest.includes('Polish navigation') && !withPullRequest.includes('Breadcrumbs fix') && withPullRequest.includes('>0/1<'),
  "a pull request of the task is not listed (or counted) as a sub-task");
ok(subTasksSection({ taskId: 'parent', workflow: 'software-dev', subTasks: ['pr-docs'], subTaskSummaries: [
  { id: 'pr-docs', title: 'Breadcrumbs fix', workflow: 'software-dev', pullRequest: { checkout: 'docs' }, lastView: { stage: 'review', status: 'waiting' } },
] }) === '', 'a task whose only children are its pull requests has no Sub-tasks section');

S.view = summaries;
ok(patchSubTaskSummaryFromEvent({ type: 'view.updated', taskId: 'child-a', payload: { stage: 'review', status: 'waiting', waitingFor: 'parent' } }) === true,
  "a child's event patches its summary in the open parent");
ok(summaries.subTaskSummaries[0].lastView.stage === 'review' && summaries.subTaskSummaries[0].lastView.waitingFor?.kind === 'parent',
  'the patched summary carries the new stage and wait');
ok(patchSubTaskSummaryFromEvent({ type: 'view.updated', taskId: 'child-a', payload: { stage: 'review', status: 'waiting', waitingFor: 'parent' } }) === false,
  'an unchanged event asks for no repaint');
ok(patchSubTaskSummaryFromEvent({ type: 'view.updated', taskId: 'unrelated', payload: { stage: 'done', status: 'done' } }) === false,
  'events of other tasks are ignored');

S.view = { taskId: 'parent', subTaskSummaries: [{ id: 'child-a' }] };
ok(subTaskSummaryEventNeedsRefresh({ type: 'credential.approval-requested', taskId: 'child-a' }) === true,
  "a child's approval request refreshes the open parent");
ok(subTaskSummaryEventNeedsRefresh({ type: 'permission.approval-resolved', taskId: 'child-a' }) === true,
  "a child's resolved approval refreshes the open parent");
ok(subTaskSummaryEventNeedsRefresh({ type: 'credential.approval-requested', taskId: 'unrelated' }) === false,
  'approvals of other tasks are ignored');
ok(subTaskSummaryEventNeedsRefresh({ type: 'view.updated', taskId: 'child-a' }) === false,
  'lifecycle events are patched in place, not refetched');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
