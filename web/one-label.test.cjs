// One place for what a task needs from you (#1592): a task's list row and its
// page's header say the same thing, from one function (taskLabel) over its
// state and its requests' records (needs); every open ask has one place to act
// on it; an ask no message makes is shown on opening the task.
// #1566 read "Needs approval · Critical" in the list (from an inbox row the
// approval never closed) and "Waiting" on its page.
// Run: node web/one-label.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
function fn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const signatureEnd = src.indexOf(') {', start);
  for (let i = signatureEnd + 2, depth = 0; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
const constant = (name) => src.match(new RegExp(`const ${name} = [^\\n]*`))[0];

const ctx = vm.createContext({
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
  ACCOUNT_PROVIDER_LABELS: { claude: 'Claude' }, S: { searchResult: { needs: {} } },
  setupFixHtml: () => '', setupFixes: () => [], fixesHtml: () => '', addLoginFix: () => ({}), conceptText: () => '',
  // The row's other columns: not what this test is about.
  isSeries: () => false, projectLabel: () => '', attentionChip: () => '', unreadRow: () => '', archiveButtonHtml: () => '', customBranch: () => false,
  priorityFlag: () => '', tagChips: () => '', coordinatorChip: () => '', statusUnseenChip: () => '', pipeline: () => '', rowWhen: () => '', rowAskHtml: () => '',
  taskRecord: () => undefined, safeHref: (href) => href, taskAddress: () => '/attempt', projectBase: () => '',
  taskErrorHtml: (text) => `<div class="task-error">${text}<button data-fix>Retry</button></div>`, todoMarkdownHtml: (body) => `<div class="todo-md">${body}</div>`,
});
vm.runInContext([constant('PARKED_WAITS'), constant('URGENCY_LEVELS'), constant('LIVE_QUOTA_DETAIL'), constant('LET_THROUGH_TIPS'),
  ...['stoppedHold', 'taskStatus', 'holdWords', 'agentsAtWork', 'resumesTip', 'accountWaitReason', 'accountWaitLive', 'waitingLabel', 'waitDeadline', 'machineWhy', 'waitingText', 'stageLabel', 'landingResolve', 'needsYou',
    'statusTone', 'statusHtml', 'waitTitle', 'needsLabel', 'heldOnly', 'taskLabel', 'viewStatusHtml', 'needsOnlyHtml', 'stageIndicator', 'stagePickerHtml', 'retireMove',
    'urgencyRank', 'urgencyChip', 'attemptCard', 'subTaskState', 'statusNow', 'workingAgents', 'participantLabelOf', 'hasCalledAgents', 'taskRow', 'askActionHtml', 'statusItemBodyHtml', 'conversationApprovalRequests', 'authorizerDecidedRows', 'askDecidable'].map(fn)].join('\n'), ctx);
const labels = (html) => [...html.matchAll(/class="status-label">([^<]*)</g)].map((m) => m[1]);
const urgency = (html) => html.match(/urgency-chip (\w+)/)?.[1] || '';
// The header's stage picker shows its label in its first option.
const headerLabels = (html) => [...(html.match(/<option value="" selected>([^<]*) ▾<\/option>/) ? [html.match(/<option value="" selected>([^<]*) ▾<\/option>/)[1].replace(/&amp;/g, '&')] : []), ...labels(html)];

const UNTIL = Date.UTC(2026, 11, 19, 9);
// xatra#38: its main agent idle at a person's Review, Agent 1 called in and working.
const AT_WORK = [{ key: 'do', label: 'Agent 0', role: 'do', state: 'idle' },
  { key: 'agent-1', label: 'Agent 1', role: 'agent', state: 'running', turn: { turnId: 't#1', state: 'running', provider: 'claude' } }];
const WAITS = {
  'a question': { status: 'waiting', waitingFor: { kind: 'human' } },
  'a loud question': { status: 'waiting', waitingFor: { kind: 'human', urgency: 'critical', summary: 'Pick a plan' } },
  'an error hold': { status: 'waiting', waitingFor: { kind: 'human', reason: 'error' } },
  'a CI hold': { status: 'waiting', waitingFor: { kind: 'human', reason: 'ci' } },
  'an authorization hold': { status: 'waiting', waitingFor: { kind: 'human', reason: 'authorization' } },
  'a merge hold': { status: 'waiting', waitingFor: { kind: 'human', reason: 'merge' } },
  'a request hold': { status: 'waiting', waitingFor: { kind: 'human', reason: 'request' } },
  'a stopped turn': { status: 'blocked', waitingFor: { kind: 'human', reason: 'error' } },
  'its Review': { stage: 'review', status: 'waiting', waitingFor: { kind: 'confirm' } },
  'a person\'s Review': { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } },
  'a person\'s Review, Agent 1 at work (xatra#38)': { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] }, participants: AT_WORK },
  'a question, Agent 1 at work': { status: 'waiting', waitingFor: { kind: 'human', detail: 'Which region?' }, participants: AT_WORK },
  'a timer (#1566)': { status: 'waiting', waitingFor: { kind: 'timer', until: UNTIL } },
  'a job': { status: 'waiting', waitingFor: { kind: 'job', summary: 'render', until: UNTIL } },
  'its parent': { status: 'waiting', waitingFor: { kind: 'parent' } },
  'a sub-task': { status: 'waiting', waitingFor: { kind: 'subtask' } },
  'a login': { status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', detail: 'Every allowed credential needs attention — sign in again or add one' } },
  'a quota': { status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', reason: 'quota', earliestResetAt: UNTIL } },
  'a live flow out of quota': { status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', reason: 'quota', detail: 'Out of quota while you wait', earliestResetAt: UNTIL } },
  'a let-through turn': { status: 'active', agentTurn: { turnId: 't', role: 'do', state: 'running' }, letThrough: 'device' },
  'a machine': { status: 'waiting', waitingFor: { kind: 'retry', summary: 'Waiting for a machine', detail: 'All 4 computers this organization may run at once are in use.', until: UNTIL } },
  'working': { status: 'active' },
  'landing': { stage: 'merge', status: 'active' },
  'done': { stage: 'done', status: 'done' },
};
const NEEDS = {
  nothing: undefined,
  'an open spend (critical)': { kinds: ['spend'], open: 1, urgency: 3 },
  'two requests': { kinds: ['permission', 'credential'], open: 2, urgency: 2 },
  'a Status step': { kinds: ['step'], open: 0, urgency: 1 },
  'an open question': { kinds: ['question'], open: 0, urgency: 1 },
  'a question and a step': { kinds: ['question', 'step'], open: 0, urgency: 1 },
};

test('a task\'s list row and its page\'s header say the same, for every wait and every need', () => {
  for (const [wait, view] of Object.entries(WAITS)) for (const [need, needs] of Object.entries(NEEDS)) {
    const v = { taskId: 't1', stage: 'do', state: {}, ...view, ...(needs ? { needs } : {}) };
    // The list reads needs from its search (TaskView.needs on the page, a list's needs per row).
    ctx.S.searchResult = { needs: needs ? { t1: needs } : {} };
    const row = ctx.taskRow({ id: 't1', title: 'Ship', params: {}, lastView: { ...v, needs: undefined } });
    const state = row.match(/<div class="task-state">([\s\S]*?)<\/div>\s*<div class="task-right">/)[1];
    for (const moves of [[], [{ target: 'done', label: 'Done' }]]) {
      const header = ctx.stageIndicator({ ...v, stageTransitions: moves }, 't1');
      const where = `${wait} with ${need}${moves.length ? ' (stage menu)' : ''}`;
      assert.deepEqual(headerLabels(header), labels(state), `${where}: the same words`);
      assert.equal(urgency(header), urgency(state), `${where}: the same urgency`);
    }
  }
});

test('a turn continuing what the person is doing says so: run at once, or out of quota and theirs to act on', () => {
  const part = (v) => ctx.taskLabel({ stage: 'do', ...v }, {}).parts[0];
  const now = Date.now();
  const ordinary = part({ status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', reason: 'quota', earliestResetAt: now + 3_600_000 } });
  assert.equal(ordinary.tone, 'waiting');
  assert.match(ordinary.label, /^Waiting for Claude quota until /);
  const live = part({ status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', reason: 'quota', detail: 'Out of quota while you wait', earliestResetAt: now + 3_600_000 } });
  assert.equal(live.tone, 'human');
  assert.match(live.label, /^Out of Claude quota until /);
  assert.match(live.title, /middle of this.*Settings → Agents/);
  const running = { status: 'active', agentTurn: { turnId: 't', role: 'do', state: 'running' } };
  assert.equal(part({ ...running, letThrough: 'device' }).title, 'Running now: it is using your browser or computer');
  assert.equal(part({ ...running, letThrough: 'code' }).title, 'Running now: your code expires soon');
  assert.equal(part({ ...running, letThrough: 'answered' }).title, 'Running now: you just answered');
  assert.ok(!part(running).title);
});

test('the label comes from open request records, never from an event count or an inbox row', () => {
  const timer = { taskId: 't1', stage: 'do', state: {}, status: 'waiting', waitingFor: { kind: 'timer', until: UNTIL } };
  // #1566 after its approval: an old count and an inbox reason, no open record.
  ctx.S.searchResult = { needs: {}, reasons: { t1: ['approval-requested'] }, urgency: { t1: 'critical' } };
  const row = ctx.taskRow({ id: 't1', title: 'Ship', params: {}, lastView: { ...timer, approvalRequests: 1 } });
  assert.deepEqual(labels(row.match(/<div class="task-state">([\s\S]*?)<\/div>/)[1]), [labels(ctx.stageIndicator(timer, 't1'))[0]]);
  assert.doesNotMatch(row, /approval|critical/);
  // While its record is open: said once, as loud as it was asked, before the timer (an ask outranks it).
  const asking = { ...timer, needs: { kinds: ['spend'], open: 1, urgency: 3 } };
  assert.deepEqual(labels(ctx.stageIndicator(asking, 't1')), ['Needs you: approval']);
  assert.equal(urgency(ctx.stageIndicator(asking, 't1')), 'critical');
  // A plain hold on a person that is really the request reads as it, once.
  assert.deepEqual(labels(ctx.viewStatusHtml({ ...asking, waitingFor: { kind: 'human' } })), ['Needs you: approval']);
  // A person's Review says so (its gate's wait has no reason of its own), in the list and on the page.
  const review = { taskId: 't1', stage: 'review', state: {}, status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } };
  assert.deepEqual(labels(ctx.viewStatusHtml(review)), ['Needs you: review']);
  assert.deepEqual(labels(ctx.viewStatusHtml({ ...review, waitingFor: { ...review.waitingFor, summary: 'Pick a plan' } })), ['Needs you: Pick a plan']);
  // One source in the code too: rows and the header draw it through viewStatusHtml.
  assert.match(fn('taskRow'), /viewStatusHtml\(v, needs\)/);
  assert.match(fn('stageIndicator'), /taskLabel\(v\)/);
  assert.doesNotMatch(src, /v\.approvalRequests \? statusHtml\('Needs you: approval'/, 'the header has no second approval chip');
});

// The owner, 2026-12-27: tasks with his questions open read "Waiting until …", as if they waited for a job.
test('an open ask to a person outranks a timer: it reads as needing them, the timer is its tooltip', () => {
  const timer = { taskId: 't1', stage: 'do', state: {}, status: 'waiting', waitingFor: { kind: 'timer', detail: 'Waiting 10080 min', until: UNTIL } };
  const tip = `Resumes by itself ${ctx.waitDeadline(UNTIL)}`;
  const titles = (html) => [...html.matchAll(/<span class="status [^"]*" title="([^"]*)"/g)].map((m) => m[1]);
  const row = (v, needs) => { ctx.S.searchResult = { needs: needs ? { t1: needs } : {} }; return ctx.taskRow({ id: 't1', title: 'Ship', params: {}, lastView: v }); };
  // A timer alone still says when it resumes.
  assert.deepEqual(labels(ctx.viewStatusHtml(timer)), [`Waiting until ${ctx.waitDeadline(UNTIL)}`]);
  assert.match(row(timer), /status waiting task-lead/);
  // A form it asked earlier, still open (#1693, #1601, #1573, #1496): the person's move, in the list and on the page.
  for (const [what, needs, said] of [['a question', { kinds: ['question'], open: 0, urgency: 1 }, 'Needs you: an answer'],
    ['a question and Status steps (#1566)', { kinds: ['question', 'step'], open: 0, urgency: 1 }, 'Needs you: an answer'],
    ['a Status step', { kinds: ['step'], open: 0, urgency: 1 }, 'Needs you: a step'],
    ['a request', { kinds: ['permission'], open: 1, urgency: 1 }, 'Needs you: approval']]) {
    const v = { ...timer, needs };
    assert.deepEqual(labels(ctx.viewStatusHtml(v)), [said], what);
    assert.deepEqual(titles(ctx.viewStatusHtml(v)), [tip], `${what}: the timer is the tooltip`);
    assert.deepEqual(headerLabels(ctx.stageIndicator({ ...v, stageTransitions: [{ target: 'done', label: 'Done' }] }, 't1')), [said], `${what}: the header`);
    const html = row({ ...timer }, needs);
    assert.match(html, /status human task-lead/, `${what}: the row's lead is the person's move`);
    assert.deepEqual(labels(html.match(/<div class="task-state">([\s\S]*?)<\/div>\s*<div class="task-right">/)[1]), [said], `${what}: the row`);
    assert.equal(ctx.taskStatus(v).tone, 'human');
  }
  // A job wait keeps its own words as the tooltip.
  const job = { ...timer, waitingFor: { kind: 'job', summary: 'render', until: UNTIL }, needs: { kinds: ['question'], open: 0, urgency: 1 } };
  assert.deepEqual(titles(ctx.viewStatusHtml(job)), [`Waiting for render until ${ctx.waitDeadline(UNTIL)}`]);
  // A request its Authorizer is still deciding asks nobody yet: the timer stands.
  const held = { ...timer, needs: { kinds: ['permission'], open: 1, urgency: 1, held: 1, heldUntil: Date.now() + 60_000 } };
  assert.deepEqual(labels(ctx.viewStatusHtml(held)), [`Waiting until ${ctx.waitDeadline(UNTIL)}`]);
  // A paused agent's own ask with minutes reads the same, its minutes the tooltip; a question beside it is not said twice.
  const ask = { ...timer, waitingFor: { kind: 'human', detail: 'Which region?', until: UNTIL }, needs: { kinds: ['question'], open: 0, urgency: 1 } };
  assert.deepEqual(labels(ctx.viewStatusHtml(ask)), ['Needs you: an answer']);
  assert.deepEqual(titles(ctx.viewStatusHtml(ask)), [tip]);
  // A working task with a question open says both.
  assert.deepEqual(labels(ctx.viewStatusHtml({ ...timer, status: 'active', waitingFor: undefined, needs: { kinds: ['question'], open: 0, urgency: 1 } })),
    ['Working', 'Needs you: an answer']);
});

// The owner, 2026-12-31 (xatra#38, attempt 2): "Needs you: an answer" while Agent 1,
// whom they had just called in at its Review, was working. Nothing was asked: the
// attempt cards said the Review's generic words, and every surface said it needed
// them while the work they asked for was under way.
test('a person\'s Review reads the same everywhere, and reads as working while one of its agents is at work', () => {
  const review = { taskId: 't1', stage: 'review', state: {}, status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } };
  const row = (v, needs) => { ctx.S.searchResult = { needs: needs ? { t1: needs } : {} };
    return labels(ctx.taskRow({ id: 't1', title: 'Ship', params: {}, lastView: v }).match(/<div class="task-state">([\s\S]*?)<\/div>\s*<div class="task-right">/)[1]); };
  const header = (v) => headerLabels(ctx.stageIndicator({ ...v, stageTransitions: [{ target: 'done', label: 'Done' }] }, 't1'));
  const attempt = (v) => labels(ctx.attemptCard({ id: 't1', attemptNumber: 2, lastView: v }, {}, { taskId: 't0' }));
  const subTask = (v) => ctx.subTaskState({ lastView: v }).label;
  // Its Review alone: "Needs you: review" in every place, the attempt card too (it said "Needs you: an answer").
  for (const [where, said] of [['row', row(review)], ['header', header(review)], ['attempt card', attempt(review)], ['sub-task', [subTask(review)]]])
    assert.deepEqual(said, ['Needs you: review'], where);
  // Agent 1 at work on what the person asked: working everywhere; its Review waits for that work.
  const atWork = { ...review, participants: AT_WORK };
  for (const [where, said] of [['row', row(atWork)], ['header', header(atWork)], ['attempt card', attempt(atWork)], ['sub-task', [subTask(atWork)]]])
    assert.deepEqual(said, ['Working'], where);
  assert.deepEqual({ ...ctx.taskStatus(atWork) }, { label: 'Working', tone: 'working', title: 'Agent 1 working' });
  assert.equal(ctx.taskLabel(atWork).human, false);
  assert.deepEqual({ ...ctx.statusNow(atWork) }, { text: 'Agent 1 working', tone: 'working', own: false });
  assert.equal(ctx.statusNow(review).tone, 'you');
  // A question still open beside it is still asked, as loud as it was.
  assert.deepEqual(row(atWork, { kinds: ['question'], open: 0, urgency: 1 }), ['Working', 'Needs you: an answer']);
  assert.deepEqual(header({ ...atWork, needs: { kinds: ['spend'], open: 1, urgency: 3 } }), ['Working', 'Needs you: approval']);
  // A hold that is a question (not a Review): the agent at work is said first, the question beside it.
  const asked = { taskId: 't1', stage: 'do', state: {}, status: 'waiting', waitingFor: { kind: 'human', detail: 'Which region?', urgency: 'high' }, participants: AT_WORK };
  assert.deepEqual(header(asked), ['Working', 'Needs you: an answer']);
  assert.equal(ctx.taskLabel(asked).urgency, 'high');
  assert.deepEqual(row({ ...asked, waitingFor: { kind: 'human', summary: 'Pick a plan' } }), ['Working', 'Needs you: Pick a plan']);
  // The main agent's own turn counts too; an error hold does not become "Working".
  assert.deepEqual(header({ ...review, agentTurn: { turnId: 't', role: 'do', state: 'running' } }), ['Working']);
  assert.deepEqual(header({ ...review, waitingFor: { kind: 'human', reason: 'error' }, participants: AT_WORK }), ['Failed']);
  // Once the work ends, its Review is the person's again.
  assert.deepEqual(header({ ...review, participants: AT_WORK.map((p) => ({ ...p, state: 'idle', turn: undefined })) }), ['Needs you: review']);
});

test('an elicitation answered on its Status item is not repeated in the Requests card', () => {
  const elicitationRows = (cards) => cards.map((card) => `<div data-elicitation="${card.id}"></div>`).join('');
  Object.assign(ctx, { elicitationRows, connectionRows: () => '', permissionRequestRows: () => '', authorizationRequestRows: () => '',
    repositoryAccessRequestRows: () => '', credentialRequestRows: () => '' });
  ctx.S = { elicitations: [{ id: 'el_allow', status: 'open' }, { id: 'el_form', status: 'open' }], searchResult: { needs: {} } };
  const v = { todos: { items: [
    { id: 'elicitation:el_allow', kind: 'elicitation', requestId: 'el_allow', actions: [{ label: 'Allow', route: { method: 'POST', path: '/x' } }] },
    { id: 'elicitation:el_form', kind: 'elicitation', requestId: 'el_form' },
  ] } };
  const card = ctx.conversationApprovalRequests(v);
  assert.doesNotMatch(card, /el_allow/, 'one click on its item answers it: not twice');
  assert.match(card, /el_form/, 'one that needs its form stays where its form is (its item opens it)');
});

test('an ask no message makes keeps every button: an error hold, a spend with funding', () => {
  // An error hold's item carries the error's own fixes (taskErrorHtml), as the hold card did.
  const body = ctx.statusItemBodyHtml({ projectId: 'p', taskId: 't1' }, { kind: 'attention', body: 'Push failed' });
  assert.match(body, /class="status-error"><div class="task-error">Push failed<button data-fix>Retry<\/button>/);
  assert.doesNotMatch(ctx.statusItemBodyHtml({}, { kind: 'question', body: 'Pick one' }), /task-error/);
  // A spend: Approve/Deny through its route, and Fund in Stripe a link out (it was only on the Summary card).
  const fund = ctx.askActionHtml({ label: 'Fund in Stripe', href: 'https://stripe.example/fund' }, 'data-todo-action="2"');
  assert.match(fund, /^<a class="btn sm" href="https:\/\/stripe\.example\/fund" target="_blank" rel="noopener">Fund in Stripe ↗<\/a>$/);
  assert.match(ctx.askActionHtml({ label: 'Approve', primary: true, route: { method: 'POST', path: '/a' } }, 'data-todo-action="0"'),
    /^<button type="button" class="btn sm primary" data-todo-action="0">Approve<\/button>$/);
  // The Escalate… of the hold card is on its item.
  assert.match(fn('statusTabItemHtml'), /data-status-escalate/);
});

test('opening a task shows the ask its conversation does not make', () => {
  vm.runInContext([fn('silentAsk'), fn('holdUntil'), fn('statusHeldItem'), fn('sortedTodos'), constant('itemSection'), constant('todoClosed')].join('\n'), ctx);
  const said = { id: 'm1', role: 'agent', text: 'Buying the domain.', ts: 100 };
  const spend = { id: 'spend:sp_1', kind: 'spend', requestId: 'sp_1', section: 'you', createdAt: 200, done: false };
  const view = (items, extra = {}) => ({ status: 'waiting', messages: [said], todos: { items }, ...extra });
  assert.equal(ctx.silentAsk(view([spend]))?.id, 'spend:sp_1', 'a spend from a tool call after the last message');
  assert.equal(ctx.silentAsk(view([{ ...spend, createdAt: 50 }])), undefined, 'one the conversation was already about');
  assert.equal(ctx.silentAsk(view([{ ...spend, done: true }])), undefined, 'a decided one');
  assert.equal(ctx.silentAsk(view([{ ...spend, mayDecide: false }])), undefined, 'one the reader cannot decide');
  const hold = { id: 'question:wait', kind: 'attention', section: 'you', wait: true, createdAt: 0, done: false };
  assert.equal(ctx.silentAsk(view([hold]))?.id, 'question:wait', 'an error hold said only by its wait');
  assert.equal(ctx.silentAsk(view([{ ...hold, id: 'question:m1', messageId: 'm1' }])), undefined, 'a question its message asks');
  assert.equal(ctx.silentAsk(view([spend], { state: { draft: true } })), undefined);
});

test('every open request has exactly one place on the task page to decide it, and none is hidden', () => {
  // Which kinds' Needs-you items the server gives buttons of their own (KarmaxApi.decideTaskRequest's `actions`).
  const api = fs.readFileSync(`${__dirname}/../src/platform/api.ts`, 'utf8');
  const start = api.indexOf('private async decideTaskRequestOnly(');
  const body = api.slice(start, api.indexOf('\n  }\n', start));
  const itemButtons = new Set();
  const cases = body.split(/\n\s*case /).slice(1);
  for (const block of cases) {
    const kinds = [...block.slice(0, block.indexOf('{')).matchAll(/'([a-z-]+)':/g)].map((m) => m[1]);
    if (/\bactions\b/.test(block)) for (const kind of kinds) itemButtons.add(kind);
  }
  assert.deepEqual([...itemButtons].sort(), ['credential', 'elicitation', 'environment', 'relay', 'spend'], 'the kinds decided on their item');
  // The conversation's Requests card, with one open request of every kind it lists.
  const rows = (kind) => (list) => list.map((r) => `<div data-req="${kind}:${r.id}"></div>`).join('');
  Object.assign(ctx, { elicitationRows: rows('elicitation'), connectionRows: rows('connection'), permissionRequestRows: rows('permission'),
    authorizationRequestRows: rows('authorization'), repositoryAccessRequestRows: rows('repository-access'), credentialRequestRows: rows('credential') });
  const open = [{ id: 'r1', status: 'pending' }];
  ctx.S = { searchResult: { needs: {} }, elicitations: [{ id: 'r1', status: 'open' }], connections: [{ id: 'r1', status: 'requested' }],
    permissionRequests: open, authorizationRequests: open, repositoryAccessRequests: open, approvalRequests: open };
  const REQUEST_KINDS = ['permission', 'authorization', 'credential', 'connection', 'account', 'project-account', 'spend', 'repository-access', 'elicitation', 'relay', 'environment'];
  // account and project-account requests are connections (the Requests card's connection rows).
  const cardKind = (kind) => (['account', 'project-account'].includes(kind) ? 'connection' : kind);
  const items = REQUEST_KINDS.map((kind) => ({ id: `${kind}:r1`, kind, requestId: 'r1', section: 'you', path: '/o/p/tasks/1',
    ...(itemButtons.has(kind) ? { actions: [{ label: 'Allow', route: { method: 'POST', path: '/x' } }] } : {}) }));
  const card = ctx.conversationApprovalRequests({ todos: { items } });
  for (const kind of REQUEST_KINDS) {
    const places = (itemButtons.has(kind) ? 1 : 0) + (card.includes(`data-req="${cardKind(kind)}:r1"`) ? 1 : 0);
    assert.equal(places, 1, `${kind}: one place to decide it`);
  }
  // An ask card (Allow once · Deny · Always ▾) on any request's item takes it off the Requests card.
  const asked = items.map((item) => ({ ...item, actions: [{ label: 'Allow once', route: { method: 'POST', path: '/x' } }] }));
  const none = ctx.conversationApprovalRequests({ todos: { items: asked } });
  for (const kind of REQUEST_KINDS.filter((k) => !['account', 'project-account', 'connection'].includes(k)))
    assert.ok(!none.includes(`data-req="${cardKind(kind)}:r1"`), `${kind}: decided on its ask card only`);
  // The one exception: a credential the vault lacks, filled in on its item, keeps its card too — its Vault picker is there.
  const filled = items.map((item) => item.kind === 'credential' ? { ...item, fill: { type: 'env', label: 'Google', domains: [] } } : item);
  assert.ok(ctx.conversationApprovalRequests({ todos: { items: filled } }).includes('data-req="credential:r1"'), 'a credential to fill in keeps its card');
  // An item without buttons of its own opens the card (Open → the Requests card), so none is hidden.
  assert.match(src, /item\.path \? `<a class="btn sm" data-spa href="\$\{esc\(item\.path\)\}" data-todo-go>Open<\/a>`/);
  assert.match(src, /data-todo-go'\)\) \{\n[^\n]*\n\s*setTimeout\(\(\) => document\.getElementById\('task-approval-requests'\)/);
});

test('a request put off (Ignore / Not now) folds but keeps its answers: still decidable on the Status card', () => {
  vm.runInContext(constant('todoIsDerived'), ctx);
  const actions = [{ label: 'Approve', primary: true, route: { method: 'POST', path: '/api/x/approve' } }];
  const open = { id: 'permission:r1', kind: 'permission', requestId: 'r1', done: false, mayDecide: true, actions };
  assert.equal(ctx.askDecidable(open), true);
  const putOff = { ...open, dismissed: { by: 'user:owner', at: 1 } };
  // (todoClosed is the page's own, loaded by the test above.)
  ctx.putOff = putOff;
  assert.equal(vm.runInContext('todoClosed(putOff)', ctx), true, 'it folds with the answered ones');
  assert.equal(ctx.askDecidable(putOff), true, 'and keeps its Approve');
  assert.equal(ctx.askDecidable({ ...putOff, mayDecide: false }), false);
  assert.equal(ctx.askDecidable({ ...open, done: true, actions: [] }), false, 'decided: nothing left to answer');
  // A settled payment still offers its decider No charge (wiki features/payments § Payments that didn't go through).
  const notCharged = [{ label: 'No charge', route: { method: 'POST', path: '/api/payments/requests/r1/release' } }];
  assert.equal(ctx.askDecidable({ ...open, kind: 'spend', id: 'spend:r1', done: true, actions: notCharged }), true);
  // A question put aside is not reopened by this: it has no answers of its own.
  assert.equal(ctx.askDecidable({ id: 'question:m1', kind: 'question', done: false, dismissed: { by: 'user:owner', at: 1 } }), false);
});
