// Connecting secrets is risky, and the console says so where it matters: the
// Vault card's Add form carries the warning (and points at Connected apps),
// and each credential approval warns about the access mode it grants, in words
// true of how that item is used (task #1764): a login is typed only on its own
// sites but can be copied from the page; a key reaches the agent's computer.
// Run: node web/vault-risk-warning.browser.test.cjs [screenshot.png]
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const items = [
  { id: 'vi_login', type: 'login', label: 'Staging login', domains: ['staging.example.test'], policy: {} },
  { id: 'vi_passkey', type: 'passkey', label: 'Staging passkey', domains: ['staging.example.test'], policy: {} },
  { id: 'vi_key', type: 'api-key', label: 'OpenAI key', envVar: 'OPENAI_API_KEY', fields: ['secret'], policy: {} },
  { id: 'vi_env', type: 'env', label: 'Staging .env', fields: ['env'], policy: {} },
  { id: 'vi_totp', type: 'login', label: 'AWS 2FA', domains: [], fields: ['totp'], policy: {} },
  { id: 'vi_session', type: 'session', label: 'Figma sign-in', domains: ['figma.com'], fields: ['session'], policy: {} },
];
const task = { id: 'task_1', num: 7, title: 'Sign in', projectId: 'project_1' };
const requests = [
  { id: 'vreq_reveal', taskId: 'task_1', itemId: 'vi_login', mode: 'reveal', why: 'paste the key', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_use', taskId: 'task_1', itemId: 'vi_login', mode: 'use', why: 'sign in', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_passkey', taskId: 'task_1', itemId: 'vi_passkey', mode: 'use', why: 'sign in', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_key', taskId: 'task_1', itemId: 'vi_key', mode: 'use', why: 'call the API', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_env', taskId: 'task_1', itemId: 'vi_env', mode: 'use', why: 'deploy', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_totp', taskId: 'task_1', itemId: 'vi_totp', mode: 'use', why: 'sign in', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_session', taskId: 'task_1', itemId: 'vi_session', mode: 'use', why: 'edit the file', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_unbound', taskId: 'task_1', domain: 'linear.app', mode: 'use', why: 'sign in', status: 'pending', mayApprove: true, mayDeny: true, task },
  { id: 'vreq_reset', taskId: 'task_1', itemId: 'vi_login', mode: 'use', kind: 'reset', why: 'rejected', status: 'pending', mayApprove: true, mayDeny: true, task },
];

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('http://vrisk.test/**', (route) => {
      const { pathname } = new URL(route.request().url());
      const file = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
      if (!fs.existsSync(file)) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (pathname === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, `
        S.organizationId = 'org_personal';
        S.projects = [{ id: 'project_1', name: 'App', organizationId: 'org_personal' }];
        document.querySelector('#app').innerHTML = '<main style="padding:16px;max-width:820px">' + passwordsCard()
          + '<div class="approval-list" id="requests">' + credentialRequestRows(${JSON.stringify(requests)}, ${JSON.stringify(items)}) + '</div></main>';
      `);
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://vrisk.test/');
    await page.locator('#vault-card').waitFor();

    const warning = page.locator('#vault-card [role="note"]');
    assert.equal(await warning.count(), 1, 'the Vault card carries one risk warning');
    assert.ok(await warning.isHidden(), 'folded with the Add form until a secret is added');
    await page.locator('#vault-card .vault-custom > summary').click();
    assert.ok(await warning.isVisible(), 'shown as soon as Add opens');
    // One line, the detail a tip away.
    const text = (await warning.innerText()).replace(/\s+/g, ' ');
    assert.match(text, /at your own risk/i);
    assert.match(text, /prefer connected apps/i);
    assert.ok((await warning.boundingBox()).height < 48, 'the warning is one line');
    const tip = await warning.locator('.info-dot').getAttribute('title');
    assert.match(tip, /agent sees.*model provider.*training data/i, 'reveal: leaves for the model provider and training data');
    assert.match(tip, /blind use.*typed only on its own sites.*prompt injection.*copy it/i, 'use: site-locked, still copyable by an agent gone bad');
    assert.doesNotMatch(tip, /malicious site/i, 'a login is never typed on another site');
    assert.equal(await warning.getByRole('link', { name: 'connected apps', exact: true }).getAttribute('href'), '#settings-connections',
      'points at Connected apps');
    const box = await warning.boundingBox();
    const fields = await page.locator('#vault-card .vi-label').boundingBox();
    assert.ok(box.y < fields.y, 'the warning precedes the fields of the Add form');

    const warn = (id) => page.locator(`[data-vreq="${id}"] .approval-request-warn`);
    assert.match(await warn('vreq_reveal').innerText(), /model provider.*training data/i, 'a reveal approval warns about exposure');
    // A login: typed only on its sites (the fill refuses any other page), yet copyable from the page it was typed into.
    assert.equal(await warn('vreq_use').innerText(), 'Typed only on staging.example.test, never shown to the agent. An agent gone wrong could still copy it from the page.');
    assert.match(await warn('vreq_unbound').innerText(), /^Typed only on linear\.app,/, 'a sign-in not in the vault yet names the site it asked for');
    // A key or .env bag has no site: it is in the agent's environment, readable by its commands.
    for (const id of ['vreq_key', 'vreq_env'])
      assert.equal(await warn(id).innerText(), 'Set in the agent’s computer: its commands can read it and send it anywhere.');
    assert.equal(await warn('vreq_totp').innerText(), 'The agent gets current 2FA codes, never the 2FA secret.');
    assert.match(await warn('vreq_session').innerText(), /in to figma\.com: the agent acts as you there/);
    for (const id of ['vreq_use', 'vreq_key', 'vreq_env', 'vreq_totp', 'vreq_session', 'vreq_unbound'])
      assert.doesNotMatch(await warn(id).innerText(), /malicious|never sees/i, 'no claim the code does not keep');
    assert.equal(await warn('vreq_passkey').count(), 0, 'a passkey signs in only where it was made');
    assert.equal(await warn('vreq_reset').count(), 0, 'a reset report grants nothing new');
    if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: true });
    assert.deepEqual(errors, []);
    console.log('vault risk warning: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
