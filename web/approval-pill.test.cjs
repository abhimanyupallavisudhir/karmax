// The approval-budget pill (wiki features/approval-budgets): its colour by what is
// left of the last top-up (≥ 50% green, 20–50% amber, < 20% red, $0 always red),
// the same boundaries as the server's approvalPillTone, text beside colour, and
// no pill for an unlimited approver.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const start = source.indexOf('const APPROVAL_PRINCIPAL =');
const end = source.indexOf('function approvalOrg(', start);
assert.ok(start > 0 && end > start, 'the pill block is found');
const context = {
  esc: (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  money: (minor) => `$${((minor || 0) / 100).toFixed(2)}`,
};
vm.createContext(context);
vm.runInContext(`${source.slice(start, end)}; globalThis.api = { approvalPillTone, approvalPillHtml, approvalPillSlot, approvalPrincipal, approvalPillTip };`, context);
const { approvalPillTone, approvalPillHtml, approvalPillSlot, approvalPrincipal } = context.api;

// Boundaries, mirrored by src/autonomy/approval-budgets.ts (tests/approval-budgets.test.ts).
const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'autonomy', 'approval-budgets.ts'), 'utf8');
assert.match(server, /share >= 0\.5 \? 'ok' : share >= 0\.2 \? 'low' : 'out'/, 'the server uses the same boundaries');
for (const [left, original, tone] of [
  [5000, 5000, 'ok'], [2500, 5000, 'ok'], [2499, 5000, 'low'], [1000, 5000, 'low'], [999, 5000, 'out'], [1, 5000, 'out'],
  [0, 5000, 'out'], [0, 0, 'out'], [-10, 5000, 'out'], [1000, 0, 'out'], [6000, 5000, 'ok'],
]) assert.equal(approvalPillTone(left, original), tone, `${left} of ${original}`);

const view = { principal: 'avatar:t1', pool: 'task:t1', left: 1240, original: 5000, currency: 'usd', toppedUpAt: Date.UTC(2026, 11, 12, 12) };
const pill = approvalPillHtml(view);
assert.match(pill, />\$12\.40<\/button>$/, 'shows the amount as text');
assert.match(pill, /data-tone="low"/);
assert.match(pill, /title="\$12\.40 of \$50\.00 left to approve spending · topped up 12 Dec"/);
assert.match(approvalPillHtml({ ...view, left: 0 }), /data-tone="out"[^>]*>\$0\.00</, '$0 is red');
assert.equal(approvalPillHtml({ principal: 'user:u1', unlimited: true }), '', 'unlimited shows no pill');
assert.equal(approvalPillHtml({ principal: 'user:u1', unlimited: true, canTopUp: false }, { add: true }), '');
assert.match(approvalPillHtml({ principal: 'user:u1', unlimited: true, canTopUp: true }, { add: true }), /ab-add/, 'who may set one sees +$ where asked');

assert.equal(approvalPrincipal('authorizer:t1'), 'avatar:t1');
assert.equal(approvalPrincipal('task-agent:t9:do'), 'task:t9');
assert.equal(approvalPrincipal('@creator'), '');
assert.equal(approvalPrincipal('@team:ops'), '');
assert.equal(approvalPillSlot('@team:ops'), '');
assert.match(approvalPillSlot('user:u1', { organizationId: 'org_1', add: true }), /data-ab="user:u1" data-ab-org="org_1" data-ab-add/);
console.log('Approval pill checks passed');
