// The bell: its badge counts For me in every organization, by the rule the
// sidebar and the app's badge use (CC-4), and its page (the Home list over
// every organization) heads For me with asks that are not tasks.
// Run: node web/inbox.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`${name} not found`);
  let parens = 0;
  let open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')') parens--;
    else if (src[i] === '{' && parens === 0) { open = i; break; }
  }
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function extractConst(name) {
  const start = src.search(new RegExp(`^const ${name} = `, 'm'));
  if (start < 0) throw new Error(`${name} not found`);
  const end = src.indexOf('\n];', start);
  return src.slice(start, end + 3);
}

global.esc = (value) => String(value ?? '').replace(/[&<>"]/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[char]);
global.S = { inbox: [], tab: 'inbox', search: 'for:me', organizations: [{ id: 'o1', name: 'Acme & Co', slug: 'acme' }],
  projects: [{ id: 'project_1', organizationId: 'o1', name: 'Karmax & tools' }] };
global.syncNotificationAlerts = () => {}; // alert overlays: web/notification-alerts.browser.test.cjs
global.FOR_ME_VIEW = '__for_me__';
global.viewIdForQuery = (q) => (q === 'for:me' ? FOR_ME_VIEW : null);
global.organizationById = (id) => S.organizations.find((o) => o.id === id);
global.projectById = (id) => S.projects.find((p) => p.id === id);
global.formatBytes = (n) => `${n} B`;
global.syncDocumentTitle = () => {};
global.conceptText = () => 'How loudly it needs you';
global.limitAmount = (n, unit) => `${n} ${unit}`;

eval(extractConst('URGENCY_LEVELS').replace('const URGENCY_LEVELS =', 'global.URGENCY_LEVELS ='));
for (const name of ['urgencyRank', 'isInboxNotice', 'forMeCount', 'taskHasUnreadAsk', 'inboxRowLabel', 'inboxTitle', 'urgencyChip', 'updateBell',
  'inboxNotices', 'statusHtml', 'inboxNoticesHtml', 'inboxNoticeRows', 'inboxNoticeHtml', 'withInboxNotices', 'slugify', 'projectSlug', 'projectPath', 'orgSlug', 'projectLabel']) eval(extractFn(name));
// After the functions: the app's badge and the sidebar, stubbed.
global.syncRailNav = () => {};
let appBadge = null;
syncAppBadge = (n) => { appBadge = n; };

let pass = 0;
let fail = 0;
const ok = (condition, message) => condition ? pass++ : (fail++, console.error('FAIL:', message));

const item = (id, kind, unread, extra = {}) => ({ id, kind, unread, actionable: kind !== 'update', urgency: 'normal', organizationId: 'o1',
  taskId: `task_${id}`, createdAt: 1_700_000_000_000, task: { id: `task_${id}`, num: Number(id), title: `Task ${id}`, projectId: 'project_1' }, ...extra });

S.inbox = [
  item('1', 'approval-requested', true),
  item('2', 'review-requested', true, { organizationId: 'o2' }),
  item('3', 'review-requested', false),
  item('4', 'update', true),
];
// The badge: For me's tasks in every organization (the server's count, the
// sidebar's rule), read or not; never routine updates.
const badge = { classList: { toggle() {} } };
global.$ = (selector) => selector === '#bell-badge' ? badge : null;
S.forMeCounts = { total: 5, counts: { project_1: 3, project_2: 2 }, organizations: { o1: 3, o2: 2 } };
updateBell();
ok(badge.textContent === 5, `the bell counts For me in every organization (got ${badge.textContent})`);
ok(appBadge === 5, `the app's badge is the bell's number (got ${appBadge})`);
ok(forMeCount('o1') === 3 && forMeCount('o2') === 2, 'an organization\'s total (its Home row) is its share of the bell');
ok(forMeCount('o1') + forMeCount('o2') === forMeCount(), 'the organizations\' totals add up to the bell');
ok(taskHasUnreadAsk('task_1') && !taskHasUnreadAsk('task_3'), 'a row knows whether its ask is new');
ok(!taskHasUnreadAsk('task_4'), 'an unread update does not mark its row');

// An update's news is the outcome, not the word "update".
ok(inboxRowLabel(item('9', 'update', true, { task: { status: 'cancelled' } })) === 'cancelled', 'an update row names the outcome it reports');
ok(inboxRowLabel(item('9', 'review-requested', true)) === 'review requested', 'an ask names itself');
// Out of credits: a trial says choose a plan, Free's spent packs say add credits (nothing renews), a plan's month says when it renews.
const compute = (subject) => inboxRowLabel(item('9', 'notice', true, { subject: { kind: 'compute', usedMicros: 1, creditMicros: 1, renewsAt: Date.UTC(2027, 0, 1), ...subject } }));
ok(compute({ trial: true }) === 'Free trial over — choose a plan', 'a trial notice says choose a plan');
ok(compute({ prepaidOnly: true }) === 'Out of credits — add credits', `Free's spent packs promise no renewal (got ${compute({ prepaidOnly: true })})`);
ok(compute({}).startsWith('Out of credits — renew '), 'a plan\'s month names its renewal');

// Every priority is explicit and ranked.
ok(urgencyRank('critical') > urgencyRank('high') && urgencyRank('high') > urgencyRank('normal')
  && urgencyRank('normal') > urgencyRank('low'), 'the levels rank in order');
ok(urgencyRank('nonsense') === urgencyRank('normal'), 'an unknown level reads as normal, not as the floor');
ok(urgencyChip('low').includes('aria-label="low urgency"'), 'low urgency has an accessible label (urgency, not the task’s priority)');
ok(urgencyChip('invalid').includes('normal urgency'), 'unknown urgency safely defaults to normal');

// Asks that are not a task's head For me, most urgent first. These are the
// shapes GET /api/inbox returns: a notice carries a made-up taskId
// (`credential:…`, `service-limit:…`; Store.syncCredentialInbox) and no task
// header, or no taskId at all. Until #1495 only the last kind was listed, so
// the owner's critical sign-in and R2 notices were counted by the bell and shown nowhere.
const notice = (id, extra) => ({ id, kind: 'approval-requested', unread: true, actionable: true, urgency: 'normal', organizationId: 'o1', createdAt: 1, ...extra });
S.inbox = [
  item('1', 'review-requested', true),
  notice('cred', { kind: 'escalated', taskId: 'credential:login:o1:claude:ops', subject: { kind: 'credential', credentialKey: 'login:o1:claude:ops', provider: 'claude', account: 'ops', reason: 'signed-out' } }),
  notice('avatar', { urgency: 'critical', subject: { kind: 'credential', provider: 'claude', account: 'Design <helper>', reason: 'signed-out', projectId: 'project_1' } }),
  notice('r2', { kind: 'escalated', urgency: 'critical', unread: false, createdAt: 0, taskId: 'service-limit:cloudflare-r2.storage:95:2026-12-15',
    subject: { kind: 'service-limit', service: 'cloudflare-r2', serviceName: 'Cloudflare R2', label: 'Storage', level: 95, used: 95, limit: 100, unit: 'GB' } }),
  notice('read-news', { actionable: false, unread: false, subject: { kind: 'credential', provider: 'x', account: 'y', reason: 'signed-out' } }),
  notice('unread-news', { actionable: false, subject: { kind: 'credential', provider: 'x', account: 'z', reason: 'signed-out' } }),
];
ok(inboxNotices().map((x) => x.id).join(',') === 'avatar,r2,cred,unread-news',
  `every notice the bell counts or that still asks, whatever id it carries; urgency, then newest (got ${inboxNotices().map((x) => x.id)})`);
ok(!inboxNotices().some((x) => x.taskId === 'task_1'), 'a task\'s ask is its task\'s row, never a notice');
// The badge and the page agree: every task row For me lists, plus every notice
// it heads them with; reading a row unbolds it and changes no count.
updateBell();
ok(badge.textContent === 5 + inboxNotices().length && badge.textContent === 9,
  `the bell counts the tasks and the notices the page lists (bell ${badge.textContent})`);
ok(forMeCount('o1') === 3 + 4, 'an organization\'s notices count toward its Home row');
const wasUnread = S.inbox.map((x) => x.unread);
for (const x of S.inbox) x.unread = false;
updateBell();
ok(badge.textContent === 5 + 3, `a read notice that still asks stays counted; one that only told something leaves (got ${badge.textContent})`);
S.inbox.forEach((x, i) => { x.unread = wasUnread[i]; });
const html = inboxNoticesHtml();
ok(/class="task-row inbox-row unread" data-inbox="avatar" tabindex="0"/.test(html), 'a notice is a focusable task row');
ok(html.includes('Design &lt;helper&gt;') && !html.includes('Design <helper>'), 'it says what is asked, escaped');
ok(html.includes('<span class="task-project-org">acme/</span>karmax-tools'), 'it names organization and project as a slug');
ok(/<span class="task-project" title="Acme &amp; Co"><span class="task-project-org">acme<\/span><\/span>/.test(html), 'an organization-wide ask names just its organization');
ok(html.indexOf('data-inbox="avatar"') < html.indexOf('data-inbox="cred"'), 'the critical notice comes first');
ok(html.includes('Cloudflare R2 at 95% of its limit'), 'a service-limit notice is listed with what it says');

// Notices take their place among the tasks: urgency first, then time.
const rows = [{ urgency: 3, at: 50, html: 'T-crit' }, { urgency: 2, at: 40, html: 'T-high' }, { urgency: 1, at: 30, html: 'T-norm' }];
const merged = withInboxNotices(rows, [{ urgency: 3, at: 60, html: 'N-crit-new' }, { urgency: 2, at: 10, html: 'N-high-old' }, { urgency: 0, at: 99, html: 'N-low' }]);
ok(merged === 'N-crit-newT-critT-highN-high-oldT-normN-low', `one order for tasks and notices (got ${merged})`);
S.search = '';
ok(inboxNoticesHtml() === '', 'notices belong to For me');
S.search = 'for:me'; S.tab = 'home';
ok(inboxNoticesHtml() === '', 'and to the bell\'s page only');

for (const name of ['taskRow', 'seriesRow']) ok(!extractFn(name).includes('workflowLabel('), name + ' omits workflow type');

const openItem = extractFn('openInboxItem');
ok(!openItem.includes('await loadTasks'), 'opening an inbox task does not preload its project before navigation');
ok(openItem.indexOf('markInboxItemRead(item)') < openItem.indexOf('return go('),
  'opening an inbox task updates bookkeeping locally and navigates immediately');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
