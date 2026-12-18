// Real browser regression (wiki features/coordinator § Retiring): a permanent
// co-ordinator's task page has no Cancel button; its stage menu's last move is
// "Retire CEO…", which opens a one-sentence confirmation. Keep (or Esc) does
// nothing; Retire moves it to Cancelled through the stage API, and a retired
// co-ordinator reads "Retired". An ordinary task still shows Cancel.
// SCREENSHOT_DIR=<dir> also writes screenshots. APP_SOURCE can test the baseline.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, colorScheme: process.env.COLOR_SCHEME || 'light' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (dialog) => { errors.push(`unexpected browser dialog: ${dialog.message()}`); dialog.dismiss(); });
    const record = (id, num, title, params) => ({ id, projectId: 'p1', num, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      params, tags: [], lastView: { taskId: id, stage: 'do', status: 'waiting', state: {} } });
    const records = [
      record('ceo', 2, 'CEO (Project Co-ordinator)', { prompt: 'Run the project.', coordinator: { wakeHours: 24 } }),
      record('task', 7, 'Fix the footer', { prompt: 'Fix it.' }),
    ];
    const until = Date.now() + 6 * 3_600_000;
    const views = {
      // As the server sends it: the workflow's Cancel is gone, Retire stands where Done was.
      ceo: { taskId: 'ceo', num: 2, title: 'CEO (Project Co-ordinator)', workflow: 'software-dev', stage: 'do', status: 'waiting',
        waitingFor: { kind: 'timer', summary: 'Checks in', until }, state: {}, targetBranch: 'main', editableParams: [], agents: {},
        messages: [{ id: 'm0', role: 'user', text: 'Run the project.', ts: Date.now() - 3_600_000 }],
        actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true, args: [{ name: 'text', type: 'text' }] }],
        stageTransitions: [
          { target: 'human', label: 'Waiting for human input' },
          { target: 'draft', label: 'Draft', danger: true },
          { target: 'cancelled', label: 'Retire CEO', danger: true },
        ] },
      task: { taskId: 'task', num: 7, title: 'Fix the footer', workflow: 'software-dev', stage: 'do', status: 'active', state: {},
        targetBranch: 'main', editableParams: [], agents: {}, messages: [],
        actions: [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }],
        stageTransitions: [{ target: 'human', label: 'Waiting for human input' }, { target: 'draft', label: 'Draft', danger: true },
          { target: 'done', label: 'Done' }] },
    };
    const moves = [];
    await page.route('**/*', async (route) => {
      const request = route.request();
      const p = new URL(request.url()).pathname;
      if (p.startsWith('/api/')) {
        let data = [];
        const stage = p.match(/^\/api\/tasks\/([^/]+)\/stage$/);
        if (stage && request.method() === 'POST') {
          moves.push({ taskId: stage[1], ...JSON.parse(request.postData() || '{}') });
          views.ceo = { ...views.ceo, stage: 'cancelled', status: 'cancelled', waitingFor: undefined, actions: [],
            stageTransitions: [{ target: 'do', label: 'Restore Working' }, { target: 'done', label: 'Done' }] };
          data = views.ceo;
        } else if (p === '/api/tasks/ceo') data = views.ceo;
        else if (p === '/api/tasks/task') data = views.task;
        else if (p.endsWith('/events')) data = { events: [], turns: [], seq: 0 };
        else if (p.endsWith('/attempts')) data = { intentId: p.split('/')[3], principalAttemptId: p.split('/')[3], attempts: [] };
        else if (p.endsWith('/sessions')) data = {};
        else if (p.includes('/defaults/')) data = { task: { inherited: {} } };
        else if (p.endsWith('/tasks')) data = records;
        else if (p.includes('explanation-settings')) data = { effective: { enabled: false } };
        else if (p.endsWith('/credentials')) data = { credentials: [], task: { own: {}, enabled: [] } };
        else if (p.endsWith('/accounts')) data = { logins: [] };
        return route.fulfill({ json: data });
      }
      const file = path.join(root, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(p === '/app.js' && process.env.APP_SOURCE || file, 'utf8');
      if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, 'window.retireTest = { S, openTask }; installLinkRouter();');
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://retire.test/');
    await page.waitForFunction(() => window.retireTest);
    const open = (id) => page.evaluate(async ({ records, id }) => {
      const { S, openTask } = window.retireTest;
      document.querySelector('#app').innerHTML = '<main id="main" style="height:740px;display:flex;flex-direction:column"></main>';
      S.tasks = records; S.projects = [{ id: 'p1', slug: 'site', name: 'Site', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'firm' }];
      S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
      S.selected = null; S.view = null;
      await openTask(id, 'checkin');
    }, { records, id });
    const shot = async (name, target) => {
      if (!process.env.SCREENSHOT_DIR) return;
      fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
      await (target ?? page).screenshot({ path: path.join(process.env.SCREENSHOT_DIR, name) });
    };

    // An ordinary task: Cancel as before.
    await open('task');
    await page.waitForSelector('select[data-stage-move]');
    assert.equal(await page.locator('#tp-foot [data-act="cancel"]').count(), 1, 'an ordinary task keeps its Cancel');

    // The CEO: no Cancel anywhere on the page; Retire CEO… last in its stage menu.
    await open('ceo');
    const menu = page.locator('select[data-stage-move]');
    await menu.waitFor();
    assert.equal(await page.locator('[data-act="cancel"]').count(), 0, 'a CEO has no Cancel button');
    assert.equal(await page.locator('#tp-foot button', { hasText: /^Cancel/ }).count(), 0);
    const options = await menu.locator('option').allTextContents();
    assert.deepEqual(options.slice(1), ['→ Waiting for human input', '→ Draft', '→ Retire CEO…']);
    await shot('ceo-task-header.png');
    // A native menu cannot be captured open: show its options in place for the picture.
    if (process.env.SCREENSHOT_DIR) {
      await menu.evaluate((select) => { select.size = select.options.length; select.style.cssText = 'position:absolute;right:0;top:0;z-index:9;height:auto'; });
      await shot('ceo-stage-menu.png', page.locator('.tp-head'));
      await menu.evaluate((select) => { select.removeAttribute('size'); select.style.cssText = ''; });
    }

    // Choosing it asks first, in one sentence; Keep (and Esc) change nothing.
    await menu.selectOption('cancelled');
    const dialog = page.locator('dialog.retire-dialog');
    await dialog.waitFor();
    assert.equal(await dialog.locator('h2').textContent(), 'Retire this CEO?');
    assert.equal((await dialog.locator('p').textContent()).trim(),
      'It stops checking in and waking on messages, and its sub-tasks stop with it; tasks it created keep running.');
    assert.match(await dialog.locator('.info-dot').getAttribute('title'), /open pull requests close.*Install a new one from the Task store.*Restore brings it back/);
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-keep')), true, 'focus starts on Keep');
    await shot('ceo-retire-confirmation.png');
    await dialog.locator('[data-keep]').click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await menu.inputValue(), '');
    await menu.selectOption('cancelled');
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(moves, [], 'nothing is retired without the explicit Retire');

    // Retire: one move to Cancelled through the stage API; it reads Retired.
    await menu.selectOption('cancelled');
    await dialog.locator('[data-retire]').click();
    await page.waitForFunction(() => /Retired/.test(document.querySelector('.tp-head')?.textContent || ''));
    assert.deepEqual(moves, [{ taskId: 'ceo', target: 'cancelled' }]);
    await shot('ceo-retired-header.png');

    assert.deepEqual(errors, []);
    console.log('co-ordinator retire browser regression passed');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
