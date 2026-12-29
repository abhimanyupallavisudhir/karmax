// A bank login's named fields on the Vault page (wiki features/blind-use § Bank sign-ins): the row shows their names,
// never a value; Fields adds one (secret by default), flips Secret, copies a value only through Reveal, and names the
// card the login signs in with — each a POST of just that change.
// Run: node web/vault-fields.browser.test.cjs [screenshot.png]
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const items = [
  { id: 'vi_bank', type: 'login', label: 'Northwind Bank', username: '20481357', domains: ['northwind.example'], fields: ['password'],
    named: [{ name: 'PIN', secret: true }, { name: 'Customer number', secret: false }], policy: { use: 'auto', reveal: 'ask' } },
  { id: 'vi_key', type: 'api-key', label: 'OpenAI', envVar: 'OPENAI_API_KEY', fields: ['secret'], policy: { use: 'auto', reveal: 'ask' } },
];
const cards = [{ id: 'card_1', scope: 'organization', label: 'Company Visa', last4: '4242', status: 'active' },
  { id: 'card_me', scope: 'user', label: 'Someone’s own', last4: '1111', status: 'active' }];

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => dialog.accept());
    const posts = [], reveals = [];
    await page.route('http://vfields.test/**', (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/api/vault/items' && request.method() === 'POST') {
        const body = request.postDataJSON();
        posts.push(body);
        const item = items.find((candidate) => candidate.id === body.id);
        for (const field of body.named || []) {
          const at = item.named.findIndex((candidate) => candidate.name.toLowerCase() === field.name.toLowerCase());
          if (field.remove) item.named.splice(at, 1);
          else if (at < 0) item.named.push({ name: field.name, secret: field.secret ?? true });
          else if (field.secret !== undefined) item.named[at].secret = field.secret;
        }
        if ('card' in body) item.card = body.card || undefined;
        return route.fulfill({ json: { item } });
      }
      if (pathname === '/api/vault/items') return route.fulfill({ json: items.map((item) => ({ canManage: true, canReveal: true, ...item })) });
      const reveal = pathname.match(/^\/api\/vault\/items\/([^/]+)\/reveal$/);
      if (reveal) { reveals.push(request.postDataJSON()); return route.fulfill({ json: { value: '394817' } }); }
      if (pathname === '/api/cards') return route.fulfill({ json: cards });
      if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
      const file = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
      if (!fs.existsSync(file)) return route.abort();
      let body = fs.readFileSync(file, 'utf8');
      if (pathname === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, `
        S.organizationId = 'org_personal';
        document.querySelector('#app').innerHTML = '<main style="padding:16px;max-width:900px">' + passwordsCard() + '</main>';
        wireVaultCards('org_personal'); bindKeys();`);
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    // A test origin is not a secure context: a clipboard of its own, to see what was copied.
    await page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copied = text; } } }); });
    await page.goto('http://vfields.test/');
    await page.locator('#vault-manage-open:not([disabled])').click();
    const manager = page.getByRole('dialog', { name: 'Vault' });
    await manager.waitFor();
    const bank = manager.locator('[data-vi="vi_bank"]');
    // Names on the row, and in the Reveal list; only a login has Fields.
    assert.match(await bank.locator('.vm-fields').innerText(), /^PIN, Customer number$/);
    assert.equal(await manager.locator('[data-vi="vi_key"] [data-vi-fields]').count(), 0);
    await bank.locator('[data-vi-reveal]').click();
    assert.deepEqual(await bank.locator('.vi-reveal-field option').allInnerTexts(), ['password', 'PIN', 'Customer number']);
    await bank.locator('[data-vi-reveal]').click();

    await bank.locator('[data-vi-fields]').click();
    const fields = page.getByRole('dialog', { name: 'Fields of Northwind Bank' });
    await fields.waitFor();
    assert.deepEqual(await fields.locator('.vf-name').allInnerTexts(), ['PIN', 'Customer number']);
    assert.equal(await fields.locator('.vf-row[data-vf="PIN"] .vf-secret').isChecked(), true);
    // Only the organization's cards are offered here.
    assert.deepEqual(await fields.locator('.vf-card option').allInnerTexts(), ['None', 'Company Visa ··4242']);

    // Add one: secret by default.
    await fields.locator('.vf-add-name').fill('Memorable word');
    await fields.locator('.vf-add-value').fill('Kensington');
    await fields.getByRole('button', { name: 'Add' }).click();
    await fields.locator('.vf-row[data-vf="Memorable word"]').waitFor();
    assert.deepEqual(posts.at(-1), { id: 'vi_bank', type: 'login', named: [{ name: 'Memorable word', value: 'Kensington', secret: true }] });
    // Flip Secret off for the customer number: no value sent.
    await fields.locator('.vf-row[data-vf="Customer number"] .vf-secret').setChecked(true);
    await page.waitForFunction(() => document.querySelector('.vf-row[data-vf="Customer number"] .vf-secret')?.checked === true);
    assert.deepEqual(posts.at(-1).named, [{ name: 'Customer number', secret: true }]);
    // Copy reveals by name, audited as every reveal is.
    await fields.locator('.vf-row[data-vf="PIN"] .vf-copy').click();
    for (let i = 0; i < 50 && !reveals.length; i++) await page.waitForTimeout(100);
    assert.deepEqual(reveals.at(-1), { field: 'PIN' });
    await page.waitForFunction(() => window.copied === '394817');
    // The card the bank signs in with.
    await fields.locator('.vf-card').selectOption('card_1');
    await page.waitForFunction(() => document.querySelector('.vf-card')?.value === 'card_1');
    assert.deepEqual(posts.at(-1), { id: 'vi_bank', type: 'login', card: 'card_1' });
    if (process.argv[2]) await page.screenshot({ path: process.argv[2] });
    // The row now names the card's fields too.
    await fields.locator('.vf-close').click();
    assert.match(await manager.locator('[data-vi="vi_bank"] .vm-fields').innerText(), /card number, card expiry/);
    // Nothing on the page ever held a value: it went to the clipboard only.
    assert.equal((await page.evaluate(() => document.documentElement.outerHTML)).includes('394817'), false);
    assert.deepEqual(errors, []);
    console.log('vault fields: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
