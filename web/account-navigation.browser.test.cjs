// Full console, including the two scopes that share the app manager.
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', slug: 'workspace', config: {} };
    const labels = ['Gmail', 'Calendar', 'GitHub', 'Stripe', 'Search Console', 'Cloudflare', 'Firebase', 'Slack'];
    const apps = Array.from({ length: 40 }, (_, i) => ({
      id: 'conn_' + i, organizationId: 'o', ownerId: 'u', projectIds: ['p'],
      label: labels[i < 19 ? 0 : 1 + i % 7], toolkit: i < 19 ? 'gmail' : 'integration',
      createdAt: Date.UTC(2026, 9, i + 1), status: i === 5 ? 'expired' : 'active',
      organizationName: 'Studio', sharing: { visibility: 'private' },
    }));
    const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: 'dark', viewport: { width: 1360, height: 920 } });
    await fakeConsole(context, { project, api(p) {
      if (p === '/api/meta') return { siteName: 'tavya', hosted: true, agent: { provider: 'mock' }, worldProviders: [] };
      if (p === '/api/organizations') return [{ id: 'o', name: 'Studio', slug: 'org', features: ['person-browser'] }];
      if (p.endsWith('/onboarding')) return { display: 'hidden', steps: [] };
      if (p === '/api/vault/items') return Array.from({ length: 120 }, (_, i) => ({ id: 'item_' + i, label: 'Login ' + i, type: 'login', domains: [], tags: [] }));
      if (p === '/api/session') return { authenticated: true, user: { id: 'u', name: 'Alex Morgan', email: 'alex@example.test', emailVerified: true } };
      if (p === '/api/user/github-accounts') return { accounts: [{ id: '1', login: 'alexmorgan', active: true }, { id: '2', login: 'studio-workspace' }] };
      if (p === '/api/user/app-grants') return { grants: [], levels: [] };
      if (p === '/api/user/connections' || p === '/api/connections') return apps;
      if (p === '/api/mcp') return [{ id: 'mcp_1', label: 'Drive', connected: true, enabled: true, canManage: false }];
      if (p === '/api/cards') return [
        { id: 'demo', label: 'Studio', last4: '4242', status: 'active', scope: 'organization', cap: 50000, remaining: 27000, currency: 'usd', provider: 'vault-card', mayEdit: true, mayRaiseLimit: true, mayRevoke: true },
        { id: 'prev', label: 'Travel', last4: '1234', status: 'canceled', scope: 'organization', cap: 35000, remaining: 0, currency: 'usd', provider: 'vault-card' },
      ];
    } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const shot = async name => {
      if (!process.env.SETTINGS_SHOTS) return;
      await page.waitForTimeout(350);
      await page.screenshot({ path: process.env.SETTINGS_SHOTS + '/' + name + '.png', fullPage: true });
    };
    const cdp = await context.newCDPSession(page);
    const phone = async enabled => {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled });
      await page.setViewportSize(enabled ? { width: 375, height: 1000 } : { width: 1360, height: 920 });
    };
    const go = path => page.goto('http://console.test' + path);
    const fits = async () => assert.ok(await page.locator('.main').evaluate(el => el.scrollWidth <= el.clientWidth), page.url());
    await go('/profile');
    await page.locator('.github-use').waitFor();
    assert.equal(await page.locator('.profile-page .settings-pane.active').count(), 1);
    assert.ok(await page.locator('#notifications').isHidden());
    await shot('account');
    await page.locator('.settings-nav a[href="#apps"]').click();
    await page.locator('.personal-apps summary').first().waitFor();
    await shot('account-apps');
    await page.locator('.personal-apps summary').first().click();
    await page.locator('.personal-apps .personal-row[data-pa="conn_5"]').waitFor();
    assert.ok(await page.locator('#profile-github').isHidden());
    await page.reload();
    await page.locator('.personal-apps summary').first().click();
    await page.locator('.personal-apps .personal-row[data-pa="conn_5"]').waitFor();
    await go('/profile#autonomy');
    await page.locator('#profile-autonomy').waitFor();
    await phone(true);
    await page.getByLabel('Profile section', { exact: true }).selectOption('account');
    await page.locator('.github-use').waitFor();
    await fits();
    await shot('account-phone');
    for (const scope of ['project', 'settings']) {
      await phone(false);
      await go('/org/' + (scope === 'project' ? 'workspace/' : '') + 'settings#' + scope + '-payments');
      await page.locator('#vault-manage-open').waitFor();
      await shot(scope + '-vault');
      await page.locator('.vault-nav a[href="#saved-cards"]').click();
      await page.locator('.cards-list [data-fund]').waitFor();
      await shot(scope + '-cards');
      await page.locator('.vault-nav a[href="#' + scope + '-connections"]').click();
      const list = page.locator('.connected-app-list');
      await list.locator('summary').first().waitFor();
      assert.equal(await list.locator('summary').count(), labels.length + 1);
      assert.equal(await list.locator('[data-manage]:visible').count(), 0);
      assert.match(await list.locator('summary').first().innerText(), /Gmail.*1.*sign.in/is);
      assert.ok(await page.locator('.cards-list').isHidden());
      const filter = page.getByLabel('Filter connections');
      await filter.fill('drive');
      assert.equal(await list.locator('summary:visible').count(), 1);
      await filter.clear();
      await shot(scope);
      await list.locator('summary').first().click();
      assert.equal(await list.locator('[data-manage]:visible').count(), 19);
      const expired = list.locator('[data-connection="conn_5"]');
      await expired.locator('[data-reconnect]').waitFor();
      await expired.locator('[data-manage]').click();
      await page.locator('.connector-close').click();
      await phone(true);
      await fits();
      await list.locator('summary').first().click();
      await list.locator('summary', { hasText: 'Drive' }).click();
      assert.equal(await list.locator('[data-native-disconnect]').count(), 0);
      assert.ok(await page.locator('.settings-nav > a:visible').evaluateAll(links =>
        links.every(link => link.scrollWidth <= link.clientWidth)), 'section labels never overlap on touch screens');
      await shot(scope + '-phone');
      await page.locator('.settings-search .rail-search-box').click();
      await page.fill('#settings-search', 'Saved cards');
      await page.keyboard.press('Enter');
      await page.locator('#saved-cards').waitFor();
      assert.match(page.url(), /#saved-cards$/);
      await page.reload();
      await page.locator('#saved-cards').waitFor();
      const active = page.locator('.settings-nav > .active');
      assert.ok(await active.evaluate(el => el.getBoundingClientRect().right <= innerWidth), 'active section fits on phone');
      await page.locator('.vault-nav a[href="#vault-card"]').click();
      await page.locator('.vault-risk a').click();
      await list.locator('summary').first().waitFor();
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
