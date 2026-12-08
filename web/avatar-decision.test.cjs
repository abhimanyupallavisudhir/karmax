// An authorized agent at work on a request (task #1205, src/platform/avatar-decisions.ts):
// one compact chip wherever the request shows — deciding, what it decided and
// how far, or that it stopped — linked to the task it decides in, its reason
// an ⓘ (hover, or a tap on a phone), never a paragraph.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const fn = (name) => {
  const start = app.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, name);
  return app.slice(start, app.indexOf('\n}', start) + 2);
};

function chip(decision, options) {
  const context = vm.createContext({
    esc: (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    policyTip: (text) => `<button type="button" class="info-dot" title="${text}">ⓘ</button>`,
    taskUrl: (id, record) => record?.projectId === 'proj_ceo' ? `/acme/ceo/tasks/${record.num}` : '/here',
    currentPath: () => '/here',
    decidedByHtml: (request) => `<span class="task-sub">by ${request.decidedBy?.label}</span>`,
  });
  vm.runInContext(`${fn('avatarDecisionHtml')}\n${fn('decisionHtml')}`, context);
  return { html: context.avatarDecisionHtml(decision, options), decisionHtml: context.decisionHtml };
}

test('deciding: a compact, linked "Authorized agent deciding…" that says you can still answer', () => {
  const { html } = chip({ state: 'deciding', avatarId: 'av', taskId: 'task_16', num: 16, projectId: 'proj_ceo' });
  assert.match(html, /class="avatar-decision" data-state="deciding"/);
  assert.match(html, /<a class="avatar-decision-link" data-spa href="\/acme\/ceo\/tasks\/16" title="#16 is deciding\. You can still answer\.">/);
  assert.match(html, />✦<\/span>Authorized agent deciding…<\/a>/);
  assert.doesNotMatch(html, /info-dot/, 'no reason yet, no ⓘ');
});

test('approved: "Approved by the authorized agent", how far, and its reason behind an ⓘ', () => {
  const { html } = chip({ state: 'approved', avatarId: 'av', taskId: 'task_16', num: 16, projectId: 'proj_ceo', scope: 'for this task',
    reason: 'It ships the iOS build Abhi asked for.' });
  assert.match(html, /data-state="approved"/);
  assert.match(html, /Approved by the authorized agent<span class="avatar-decision-scope"> · for this task<\/span><\/a>/);
  assert.match(html, /title="Decided in #16\."/);
  assert.match(html, /<button type="button" class="info-dot" title="It ships the iOS build Abhi asked for\.">ⓘ<\/button>/);
});

test('denied, and the two ways it stops: each says whose it is now', () => {
  assert.match(chip({ state: 'denied', avatarId: 'av', num: 16, taskId: 't', projectId: 'proj_ceo' }).html, /Denied by the authorized agent/);
  const undecided = chip({ state: 'stopped', stopped: 'undecided', avatarId: 'av', num: 16, taskId: 't', projectId: 'proj_ceo' }).html;
  assert.match(undecided, /Authorized agent didn’t decide/);
  assert.match(undecided, /#16 ended without deciding\. It’s yours to decide\./);
  assert.match(undecided, /href="\/acme\/ceo\/tasks\/16"/, 'the link is kept');
  const failed = chip({ state: 'stopped', stopped: 'failed', avatarId: 'av', error: 'out of compute' }).html;
  assert.match(failed, /Authorized agent couldn’t decide/);
  assert.match(failed, /It couldn’t be called in \(out of compute\)\. It’s yours to decide\./);
  assert.match(failed, /<span class="avatar-decision-link"/, 'no task to link');
});

test('a task the console cannot open is named, not linked; nothing at all without a decision', () => {
  assert.match(chip({ state: 'deciding', avatarId: 'av', taskId: 'task_x', num: 3, projectId: 'proj_elsewhere' }).html, /<span class="avatar-decision-link" title="#3 is deciding/);
  assert.equal(chip(undefined).html, '');
  assert.equal(chip({}).html, '');
});

test('compact (a list row): shorter words, the reason in its tooltip, no ⓘ', () => {
  const { html } = chip({ state: 'approved', avatarId: 'av', num: 16, taskId: 't', projectId: 'proj_ceo', scope: 'once', reason: 'Fine.' }, { compact: true });
  assert.match(html, /class="avatar-decision compact" data-state="approved" title="“Fine\.” Decided in #16\."/);
  assert.match(html, />✦<\/span>Authorized agent approved<\/span>$/);
  assert.doesNotMatch(html, /info-dot|scope/);
});

test('a settled request shows the authorized agent’s chip when it decided, else who did', () => {
  const { decisionHtml } = chip(undefined);
  const settled = decisionHtml({ decidedBy: { label: 'authorized agent Atlas' }, avatarDecision: { state: 'approved', avatarId: 'av', num: 16, taskId: 't', projectId: 'proj_ceo', scope: 'for this task' } });
  assert.match(settled, /Approved by the authorized agent<\/a>/);
  assert.doesNotMatch(settled, /for this task/, 'its history row already says how far');
  assert.equal(decisionHtml({ decidedBy: { label: 'Ada' } }), '<span class="task-sub">by Ada</span>');
  assert.equal(decisionHtml({ decidedBy: { label: 'Ada' }, avatarDecision: { state: 'stopped', avatarId: 'av' } }), '<span class="task-sub">by Ada</span>');
});

test('every request card and list shows it, and open pages re-read when it is called in or its task ends', () => {
  for (const name of ['credentialRequestRows', 'permissionRequestRows', 'authorizationRequestRows', 'approvalBannerHtml', 'connectionRows',
    'elicitationRouteChip', 'reviewActionBtn', 'statusTagsHtml', 'rowAskDecisionsHtml'])
    assert.match(fn(name), /avatarDecisionHtml\(/, `${name} shows the authorized agent at work`);
  assert.match(app, /'avatar\.decision-called', 'avatar\.decision-missing'/);
  assert.ok(app.includes('|^avatar\\.decision-(?:called|missing)$/'), 'For me rows reload on them');
});
