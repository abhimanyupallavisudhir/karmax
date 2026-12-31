// The "For me" list: what a `for:` query hides by default, the organization
// home's project filter, and the chip that says why a row is there.
// Run: node web/for-me.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fn = (name) => { const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm')); assert.ok(start >= 0, name); return src.slice(start, src.indexOf('\n}', start) + 2); };
const constant = (name) => { const start = src.search(new RegExp(`^const ${name} =`, 'm')); assert.ok(start >= 0, name); return src.slice(start, src.indexOf('\n};', start) + 3).replace(/^const /, 'var '); };

test('lists fold sub-tasks and runs except those that need you; archived is never hidden implicitly', () => {
  const ctx = vm.createContext({ S: { fields: [{ key: 'status' }, { key: 'is' }, { key: 'tag', aliases: ['label'] }] } });
  vm.runInContext(['queryMentionsFacet', 'queryNamesPerson', 'parseQueryClient', 'querySearchesText', 'effectiveQuery'].map(fn).join('\n'), ctx);
  assert.equal(ctx.effectiveQuery('for:me -is:archived'), 'for:me -is:archived');
  assert.equal(ctx.effectiveQuery('for:"Ana Lima" status:waiting'), 'for:"Ana Lima" status:waiting');
  assert.equal(ctx.effectiveQuery(''), '-is:folded', 'the empty query includes archived tasks');
  assert.equal(ctx.effectiveQuery('-is:archived'), '-is:archived -is:folded', 'the Active view: For me narrows it (pramana#149)');
  assert.equal(ctx.effectiveQuery('-for:me'), '-for:me -is:folded', 'not waiting on you is an ordinary list');
  assert.equal(ctx.effectiveQuery('is:subtask'), 'is:subtask -is:run', 'asking for sub-tasks shows them all');
  assert.equal(ctx.effectiveQuery('is:folded'), 'is:folded');
  assert.equal(ctx.effectiveQuery('x', ['run']), 'x -is:run', 'the task picker hides runs only');
  // Typed words look for a task wherever it sits: a run of a repeatable task
  // ("Fix: Reported: …") or a sub-task whose title matches is the row wanted.
  assert.equal(ctx.effectiveQuery('FIx:'), 'FIx:', 'an unknown key: is words, as on the server');
  assert.equal(ctx.effectiveQuery('-is:archived oauth callback'), '-is:archived oauth callback');
  assert.equal(ctx.effectiveQuery('"pending queries" status:active'), '"pending queries" status:active');
  assert.equal(ctx.effectiveQuery('status:active -smoke'), 'status:active -smoke -is:folded', 'excluding a word is not looking for one');
  assert.equal(ctx.effectiveQuery('label:bug'), 'label:bug -is:folded');
});

test('the home project filter is one project: clause in the query', () => {
  const projects = [{ id: 'p1', name: 'Website Redesign', organizationId: 'o' }, { id: 'p2', name: 'App', organizationId: 'o' }];
  const ctx = vm.createContext({ S: { projects, organizationId: 'o' } });
  vm.runInContext(['slugify', 'projectSlug', 'addClause', 'queryProjectSlug', 'setProjectClause'].map(fn).join('\n'), ctx);
  assert.equal(ctx.setProjectClause('for:me', 'app'), 'for:me project:app');
  assert.equal(ctx.setProjectClause('for:me project:app status:waiting', 'website-redesign'), 'for:me status:waiting project:website-redesign');
  assert.equal(ctx.setProjectClause('project:"Website Redesign" for:me', ''), 'for:me');
  assert.equal(ctx.queryProjectSlug('for:me project:"website redesign"'), 'website-redesign', 'a name selects its project');
  assert.equal(ctx.queryProjectSlug('for:me project:P2'), 'app', 'so does an id');
});

// #1592: what the task itself asks (an approval, an answer, a step, its
// Review) is its status, as on its page (taskLabel): the reason chip only
// says why a row is in the list beyond that, so the two can never disagree.
test('a reason chip says only what the row\'s status does not', () => {
  const ctx = vm.createContext({ esc: (value) => String(value), S: { searchResult: { reasons: {
    a: ['review-requested'], b: ['escalated'], c: ['mentioned', 'escalated'], d: ['draft'], e: ['approval-requested'], f: ['assigned'],
  } } } });
  vm.runInContext([constant('ATTENTION_REASONS'), constant('PULL_REQUEST_REASONS'), fn('rowAsk'), fn('statusHtml'), fn('attentionChip'), fn('rowUrgencyHtml'), fn('urgencyRank'), constant('URGENCY_LEVELS'), fn('urgencyChip')].join('\n'), ctx);
  const chip = (id, lastView = {}) => ctx.attentionChip({ id, lastView });
  for (const id of ['a', 'b', 'c', 'e']) assert.equal(chip(id), '', `${id}: the task's own ask is its status`);
  assert.equal(chip('d'), '', 'a draft row already says it is a draft');
  assert.match(chip('f'), />Assigned</);
  assert.match(chip('f'), /title="Assigned to you"/);
  assert.equal(chip('zz'), '', 'an "Active" row has no reason');
});

test('a hold reads in a few words, alike on the row and the page', () => {
  const ctx = vm.createContext({ esc: (value) => String(value), ACCOUNT_PROVIDER_LABELS: { claude: 'Claude' }, S: {} });
  vm.runInContext([src.match(/const LIVE_QUOTA_DETAIL = [^\n]*/)[0], src.match(/const LET_THROUGH_TIPS = [^\n]*/)[0],
    ...['stoppedHold', 'taskStatus', 'holdWords', 'agentsAtWork', 'accountWaitReason', 'accountWaitLive', 'waitingLabel', 'waitDeadline', 'machineWhy', 'waitingText', 'stageLabel', 'landingResolve',
      'needsYou', 'statusTone', 'statusHtml', 'waitTitle', 'needsLabel', 'heldOnly', 'taskLabel', 'viewStatusHtml', 'taskRecord'].map(fn)].join('\n'), ctx);
  const label = (v) => ctx.taskLabel({ stage: 'do', ...v }).parts[0];
  assert.equal(label({ status: 'waiting', waitingFor: { kind: 'human', reason: 'error' } }).label, 'Failed');
  assert.equal(label({ status: 'waiting', waitingFor: { kind: 'human', reason: 'ci' } }).label, 'CI failed');
  assert.equal(label({ status: 'waiting', waitingFor: { kind: 'human', reason: 'merge' } }).label, 'Needs you: merging');
  // so-arena#2: a turn waiting for a login only a person can add says which.
  const login = label({ status: 'waiting', waitingFor: { kind: 'account', provider: 'claude', detail: 'Every allowed credential needs attention — sign in again or add one' } });
  assert.equal(login.label, 'Needs a Claude account');
  assert.equal(login.title, 'Add or sign in to a login in Settings → Agents');
});

// pramana#102: a task working (or paused) whose pull request waits for review
// is listed for its reviewer — as its pull request's ask, not the task's Review.
test('a row whose pull request asks says so, and the task keeps its own status', () => {
  const ctx = vm.createContext({ esc: (value) => String(value), S: { searchResult: {
    reasons: { a: ['review-requested'], b: ['review-requested'] },
    pullRequestAsks: { a: [{ checkout: 'pramana', kind: 'review-requested' }] },
  } } });
  vm.runInContext([constant('ATTENTION_REASONS'), constant('PULL_REQUEST_REASONS'), fn('rowAsk'), fn('statusHtml'), fn('attentionChip'), fn('rowUrgencyHtml'), fn('urgencyRank'), constant('URGENCY_LEVELS'), fn('urgencyChip')].join('\n'), ctx);
  const chip = (id) => ctx.attentionChip({ id, lastView: { stage: 'do', status: 'waiting', waitingFor: { kind: 'timer' } } });
  assert.match(chip('a'), />PR review</);
  assert.match(chip('a'), /title="The pull request for "pramana" waits for your review"/);
  assert.equal(chip('b'), '', 'the task itself at Review: its status says so');
  assert.equal(ctx.rowAsk({ id: 'a' }).pullRequest, 'pramana');
  assert.equal(ctx.rowAsk({ id: 'b' }).pullRequest, undefined);
});

test('a row shows when it last changed: on For me, when it came to you', () => {
  const NOW = Date.UTC(2026, 9, 19, 23, 0);
  // rowWhen reads the clock: pin it to NOW, or the row ages past an hour as days pass.
  const Clock = class extends Date { static now() { return NOW; } };
  const ctx = vm.createContext({ Date: Clock, esc: (value) => String(value), S: { searchResult: { updated: { a: NOW - 80 * 60e3 } } } });
  vm.runInContext(['rowTime', 'fmtWhen', 'rowWhen'].map(fn).join('\n'), ctx);
  assert.equal(ctx.fmtWhen(NOW - 20e3, NOW), 'now');
  assert.equal(ctx.fmtWhen(NOW - 5 * 60e3, NOW), '5m');
  assert.equal(ctx.fmtWhen(NOW - 3 * 3600e3, NOW), '3h');
  assert.equal(ctx.fmtWhen(NOW - 4 * 86400e3, NOW), '4d');
  assert.match(ctx.fmtWhen(NOW - 20 * 86400e3, NOW), /Sep|29/, 'older rows show their date');
  assert.equal(ctx.rowTime({ id: 'a', statusChangedAt: NOW - 86400e3, createdAt: 1 }), NOW - 80 * 60e3, 'the server says when it came to you');
  assert.equal(ctx.rowTime({ id: 'b', statusChangedAt: NOW - 86400e3, createdAt: 1 }), NOW - 86400e3);
  assert.equal(ctx.rowTime({ id: 'c', createdAt: 7 }), 7, 'a draft: when it was created');
  assert.match(ctx.rowWhen({ id: 'a' }, NOW), /<time class="row-when" datetime="[^"]+" title="Updated [^"]+">1h<\/time>/);
});

test('waits nobody takes part in do not move a task up the list', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fn('listState'), ctx);
  const at = (status, kind, stage = 'do') => ctx.listState({ stage, status, ...(kind ? { waitingFor: { kind } } : {}) });
  for (const kind of ['agentSlot', 'job', 'timer', 'subtask', 'confirm', 'mergeSlot'])
    assert.equal(at('waiting', kind), at('active'), kind);
  assert.notEqual(at('waiting', 'human'), at('active'), 'needs a person');
  assert.notEqual(at('waiting', 'account'), at('active'), 'stalled on a login or quota');
  assert.notEqual(at('done'), at('active'));
  assert.notEqual(at('waiting', 'human', 'review'), at('waiting', 'human'), 'a new stage');
});

// pramana#292: a task asked its person to turn on browsing through their
// computer. That ticks itself when the relay comes online, so it is a step with
// its how on hover and only Ignore, and the row says "a step", never "approval".
test('a step that ticks itself offers “I did it” and Ignore and says how on hover; a Status step offers Done', () => {
  const ctx = vm.createContext({ esc: (value) => String(value).replace(/"/g, '&quot;'), S: { searchResult: {
    reasons: { relay: ['needs-you'] },
    statusSteps: {
      relay: [{ id: 'rrq_1', title: 'Turn on browsing through your computer (as Ada)', how: 'Turn on **Route agents’ browsing through this computer** in the tavya app, or run `tavya relay`.',
        ticksItself: true, ignore: { method: 'POST', path: '/api/relay/requests/rrq_1/deny', body: { dismiss: true } } }],
      card: [{ id: 'redirect', title: 'Add the redirect URI' }],
    },
  } } });
  vm.runInContext([fn('rowStatusSteps'), fn('plainStepHow'), fn('needsLabel')].join('\n'), ctx);
  const relay = ctx.rowStatusSteps({ id: 'relay' });
  assert.match(relay, />Turn on browsing through your computer \(as Ada\)</);
  assert.match(relay, /title="Turn on Route agents’ browsing through this computer in the tavya app, or run tavya relay\."/, 'its how, without markdown');
  assert.match(relay, /data-row-step-ignore[^>]*>Ignore</);
  // pramana#292: its tick is "I did it" (tavya checks that the computer is online), never a bare Done.
  assert.match(relay, /data-row-step-done title="Checks that your computer is online now">I did it</);
  assert.doesNotMatch(relay, />Done</);
  const card = ctx.rowStatusSteps({ id: 'card' });
  assert.match(card, /data-row-step-done[^>]*>Done</);
  assert.doesNotMatch(card, /Ignore/);
  // Its record is a step, not a request (task_needs kinds ['step'], open 0).
  assert.equal(ctx.needsLabel({ kinds: ['step'], open: 0, urgency: 2 }), 'Needs you: a step');
});

// pramana#292: a page loaded before turn-on steps were listed drew Done for one
// and got "no Status item rrq_…". Every step For me lists is now ticked by its
// id; a step gone meanwhile (404) leaves quietly, any other refusal is shown.
test('a For me step’s Done or Ignore: a 404 drops it quietly, a refusal is thrown with its words', async () => {
  const calls = [];
  let answer = () => ({});
  const steps = () => ({ t1: [{ id: 'rrq_1', ticksItself: true, ignore: { method: 'POST', path: '/api/relay/requests/rrq_1/deny', body: { dismiss: true } } },
    { id: 'redirect', title: 'Add the redirect URI' }] });
  const ctx = vm.createContext({ S: { searchResult: { statusSteps: steps() } },
    api: async (path, opts) => { calls.push([opts.method, path, opts.body]); return answer(); } });
  vm.runInContext([fn('actOnRowStep'), fn('answerAsk')].join('\n'), ctx);
  assert.equal(await ctx.actOnRowStep('t1', 'rrq_1', false), true);
  // #1852: the one answer call rows and notifications make; the server ticks it with PATCH …/status/:id {done: true}.
  assert.deepEqual(calls.at(-1), ['POST', '/api/tasks/t1/asks/rrq_1/answer', '{"answer":"done"}'], 'its Done is the step\'s one-tap answer');
  assert.deepEqual(ctx.S.searchResult.statusSteps.t1.map((s) => s.id), ['redirect']);
  ctx.S.searchResult.statusSteps = steps();
  answer = () => { throw Object.assign(new Error('no Status item redirect on task t1'), { status: 404 }); };
  assert.equal(await ctx.actOnRowStep('t1', 'redirect', false), true, 'gone already: no error to read');
  assert.deepEqual(ctx.S.searchResult.statusSteps.t1.map((s) => s.id), ['rrq_1']);
  ctx.S.searchResult.statusSteps = steps();
  const line = 'Not online yet as Ada: turn on browsing in the tavya app, or run `tavya relay`, signed in as that account.';
  answer = () => { throw Object.assign(new Error(line), { status: 409 }); };
  await assert.rejects(ctx.actOnRowStep('t1', 'rrq_1', false), { message: line });
  assert.equal(ctx.S.searchResult.statusSteps.t1.length, 2, 'not online yet: the step stays');
  answer = () => ({});
  assert.equal(await ctx.actOnRowStep('t1', 'rrq_1', true), true);
  assert.deepEqual(calls.at(-1), ['POST', '/api/relay/requests/rrq_1/deny', '{"dismiss":true}']);
  assert.equal(await ctx.actOnRowStep('t1', 'redirect', true), false, 'no Ignore of its own: nothing sent');
});

// What a page shows of the server's 409 (unchanged since before turn-on steps
// were listed, so older open pages show the same): the server's line, as it is.
test('the server’s “not online yet” line reaches a page’s toast word for word', () => {
  const ctx = vm.createContext({ holdRequests: () => {}, permissionSentence: (t) => t, storageFull: () => false });
  vm.runInContext([fn('plainError'), fn('failedResponse')].join('\n'), ctx);
  const line = 'Not online yet as NiṣādaHermaphroditarchaṃśa (Mal\'ta boy ka parivar): turn on browsing in the tavya app, or run `tavya relay`, signed in as that account.';
  const error = ctx.failedResponse({ status: 409, headers: { get: () => '' } }, { error: line, code: 'conflict' });
  assert.equal(error.message, line);
  assert.equal(ctx.plainError(error), line);
});

test('a Status item gone meanwhile is no error to show; anything else is', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fn('statusItemGone'), ctx);
  assert.equal(ctx.statusItemGone({ status: 404 }), true);
  for (const status of [400, 403, 409, 500, undefined]) assert.equal(ctx.statusItemGone({ status }), false);
});

// pramana#292: an agent's question asked while a browser card was open hid the
// card from For me. A task's one row draws everything it asks of the reader,
// each with the server's one-tap answers (#1852, src/domain/ask-answers.ts).
const ROW_FNS = ['rowAskHtml', 'rowAskDecisionsHtml', 'rowLoadsAsks', 'rowNeedsRequests', 'rowAskView', 'rowRequestsHtml', 'rowShowsAsk',
  'rowAnswerButtons', 'touchTipDot', 'rowStatusSteps', 'plainStepHow', 'rowDecisionKey', 'rowOrganizationId', 'loadRowDecisions', 'rowReviewArtifacts', 'askLineHtml'];
const rowContext = (S, api = async () => ({ items: [] })) => vm.createContext({ esc: (value) => String(value), rowDecisions: new Map(), rowDecisionLoads: new Map(),
  rowAskVersions: new Map(), rowAskEpoch: 0, rowAnswered: new Set(), rowAnswering: new Set(), CONNECTION_KINDS: new Set(['connection', 'account', 'project-account']),
  KarmaxMarkdown: { formMediaKind: () => 'image' }, projectById: () => ({ organizationId: 'org_personal' }), avatarDecisionHtml: () => '',
  todoIsDerived: (item) => !!item.kind, todoIsReview: (item) => item.kind === 'review' || item.kind === 'review-named', isArtifact: (item) => item.section === 'artifacts',
  statusAttachmentsHtml: () => '<div class="ask-evidence"></div>', artifactStripHtml: (_v, items) => `<div class="ask-evidence">${items.length} artifacts</div>`,
  credentialFillHtml: (fill, id) => `<form class="vreq-fill" data-vreq-fill="${id}"></form>`, connectionAccountNames: () => [], api, S });

test('one row draws a task’s requests, its question and its steps together', async () => {
  const items = [
    { id: 'form:m1:0', kind: 'question', title: 'Which repo?', open: true, mayDecide: true, inlineAnswers: [{ id: 'o0', label: 'Alpha', agentWords: true, recommended: true }, { id: 'o1', label: 'Beta', agentWords: true }] },
    { id: 'permission:preq_1', kind: 'permission', requestId: 'preq_1', title: 'Let its agent work in docs too?', open: true, mayDecide: true,
      inlineAnswers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }] },
  ];
  const ctx = rowContext({ searchResult: { mine: { both: ['escalated', 'approval-requested', 'needs-you'] },
    statusSteps: { both: [{ id: 'redirect', title: 'Add the redirect URI' }] } } }, async (path) => (path.includes('/status?answers=1') ? { items } : []));
  vm.runInContext(ROW_FNS.map(fn).join('\n'), ctx);
  const t = { id: 'both', projectId: 'p1', lastView: {} };
  assert.match(ctx.rowAskHtml(t), /data-row-decisions="both" data-loading[\s\S]*data-row-steps="both"[\s\S]*>Add the redirect URI</, 'loading, the steps already there');
  await ctx.loadRowDecisions(t);
  const html = ctx.rowAskHtml(t);
  assert.match(html, />Which repo\?<[\s\S]*data-ask-answer="o0" title="Recommended">Alpha<[\s\S]*>Beta</, 'the question and its options');
  assert.match(html, /data-ask="permission:preq_1"[\s\S]*class="btn sm primary" data-ask-answer="allow">Allow<[\s\S]*data-ask-answer="deny">Deny</, 'the request and its answers');
  assert.match(html, /data-row-steps="both"/, 'then the steps');
  // A row that needs nothing loads nothing it was not asked.
  assert.equal(ctx.rowAskHtml({ id: 'other', projectId: 'p1', lastView: {} }), '');
});

// #1573 (2026-12-27): a vault reveal its Authorizer left to the owner. His For you listed the task (by a mention)
// as "Needs you: approval", but the request's card with Approve was only on the task page. A row that says it
// needs an approval shows that approval's card, whatever listed it.
test('a row that says “Needs you: approval” shows the request’s answers, whatever listed it', async () => {
  const calls = [];
  const items = [{ id: 'credential:vreq_1', kind: 'credential', requestId: 'vreq_1', title: 'Reveal Signup contact details', open: true, mayDecide: true,
    inlineAnswers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }] },
  { id: 'credential:vreq_2', kind: 'credential', requestId: 'vreq_2', title: 'Use a sign-in for example.com', open: true, mayDecide: true,
    fill: { label: 'example.com' }, fillRoute: { method: 'POST', path: '/api/vault/requests/vreq_2/resolve' } }];
  const ctx = rowContext({ user: 'owner', searchResult: { mine: { t1: ['mentioned'] }, needs: { t1: { open: 1, kinds: ['credential'] } } } },
    async (path) => { calls.push(path.split('?')[0]); return path.includes('/status') ? { items } : []; });
  vm.runInContext(ROW_FNS.map(fn).join('\n'), ctx);
  const t = { id: 't1', projectId: 'p1', lastView: { status: 'waiting', waitingFor: { kind: 'timer' } } };
  assert.match(ctx.rowAskHtml(t), /data-row-decisions="t1" data-loading/, 'its requests load though only a mention listed it');
  await ctx.loadRowDecisions(t);
  assert.ok(calls.includes('/api/tasks/t1/status'), 'its asks are read with their answers');
  const html = ctx.rowAskHtml(t);
  assert.match(html, /data-ask="credential:vreq_1"[\s\S]*>Reveal Signup contact details<[\s\S]*data-ask-answer="allow"[\s\S]*data-ask-answer="deny"/, 'its answers are on the row');
  assert.match(html, /data-ask="credential:vreq_2" data-vreq="vreq_2"[\s\S]*data-vreq-fill="vreq_2"/, 'not in the vault: filled in on the row');
  ctx.S.searchResult.needs = {};
  assert.equal(ctx.rowAskHtml({ id: 't1', projectId: 'p1', lastView: {} }), '');
});

// The owner (28 Dec 2026): Finish on the list too. A Review the reader may finish in one tap carries it, beside the
// artifacts it is reviewed on; one that needs a choice (other attempts, merge rights) only opens.
test('a Review row: its artifacts and Finish', async () => {
  const items = [{ id: 'review:t1', kind: 'review', requestId: 't1', title: 'Review and finish', open: true, mayDecide: true,
    inlineAnswers: [{ id: 'confirm', label: 'Finish', tip: 'Approve and merge the PR', primary: true, unlock: true }] },
  { id: 'artifact:0', section: 'artifacts', title: 'Screenshot' }, { id: 'artifact:1', section: 'artifacts', title: 'Report' }];
  const ctx = rowContext({ searchResult: { mine: { t1: ['review-requested'] } } }, async (path) => (path.includes('/status') ? { items } : []));
  vm.runInContext(ROW_FNS.map(fn).join('\n'), ctx);
  const t = { id: 't1', projectId: 'p1', lastView: {} };
  await ctx.loadRowDecisions(t);
  assert.match(ctx.rowAskHtml(t), /data-ask="review:t1"[\s\S]*data-ask-answer="confirm" title="Approve and merge the PR">Finish<\/button><button type="button" class="info-dot touch-tip"[\s\S]*2 artifacts/);
  items[0].inlineAnswers = undefined;
  ctx.rowAskEpoch = 1;
  await ctx.loadRowDecisions(t);
  assert.doesNotMatch(ctx.rowAskHtml(t), /Finish<\/button>/, 'not one tap: the artifacts only, Finish on the task');
  assert.match(ctx.rowAskHtml(t), /2 artifacts/);
});
