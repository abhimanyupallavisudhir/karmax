// Password managers linked live (wiki features/personal-items § Password
// managers): Profile → Personal lists the linked managers with Link 1Password /
// Link Bitwarden (the token a secret field, what each needs in a tip), and
// "Add from <manager>" picks a remote item by its metadata to reference. The
// Passwords page offers the same for the organization's managers.
// Run: node web/password-managers.browser.test.cjs [screenshot-dir]
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const shots = process.argv[2];
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    const posts = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => { void dialog.accept(); });
    const links = { user: [], vault: [{ id: 'pm_org', kind: 'bitwarden', label: 'Team Bitwarden', owner: { kind: 'organization', organizationId: 'org_personal' }, createdAt: 1, canManage: true }] };
    const items = { user: [], vault: [] };
    const remote = [
      { ref: 'op://vault-shared/item-github', title: 'GitHub', type: 'login', vault: 'Shared with tavya', websites: ['github.com'] },
      { ref: 'op://vault-shared/item-stripe', title: 'Stripe live key', type: 'api-key', vault: 'Shared with tavya' },
    ];
    await page.route('http://pm.test/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const json = (body, status = 200) => route.fulfill({ status, body: JSON.stringify(body), contentType: 'application/json' });
      const p = url.pathname;
      const which = p.startsWith('/api/user/') ? 'user' : 'vault';
      if (p.startsWith('/api/')) {
        const body = request.postData() ? JSON.parse(request.postData()) : undefined;
        if (request.method() === 'POST') posts.push({ path: p, search: url.search, body });
        if (p.endsWith('/password-managers')) {
          if (request.method() === 'POST') {
            if (!body.token.startsWith('ops_')) return json({ error: '1Password did not accept that token' }, 400);
            const link = { id: `pm_${links[which].length + 1}`, kind: body.kind, label: body.label || '1Password', owner: { kind: 'person', userId: 'u' }, createdAt: 2 };
            links[which].push(link);
            return json(link);
          }
          // As GET /api/vault/password-managers says of each (the console reads it fail-closed).
          return json(links[which].map((link) => ({ canManage: true, ...link })));
        }
        if (/\/password-managers\/[^/]+\/items$/.test(p)) {
          const q = (url.searchParams.get('query') || '').toLowerCase();
          return json(remote.filter((item) => item.title.toLowerCase().includes(q)));
        }
        if (/\/password-managers\/[^/]+$/.test(p) && request.method() === 'DELETE') {
          const id = p.split('/').pop();
          links[which] = links[which].filter((link) => link.id !== id);
          const removed = items[which].filter((item) => item.reference?.managerId === id).length;
          items[which] = items[which].filter((item) => item.reference?.managerId !== id);
          return json({ deleted: true, removedItems: removed });
        }
        if (p.endsWith('/vault/items')) {
          if (request.method() === 'POST') {
            const picked = remote.find((item) => item.ref === body.reference.ref);
            const item = { id: `vi_${posts.length}`, type: picked.type, label: picked.title, domains: picked.websites, fields: ['password'],
              reference: body.reference, sharing: { visibility: 'organization', ownTasks: 'allow', decides: 'me' }, policy: { use: 'auto', reveal: 'ask' } };
            items[which].push(item);
            return json(item);
          }
          return json(items[which].map((item) => ({ canManage: true, canReveal: true, ...item })));
        }
        if (p === '/api/user/personal-avatars') return json({ organizations: [] });
        return json([]);
      }
      const file = path.join(__dirname, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file)) return route.abort();
      let text = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') text = text.replace(/^boot\(\)\.catch\(.*$/m, `
        S.organizationId = 'org_personal';
        S.user = { id: 'u', name: 'Ada' };
        document.querySelector('#app').innerHTML = '<main style="padding:16px;max-width:860px">' + '<div id="profile-personal">' + personalPanes().find(([id]) => id === 'personal')[2] + '</div>' + passwordsCard() + '</main>';
        wirePersonalCard();
        void wireVaultCards('org_personal');
      `);
      return route.fulfill({ body: text, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('http://pm.test/');
    const personal = page.locator('#profile-personal .personal-managers');
    await personal.getByRole('button', { name: 'Link 1Password' }).waitFor();

    // What each needs is said in a tip, not on the page.
    const tips = await personal.locator('.manager-link-row .info-dot').evaluateAll((dots) => dots.map((dot) => dot.getAttribute('title')));
    assert.match(tips[0], /service account .*only the vaults/i);
    assert.match(tips[1], /Secrets Manager.*machine account.*access token.*organization ID/i);
    assert.ok(!(await personal.innerText()).includes('service account'), 'no explanation outside the tips');

    // Link 1Password: the token is a secret field; a wrong one says so.
    await personal.getByRole('button', { name: 'Link 1Password' }).click();
    const token = personal.locator('.pm-token');
    assert.equal(await token.getAttribute('type'), 'password');
    await token.fill('not-a-token');
    await personal.getByRole('button', { name: 'Link', exact: true }).click();
    await page.locator('.toast', { hasText: 'did not accept that token' }).waitFor();
    await token.fill('ops_secret_token');
    await personal.getByRole('button', { name: 'Link', exact: true }).click();
    await personal.getByRole('button', { name: 'Add from 1Password…' }).waitFor();
    assert.deepEqual(posts.at(-1), { path: '/api/user/password-managers', search: '', body: { kind: '1password', token: 'ops_secret_token' } });

    // Bitwarden asks for the organization ID and region too.
    await personal.getByRole('button', { name: 'Link Bitwarden' }).click();
    assert.equal(await personal.locator('.pm-org').count(), 1);
    assert.equal(await personal.locator('.pm-region option').count(), 2);
    await personal.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await personal.locator('.pm-token').count(), 0);
    if (shots) await page.locator('#profile-personal').screenshot({ path: path.join(shots, 'personal-password-managers.png') });

    // Add from 1Password: search its items by metadata, add one.
    await personal.getByRole('button', { name: 'Add from 1Password…' }).click();
    const picker = page.locator('.manager-picker');
    await picker.getByText('Stripe live key').waitFor();
    await picker.locator('.pm-query').fill('git');
    await picker.getByText('Stripe live key').waitFor({ state: 'detached' });
    assert.match(await picker.innerText(), /GitHub[\s\S]*Shared with tavya · github\.com/);
    if (shots) await picker.screenshot({ path: path.join(shots, 'add-from-1password.png') });
    await picker.getByRole('button', { name: 'Add', exact: true }).click();
    await picker.getByRole('button', { name: 'Added' }).waitFor();
    assert.deepEqual(posts.at(-1), { path: '/api/user/vault/items', search: '', body: { reference: { managerId: 'pm_1', ref: 'op://vault-shared/item-github' } } });
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'detached' });
    await page.locator('#profile-personal .personal-items').getByText('GitHub', { exact: true }).waitFor();

    // The Passwords page: the organization's managers, references made as the organization's.
    const vault = page.locator('#vault-card .vault-managers');
    await vault.getByText('Team Bitwarden').waitFor();
    await vault.getByRole('button', { name: 'Add from Bitwarden…' }).click();
    await picker.getByRole('button', { name: 'Add', exact: true }).first().click();
    await picker.getByRole('button', { name: 'Added' }).waitFor();
    assert.deepEqual(posts.at(-1), { path: '/api/vault/items', search: '?organizationId=org_personal',
      body: { reference: { managerId: 'pm_org', ref: 'op://vault-shared/item-github' }, ownerProjectId: null } });
    await page.keyboard.press('Escape');
    if (shots) await page.locator('#vault-card').screenshot({ path: path.join(shots, 'passwords-page-managers.png') });

    // Unlink: its items go too.
    await personal.getByRole('button', { name: 'Unlink 1Password' }).click();
    await page.locator('.toast', { hasText: '1 item removed' }).waitFor();
    await personal.getByText('None linked').waitFor();
    assert.deepEqual(errors, []);
    console.log('password managers: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
