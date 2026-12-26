// Settings search: one field at the top of every settings rail finds panes,
// cards and single settings in every pane (labels, ⓘ text, data-search words),
// jumps to the one picked and flashes it, and never lists what the person
// cannot see. The index is read from the rendered settings, so a setting added
// to a template is searchable with no other change: this test serves app.js
// with one such setting added and finds it.
// Full shell on fake /api + WS. Run: node web/settings-search.browser.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

// A new setting, as a developer would add it to the organization template — in
// a pane other than the one that opens first — plus one its viewer may not see.
const ANCHOR = '<div id="organization-conversation-sharing">';
const ADDED = `<div class="setting-row"><span class="setting-label">Quokka mode \${policyTip('Lets wombats approve deployments')}</span></div>
      <div class="setting-row" data-settings-access="organization" hidden><span class="setting-label">Quokka override</span></div>
      `;

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const errors = [];
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.equal(app.split(ANCHOR).length, 2, 'the organization template still has the anchor this test adds a setting at');
  const served = app.replace(ANCHOR, ADDED + ANCHOR);
  async function openConsole(viewport) {
    const context = await browser.newContext({ serviceWorkers: 'block', ...viewport });
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    await context.routeWebSocket('**/ws*', () => {});
    await context.route('http://console.test/**', async (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: served });
      if (!p.startsWith('/api/')) {
        const file = /^\/[\w-]+\.js$|^\/styles\.css$/.test(p) && fs.existsSync(path.join(__dirname, p)) ? p.slice(1) : 'index.html';
        return route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', body: fs.readFileSync(path.join(__dirname, file), 'utf8') });
      }
      let data = [];
      if (p === '/api/meta') data = { siteName: 'Fixture', hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
      else if (p === '/api/launch') data = {};
      else if (p === '/api/session') data = { authenticated: true, user: { id: 'u', name: 'Tester', email: 'tester@example.com' } };
      else if (p === '/api/settings/installation') data = { canManage: false };
      else if (p === '/api/organizations') data = [{ id: 'o', name: 'Organization', slug: 'org' }];
      else if (p === '/api/user/default-organization') data = { organizationId: 'o' };
      else if (p === '/api/projects') data = [project];
      else if (p === '/api/projects/p') data = project;
      else if (p === '/api/schema') data = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }] }];
      else if (p === '/api/contributions') data = { slots: [], commands: [], events: [] };
      else if (p === '/api/models') data = { providers: [] };
      else if (p.endsWith('/defaults') || p.startsWith('/api/defaults/')) data = { effective: {}, inherited: {} };
      else if (p === '/api/projects/p/search') data = { tasks: [], total: 0 };
      else if (p === '/api/organizations/o/members') data = [{ userId: 'u', user: { id: 'u', name: 'Tester' }, profileId: 'owner' }];
      else if (p === '/api/organizations/o/roles') data = { canCreate: true, profiles: [], capabilityGroups: [], creatableCapabilities: [] };
      else if (p === '/api/organizations/o/github/app') data = { configured: true, userAuthorized: true };
      else if (p === '/api/organizations/o/github/identity') data = { profile: null };
      else if (p === '/api/organizations/o/execution-policy') data = { worldProvider: 'worktree', resources: { cpu: 2, memoryMb: 2048 }, network: { unrestricted: true } };
      else if (/\/(entitlements|usage|usage-policy|identity-policy)$/.test(p)) data = null;
      else if (p.endsWith('/payments/providers')) data = { providers: [], active: null };
      else if (p.endsWith('/conversation-sharing')) data = { enabled: false, canManage: true };
      else if (p.endsWith('/avatars')) data = { avatars: [], availability: { enabled: false } };
      else if (p.endsWith('/onboarding')) data = { display: 'hidden', steps: [] };
      else if (p === '/api/user/app-grants') data = { grants: [], levels: [] };
      return route.fulfill({ json: data });
    });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    return { context, page };
  }
  const results = (page) => page.$$eval('.settings-search-result', (rows) => rows.map((row) => ({
    label: row.querySelector('.ssr-label').textContent, path: row.querySelector('.ssr-path')?.textContent || '', href: row.getAttribute('href') })));
  const search = async (page, query) => { await page.fill('#settings-search', query); return results(page); };
  const activePane = (page) => page.evaluate(() => document.querySelector('.settings-pane.active')?.dataset.pane);

  try {
    const { context, page } = await openConsole({ viewport: { width: 1280, height: 860 } });
    await page.goto('http://console.test/org/settings');
    await page.waitForSelector('#settings-search');
    await page.waitForFunction(() => document.querySelector('.settings-pane.active') && !/Loading/.test(document.querySelector('#organization-roles')?.textContent || 'Loading'));
    assert.equal(await activePane(page), 'settings-plan', 'the first pane opens');

    // `/` focuses the field on a settings page instead of leaving for the task list.
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-search', '/ focuses settings search');
    assert.match(page.url(), /\/org\/settings/, '/ stays on the settings page');

    // A setting added to a template is found by its label and its ⓘ, from another pane.
    let found = await search(page, 'quokka');
    assert.deepEqual(found.map((row) => row.label), ['Quokka mode'], 'the new setting is found; the hidden one is not');
    assert.equal(found[0].path, 'People & authorization', 'a result names where it is');
    assert.ok(await page.locator('.settings-nav > a[href="#settings-plan"]').isHidden(), 'results take the rail links’ place');
    found = await search(page, 'wombats');
    assert.deepEqual(found.map((row) => row.label), ['Quokka mode'], 'tooltip text is searched');

    // Picking it opens its pane, scrolls to it and flashes it.
    await search(page, 'quokka');
    await page.keyboard.press('Enter');
    assert.equal(await activePane(page), 'settings-people');
    const hit = page.locator('.setting-row.settings-hit');
    await hit.waitFor();
    assert.match(await hit.innerText(), /Quokka mode/);
    assert.ok(await hit.evaluate((row) => { const box = row.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; }), 'the picked setting is in view');
    assert.match(page.url(), /#settings-people$/, 'the URL names where it went');

    // Card titles and synonyms; arrows choose, Escape clears.
    found = await search(page, 'computers');
    assert.equal(found[0].label, 'Computers');
    assert.equal(found[0].href, '#settings-computers', 'a card with an anchor links to it');
    found = await search(page, 'model');
    assert.ok(found.some((row) => row.label === 'Task defaults'), '"model" finds Task defaults');
    found = await search(page, 'people');
    assert.equal(found[0].label, 'People & authorization', 'a pane ranks first for its own name');
    assert.ok(!found.some((row) => row.label === 'Name visibility'), 'a setting does not match by its pane’s name alone');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await activePane(page), found[1].href === '#settings-plan' ? 'settings-plan' : 'settings-people', 'ArrowDown picks the second result');
    await page.focus('#settings-search');
    await page.keyboard.press('Escape');
    assert.equal(await page.inputValue('#settings-search'), '', 'Escape clears the query');
    assert.ok(await page.locator('.settings-nav > a[href="#settings-plan"]').isVisible(), 'the rail comes back');

    // Permissions: settings this person's authorization hides are not offered.
    found = await search(page, 'sign-on');
    assert.deepEqual(found, [], 'single sign-on is hidden from a non-editor and not found');
    assert.equal(await page.locator('.settings-search-empty').innerText(), 'No matches');
    await page.fill('#settings-search', '');

    // Deep links keep working.
    await page.goto('http://console.test/org/settings#settings-computers');
    await page.waitForSelector('#settings-search');
    assert.equal(await activePane(page), 'settings-code', 'a deep link to a card opens its pane');

    // Project settings: the same field, its project-section headings and their search words.
    await page.goto('http://console.test/org/workspace/settings');
    await page.waitForSelector('#settings-search');
    found = await search(page, 'env');
    assert.deepEqual(found.slice(0, 2).map((row) => row.label), ['Environment', 'Secrets'], '"env" finds Environment, then Secrets');
    await page.locator('.settings-search-result', { hasText: 'Secrets' }).click();
    assert.equal(await activePane(page), 'project');
    assert.match(page.url(), /#project-secrets$/);
    await page.locator('#project-secrets.settings-hit').waitFor();

    // Profile searches across panes and restores its section links on selection.
    await page.goto('http://console.test/profile');
    await page.waitForSelector('#settings-search');
    found = await search(page, 'theme');
    assert.deepEqual(found.map((row) => [row.label, row.path]), [['Theme', 'Preferences']]);
    await page.keyboard.press('Enter');
    await page.locator('.setting-row.settings-hit', { hasText: 'Theme' }).waitFor();
    assert.equal(await activePane(page), 'preferences');
    assert.ok(await page.locator('#settings-search-results').isHidden(), 'the list closes after a pick');
    await context.close();

    // A phone: the field is a magnifier pinned at the start of the rail until used.
    const phone = await openConsole({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    await phone.page.goto('http://console.test/org/settings');
    await phone.page.waitForSelector('.settings-search');
    const width = () => phone.page.locator('.settings-search').evaluate((box) => box.getBoundingClientRect().width);
    assert.ok(await width() < 50, 'compact until used');
    await phone.page.locator('.settings-search .rail-search-box').tap(); // the magnifier
    assert.equal(await phone.page.evaluate(() => document.activeElement?.id), 'settings-search');
    await phone.page.waitForFunction(() => document.querySelector('.settings-search').getBoundingClientRect().width > 300); // the rail’s width while searching
    await phone.page.fill('#settings-search', 'computers');
    await phone.page.locator('.settings-search-result', { hasText: 'Computers' }).first().tap();
    assert.equal(await activePane(phone.page), 'settings-code');
    assert.ok(await phone.page.locator('#settings-search-results').isHidden(), 'the list closes after a pick');
    await phone.page.locator('.settings-hit').waitFor();
    await phone.page.waitForTimeout(250); // the field's shrink
    assert.ok(await phone.page.locator('.settings-nav a.active').evaluate((link) => { const nav = link.closest('.settings-nav'), box = link.getBoundingClientRect();
      return box.left >= nav.querySelector('.settings-search').getBoundingClientRect().right && box.right <= nav.getBoundingClientRect().right; }),
      'the rail scrolls to the pane it opened, clear of the magnifier');
    await phone.context.close();

    assert.deepEqual(errors, []);
    console.log('settings search: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
