// Settings → Vault & payments and the account page (wiki SPEC § UI contributions): one row per thing, its details
// folded in it. An app is one row with its accounts inside; an account a task was allowed is a use of it, never a
// row of its own; what was disconnected or canceled waits in one closed row. The account page has a rail, like Settings.
// Run: node web/account-and-vault.browser.test.cjs   (ACCOUNT_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  const shots = process.env.ACCOUNT_SCREENSHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); };
  try {
    const day = 86_400_000, now = Date.UTC(2026, 11, 20);
    const project = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
    const account = (id, toolkit, appName, extra = {}) => ({ id, organizationId: 'o', ownerId: 'u', toolkit, label: toolkit, appName, status: 'active',
      projectIds: [], createdAt: now - 30 * day, updatedAt: now, canManage: true, ...extra });
    const mail = account('mail1', 'gmail', 'Gmail', { projectIds: ['p'] });
    const use = (n) => account(`use${n}`, 'gmail', 'Gmail', { grantedConnectionId: 'mail1', taskId: `t${n}`, createdAt: now - n * day, task: { id: `t${n}`, num: 100 + n, title: `Mail ${n}`, projectId: 'p' } });
    let connections = [
      mail, account('mail2', 'gmail', 'Gmail', { label: 'Work mail', createdAt: now - 3 * day }),
      account('mcp1', 'mcp:gmailmcp.googleapis.com', 'Gmail', { label: 'gmailmcp.googleapis.com', mcp: { type: 'http', url: 'https://gmailmcp.googleapis.com/mcp' } }),
      account('cal', 'googlecalendar', 'Google Calendar', { label: 'team@acme.test' }),
      account('pay', 'mcp:com.stripe/mcp', 'Stripe', { label: 'com.stripe/mcp', status: 'expired', mcp: { type: 'http', url: 'https://mcp.stripe.com' } }),
      use(1), use(2), use(3),
      // Neither an account nor a use of one: a sign-in again, a task's open request, a request someone declined, a use taken back.
      account('again', 'gmail', 'Gmail', { reconnects: 'mail1', status: 'requested' }), account('ask', 'notion', 'Notion', { taskId: 't9', status: 'requested' }),
      account('no', 'slack', 'Slack', { status: 'denied', taskId: 't8' }), { ...use(4), status: 'disconnected' },
      account('gone', 'linear', 'Linear', { status: 'disconnected' }),
    ];
    const card = (id, label, extra = {}) => ({ id, label, last4: '4242', status: 'active', scope: 'organization', provider: 'vault-card', currency: 'usd', cap: 20000, remaining: 5000,
      mayEdit: true, mayRevoke: true, mayRaiseLimit: true, ...extra });
    const cards = [card('c1', 'Work'), card('c2', 'Old', { status: 'canceled', last4: '1111' }), card('c3', 'Compute', { note: 'Servers only', merchantLock: ['hetzner.com'] })];
    const posts = [];
    let spendRequests = [];
    let mayAddCard = true;
    const api = async (p, request) => {
      const method = request.method();
      if (method !== 'GET') posts.push({ method, path: p, search: new URL(request.url()).search, body: request.postData() ? JSON.parse(request.postData()) : undefined });
      const off = p.match(/^\/api\/connections\/([^/]+)\/disconnect$/);
      if (off) { connections = connections.map((c) => c.id === off[1] ? { ...c, status: 'disconnected' } : c); return {}; }
      if (p === '/api/organizations') return [{ id: 'o', name: 'Acme', slug: 'personal', features: ['person-browser'] }];
      if (p === '/api/connections') return connections;
      if (p === '/api/connections/catalog') return [{ slug: 'gmail', name: 'Gmail' }, { slug: 'notion', name: 'Notion' }];
      if (p === '/api/mcp/registry') return { servers: [] };
      if (p === '/api/mcp') return [];
      if (p === '/api/user/connections') return connections.filter((c) => !c.grantedConnectionId && !c.reconnects && ['active', 'expired'].includes(c.status))
        .map((c) => ({ ...c, organizationName: 'Acme', sharing: { visibility: 'private' } }));
      if (p === '/api/cards') return cards;
      if (p === '/api/user/cards') return [];
      if (p === '/api/vault/items') return Array.from({ length: 12 }, (_, i) => ({ id: `v${i}`, type: 'login', label: `Item ${i}`, domains: [], policy: {} }));
      if (p.endsWith('/password-managers') || p === '/api/vault/connectors' || p === '/api/vault/requests' || p === '/api/user/vault/items') return [];
      if (p.endsWith('/payments/requests')) return spendRequests;
      if (p.endsWith('/payments/transactions')) return [];
      if (p.endsWith('/payments/providers')) return { providers: [], active: 'vault-card', mayAddCard };
      if (p.endsWith('/agent-mail')) return { configured: true, provider: 'hosted', address: 'acme@mail.example.test' };
      if (p === '/api/user/app-grants') return { grants: [], levels: [] };
      if (p === '/api/user/personal-avatars') return { organizations: [{ organizationId: 'o', name: 'Acme', avatarId: 'tA', candidates: [{ id: 'tA', name: 'My reviewer', num: 7 }] },
        { organizationId: 'o2', name: 'Side project', candidates: [] }] };
      if (p === '/api/user/auto-approve') return { organizations: [{ organizationId: 'o', name: 'Acme', allowed: true }, { organizationId: 'o2', name: 'Side project', allowed: false }] };
      if (p === '/api/user/auto-approvals') return new URL(request.url()).searchParams.get('organizationId') === 'o'
        ? [{ requestId: 'r1', taskId: 't1', what: 'Repository read', at: now, task: { id: 't1', num: 101, projectId: 'p' } }] : [];
      if (p === '/api/user/autonomy') return { version: 1, preset: 'balanced', table: { read: 'do', act: 'do', sensitive: 'ask', security: 'ask', money: 'ask', lending: 'ask' }, exceptions: [], burstBrake: true };
      if (p === '/api/user/autonomy/actions') return { actions: [] };
    };
    const open = async (url, viewport = { width: 1280, height: 900 }) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport, timezoneId: 'UTC' });
      await fakeConsole(context, { project, api });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', (error) => { page.errors.push(error.message); console.error('page:', error.stack); });
      page.on('dialog', (dialog) => dialog.accept());
      await page.goto(`http://console.test${url}`);
      return page;
    };
    const names = (locator) => locator.locator(':scope > summary .fold-name').allTextContents().then((all) => all.map((text) => text.trim()));

    // ── Vault & payments (a project's settings; the organization's draws the same cards) ──
    for (const [url, box] of [['/personal/website/settings#project-payments', '#project-connections'], ['/personal/settings#settings-payments', '#settings-connections']]) {
      const page = await open(url);
      const apps = page.locator(box);
      const rows = apps.locator('.connected-app-list > .app-row');
      await rows.first().waitFor();
      // One row per app, by its own name; one that needs its sign-in comes first and says so.
      assert.deepEqual(await names(rows), ['Stripe', 'Gmail', 'Google Calendar'], url);
      assert.match(await rows.nth(0).locator(':scope > summary').innerText(), /Sign in again/);
      assert.match(await rows.nth(1).locator(':scope > summary').innerText(), /3 accounts/);
      assert.match(await rows.nth(2).locator(':scope > summary').innerText(), /team@acme\.test/, 'one account: its own name shows unopened');
      assert.doesNotMatch(await apps.innerText(), /googleapis|googlecalendar|com\.stripe|Notion|Slack/);
      assert.equal(await apps.locator('button:visible', { hasText: 'Disconnect' }).count(), 0, 'what one does to an account is folded in its app');
      // Its accounts, each told apart by its name or when it was added, with its uses by tasks inside.
      const gmail = rows.nth(1);
      await gmail.locator(':scope > summary').click();
      const first = gmail.locator('[data-connection="mail1"]');
      assert.deepEqual(await gmail.locator('.app-account > .setting-row > .setting-label').allInnerTexts().then((all) => all.map((text) => text.split('\n')[0].trim())),
        ['Added Nov 20, 2026', 'Work mail', 'Added Nov 20, 2026']);
      const uses = first.locator('details.app-uses');
      assert.match(await uses.locator(':scope > summary').innerText(), /Used by 3 tasks/);
      assert.equal(await gmail.locator('[data-connection="mail2"] details.app-uses').count(), 0);
      await uses.locator(':scope > summary').click();
      assert.match(await uses.innerText(), /#101[\s\S]*Mail 1[\s\S]*#102[\s\S]*#103/);
      await shot(page, `${box.slice(1)}-open`);
      // Revoking one use leaves the account, and what was open stays open.
      await uses.locator('[data-connection="use2"] button', { hasText: 'Revoke' }).click();
      await page.waitForFunction((sel) => /Used by 2 tasks/.test(document.querySelector(sel)?.innerText || ''), `${box} [data-connection="mail1"] details.app-uses`);
      assert.match(posts.at(-1).path, /\/api\/connections\/use2\/disconnect$/);
      assert.equal(await gmail.evaluate((row) => row.open), true);
      assert.equal(await uses.evaluate((row) => row.open), true);
      connections = connections.map((c) => c.id === 'use2' ? { ...c, status: 'active' } : c);
      // Disconnected accounts are one closed row, last.
      const gone = apps.locator('details.apps-gone');
      assert.match(await gone.locator(':scope > summary').innerText(), /Disconnected\s+1/);
      await gone.locator(':scope > summary').click();
      assert.match(await gone.innerText(), /Linear[\s\S]*Reconnect/);
      // Connecting one more: the field beside the heading finds apps, not the accounts listed below it.
      await apps.getByRole('combobox', { name: 'Connect an app' }).fill('gmail');
      await apps.locator('.mcp-options [data-catalog]').first().waitFor();
      assert.equal(await apps.locator('.mcp-options [data-mcp-id]').count(), 0);
      assert.match(await apps.locator('.mcp-options [data-catalog]').first().innerText(), /Gmail[\s\S]*Another account/);
      await page.keyboard.press('Escape');

      // Saved cards: a row each, with what is left; its rules and actions inside; canceled ones in one closed row.
      const saved = page.locator('[data-payments]');
      await saved.locator('.cards-list > .card-row').first().waitFor();
      assert.deepEqual(await names(saved.locator('.cards-list > .card-row')), ['Work •••• 4242', 'Compute •••• 4242']);
      assert.match(await saved.locator('.card-row').nth(1).locator(':scope > summary').innerText(), /Servers only[\s\S]*\$50\.00 of \$200\.00 left/);
      assert.equal(await saved.locator('input:visible, button:visible:not(.info-dot)').count(), 0, 'no field or button until one opens');
      await saved.locator('.card-row').nth(1).locator(':scope > summary').click();
      assert.equal(await saved.locator('.card-row').nth(1).locator('.card-lock-input').inputValue(), 'hetzner.com');
      assert.ok(await saved.locator('.card-row').nth(1).getByRole('button', { name: 'Raise limit' }).isVisible());
      assert.match(await saved.locator('details.cards-gone > summary').innerText(), /Canceled\s+1/);

      // Vault: Items, the password managers; what is empty is not drawn. The warning waits in Add.
      const vault = page.locator('#vault-card');
      assert.match(await vault.locator('.vault-manage-button').innerText(), /Items\s+12/);
      assert.equal(await page.locator('#vault-requests-card:visible').count(), 0, 'no request, no card');
      assert.doesNotMatch(await saved.innerText(), /No pending requests|No payments yet/);
      assert.match(await saved.locator('.section-h').first().innerText(), /^Cards/);
      assert.ok(await vault.locator('.vault-risk').isHidden(), 'the warning is folded with Add');
      await vault.locator('.vault-custom > summary').click();
      assert.match(await vault.locator('.vault-risk').innerText(), /At your own risk/);
      assert.ok(await vault.locator('.vi-label').isVisible());
      // Agent email is the agents' mailbox: it lives in Agents, not here.
      assert.equal(await page.locator('.settings-pane.active #agent-mail-card').count(), 0);
      await shot(page, `${box.slice(1)}-page`);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }

    // ── Requests come first and hold both kinds of ask; Add card only for who can add one ──
    {
      spendRequests = [{ id: 'sr1', status: 'pending_approval', amount: 2900, currency: 'usd', merchant: 'airtable.com', why: 'Team plan', mayApprove: true, mayDeny: true }];
      mayAddCard = false;
      const page = await open('/personal/settings#settings-payments');
      const requests = page.locator('#vault-requests-card');
      await requests.getByRole('button', { name: 'Approve' }).waitFor();
      assert.match(await requests.locator('.section-h').innerText(), /^Requests/);
      const first = await page.locator('.settings-pane.active > .card').first().getAttribute('id');
      assert.equal(first, 'vault-requests-card', 'what waits on you opens the page');
      assert.match(await requests.innerText(), /\$29\.00[\s\S]*airtable\.com/);
      const payments = page.locator('[data-payments="global"]');
      await payments.locator('.cards-list > .card-row').first().waitFor();
      assert.ok(await payments.locator('.payment-add-card').isHidden(), 'no Add card for a reader who cannot add one');
      assert.ok(await payments.locator('.pay-stripe').isHidden(), 'nor Stripe Issuing');
      await requests.getByRole('button', { name: 'Approve' }).click();
      const approved = () => posts.some((post) => post.path.endsWith('/payments/requests/sr1/approve'));
      for (let i = 0; i < 100 && !approved(); i++) await page.waitForTimeout(50);
      assert.ok(approved(), 'Approve decides the spend');
      // An old address of Agent email opens Agents, where it now lives.
      await page.goto('http://console.test/personal/settings#agent-mail-card');
      await page.locator('#agent-mail-card').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#agent-mail-card').evaluate((card) => card.closest('.settings-pane')?.dataset.pane), 'settings-agents');
      assert.deepEqual(page.errors, []);
      await page.context().close();
      spendRequests = [];
      mayAddCard = true;
    }

    // ── The account page: a rail like Settings', one pane at a time ──
    const page = await open('/profile');
    const rail = page.locator('.settings-nav');
    await rail.locator('a.active').waitFor();
    assert.deepEqual(await rail.locator('a:visible').allTextContents(),
      ['Account', 'Preferences', 'Notifications', 'Autonomy', 'Vault & payments', 'Browser & computer', 'Apps and tokens']);
    const shown = () => page.locator('.settings-pane.active').evaluateAll((panes) => panes.map((pane) => pane.dataset.pane));
    assert.deepEqual(await shown(), ['account']);
    assert.ok(await page.locator('#data-account').isVisible());
    assert.ok(await page.locator('#profile-theme').isHidden());
    for (const [label, pane, inside] of [['Preferences', 'preferences', '#profile-theme'], ['Notifications', 'notifications', '.notify-grid'], ['Autonomy', 'autonomy', '[data-autonomy-preset]'],
      ['Vault & payments', 'vault', '.personal-apps .app-row'], ['Browser & computer', 'browser', '.personal-relay'], ['Apps and tokens', 'access', '#app-token-open']]) {
      await rail.getByText(label, { exact: true }).click();
      assert.deepEqual(await shown(), [pane]);
      await page.locator(inside).first().waitFor();
      assert.equal(new URL(page.url()).hash, `#${pane}`);
      await shot(page, `account-${pane}`);
    }
    // The same apps, the same way; who sees an account and what one does to it are inside.
    await rail.getByText('Vault & payments', { exact: true }).click();
    const mine = page.locator('.personal-apps > .app-row');
    assert.deepEqual(await names(mine), ['Stripe', 'Gmail', 'Google Calendar']);
    assert.equal(await page.locator('.personal-apps select:visible').count(), 0);
    await mine.nth(2).locator(':scope > summary').click();
    assert.equal(await mine.nth(2).locator('select[data-sharing="visibility"]').inputValue(), 'private');
    await mine.nth(2).getByRole('button', { name: 'Disconnect' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.personal-apps > .app-row').length === 2);
    assert.deepEqual([posts.at(-1).path, posts.at(-1).search], ['/api/connections/cal/disconnect', '?organizationId=o']);

    // Autonomy: one line per organization: who decides for you there, and what you approve.
    await rail.getByText('Autonomy', { exact: true }).click();
    const orgs = page.locator('.personal-authorizers .authorizer-row:not(.authorizer-head)');
    assert.equal(await orgs.count(), 2);
    assert.match(await orgs.nth(1).innerText(), /Side project[\s\S]*None yet[\s\S]*Automatic approvals off/);
    assert.match(await page.locator('.auto-approvals > summary').innerText(), /Approved automatically\s+1/);

    // A link to a pane, or to a card in one, opens it — also when the page is already there.
    await page.goto('http://console.test/profile#data-account');
    await page.waitForFunction(() => document.querySelector('.settings-pane.active')?.dataset.pane === 'account');
    await page.evaluate(() => { const a = document.createElement('a'); a.href = '/profile#autonomy'; a.dataset.spa = ''; a.id = 'to-autonomy'; a.textContent = 'x'; document.querySelector('.settings-content').prepend(a); });
    await page.locator('#to-autonomy').click();
    await page.waitForFunction(() => document.querySelector('.settings-pane.active')?.dataset.pane === 'autonomy');
    // Search finds a setting in any pane and opens what it is folded in.
    await page.locator('#settings-search').fill('customize');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.autonomy-customize').evaluate((row) => row.open), true);
    assert.deepEqual(page.errors, []);
    await page.context().close();

    // A phone: the rail is one row across, and nothing is wider than the screen.
    for (const url of ['/profile#vault', '/profile#autonomy', '/profile#account', '/personal/website/settings#project-payments']) {
      const phone = await open(url, { width: 390, height: 844 });
      await phone.locator('.settings-pane.active').waitFor();
      await phone.waitForTimeout(400);
      for (const row of await phone.locator('.settings-pane.active .fold-row:visible > summary').all()) await row.click().catch(() => {});
      const wide = await phone.evaluate(() => [...document.querySelectorAll('.settings-pane.active *')].filter((el) => el.getClientRects().length
        && el.getBoundingClientRect().right > innerWidth + 1 && !el.closest('.mcp-menu, table')).map((el) => el.className || el.tagName).slice(0, 5));
      assert.deepEqual(wide, [], `${url} fits a phone`);
      await shot(phone, `phone-${url.replace(/\W+/g, '-')}`);
      assert.deepEqual(phone.errors, []);
      await phone.context().close();
    }
    console.log('account and vault ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
