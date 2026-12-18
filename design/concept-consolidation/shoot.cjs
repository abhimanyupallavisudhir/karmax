// Before/after screenshots of the concept consolidations (wiki
// reviews/concept-consolidation, CC-1…CC-7): the sidebar and bell, the stage
// bar, the Vault and Role settings and an Access request card, against the
// fake console (no server).
// Usage: node design/concept-consolidation/shoot.cjs [outDir] [prefix]
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const OUT = process.argv[2] || path.join(__dirname, 'after');
const PREFIX = process.argv[3] || '';
const now = Date.now();

const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: { repos: ['git@github.com:acme/app.git'] } };
const other = { id: 'q', organizationId: 'o', name: 'Website', config: {} };
const view = (id, fields) => ({ taskId: id, title: fields.title, workflow: 'software-dev', messages: [], actions: [], state: {}, ...fields });
const tasks = [
  { id: 't1', projectId: 'p', num: 12, title: 'Add dark mode to the console', workflow: 'software-dev', tags: [], updatedAt: now - 60_000,
    lastView: view('t1', { title: 'Add dark mode to the console', stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Which palette should dark mode use?' } }) },
  { id: 't2', projectId: 'p', num: 13, title: 'Fix flaky checkout test', workflow: 'software-dev', tags: [], updatedAt: now - 120_000,
    lastView: view('t2', { title: 'Fix flaky checkout test', stage: 'pr', status: 'active' }) },
  { id: 't3', projectId: 'p', num: 14, title: 'Upgrade the payment SDK', workflow: 'software-dev', tags: [], updatedAt: now - 180_000,
    lastView: view('t3', { title: 'Upgrade the payment SDK', stage: 'review', status: 'waiting', waitingFor: { kind: 'confirm' } }) },
  { id: 't4', projectId: 'q', num: 3, title: 'Write the launch post', workflow: 'software-dev', tags: [], updatedAt: now - 240_000,
    lastView: view('t4', { title: 'Write the launch post', stage: 'merge', status: 'active' }) },
];
const inbox = [
  { id: 'i1', organizationId: 'o', taskId: 't1', kind: 'escalated', unread: true, urgency: 'high', createdAt: now - 60_000, task: { title: tasks[0].title, status: 'waiting' } },
  { id: 'i2', organizationId: 'o', taskId: 't3', kind: 'review-requested', unread: false, urgency: 'normal', createdAt: now - 180_000, task: { title: tasks[2].title, status: 'waiting' } },
  { id: 'i3', organizationId: 'o', taskId: 't2', kind: 'approval-requested', unread: false, urgency: 'normal', createdAt: now - 100_000, ask: 'Let #13 work in Website too?', task: { title: tasks[1].title, status: 'active' } },
];
const forMe = [tasks[0], tasks[1], tasks[2]];
const permission = { id: 'preq_1', taskId: 't2', organizationId: 'o', status: 'pending', createdAt: now - 100_000,
  capabilities: ['task:create'], projectIds: ['q'], audience: ['@maintainers'], recipients: ['u'], reason: 'The fix touches the website’s checkout page too.',
  ask: { question: 'Let #13’s agent work in Website too (as Developer)?', detail: 'Website: task:create' },
  mayApprove: true, mayDeny: true,
  decider: { who: 'you or Ada Owner', why: 'Anyone who holds this access in Website can grant it. It was sent to the project’s maintainers.' } };
const vaultItems = [
  { id: 'vi_gh', type: 'login', label: 'GitHub — alice', username: 'alice', domains: ['github.com'], fields: ['password', 'totp'], policy: { use: 'auto', reveal: 'ask' } },
  { id: 'vi_oa', type: 'api-key', label: 'OpenAI', envVar: 'OPENAI_API_KEY', fields: ['secret'], policy: { use: 'auto', reveal: 'never' } },
  { id: 'vi_ssh', type: 'ssh-key', label: 'Deploy key — prod', envVar: 'DEPLOY_KEY', fields: ['privateKey'], policy: { use: 'auto', reveal: 'never' } },
];
const vaultRequest = { id: 'vreq_1', taskId: 't2', organizationId: 'o', status: 'pending', itemId: 'vi_gh', mode: 'use', why: 'Sign in to push the fix.', createdAt: now - 50_000,
  mayApprove: true, mayDeny: true, mayDismiss: true, decider: { who: 'you', why: 'Whoever manages the organization’s vault, or the asking project’s maintainers, decides.' } };
const roles = { canCreate: false, capabilityGroups: [{ label: 'Tasks', capabilities: [{ id: 'task:create', label: 'Create tasks' }, { id: 'task:edit', label: 'Edit tasks' }, { id: 'task:read', label: 'Read tasks' }] }], creatableCapabilities: [], profiles: [
  { id: 'viewer', name: 'Viewer', scope: 'selectable', description: 'Reads projects and tasks', capabilities: ['project:read', 'task:read'] },
  { id: 'developer', name: 'Developer', scope: 'selectable', description: 'Creates and steers tasks', capabilities: ['task:create', 'task:edit'] },
  { id: 'maintainer', name: 'Project maintainer', scope: 'selectable', description: 'Manages project settings', capabilities: ['project:settings:write'] },
] };

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  const shot = async (name, go, { width = 1280, height = 820, clip } = {}) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height } });
    await fakeConsole(context, { project, tasks, schema: [{ name: 'software-dev', params: [], stages: undefined }], api(p, request, url) {
      if (p === '/api/projects') return [project, other];
      if (p === '/api/inbox') return inbox;
      if (p === '/api/search' && url.searchParams.get('countBy') === 'project') return { total: 3, counts: { p: 3 }, organizations: { o: 3 } };
      if (p === '/api/search') return { tasks: forMe, total: forMe.length, offset: 0, limit: 200, tags: [], projects: [project, other] };
      if (p === '/api/organizations/o/search' && url.searchParams.get('countBy') === 'project') return { counts: { p: 3 } };
      if (p === '/api/organizations/o/search') return { tasks: forMe, total: forMe.length, offset: 0, limit: 200, tags: [], projects: [project, other] };
      if (p === '/api/projects/p/search') return { tasks: forMe, total: forMe.length };
      if (p === '/api/permission-requests') return url.searchParams.get('taskId') === 't2' || !url.searchParams.get('taskId') ? [permission] : [];
      if (p === '/api/vault/requests') return [vaultRequest];
      if (p === '/api/vault/items') return vaultItems;
      if (p === '/api/organizations/o/roles') return roles;
      if (p === '/api/tasks/t2') return { ...taskView(tasks[1]), stage: 'pr', status: 'active', pendingDecisions: 1,
        messages: [{ id: 'm1', role: 'user', text: 'Fix the flaky checkout test.', ts: now - 300_000 }, { id: 'm2', role: 'agent', text: 'The test races the payment mock. Fixing it needs the website’s checkout page too, so I asked for access.', ts: now - 100_000 }] };
      if (p === '/api/tasks/t1') return { ...taskView(tasks[0]), stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Which palette should dark mode use?' },
        messages: [{ id: 'm1', role: 'user', text: 'Add dark mode.', ts: now - 300_000 }, { id: 'm2', role: 'agent', text: 'Which palette should dark mode use: the warm one or the neutral one?', ts: now - 60_000 }] };
      return undefined;
    } });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.error(name, 'pageerror', e.message, e.stack?.split('\n').slice(0, 3).join(' | ')));
    await go(page);
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(OUT, `${PREFIX}${name}.png`), ...(clip ? { clip } : {}) });
    await context.close();
  };
  await shot('sidebar-header', (page) => page.goto('http://console.test/org'));
  await shot('stage-bar', (page) => page.goto('http://console.test/org/workspace/tasks/t1'));
  await shot('access-request', async (page) => {
    await page.goto('http://console.test/org/workspace/tasks/t2');
    await page.locator('#approval-history-open').click();
  });
  await shot('vault-settings', async (page) => {
    await page.goto('http://console.test/org/settings#settings-payments');
    await page.waitForTimeout(800);
    await page.locator('#settings-payments').scrollIntoViewIfNeeded();
    await page.evaluate(() => document.getElementById('settings-payments')?.scrollIntoView());
  });
  await shot('roles-settings', async (page) => {
    await page.goto('http://console.test/org/settings#settings-people');
    await page.waitForTimeout(800);
    await page.evaluate(() => { const fold = document.querySelector('.roles-fold'); if (fold) { fold.open = true; fold.scrollIntoView({ block: 'start' }); } });
  });
  await shot('role-picker', async (page) => {
    await page.goto('http://console.test/org/workspace/tasks/t2/parameters');
    await page.waitForTimeout(800);
    await page.evaluate(() => { for (const fold of document.querySelectorAll('details')) if (fold.querySelector('.authz-editor')) fold.open = true; });
  });
  await browser.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
