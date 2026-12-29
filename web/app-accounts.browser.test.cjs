// Real browser regression: the apps holding several accounts (wiki features/apps-multi-account).
// The profile entry opens a menu of the shell's accounts (✓ on this one, the others' For-me
// counts, a signed-out one says "Sign in again", Add account, Profile); choosing one asks
// the shell to show it; a link from outside opens in the account the shell found can see it,
// asks "Open as" when several can, and says so when none can; a phone's push registration
// sits beside the other accounts' and signing out of one account leaves the phone's token.
// Run: node web/app-accounts.browser.test.cjs
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const posted = [];
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://accounts.test') return route.abort();
      const p = url.pathname;
      if (p.startsWith('/api/')) {
        if (p === '/api/user/push-subscriptions' && route.request().method() === 'POST') {
          posted.push(JSON.parse(route.request().postData()));
          return route.fulfill({ json: { id: 'push_1', kind: 'fcm', platform: 'android' } });
        }
        return route.fulfill({ json: {} });
      }
      const file = path.join(root, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, `window.accountsTest = { S, railProfileHtml, wireAccountMenu, loadAppAccounts,
        openLinkInAccount, noAccountView, saveNativePushToken, disableNativePush, announceAppAccount, wireAppAccounts };`);
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    // The shell: a phone app (Capacitor) with TavyaAccounts holding three accounts, one of them signed out.
    await page.addInitScript({ content: `
      window.__calls = [];
      window.__route = {};
      const state = { here: 'u_ada', active: 'u_ada', canAdd: true, accounts: [
        { id: 'u_ada', name: 'Ada Lovelace', email: 'ada@acme.test', forMe: 2 },
        { id: 'u_nisada', name: 'Niṣāda', email: 'nisada@studio.test', forMe: 3 },
        { id: 'u_grace', name: 'Grace', email: 'grace@example.test', signedOut: true, forMe: 9 }] };
      window.__state = state;
      const call = (name) => async (args) => { window.__calls.push([name, args ?? null]); return name === 'list' ? state : name === 'route' ? window.__route : name === 'here' ? {} : undefined; };
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: (name) => ['TavyaAccounts', 'PushNotifications'].includes(name),
        Plugins: { TavyaAccounts: { list: call('list'), use: call('use'), add: call('add'), cancelAdd: call('cancelAdd'), remove: call('remove'), here: call('here'),
          route: call('route'),
          // As Capacitor's native bridge does: a plain handle, not a promise.
          addListener: (eventName, callback) => { window.__calls.push(['addListener', eventName]); window.__accountsListener = callback; return { remove: async () => {} }; } },
          PushNotifications: { unregister: call('unregister') } } };` });
    await page.goto('http://accounts.test/');
    await page.waitForFunction(() => window.accountsTest);
    await page.evaluate(async () => {
      const t = window.accountsTest;
      t.S.user = { id: 'u_ada', name: 'Ada Lovelace', email: 'ada@acme.test' };
      document.querySelector('#app').innerHTML = '<nav class="rail" style="position:relative;height:760px;width:240px"><div class="rail-person" style="position:absolute;bottom:0;width:100%"></div></nav><main id="main"></main>';
      await t.wireAppAccounts();
      await t.loadAppAccounts();
      document.querySelector('.rail-person').innerHTML = t.railProfileHtml();
      t.wireAccountMenu();
    });
    // The shell's changes reach the menu (wired at boot, as the phone's bridge answers it).
    assert.deepEqual(await page.evaluate(() => window.__calls.filter(([name]) => name === 'addListener')), [['addListener', 'accounts']]);

    // The entry: a menu button, with what waits in the other accounts that are signed in (3, not Grace's 9).
    const entry = page.locator('#rail-profile');
    assert.equal(await entry.getAttribute('aria-haspopup'), 'menu');
    assert.equal((await page.locator('.account-others').textContent()).trim(), '3');
    await entry.click();
    const menu = page.locator('#account-menu');
    assert.equal(await menu.isVisible(), true);
    assert.equal(await entry.getAttribute('aria-expanded'), 'true');
    const rows = menu.locator('.account-row');
    assert.equal(await rows.count(), 3);
    assert.equal(await rows.nth(0).getAttribute('aria-checked'), 'true');
    assert.match(await rows.nth(1).textContent(), /Niṣāda\s*nisada@studio\.test\s*3/);
    assert.match(await rows.nth(2).textContent(), /Grace\s*Sign in again/);
    assert.equal(await rows.nth(2).getAttribute('title'), 'grace@example.test was signed out');
    assert.equal(await menu.locator('[data-add-account]').getAttribute('title'), 'Stay signed in to this one too');
    assert.equal(await menu.getByRole('menuitem', { name: 'Profile' }).count(), 1);
    // No words beyond the names: explanations are tooltips.
    assert.equal(await menu.locator('p').count(), 0);

    // Choosing another account asks the shell to show it; the menu closes.
    await rows.nth(1).click();
    assert.equal(await menu.isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.__calls.filter(([name]) => name === 'use')), [['use', { id: 'u_nisada' }]]);
    // Escape closes it too; choosing this account asks nothing.
    await entry.click();
    await page.keyboard.press('Escape');
    assert.equal(await menu.isVisible(), false);
    await entry.click();
    await rows.nth(0).click();
    assert.equal(await page.evaluate(() => window.__calls.filter(([name]) => name === 'use').length), 1);
    // Add account.
    await entry.click();
    await menu.locator('[data-add-account]').click();
    assert.equal(await page.evaluate(() => window.__calls.filter(([name]) => name === 'add').length), 1);
    // A device that cannot hold another: disabled, with the reason as its tooltip.
    await page.evaluate(async () => { window.__state.canAdd = false; window.__state.addHint = 'Update iOS to 17 to add accounts'; await window.accountsTest.loadAppAccounts(); });
    await entry.click();
    assert.equal(await menu.locator('.account-action[aria-disabled="true"]').getAttribute('title'), 'Update iOS to 17 to add accounts');
    await page.keyboard.press('Escape');

    // Links: opened in the account the shell found (read first); here when it is this one.
    const link = async (answer, as) => page.evaluate(async ([answer, as]) => {
      window.__route = answer; window.__calls.length = 0;
      await window.accountsTest.openLinkInAccount('/studio/launch/tasks/12', as);
      return { calls: window.__calls, path: location.pathname, tab: window.accountsTest.S.tab };
    }, [answer, as]);
    const other = await link({ id: 'u_nisada' }, 'u_nisada');
    assert.deepEqual(other.calls, [['route', { path: '/studio/launch/tasks/12', as: 'u_nisada' }], ['use', { id: 'u_nisada', path: '/studio/launch/tasks/12' }]]);
    // Several can: "Open as" lists them; picking one moves the link there.
    await link({ choose: ['u_ada', 'u_nisada'] });
    const dialog = page.locator('.account-choose-dialog');
    assert.equal(await dialog.locator('h2').textContent(), 'Open as');
    assert.equal(await dialog.locator('.account-row').count(), 2);
    await dialog.locator('[data-account="u_nisada"]').click();
    assert.equal(await dialog.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__calls.at(-1)), ['use', { id: 'u_nisada', path: '/studio/launch/tasks/12' }]);
    // None can: the page says so, names the accounts signed in here (never the owner), and offers Add account.
    const html = await page.evaluate(() => window.accountsTest.noAccountView());
    assert.match(html, /None of your accounts can see this/);
    assert.match(html, /Signed in here: Ada Lovelace, Niṣāda\./);
    assert.doesNotMatch(html, /Grace/);

    // Push: this account's row sits beside the others' for the phone's one token, and signing out of
    // this account removes only its row, leaving the token the other accounts use.
    await page.evaluate(() => window.accountsTest.saveNativePushToken('f'.repeat(40)));
    assert.equal(posted.at(-1).alongside, true);
    assert.equal(posted.at(-1).kind, 'fcm');
    await page.evaluate(async () => { window.__calls.length = 0; await window.accountsTest.disableNativePush({ signOut: true }); });
    assert.deepEqual(await page.evaluate(() => window.__calls.filter(([name]) => name === 'unregister')), []);

    assert.deepEqual(errors, []);
    console.log('app accounts: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
