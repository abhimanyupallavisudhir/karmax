const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const cards = slice('function elicitationRows(', '// Ignoring a request silences it');
const helpers = [slice('function ignoredChip()', '/** Distinct names for a person'), slice('function policyTip(', '\n') + '\n',
  slice('/** The values a person entered, by field name', '/** What the agent reads')].join('\n');
const markdown = fs.readFileSync(`${__dirname}/markdown.js`, 'utf8');
const styles = fs.readFileSync(`${__dirname}/styles.css`, 'utf8');
// Gmail's MCP server asks before it creates a filter (admin_docs #6): the person whose account it is
// answers on a card in the task — a form, or a page of the server's to open — never the agent.
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 760, height: 900 } }); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<style>${styles}</style><div class="approval-list" id="app" style="padding:16px"></div>`);
    await page.addScriptTag({ content: markdown });
    await page.addScriptTag({ content: `
      const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const S = { user: { id: 'alice' } };
      const siteName = () => 'tavya';
      const plainError = error => error.message;
      window.toasts = []; const toast = message => toasts.push(message);
      window.requests = [];
      async function api(url, options = {}) { requests.push({ url, body: JSON.parse(options.body) }); return {}; }
      ${helpers}
      ${cards}
      const schema = { fields: [
        { name: 'label', type: 'text', label: 'Label', hint: 'Label to apply', optional: false },
        { name: 'archive', type: 'toggle', label: 'Skip the inbox', optional: true },
        { name: 'apiToken', type: 'secret', label: 'API token', optional: true },
        { name: 'colour', type: 'choice', label: 'colour', optional: true, options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }], multiple: false }], submit: 'Accept',
        save: { method: 'POST', path: '/api/tasks/task/elicitations/el_form', body: { action: 'accept' } } };
      S.elicitations = [
        { id: 'el_form', taskId: 'task', status: 'open', mode: 'form', message: 'Create a filter for mail from **github.com**?', mayDecide: true, tool: 'create_filter',
          source: { kind: 'account', label: 'Gmail', server: 'gmailmcp.googleapis.com' }, form: JSON.stringify(schema) },
        { id: 'el_url', taskId: 'task', status: 'open', mode: 'url', message: 'Sign in to your bank', mayDecide: true, url: 'https://bank.example/authorize?state=x', host: 'bank.example',
          source: { kind: 'account', label: 'Bank', server: 'mcp.bank.example' } },
      ];
      // As Google's Gmail server asks (its 2026-07-28 approval form).
      S.elicitations.unshift({ id: 'el_google', taskId: 'task', status: 'open', mode: 'form', mayDecide: true, tool: 'create_filter',
        message: '**Create filter**\\n\\nMail from \`notifications@github.com\` → label **GitHub**, skip the inbox',
        source: { kind: 'account', label: 'Gmail', server: 'gmailmcp.googleapis.com' }, form: JSON.stringify({ fields: [{ name: 'approval_choice', type: 'choice',
          label: 'Allow Gmail to create this filter?', optional: false, multiple: false, options: [{ value: 'ALLOW_ONCE', label: 'Allow once' },
            { value: 'ALLOW_TOOL_ALWAYS', label: 'Always allow this tool' }, { value: 'DENY_ONCE', label: 'Deny' }] }], submit: 'Accept',
          save: { method: 'POST', path: '/api/tasks/task/elicitations/el_google', body: { action: 'accept' } } }) });
      document.getElementById('app').innerHTML = elicitationRows(S.elicitations)
        + '<div id="other">' + elicitationRows([{ ...S.elicitations[1], id: 'el_bob', mayDecide: false, waitingOn: 'Bob' }]) + '</div>';
      wireElicitationActions(document.getElementById('app'), 'task', async () => {});
    ` });
    const form = page.locator('[data-elicitation="el_form"]');
    const text = await form.innerText();
    assert.match(text, /Gmail asks/);
    // The server's Markdown is drawn, never run.
    assert.equal(await form.locator('.elicit-message strong').innerText(), 'github.com');
    assert.match(text, /Create a filter for mail from github\.com\?/);
    assert.deepEqual(await form.getByRole('button').allInnerTexts(), ['ⓘ', 'Decline', 'Cancel', 'Accept']);
    assert.equal(await form.locator('input[name="apiToken"]').getAttribute('type'), 'password');
    // Someone else's account: read-only, whom it waits on.
    assert.match(await page.locator('#other').innerText(), /Waiting on Bob/);
    assert.equal(await page.locator('#other input[name="label"]').isDisabled(), true);
    const url = page.locator('[data-elicitation="el_url"]');
    assert.match(await url.innerText(), /Opens\s+bank\.example/);
    assert.equal(await url.getByRole('button', { name: 'tavya won’t see what you enter there.' }).count(), 1);
    assert.equal(await url.getByRole('link', { name: 'Open' }).getAttribute('href'), 'https://bank.example/authorize?state=x');
    assert.deepEqual(await page.locator('[data-elicitation="el_google"] input[type="radio"]').evaluateAll((inputs) => inputs.map((i) => i.value)), ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE']);
    if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
    // The label is required; then the values go to the card's route, the secret too (to the server, never to the agent).
    await form.getByRole('button', { name: 'Accept' }).click();
    assert.deepEqual(await page.evaluate(() => window.requests), []);
    await form.locator('input[name="label"]').fill('GitHub');
    await form.locator('input[name="apiToken"]').fill('tok-123');
    await form.locator('input[name="colour"][value="blue"]').check();
    await form.getByRole('button', { name: 'Accept' }).click();
    await page.waitForFunction(() => window.requests.length === 1);
    assert.deepEqual(await page.evaluate(() => window.requests), [{ url: '/api/tasks/task/elicitations/el_form',
      body: { action: 'accept', content: { label: 'GitHub', archive: false, apiToken: 'tok-123', colour: 'blue' } } }]);
    // A draft kept across repaints never holds the secret.
    assert.equal(JSON.stringify(await page.evaluate(() => S.elicitDrafts)).includes('tok-123'), false);
    await page.evaluate(() => { window.open = () => null; });
    await url.getByRole('button', { name: 'Decline' }).click();
    await page.waitForFunction(() => window.requests.length === 2);
    assert.deepEqual((await page.evaluate(() => window.requests))[1], { url: '/api/tasks/task/elicitations/el_url', body: { action: 'decline' } });
    assert.deepEqual(errors, []);
    console.log('An app\'s question is a card: its form (secrets masked) or its page, Accept / Decline / Cancel, only for its owner');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
