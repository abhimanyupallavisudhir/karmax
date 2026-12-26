// Profile → Vault & payments (wiki features/personal-items): a person's own logins
// and keys, each a row that folds open to who sees it (whether tasks ask and who
// decides are Profile → Autonomy's, wiki features/autonomy) and the people answered
// "Always for …"; and, in Autonomy, the Authorizer deciding for them per organization.
// Run: node web/profile-personal.browser.test.cjs   (PERSONAL_SCREENSHOTS=<dir> also saves a screenshot)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const browser = await launch();
  const shots = process.env.PERSONAL_SCREENSHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
    let items = [
      { id: 'vi1', type: 'login', label: 'GitHub', domains: ['github.com'], username: 'ada', fields: ['password'], ownerUserId: 'u',
        sharing: { visibility: 'organization', ownTasks: 'allow', decides: 'me', people: { u2: 'use' } }, peopleNames: { u2: 'Jane' } },
      { id: 'vi2', type: 'api-key', label: 'OpenAI key', domains: ['api.openai.com'], fields: ['apiKey'], ownerUserId: 'u',
        sharing: { visibility: 'private', ownTasks: 'ask', decides: 'avatar' } },
    ];
    const posts = [];
    let avatarPut;
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
    await fakeConsole(context, { project, async api(p, request) {
      if (p === '/api/user/vault/items' && request.method() === 'POST') {
        const body = JSON.parse(request.postData());
        posts.push(body);
        items = items.map((item) => item.id === body.id ? { ...item, sharing: { ...item.sharing, ...body.sharing } } : item);
        return items.find((item) => item.id === body.id);
      }
      if (p === '/api/user/vault/items') return items;
      if (p === '/api/user/personal-avatars' && request.method() === 'PUT') { avatarPut = JSON.parse(request.postData()); return { ok: true }; }
      if (p === '/api/user/personal-avatars') return { organizations: [
        { organizationId: 'o', name: 'Acme', avatarId: 'tA', candidates: [{ id: 'tA', name: 'My reviewer', num: 7 }] },
        { organizationId: 'o2', name: 'Side project', candidates: [] },
      ] };
      if (p === '/api/user/app-grants') return { grants: [], levels: [] };
      // The other sections, so the screenshot shows the whole card.
      if (p === '/api/user/cards') return [{ id: 'c1', label: 'Visa', cap: 5000, spent: 1250, remaining: 3750, currency: 'usd', last4: '4242',
        sharing: { visibility: 'organization', ownTasks: 'allow', decides: 'me' } }];
      if (p === '/api/user/connections') return [{ id: 'sc1', label: 'Gmail', toolkit: 'gmail', status: 'active', organizationId: 'o', organizationName: 'Acme',
        sharing: { visibility: 'private', ownTasks: 'allow', decides: 'me' } }];
      if (p === '/api/user/password-managers') return [{ id: 'pm1', kind: '1password', label: '1Password', createdAt: Date.UTC(2026, 11, 3) }];
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.stack); });
    await page.goto('http://console.test/profile#vault');
    const card = page.locator('.profile-page');
    await card.locator('.personal-row').first().waitFor();

    // One row per item, its sites and username beside its name; Jane answered "Always".
    assert.deepEqual(await card.locator('.personal-items .personal-row .personal-name').allTextContents(), ['GitHub', 'OpenAI key']);
    const github = card.locator('.personal-row[data-pi="vi1"]');
    assert.match(await github.textContent(), /github\.com · ada/);
    assert.match(await github.locator('summary').innerText(), /Visible to my organizations/, 'who sees it shows without opening it');
    await github.locator('summary').click();
    assert.equal(await github.locator('.personal-people .chip').innerText().then((t) => t.replace('×', '').trim()), 'Jane');
    // Each item's sharing is only who sees it (whether tasks ask, and who decides, is Profile → Autonomy's).
    const openai = card.locator('.personal-row[data-pi="vi2"]');
    assert.equal(await openai.locator('select[data-sharing="visibility"]').inputValue(), 'private');
    assert.equal(await card.locator('select[data-sharing="ownTasks"], select[data-sharing="decides"]').count(), 0);
    // Explanations live in tooltips, not on the page.
    assert.ok((await github.locator('select[data-sharing="visibility"]').getAttribute('title')).length > 20, 'the visibility select explains itself on hover');

    if (shots) await page.screenshot({ path: path.join(shots, 'profile-vault.png') });

    // Changing a select saves only that part of the sharing, and leaves the item open.
    await github.locator('select[data-sharing="visibility"]').selectOption('private');
    await page.waitForFunction(() => document.querySelector('.personal-row[data-pi="vi1"] .fold-value')?.textContent.trim() === 'Only my tasks');
    assert.deepEqual(posts.at(-1), { id: 'vi1', sharing: { visibility: 'private' } });
    assert.ok(await github.locator('select[data-sharing="visibility"]').isVisible(), 'still open');

    // Autonomy: the Authorizer per organization; none of one's own yet says so.
    await page.locator('.settings-nav a[href="#autonomy"]').click();
    const avatars = card.locator('.personal-authorizers');
    await avatars.locator('select[data-avatar-org="o"]').waitFor();
    assert.equal(await avatars.locator('select[data-avatar-org="o"]').inputValue(), 'tA');
    assert.match(await avatars.textContent(), /Side project[\s\S]*None yet/);

    if (shots) await page.screenshot({ path: path.join(shots, 'profile-autonomy.png') });
    // Choosing "None: ask me" clears the Authorizer.
    await avatars.locator('select[data-avatar-org="o"]').selectOption('');
    await page.waitForFunction(() => true);
    for (let i = 0; i < 50 && !avatarPut; i++) await page.waitForTimeout(20);
    assert.deepEqual(avatarPut, { organizationId: 'o', avatarId: null });

    assert.deepEqual(errors, []);
    await context.close();
    console.log('profile personal ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
