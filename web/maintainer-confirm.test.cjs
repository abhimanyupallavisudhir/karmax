// #1704: Finish shows for exactly whom its route allows (the server's `humanSignals`):
// a maintainer the Review does not wait on gets it with one short line; anyone refused
// sees whom it waits on instead of a button the route would refuse.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fn = (name) => source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))[0];
const constant = (name) => source.match(new RegExp(`const ${name} = [^\\n]*\\n`))[0];

function context() {
  const ctx = vm.createContext({
    esc: (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    stagingProgress: () => undefined, biggerDiskButton: () => '', stuckProviderStop: () => undefined,
    offersAccountRecheck: () => false, accountRechecks: new Map(), taskActionLabel: (_v, a) => a.label, taskActionTip: () => '',
    ACCEPTED_ACTION_LABELS: {}, pullRequestRows: () => [], S: {}, safeHref: (href) => href,
  });
  vm.runInContext([constant('MAINTAINER_CONFIRM_TIP'), constant('WAITING_CONFIRM_TIP'), fn('maintainerConfirmNote'), fn('taskActions'),
    fn('todoConfirmTargets'), fn('todoConfirmTip'), fn('finishTip'), fn('touchTipDot'), fn('todoAllDoneHtml')].join('\n'), ctx);
  return ctx;
}

const review = (humanSignals, reviewsForYou = []) => ({
  taskId: 'task_1', stage: 'review', status: 'waiting', waitingFor: { kind: 'human' },
  actions: [{ name: 'confirm', kind: 'signal', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true }],
  todos: { reviewsForYou }, ...(humanSignals ? { humanSignals } : {}),
});

test('a maintainer the Review does not wait on gets Finish, with one short line', () => {
  const ctx = context();
  const v = review({ confirm: { allow: true, waitingOn: 'Niṣāda', asMaintainer: true } });
  const bar = ctx.taskActions(v);
  assert.match(bar, /data-act="confirm"/);
  assert.match(bar, /Waits on Niṣāda · you can finish it as maintainer/);
  const targets = ctx.todoConfirmTargets(v);
  assert.equal(targets[0].mine, true);
  const card = ctx.todoAllDoneHtml(v, targets);
  assert.match(card, /id="todo-confirm"/);
  assert.match(card, /you can finish it as maintainer/);
  // Finish, and what it does as its tip (a hover, and an ⓘ a phone can tap).
  assert.match(card, /id="todo-confirm" data-label="Finish" title="Approve and merge the PR"[^>]*>Finish<\/button><button type="button" class="info-dot touch-tip" title="Approve and merge the PR"/);
});

test('someone the route refuses sees whom it waits on, never the button', () => {
  const ctx = context();
  const v = review({ confirm: { allow: false, waitingOn: 'Niṣāda' } }, ['task_1']);
  const bar = ctx.taskActions(v);
  assert.doesNotMatch(bar, /data-act="confirm"/);
  assert.match(bar, /Waiting on Niṣāda/);
  assert.match(bar, /data-act="cancel"/);
  const targets = ctx.todoConfirmTargets(v);
  assert.equal(targets[0].mine, false);
  assert.doesNotMatch(ctx.todoAllDoneHtml(v, targets), /todo-confirm/);
});

test('a person it waits on gets Finish and no extra line', () => {
  const ctx = context();
  const v = review({ confirm: { allow: true, waitingOn: 'Niṣāda' } }, ['task_1']);
  const bar = ctx.taskActions(v);
  assert.match(bar, /data-act="confirm"/);
  assert.doesNotMatch(bar, /as maintainer|Waiting on/);
  assert.equal(ctx.todoConfirmTargets(v)[0].mine, true);
});
