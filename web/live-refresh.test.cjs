// Regression checks for the browser-side load-shedding contract.
// Run: node web/live-refresh.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  const open = src.indexOf('{', start);
  for (let index = open; index < src.length; index++) {
    if (src[index] === '{') depth++;
    else if (src[index] === '}' && --depth === 0) return src.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

let passed = 0;
let failed = 0;
function ok(condition, message) {
  if (condition) passed++;
  else {
    failed++;
    console.error('FAIL:', message);
  }
}

global.S = {
  tasks: [{ id: '308', lastView: { stage: 'do', status: 'active' } }],
  cancelling: new Set(),
};
eval(extractFn('pendingCancellationView'));
eval(extractFn('listState'));
eval(extractFn('patchLifecycleView'));
eval(extractFn('patchTaskListFromEvent'));
ok(
  patchTaskListFromEvent({
    taskId: '308',
    type: 'view.updated',
    payload: {
      stage: 'do',
      status: 'waiting',
      waitingFor: 'agentSlot',
      waitingDetail: 'Starting agent',
      waitingProvider: 'codex',
      waitingResetAt: null,
      agentTurn: null,
    },
  }),
  'view.updated applies a compact startup transition',
);
ok(S.tasks[0].lastView.waitingFor.detail === 'Starting agent',
  'compact startup transitions retain their authoritative wait detail');
ok(
  patchTaskListFromEvent({
    taskId: '308',
    type: 'view.updated',
    payload: { stage: 'do', status: 'active', waitingFor: null, agentTurn: 'running', agentRole: 'do' },
  }),
  'view.updated patches an existing list row',
);
ok(S.tasks[0].lastView.status === 'active', 'the list status is updated locally');
ok(S.tasks[0].lastView.waitingFor === undefined, 'the stale wait reason is removed');
ok(S.tasks[0].lastView.agentTurn.state === 'running', 'the live agent state is projected locally');
ok(
  !patchTaskListFromEvent({
    taskId: '308',
    type: 'view.updated',
    payload: { stage: 'do', status: 'active', waitingFor: null, agentTurn: 'running', agentRole: 'do' },
  }),
  'an identical compact view does not repaint the task list',
);

const ws = extractFn('connectWs');
ok(!ws.includes("['view.updated', 'task.responsibility-changed'"), 'view updates do not reload collaboration endpoints');
ok(ws.includes('LIST_RELOAD_EVENTS.has(ev.type)'), 'only structural events schedule a full list reload');

const open = extractFn('openTask');
ok(extractFn('refreshTaskHistory').includes('/events?steps=${STEP_WINDOW}'), 'initial task history is bounded');
ok(open.indexOf('renderTaskLoadingPage(rec);') < open.indexOf('const view = await fetchTaskView'),
  'opening a task owns the main cell before its compact view request');
ok(open.indexOf('renderTaskPage();') < open.indexOf('await details'), 'the compact task view paints before secondary resources finish');

const series = extractFn('renderSeriesPage');
ok(series.includes('await Promise.all(['), 'repeatable-task defaults and runs load in parallel');

const localCheckout = src.slice(src.indexOf('async function localHandoffDialog('), src.indexOf('async function openLocalCheckout('));
ok(localCheckout.indexOf("show('Work locally'") < localCheckout.indexOf('await load()'),
  'the local-checkout handoff opens a loading modal before its request');

const refresh = extractFn('refreshTasks');
ok(refresh.includes('if (taskRefreshPromise)') && refresh.includes('taskRefreshQueued = true'),
  'full task refreshes are single-flight and queue a post-mutation follow-up pass');

const interaction = extractFn('interactionInFlight');
ok(interaction.includes('if (mainPointerDown) return true'),
  'background repaint cannot replace a task row during its pointer click');
ok(src.includes("document.addEventListener('pointerup', releaseMainPointer, true)"),
  'a completed click releases and flushes the deferred repaint');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
