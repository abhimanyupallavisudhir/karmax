const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const actions = source.slice(source.indexOf('const CONNECTION_DECIDER_WHY'), source.indexOf('async function wireInstallationComposioCard('))
  // While its Authorizer decides (requestHeld), and who decides an open request, at the foot of its card (CC-2), and its ⓘ.
  + source.slice(source.indexOf('// ── Authorizer first (wiki features/authorizer-first)'), source.indexOf('function authorizerRouteHtml('))
  + source.slice(source.indexOf('function policyTip('), source.indexOf('\n', source.indexOf('function policyTip(')));
const styles = fs.readFileSync(`${__dirname}/styles.css`, 'utf8');
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 170 } }); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<style>${styles}</style><div id="app" class="approval-requests" style="padding:16px"></div>`);
    await page.addScriptTag({ content: `
      const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const avatarDecisionHtml = () => ''; // (the Authorizer chip: web/avatar-decision.test.cjs)
      const S = { user: { id: 'alice' }, projects: [] };
      const toast = message => { throw new Error(message); };
      window.open = () => ({ location: {}, close() {} });
      async function api() { return {}; }
      ${actions}
      // Gmail refused a filter for a scope its sign-in lacks: the card asks for exactly that one.
      document.getElementById('app').innerHTML = connectionRows([{ id: 'conn_again', label: 'Gmail', status: 'requested', taskId: 'task', ownerId: 'alice',
        reconnects: 'conn_account', projectIds: [], why: 'Gmail needs one more permission to run create_filter.',
        adds: [{ scope: 'https://www.googleapis.com/auth/gmail.settings.basic', label: 'Manage your Gmail filters and settings' }] }], true);
    ` });
    const text = await page.locator('#app').innerText();
    assert.match(text, /sign in again/);
    assert.match(text, /Adds Manage your Gmail filters and settings/);
    // The scope itself is there for whoever wants it, on hover; the card stays plain.
    assert.equal(await page.getByText('Manage your Gmail filters and settings').getAttribute('title'), 'https://www.googleapis.com/auth/gmail.settings.basic');
    assert.doesNotMatch(text, /googleapis/);
    assert.equal(await page.getByRole('button', { name: 'Reconnect', exact: true }).count(), 1);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
    assert.deepEqual(errors, []);
    console.log('A sign-in again for a missing scope says in plain words what it adds, the scope on hover');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
