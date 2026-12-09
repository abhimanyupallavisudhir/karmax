// Real DOM coverage for a fork starting on its source's agent, including serialization and stale requests.
// Run: node web/agent-fork-model.browser.test.cjs
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
      const file = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (pathname === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, `window.forkTest = { S, renderAgentField, wireAgentBox, readAgentSpec,
        pick: (selection) => window.forkPicker.onPick(selection),
        setup: () => { openTaskPicker = (config) => { window.forkPicker = config; }; },
        defer: () => { api = () => new Promise(resolve => { window.resolveSource = resolve; }); }
      };`);
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://fork.test/');
    await page.waitForFunction(() => window.forkTest);
    const source = { id: 'source', num: 42, title: 'Source', projectId: 'p1', params: {} };
    const original = { provider: 'claude', model: 'claude-opus-4-6', effort: 'max' };
    const copied = { provider: 'codex', model: 'gpt-6-sol', effort: 'high' };
    await page.evaluate(({ source, original }) => {
      const t = window.forkTest;
      t.setup(); t.S.tasks = [source]; t.S.projects = [{ id: 'p1' }];
      t.S.meta = { hostLocal: true }; t.S.avatars = [];
      document.querySelector('#app').innerHTML = t.renderAgentField({ role: 'do' }, original, {});
      t.wireAgentBox(document.querySelector('.agent-field'));
      document.querySelector('.agent-field').addEventListener('change', () => { window.saved = t.readAgentSpec(document.querySelector('.agent-field')); });
    }, { source, original });
    const read = () => page.evaluate(() => window.forkTest.readAgentSpec(document.querySelector('.agent-field')));
    const pick = async (role = 'do', session = copied) => {
      await page.locator('.af-resume-pick').click();
      await page.evaluate(({ source, role, session }) => window.forkTest.pick({ task: source, role, session }), { source, role, session });
    };
    const pointer = role => ({ resumeFrom: { taskId: source.id, role } });
    // A picked source brings its agent: the fork starts on what it forks (#1339).
    await page.locator('.af-resume-enabled').check();
    await pick('merge');
    assert.equal(await page.locator('.af-resume-reuse-model').count(), 0, 'no separate model-reuse option');
    assert.deepEqual(await read(), { ...copied, ...pointer('merge') });
    assert.deepEqual(await page.evaluate(() => window.saved), await read(), 'copied fields reach autosave');
    await page.locator('.af-resume-clear').click();
    assert.deepEqual(await read(), original, 'clearing restores original controls');
    await pick('confirm', { provider: 'codex', model: 'gpt-6-sol' });
    assert.deepEqual(await read(), { provider: 'codex', model: 'gpt-6-sol', ...pointer('confirm') }, 'absent effort clears previous effort');
    await pick('do', { provider: 'opencode' });
    assert.deepEqual(await read(), { provider: 'opencode', ...pointer('do') }, 'switching source brings the new one; absent model clears the model');
    await page.locator('.af-resume-enabled').uncheck();
    assert.deepEqual(await read(), original);
    await page.locator('.af-resume-enabled').check();
    await pick();
    await page.locator('.af-ref').fill('codex:gpt-6-astra');
    await page.locator('.af-resume-clear').click();
    assert.equal((await read()).model, 'gpt-6-astra', 'clearing preserves manual edits');
    // A pick without its session metadata reads the selected role's.
    await page.evaluate((original) => {
      const t = window.forkTest;
      document.querySelector('#app').innerHTML = t.renderAgentField({ role: 'do' }, original, {});
      t.S.tasks = []; // Archived source is absent from the current task list.
      t.wireAgentBox(document.querySelector('.agent-field')); t.defer();
    }, original);
    await page.locator('.af-resume-enabled').check();
    await pick('confirm', null);
    await page.evaluate(copied => window.resolveSource({ do: { provider: 'opencode' }, confirm: copied }), copied);
    await page.waitForFunction(() => document.querySelector('.af-ref').value.startsWith('codex:'));
    assert.deepEqual(await read(), { ...copied, ...pointer('confirm') });
    await pick('confirm', null);
    await page.locator('.af-resume-clear').click();
    await page.evaluate(copied => window.resolveSource({ confirm: copied }), copied);
    assert.deepEqual(await read(), original, 'late source fetch cannot change a cleared fork');
    await pick('confirm', null);
    await page.evaluate(() => window.resolveSource({}));
    assert.deepEqual(await read(), { ...original, ...pointer('confirm') }, 'missing metadata leaves the selection intact');
    // A spec naming only its source (a draft saved before #1339) shows the
    // agent it inherits, not the harness's bare default: that is what it keeps.
    const inheritedAgent = { provider: 'opencode', model: 'openrouter/z-ai/glm-5', effort: 'high' };
    await page.evaluate(({ source, inheritedAgent }) => {
      const t = window.forkTest;
      t.S.tasks = [source];
      document.querySelector('#app').innerHTML = t.renderAgentField({ role: 'do' }, { resumeFrom: { taskId: source.id, role: 'do' } }, inheritedAgent);
      t.wireAgentBox(document.querySelector('.agent-field'));
    }, { source, inheritedAgent });
    assert.doesNotMatch(await page.locator('.agent-field').innerText(), /Default model/);
    assert.deepEqual(await read(), { ...inheritedAgent, ...pointer('do') });
    // Forking an Avatar one may call acts with its authorization: the agent's
    // Authorization row says so, and stops saying so once the fork is cleared.
    await page.evaluate(({ original }) => {
      const t = window.forkTest;
      t.S.avatars = [{ id: 'source', name: 'Writer', ownerUserId: 'owner', callable: true }];
      document.querySelector('#app').innerHTML = t.renderAgentField({ role: 'responder' }, original, {},
        { instructions: true, authority: { label: 'Agent' } });
      t.wireAgentBox(document.querySelector('.agent-field'));
    }, { original });
    const authority = page.locator('.agent-authority');
    assert.equal(await page.locator('.af-avatar').count(), 0, 'no separate Avatar selector');
    await page.locator('.af-resume-enabled').check();
    await pick();
    assert.equal(await authority.evaluate((el) => el.classList.contains('acts-for-avatar')), true);
    assert.match(await authority.locator('.aa-summary').innerText(), /Writer/);
    assert.match(await page.locator('.af-resume-chosen').innerText(), /✦ Authorized agent/);
    assert.deepEqual(await read(), { ...copied, ...pointer('do') });
    await page.locator('.af-resume-clear').click();
    assert.equal(await authority.evaluate((el) => el.classList.contains('acts-for-avatar')), false);
    assert.match(await authority.locator('.aa-summary').innerText(), /Same as Agent/);
    assert.deepEqual(errors, []);
    console.log('PASS: a picked source brings its exact role settings; undo, missing values, manual edits, and stale responses');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
