const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const choices = slice('const ELICITATION_POLICY_CHOICES', 'const ELICITATION_PERSON_ONLY');
const control = slice('// Beside an app account in Connected apps', 'function wireConnectionActions(');
const styles = fs.readFileSync(`${__dirname}/styles.css`, 'utf8');
// Settings → Connected apps: beside an app account, who answers its app's confirmations
// (wiki features/mcp-elicitation § Answer policy) — a compact choice, explained on hover;
// its owner (a project's account: its maintainers) chooses, others only see it.
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 400 } }); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<style>${styles}</style><div class="connected-app-list" id="app" style="padding:16px"></div>`);
    await page.addScriptTag({ content: `
      const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const siteName = () => 'tavya';
      const plainError = error => error.message;
      const policyTip = (text) => '<button type="button" class="info-dot" title="' + esc(text) + '" aria-label="' + esc(text) + '">ⓘ</button>';
      window.toasts = []; const toast = (message, bad) => toasts.push([message, !!bad]);
      window.requests = []; window.refuse = false;
      async function api(url, options = {}) { requests.push({ url, method: options.method, body: JSON.parse(options.body) }); if (refuse) throw new Error('Only a person can make Gmail ask less'); return {}; }
      ${choices}
      ${control}
      const row = (c) => '<div class="approval-request" data-connection="' + c.id + '"><span>' + c.label + '</span><div class="approval-request-actions">'
        + elicitationPolicyControl(c, 'alice') + '<button type="button" class="btn sm">Manage</button></div></div>';
      document.getElementById('app').innerHTML = [
        { id: 'conn_mine', label: 'Gmail', ownerId: 'alice', mcp: {}, elicitationPolicy: 'ask' },
        { id: 'conn_bob', label: 'Calendar', ownerId: 'bob', mcp: {}, elicitationPolicy: 'auto' },
        { id: 'conn_project', label: 'Shop mail', ownerProjectId: 'proj_1', canManage: true, mcp: {}, elicitationPolicy: 'avatar' },
        { id: 'conn_composio', label: 'Slack', ownerId: 'alice' },
      ].map(row).join('');
      wireElicitationPolicyControls(document.getElementById('app'), '?organizationId=org_1');
    ` });
    const mine = page.locator('[data-connection="conn_mine"]');
    const select = mine.getByRole('combobox', { name: "Who answers Gmail's confirmations" });
    assert.deepEqual(await select.locator('option').allInnerTexts(), ['Ask me', 'Authorized agent decides', 'Approve automatically']);
    assert.equal(await select.inputValue(), 'ask');
    assert.match(await mine.locator('.info-dot').getAttribute('title'), /Sign-ins, passwords, card numbers and personal details always come to you/);
    // Someone else's account: shown, not chosen. A project's: its maintainers choose. No confirmations from a Composio app: nothing shown.
    assert.equal(await page.locator('[data-connection="conn_bob"] select').count(), 0);
    assert.equal(await page.locator('[data-connection="conn_bob"] .chip').innerText(), 'Approve automatically');
    assert.equal(await page.locator('[data-connection="conn_project"] select').inputValue(), 'avatar');
    assert.equal(await page.locator('[data-connection="conn_composio"] .elicitation-policy, [data-connection="conn_composio"] .chip').count(), 0);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
    await select.selectOption('auto');
    await page.waitForFunction(() => window.requests.length === 1);
    assert.deepEqual((await page.evaluate(() => window.requests))[0], { url: '/api/connections/conn_mine/elicitation-policy?organizationId=org_1', method: 'PUT', body: { policy: 'auto' } });
    // Refused: the choice goes back, and the reason is shown.
    await page.evaluate(() => { window.refuse = true; });
    await select.selectOption('avatar');
    await page.waitForFunction(() => window.toasts.length === 2);
    assert.equal(await select.inputValue(), 'auto');
    assert.deepEqual((await page.evaluate(() => window.toasts))[1], ['Only a person can make Gmail ask less', true]);
    assert.deepEqual(errors, []);
    console.log('Connected apps: who answers an app account\'s confirmations, chosen beside it by its owner');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
