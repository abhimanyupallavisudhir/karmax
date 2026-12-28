// Regression coverage for the task-level credential approval presentation.
// Run: node web/credential-approvals.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let parens = 0;
  let open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')') parens--;
    else if (src[i] === '{' && parens === 0) {
      open = i;
      break;
    }
  }
  if (open < 0) throw new Error(`body for ${name} not found`);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

global.esc = (value) => String(value ?? '').replace(/[&<>"]/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[char]);
global.taskRecord = () => undefined;
global.projectById = (id) => id === 'project_1' ? { id, name: 'App' } : undefined;
global.projectBase = () => '/personal/app';

global.taskUrl = (id, record) => `/personal/app/tasks/${record?.num ?? id}`;

for (const name of ['vaultItemName', 'unnamedVaultItem', 'vaultItemPhrase', 'holdUntil', 'requestHeld', 'mayApproveRequest', 'mayDenyRequest', 'waitingOnHtml', 'deciderLineHtml', 'waitingUnlessDecider', 'requestedFromHtml', 'policyTip', 'credentialRequestTaskLink', 'decidedByHtml', 'avatarDecisionHtml', 'decisionHtml', 'turnDelivered', 'blindUseNote', 'credentialChoices', 'credentialRequestRows', 'requestReasonLine', 'subTaskAskLine', 'permissionAskHtml', 'permissionRequestRows', 'requestedFromWords', 'authorizerRouteHtml', 'ignoredChip', 'ignoreRequestButton', 'defaultTaskTab']) eval(extractFn(name));

let pass = 0;
let fail = 0;
const ok = (condition, message) => condition ? pass++ : (fail++, console.error('FAIL:', message));

// The server says who may decide each request (the permission engine): these readers may.
const request = {
  mayApprove: true, mayDeny: true,
  id: 'vreq_1',
  taskId: 'task_opaque',
  itemId: 'vi_1',
  mode: 'use',
  why: 'sign in',
  status: 'pending',
  task: { id: 'task_opaque', num: 12, title: 'Log in', projectId: 'project_1' },
};
const link = credentialRequestTaskLink(request);
ok(link.includes('href="/personal/app/tasks/12"'), 'request links to the task, which opens on its conversation, where it waits');
ok(link.includes('#12 · Log in'), 'request uses the human task number and title');
ok(!link.includes('task_opaque'), 'opaque task id is hidden when human metadata is available');

const rows = credentialRequestRows([request], [{ id: 'vi_1', label: 'Example login' }]);
ok(rows.includes('Example login') && rows.includes('sign in'), 'request row explains the item and reason');
ok(rows.includes('data-vreq-act="once"') && rows.includes('data-vreq-act="always"'), 'request row exposes the decision scopes');
ok(!rows.includes('tell the agent'), 'request UI never asks the human to perform a mechanical retry');
// #367 review item 16: "Once" on a passkey loads it into the agent's browser
// for a whole sign-in session, not one operation; say so.
const passkeyRows = credentialRequestRows([request], [{ id: 'vi_1', label: 'GitHub passkey', type: 'passkey' }]);
ok(/Allow once: .*passkey.*agent.*browser.*3 minutes/.test(passkeyRows.replace(/&#39;|’/g, "'")), 'a passkey once-grant says it lasts a browser session');
ok(!/Allow once: .*3 minutes/.test(rows), 'other once-grants keep the one-operation wording');
// The answers say what they allow (the request said "Once / This task / Always"; owner, 2026-11-04).
ok(rows.includes('>Allow once<') && rows.includes('>Allow for this task<') && rows.includes('>Always allow<') && rows.includes('>Deny<'), 'each answer is named by what it allows');
ok(rows.includes('Use “Example login” without seeing it?'), 'the request asks a plain question');
// #1316: a key file reaches the agent only as a turn starts, so "once" is one turn of it.
const keyRows = credentialRequestRows([request], [{ id: 'vi_1', label: 'tavya.io SSH', type: 'ssh-key', envVar: 'K_FILE', fields: ['privateKey'] }]);
ok(/Allow once: For one turn of the agent/.test(keyRows.replace(/&#39;|’/g, "'")), 'a key file once-grant says it covers one turn');
ok(/Allow once: For one turn of the agent/.test(credentialRequestRows([request], [{ id: 'vi_1', label: 'env', type: 'env', fields: ['env'] }])), 'an .env bag once-grant too');
ok(!/one turn/.test(credentialRequestRows([request], [{ id: 'vi_1', label: 'deploy key', type: 'ssh-key', fields: ['privateKey'] }])), 'a key without a variable is one fill');
ok(!/one turn/.test(credentialRequestRows([{ ...request, mode: 'reveal' }], [{ id: 'vi_1', label: 'key', type: 'api-key', envVar: 'K', fields: ['secret'] }])), 'a reveal once is one reveal');
const sessionRows = credentialRequestRows([request], [{ id: 'vi_1', label: 'notes.test (signed in)', type: 'session' }]);
ok(/Allow once: Signs the agent's browser in to this site once/.test(sessionRows.replace(/&#39;|’/g, "'")), 'a session once-grant says it signs the browser in once');

// Each request as the gateway lists it: with `ask`, its words (src/domain/permission-ask.ts).
const permission = {
  mayApprove: true, mayDeny: true,
  id: 'preq_1',
  type: 'permission',
  taskId: 'task_opaque',
  capabilities: ['settings:read', 'settings:write'],
  audience: ['@team:operators'],
  reason: 'configure outbound email',
  status: 'pending',
  task: request.task,
  ask: { question: "Let #12's agent view and edit global settings?", detail: 'Permissions: settings:read, settings:write' },
};
const permissionRows = permissionRequestRows([permission]);
ok(permissionRows.replace(/&#39;/g, "'").includes("Let #12's agent view and edit global settings?"),
  'permission request row asks what it grants, in words');
ok(permissionRows.includes('title="Permissions: settings:read, settings:write"'), 'every permission is in its tooltip');
ok(permissionRows.includes('<div class="request-decider">Decided by: you</div>') && permissionRows.includes('configure outbound email'),
  'permission request row says who decides it (the reader) and why it was asked');
// A server too old to say who decides: the card names whom it was sent to.
const unrouted = permissionRequestRows([{ ...permission, mayApprove: undefined, mayDeny: undefined }]);
ok(!unrouted.includes('request-decider') && unrouted.includes('Requested from @team:operators'),
  'without a decider, the row names the audience it was sent to');
ok(permissionRows.includes('data-preq-act="approve"') && permissionRows.includes('data-preq-act="deny"'),
  'permission request row exposes approve and deny decisions');
// Task #1093: a reader who may not decide sees whom it waits on, never a button the gateway would refuse.
const notMine = permissionRequestRows([{ ...permission, mayApprove: false, mayDeny: false, waitingOn: 'Ada Owner or Grace Admin' }]);
ok(!notMine.includes('data-preq-act=') && notMine.includes('Decided by: Ada Owner or Grace Admin') && !notMine.includes('Waiting on'),
  'a permission request the reader cannot decide names who can, without Allow or Deny');
const denyOnly = permissionRequestRows([{ ...permission, mayApprove: false, mayDeny: true, waitingOn: 'Ada Owner' }]);
ok(!denyOnly.includes('data-preq-act="approve"') && denyOnly.includes('data-preq-act="deny"') && denyOnly.includes('Decided by: Ada Owner'),
  'one it was routed to who cannot grant it may still deny it');
const holder = permissionRequestRows([{ ...permission, mayApprove: true, mayDeny: true }]);
ok(holder.includes('data-preq-act="approve"') && !holder.includes('Waiting on'), 'anyone who may decide it gets Allow');

// preq_mx07uw7p312057c6ae (#1060): a request adding only a project read "Give the agent 0 permissions?".
const scopeRows = permissionRequestRows([{ ...permission, capabilities: [], projectIds: ['proj_docs'],
  baseAuthorization: { level: 'developer' },
  ask: { question: "Let #1060's agent work in admin<script> too (as Developer)?", detail: 'Projects: admin<script> (as Developer)' } }]);
ok(scopeRows.replace(/&#39;/g, "'").includes("Let #1060's agent work in admin&lt;script&gt; too (as Developer)?") && !scopeRows.includes('<script>'),
  'a project-only request names the project, escaped');
ok(!/\b0 permissions?\b/.test(scopeRows) && !scopeRows.includes('approval-request-caps'), 'it never counts 0 permissions');
ok(permissionAskHtml({ capabilities: ['x'] }, 'q') === '<span class="q">Allow this permission request?</span>', 'a request without words still asks plainly');

ok(defaultTaskTab({ approvalRequests: 1, actions: [] }) === 'checkin', 'a task needing approval opens its conversation, where the request waits');
ok(defaultTaskTab({ approvalRequests: 0, actions: [{ name: 'confirm', enabled: true }] }) === 'checkin', 'review-only tasks retain the Check-in default');
// A sub-task's request names the parent it came through, and the note its agent added.
const via = credentialRequestRows([{ ...request, via: { taskId: 'task_lead', at: 1 } }], [{ id: 'vi_1', label: 'Example login' }]);
ok(via.includes('Via') && via.includes('task_lead'), 'a sub-task request names the parent it came via');
const noted = credentialRequestRows([{ ...request, audience: ['user:ann'], via: { taskId: 'task_lead', note: 'Billing needs <our> login', at: 1 } }],
  [{ id: 'vi_1', label: 'Example login' }]);
ok(noted.includes('Billing needs &lt;our&gt; login'), 'the parent\'s note shows, escaped');
ok(!rows.includes('Via '), 'a top-level task request names no parent');
// A request made again although an earlier one was decided says why (indike-org #36).
const again = credentialRequestRows([{ ...request, mode: 'reveal', asksAgain: 'The earlier approval let the agent use it without seeing it; this asks to show it the <value>.' }],
  [{ id: 'vi_1', label: 'Cloudflare token' }]);
ok(again.includes('Asked again: The earlier approval let the agent use it without seeing it; this asks to show it the &lt;value&gt;.'), 'a request asked again says why, escaped');
ok(!rows.includes('Asked again'), 'a first request says nothing of the kind');

// Recent decisions say who decided — a task's agent as that agent, never the
// person it acts for (preq_mwzzs9mwfe0322d123: #1064's agent's denial read as the owner's).
const deniedByAgent = permissionRequestRows([{ ...permission, status: 'denied', resolution: { action: 'deny', by: 'task-agent:task_lead:do', at: 1 },
  decidedBy: { by: 'task-agent:task_lead:do', label: "Task #64's agent", taskId: 'task_lead', num: 64 } }]);
ok(deniedByAgent.includes("by Task #64's agent"), 'a decision names the agent that took it');
ok(!/>deny</.test(deniedByAgent), 'the status chip says it once; the row does not repeat the action');
global.taskRecord = (id) => id === 'task_lead' ? { id, num: 64, title: 'Apps', projectId: 'project_1' } : undefined;
const linked = permissionRequestRows([{ ...permission, status: 'denied', decidedBy: { by: 'task-agent:task_lead:do', label: "Task #64's agent", taskId: 'task_lead', num: 64 } }]);
ok(linked.includes('href="/personal/app/tasks/64"'), 'a task that decided links to its task when the console knows it');
global.taskRecord = () => undefined;
const byPerson = credentialRequestRows([{ ...request, status: 'denied', resolution: { action: 'deny', by: 'user:ann', at: 1 },
  decidedBy: { by: 'user:ann', label: 'Ann' } }], [{ id: 'vi_1', label: 'Example login' }]);
ok(byPerson.includes('Denied') && byPerson.includes('by Ann'), 'a credential decision keeps what was allowed and says who');
ok(!permissionRequestRows([{ ...permission, status: 'denied' }]).includes('by '), 'nothing is guessed when no one is recorded');

// A request carrying only its item id (get_credential / fill on a known item) names the item, never the id (2026-12-28:
// "Reveal vi_msrxyzgcb6f0946063"): a synced password-store path by its site, an item the reader cannot see by its type.
const idOnly = { ...request, itemId: 'vi_msrxyzgcb6f0946063', mode: 'reveal' };
const synced = credentialRequestRows([idOnly], [{ id: idOnly.itemId, label: 'finances/banks/wise.com/alice@example.com', domains: ['wise.com'], type: 'login' }]);
ok(synced.includes('Show “wise.com” to the agent?'), 'a synced item is named by its site');
const unseen = credentialRequestRows([idOnly, { ...idOnly, id: 'vreq_2', status: 'granted', resolution: { action: 'once', by: 'user:ann', at: 1 } }], []);
ok(unseen.includes('Show a saved credential to the agent?'), 'an item the reader cannot see is "a saved credential"');
ok(!/vi_[a-z0-9]/i.test(unseen.replace(/data-[a-z-]+="[^"]*"/g, '')), 'no vault item id reaches the card or its history');
ok(!/vi_[a-z0-9]/i.test(credentialRequestRows([{ ...request, itemId: undefined, name: 'vi_gone12345', status: 'denied' }], []).replace(/data-[a-z-]+="[^"]*"/g, '')),
  'a request for an id no longer in the vault does not show the id either');
const fromServer = credentialRequestRows([{ ...idOnly, ask: 'Show “Wise” (wise.com) to the agent?' }], []);
ok(fromServer.includes('Show “Wise” (wise.com) to the agent?'), 'the server\'s question is used as it is');

ok(defaultTaskTab({ approvalRequests: 0, actions: [] }) === 'checkin', 'tasks open on Check-in by default');
ok(defaultTaskTab({ approvalRequests: 0, actions: [], state: { draft: true } }) === 'parameters', 'drafts open on their parameters');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
