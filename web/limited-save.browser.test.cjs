// The network's limit, met by the page's own refreshes, pauses only those:
// what the person does is always sent. If the server refuses a save, it says
// when to try again and what they typed stays (#1104). Full shell, fake /api.
// Run: node web/limited-save.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch, reply } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const tasks = [{ id: 't1', projectId: 'p', num: 1, title: 'Task 1', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } }];
    const schema = [{ name: 'software-dev', params: [{ name: 'testCommand', label: 'Test command', type: 'string', scopes: ['task', 'project', 'global'] }], stages: [{ key: 'do', label: 'Working' }] }];
    const refusal = (seconds) => reply(429, { error: 'Too many requests from this network', code: 'network_limit' }, { 'retry-after': String(seconds) });
    let limitReads = false, limitSaves = false, log = [];
    const { sockets } = await fakeConsole(context, { project, tasks, schema, api: (p, request) => {
      const write = request.method() !== 'GET';
      log.push(`${request.method()} ${p}`);
      if (write) return limitSaves ? refusal(40) : {};
      if (limitReads && p === '/api/inbox') return refusal(4);
      if (p === '/api/inbox') return [{ id: 'i1', taskId: 't1', projectId: 'p', organizationId: 'o', urgency: 'normal', unread: false }];
      if (p.startsWith('/api/defaults/')) return { project: { own: {}, inherited: {} }, global: { own: {}, inherited: {} } };
      if (p.endsWith('/conversation-sharing')) return { enabled: false, canManage: true };
      if (p.endsWith('/avatars')) return { avatars: [], availability: { enabled: false } };
      if (/\/(entitlements|usage|usage-policy|identity-policy)$/.test(p)) return reply(200, null);
    } });
    const page = await context.newPage();
    await page.goto('http://console.test/org/workspace/settings#project-defaults');
    const form = page.locator('details[data-wf="software-dev"]');
    const command = form.locator('[data-field="testCommand"]');
    await command.waitFor();
    await page.waitForTimeout(1000);
    const update = () => sockets.at(-1).send(JSON.stringify({ type: 'view.updated', taskId: 't1', projectId: 'p', payload: { stage: 'do', status: 'waiting', waitingFor: 'human' } }));
    const saves = () => log.filter((line) => line === 'PATCH /api/settings/project/p/software-dev').length;

    // A refresh of the page's own meets the limit; more updates then read nothing.
    log = []; limitReads = true;
    update();
    for (let i = 0; i < 50 && !log.includes('GET /api/inbox'); i++) await page.waitForTimeout(50);
    const limitedAt = Date.now();
    assert.ok(log.includes('GET /api/inbox'), 'a refresh met the limit');
    await page.waitForTimeout(300);
    log = [];

    // The person saves meanwhile: it is sent, and refused here: the wait is said and the text stays.
    await command.fill('npm test -- --run');
    limitSaves = true;
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    const said = page.getByText(/Too many requests from this network\. Try again in (?:40|39) seconds\./).first();
    await said.waitFor();
    assert.equal(saves(), 1, 'a save during the pause is sent');
    assert.equal(await command.inputValue(), 'npm test -- --run', 'a refused save keeps what was typed');
    assert.equal(await form.locator('.save-state').first().textContent().then((text) => /saved$/i.test(text) && !/not saved/i.test(text)), false, 'and is not shown as saved');
    assert.ok(!/HTTP|429/.test(await page.locator('body').innerText()), 'no status code');

    // The same save again, still during the pause: the server takes it.
    limitSaves = false;
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    for (let i = 0; i < 40 && saves() < 2; i++) await page.waitForTimeout(50);
    assert.equal(saves(), 2, 'a save is sent again at once');
    await page.waitForFunction(() => !/unsaved|not saved/i.test(document.querySelector('details[data-wf="software-dev"] .save-state')?.textContent || ''));
    assert.equal(await command.inputValue(), 'npm test -- --run');

    for (let i = 0; i < 5; i++) { update(); await page.waitForTimeout(200); }
    assert.ok(Date.now() - limitedAt < 38_000);
    assert.equal(log.filter((line) => line === 'GET /api/inbox').length, 0, 'no automatic refresh is sent during the pause');
    console.log('Saves during a pause: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
