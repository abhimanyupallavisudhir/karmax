// Real DOM coverage for what an agent's label says it runs (task #1423: never
// "Default model"): the model it names; a fork naming none, its source's;
// its role's Task default; its harness's own default; else its sign-in's.
// Run: node web/agent-runs.browser.test.cjs
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
      const file = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (pathname === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, `window.runsTest = { S, agentRuns, agentRunsText, displayParam, renderAgentField,
        renderResponderField, modelLabel, wireAgentBox,
        // Each fork source's sessions, answered when the test says (resolve), or refused (fail).
        sources: (answers) => { api = (url) => new Promise((resolve, reject) => {
          const id = decodeURIComponent(url.split('/')[3]);
          window.pending = window.pending || {};
          window.pending[id] = { resolve: () => resolve(answers[id]), reject: () => reject(new Error('forbidden')) };
          window.asked = [...(window.asked || []), url];
        }); },
      };`);
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://runs.test/');
    await page.waitForFunction(() => window.runsTest);
    await page.evaluate(() => {
      const t = window.runsTest;
      t.S.tasks = [{ id: 'ceo', num: 2, title: 'CEO', projectId: 'p1', params: {} },
        { id: 'fresh', num: 3, title: 'A long source task title that will not fit', projectId: 'p1', params: {} },
        { id: 'secret', num: 4, title: 'Secret', projectId: 'p1', params: {} }];
      t.S.projects = [{ id: 'p1' }]; t.S.avatars = [];
      t.S.meta = { hostLocal: true, defaultModels: { claude: 'claude-opus-5-5', opencode: 'kimi/kimi-for-coding' } };
      t.sources({
        ceo: { do: { id: 's1', provider: 'claude', model: 'claude-opus-5-5', effort: 'high' } },
        fresh: {},
      });
    });
    const text = (spec, context) => page.evaluate(({ spec, context }) => window.runsTest.agentRunsText(spec, context), { spec, context });
    const name = (model) => page.evaluate((model) => window.runsTest.modelLabel('claude', model), model);
    const opus = await name('claude-opus-5-5');
    const sonnet = await name('claude-sonnet-5-5');
    assert.notEqual(opus, 'claude-opus-5-5', 'the catalog names the model');
    const fork = (taskId, extra = {}) => ({ provider: 'claude', resumeFrom: { taskId, role: 'do' }, ...extra });

    // Named: the model it names.
    assert.equal(await text({ provider: 'claude', model: 'claude-sonnet-5-5' }), `Claude · ${sonnet}`);
    // Not named, no fork: the role's Task default on the same harness…
    const roleDefault = { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'low' };
    assert.equal(await text({ provider: 'claude' }, { roleDefault }), `Claude · ${sonnet}`);
    // …the harness's own default on another (a model is its harness's)…
    assert.equal(await text({ provider: 'claude' }, { roleDefault: { provider: 'codex', model: 'gpt-6-sol' } }), `Claude · ${opus}`);
    assert.equal(await text({ provider: 'claude' }), `Claude · ${opus}`);
    // …and only when nothing can know it, the sign-in's own.
    assert.equal(await text({ provider: 'codex' }), 'Codex’s default');
    assert.equal(await text({ provider: 'claude' }, { roleDefault: { provider: 'claude' } }), 'Claude’s default');
    assert.equal(await text({}, { roleDefault }), `Claude · ${sonnet}`, 'naming nothing, it is its role’s default');

    // A fork naming no model: its source's, once read (until then, said so without a name).
    assert.equal(await text(fork('ceo'), { role: 'responder', roleDefault }), 'Claude · from CEO');
    await page.evaluate(() => window.pending.ceo.resolve());
    await page.waitForFunction(() => window.runsTest.S.forkSources.ceo.sessions);
    assert.equal(await text(fork('ceo'), { role: 'responder', roleDefault }), `Claude · ${opus} · from CEO`);
    assert.deepEqual(await page.evaluate(() => window.runsTest.agentRuns({ provider: 'claude', resumeFrom: { taskId: 'ceo', role: 'do' } }, { role: 'responder' })),
      { provider: 'claude', model: 'claude-opus-5-5', effort: 'high', via: 'fork', from: { taskId: 'ceo', role: 'do' } }, 'its source’s effort too');
    assert.equal((await page.evaluate(() => window.runsTest.agentRuns({ provider: 'claude', effort: 'low', resumeFrom: { taskId: 'ceo', role: 'do' } }))).effort, 'low', 'its own effort kept');
    assert.equal(await text({ resumeFrom: { taskId: 'ceo', role: 'do' } }), `Claude · ${opus} · from CEO`, 'naming no harness, the source’s');
    // As the runtime reads the session: the role named, else the fork's own role's.
    assert.equal(await text({ provider: 'claude', resumeFrom: { taskId: 'ceo' } }, { role: 'responder', roleDefault }), `Claude · ${sonnet}`,
      'the source has no Responder session: its role’s default');
    assert.equal(await text({ provider: 'claude', resumeFrom: { taskId: 'ceo' } }, { role: 'agent-2' }), `Claude · ${opus} · from CEO`, 'an agent called in forks the main agent');
    // A fork on another harness than its source's takes nothing from it.
    assert.equal(await text(fork('ceo', { provider: 'opencode' })), 'OpenCode · kimi/kimi-for-coding');
    // A fork naming its model is that model.
    assert.equal(await text(fork('ceo', { model: 'claude-sonnet-5-5' })), `Claude · ${sonnet}`);
    // A source that never ran: what any agent gets (the runtime does the same).
    await text(fork('fresh'));
    await page.evaluate(() => window.pending.fresh.resolve());
    await page.waitForFunction(() => window.runsTest.S.forkSources.fresh.sessions);
    assert.equal(await text(fork('fresh'), { roleDefault }), `Claude · ${sonnet}`);
    // A source this person cannot read: its source's, unnamed — never a guess.
    await text(fork('secret'));
    await page.evaluate(() => window.pending.secret.reject());
    await page.waitForFunction(() => window.runsTest.S.forkSources.secret.unreadable);
    assert.equal(await text(fork('secret'), { roleDefault }), 'Claude · from Secret');
    assert.equal(await page.evaluate(() => window.asked.length), 3, 'each source is read once');

    // The Parameters summaries say the same, against the role's Task default.
    const summary = await page.evaluate(() => {
      const t = window.runsTest;
      t.S.paramDefaults = { responder: { kind: 'human', agentDefault: { provider: 'claude', model: 'claude-sonnet-5-5' } },
        confirm: { layers: [], agentDefault: { provider: 'claude', model: 'claude-sonnet-5-5' } } };
      return [
        t.displayParam({ name: 'responder', type: 'responder', role: 'responder' }, { kind: 'agent', provider: 'claude', resumeFrom: { taskId: 'ceo', role: 'do' } }),
        t.displayParam({ name: 'confirm', type: 'confirmer', role: 'confirm' }, { layers: [{ kind: 'agent', provider: 'claude' }, { kind: 'human' }] }),
      ];
    });
    assert.deepEqual(summary, [`Agent (Claude · ${opus} · from CEO)`, `Agent (Claude · ${sonnet}) → @creator`]);

    // The agent field: the face names what runs, quieter when not named, and the field says why.
    const face = async (spec, inherited, opts) => page.evaluate(({ spec, inherited, opts }) => {
      const t = window.runsTest;
      document.querySelector('#app').innerHTML = t.renderAgentField({ role: 'responder' }, spec, inherited, opts);
      t.wireAgentBox(document.querySelector('.agent-field'));
      const field = document.querySelector('.model-field');
      return { face: field.querySelector('.mf-face').innerText.replace(/\s+/g, ' ').trim(), tip: field.querySelector('input').title,
        inferred: !!field.querySelector('.mf-inferred'), value: field.querySelector('input').value };
    }, { spec, inherited, opts });
    assert.deepEqual(await face(fork('ceo'), {}, { roleDefault }), { face: `Claude ${opus} · from CEO high`, tip: 'The model of the agent it forks', inferred: true, value: 'claude' },
      'the stored value stays the harness alone');
    assert.deepEqual(await face({ provider: 'claude' }, {}, { roleDefault }), { face: `Claude ${sonnet}`, tip: 'Default', inferred: true, value: 'claude' });
    assert.deepEqual(await face({ provider: 'codex' }, {}, {}), { face: 'Codex Codex’s default', tip: 'Codex’s default: whichever model its sign-in picks', inferred: true, value: 'codex' });
    assert.deepEqual(await face({ provider: 'claude', model: 'claude-sonnet-5-5' }, {}, {}), { face: `Claude ${sonnet}`, tip: '', inferred: false, value: 'claude:claude-sonnet-5-5' });
    // A Responder route's agent resolves against the route's Task default (agentDefault).
    const route = await page.evaluate(() => {
      const t = window.runsTest;
      document.querySelector('#app').innerHTML = t.renderResponderField({ name: 'responder', type: 'responder', role: 'responder' },
        { kind: 'agent', provider: 'claude' }, { agentDefault: { provider: 'claude', model: 'claude-sonnet-5-5' } });
      return document.querySelector('.mf-face').innerText.replace(/\s+/g, ' ').trim();
    });
    assert.equal(route, `Claude ${sonnet}`);
    // A fork chosen before its source was read is redrawn when it is.
    await page.evaluate(() => {
      const t = window.runsTest;
      t.S.forkSources = {};
      t.sources({ ceo: { do: { provider: 'claude', model: 'claude-opus-5-5' } } });
      document.querySelector('#app').innerHTML = t.renderAgentField({ role: 'responder' }, { provider: 'claude', resumeFrom: { taskId: 'ceo', role: 'do' } }, {});
      t.wireAgentBox(document.querySelector('.agent-field'));
    });
    assert.equal(await page.locator('.mf-face').innerText().then((s) => s.replace(/\s+/g, ' ').trim()), 'Claude from CEO');
    await page.evaluate(() => window.pending.ceo.resolve());
    await page.waitForFunction((opus) => document.querySelector('.mf-face').innerText.includes(opus), opus);
    assert.equal(await page.locator('.mf-face').innerText().then((s) => s.replace(/\s+/g, ' ').trim()), `Claude ${opus} · from CEO`);
    assert.doesNotMatch(await page.locator('#app').innerText(), /Default model/);
    assert.deepEqual(errors, []);
    console.log('PASS: an agent label names the model it runs: its own, its fork source’s, its role’s or harness’s default, else its sign-in’s');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
