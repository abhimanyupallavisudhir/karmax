// A spend's buttons are its deciders' alone (pramana#292, wiki features/permission-engine § A decision's scope):
// the task page draws Approve and Deny only when the server says the reader may decide (`mayDecide`, the
// answer its route gives a click); anyone else reads whom it waits on, and opens it in their own linked
// account that decides it.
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

function render(action) {
  const context = vm.createContext({
    URL,
    location: { href: 'https://tavya.example/family/pramana/tasks/292' },
    esc: (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    S: { user: { id: 'u_reader' } },
    waitDismissHtml: () => '<button class="ignore">Ignore</button>',
    approvalPillSlot: () => '',
    avatarDecisionHtml: () => '',
    taskLinkHref: (href) => href, taskLinkWriter: () => undefined, safeHref: (href) => href,
  });
  vm.runInContext(`${fn('waitingOnHtml')}\n${fn('linkedDeciderHtml')}\n${fn('reviewActionBtn')}`, context);
  return context.reviewActionBtn(action, 0, { taskId: 'task_292' });
}

const approve = { kind: 'payment', label: 'Approve $5.00', operation: 'approve', requestId: 'spend_1' };
const deny = { kind: 'payment', label: 'Deny', operation: 'deny', requestId: 'spend_1' };

test('a decider gets Approve and Deny', () => {
  assert.match(render({ ...approve, mayDecide: true }), /<button class="btn sm review-action"[^>]*>✓ Approve \$5\.00<\/button>/);
  assert.match(render({ ...deny, mayDecide: true }), />✕ Deny<\/button>/);
});

test('anyone else gets no button, only whom it waits on', () => {
  const html = render({ ...approve, mayDecide: false, waitingOn: 'Niṣāda' });
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /Waiting on Niṣāda/);
  assert.equal(render({ ...deny, mayDecide: false, waitingOn: 'Niṣāda' }), '');
});

test('a reader whose linked account decides it is sent to that account\'s window, by the linked-accounts path (?as=)', () => {
  const html = render({ ...approve, mayDecide: false, waitingOn: 'Niṣāda', linkedDecider: { userId: 'u_nisada', name: 'Niṣāda' } });
  assert.match(html, /<a class="linked-decider" href="\/family\/pramana\/tasks\/292\?as=u_nisada"[^>]*>Open in your Niṣāda window<\/a>/);
});

test('a page from before the server said (no mayDecide) keeps its buttons', () => {
  assert.match(render(approve), /<button class="btn sm review-action"/);
});
