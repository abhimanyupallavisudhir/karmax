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
  vm.runInContext(['stoppedHold', 'taskStatus', 'accountWaitReason', 'waitingLabel', 'waitDeadline', 'machineWhy', 'waitingText', 'stageLabel', 'landingResolve',
    'needsYou', 'statusTone', 'statusHtml', 'waitTitle', 'needsLabel', 'taskLabel', 'viewStatusHtml', 'taskRecord'].map(fn).join('\n'), ctx);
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
test('a step that ticks itself offers Ignore and says how on hover; a Status step offers Done', () => {
  const ctx = vm.createContext({ esc: (value) => String(value).replace(/"/g, '&quot;'), S: { searchResult: {
    reasons: { relay: ['needs-you'] },
    statusSteps: {
      relay: [{ id: 'rrq_1', title: 'Turn on browsing through your computer (as Ada)', how: 'Turn on **Route agents’ browsing through this computer** in the tavya app, or run `tavya relay`.',
        ignore: { method: 'POST', path: '/api/relay/requests/rrq_1/deny', body: { dismiss: true } } }],
      card: [{ id: 'redirect', title: 'Add the redirect URI' }],
    },
  } } });
  vm.runInContext([fn('rowStatusSteps'), fn('plainStepHow'), fn('needsLabel')].join('\n'), ctx);
  const relay = ctx.rowStatusSteps({ id: 'relay' });
  assert.match(relay, />Turn on browsing through your computer \(as Ada\)</);
  assert.match(relay, /title="Turn on Route agents’ browsing through this computer in the tavya app, or run tavya relay\."/, 'its how, without markdown');
  assert.match(relay, /data-row-step-ignore[^>]*>Ignore</);
  assert.doesNotMatch(relay, /data-row-step-done/, 'nothing to tick: it ticks itself');
  const card = ctx.rowStatusSteps({ id: 'card' });
  assert.match(card, /data-row-step-done[^>]*>Done</);
  assert.doesNotMatch(card, /Ignore/);
  // Its record is a step, not a request (task_needs kinds ['step'], open 0).
  assert.equal(ctx.needsLabel({ kinds: ['step'], open: 0, urgency: 2 }), 'Needs you: a step');
});
