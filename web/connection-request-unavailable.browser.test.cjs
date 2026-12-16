const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const actions = source.slice(source.indexOf('function connectionRows('), source.indexOf('async function wireInstallationComposioCard('));
const styles = fs.readFileSync(`${__dirname}/styles.css`, 'utf8');
// personal-website #9: a task's card for an app Composio does not have offered a Connect that could
// only fail with "The connection provider could not complete this request". It says why, and offers nothing to click.
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 200 } }); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<style>${styles}</style><div id="app" class="approval-requests" style="padding:16px"></div>`);
    await page.addScriptTag({ content: `
      const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const avatarDecisionHtml = () => '';
      const S = { user: { id: 'alice' }, projects: [] };
      const waitingOnHtml = () => '';
      ${actions}
      document.getElementById('app').innerHTML = connectionRows([{ id: 'conn_blogger', label: 'blogger', toolkit: 'blogger', status: 'expired', taskId: 'task',
        projectIds: [], why: 'Publish the post', attempt: { endedAt: 1, error: 'Composio has no app called blogger.' }, unavailable: 'Composio has no app called blogger.' }], true);
    ` });
    const card = page.locator('[data-connection="conn_blogger"]');
    const text = await card.innerText();
    assert.match(text, /can’t connect/);
    assert.match(text, /Composio has no app called blogger\./);
    assert.match(text, /Publish the post/);
    assert.doesNotMatch(text, /sign-in didn’t finish|reconnect needed/);
    assert.equal(await card.getByRole('button').count(), 0);
    assert.equal(await card.locator('.chip').getAttribute('title'), 'Retrying won’t help. The agent was told.');
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
    assert.deepEqual(errors, []);
    console.log('A card for an app Composio cannot connect says why, with no dead Connect button');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
