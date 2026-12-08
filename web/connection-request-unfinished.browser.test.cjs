const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const actions = source.slice(source.indexOf('function connectionRows('), source.indexOf('async function wireInstallationComposioCard('));
const styles = fs.readFileSync(`${__dirname}/styles.css`, 'utf8');
// admin_docs #6: a task's request whose sign-in did not finish showed as "reconnect needed"
// with Reconnect and Disconnect. It is the same request, to try again: one button, and why if known.
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 260 } }); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<style>${styles}</style><div id="app" class="approval-requests" style="padding:16px"></div>`);
    await page.addScriptTag({ content: `
      const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const avatarDecisionHtml = () => ''; // (the authorized agent chip: web/avatar-decision.test.cjs)
      const S = { user: { id: 'alice' }, projects: [] };
      const toast = message => { throw new Error(message); };
      const waitingOnHtml = request => '<span class="waiting-on">Waiting on ' + esc(request.waitingOn) + '</span>';
      window.requests = [];
      window.open = () => ({ location: {}, close() {} });
      async function api(url, options = {}) { requests.push({ url, body: JSON.parse(options.body) }); return { connection: { id: 'conn_gmail', status: 'connecting' }, url: 'https://connect.composio.dev/link/x' }; }
      ${actions}
      const card = { id: 'conn_gmail', label: 'gmailmcp.googleapis.com', status: 'expired', taskId: 'task', ownerId: 'alice', projectIds: [],
        why: 'Create the Gmail filters', attempt: { endedAt: 1, error: 'The sign-in page said: redirect_uri_mismatch' } };
      document.getElementById('app').innerHTML = connectionRows([card], true)
        + '<div id="other">' + connectionRows([{ ...card, id: 'conn_bob', ownerId: 'bob', waitingOn: 'Bob' }], true) + '</div>';
      wireConnectionActions(document.getElementById('app'), 'org', async () => {});
    ` });
    const mine = page.locator('[data-connection="conn_gmail"]');
    const text = await mine.innerText();
    assert.match(text, /sign-in didn’t finish/);
    assert.match(text, /redirect_uri_mismatch/);
    assert.doesNotMatch(text, /reconnect needed/);
    assert.deepEqual(await mine.getByRole('button').allInnerTexts(), ['Try again']);
    // Someone else's sign-in: no button, it says whom it waits on.
    assert.equal(await page.locator('#other').getByRole('button').count(), 0);
    assert.match(await page.locator('#other').innerText(), /Waiting on Bob/);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
    await mine.getByRole('button', { name: 'Try again' }).click();
    await page.getByRole('link', { name: /Sign in with Composio/ }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.requests), [{ url: '/api/connections/connect?organizationId=org', body: { id: 'conn_gmail', restart: false } }]);
    assert.deepEqual(errors, []);
    console.log('A sign-in that did not finish keeps its card: “sign-in didn’t finish”, why, and one Try again');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
