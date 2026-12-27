// Where a vault item is: every list of vault items shows the item's id and,
// for each password store it is written to or mirrored from, that store's
// exact entry path (`pass show <path>` works as pasted), as small chips in the
// meta line. A click copies one ("Copied"); its tooltip names the store. The
// vault search matches ids and store paths too.
// Run: node web/vault-places.browser.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { fakeConsole } = require('../tests/helpers/fake-console.cjs');

const GOOGLE = 'vi_mxnwa82ofadbc80014';
const items = [
  // Made by an agent, written to the Git pass store and (legacy) the host's.
  { id: GOOGLE, type: 'login', label: 'Google', username: 'owner@example.test', domains: ['accounts.google.com'], fields: ['password', 'totp'],
    policy: {}, provenance: { source: 'task:t1', at: 1, externalIds: { 'pass-git': `tavya/${GOOGLE}.login`, pass: `karmax/${GOOGLE}.login` } } },
  // Mirrored in from the Git pass store, and written back to the same entry.
  { id: 'vi_gh', type: 'login', label: 'GitHub', username: 'alice', fields: ['password'], policy: {},
    provenance: { source: 'connector:pass-git', externalId: 'Email/github.com/alice', externalIds: { 'pass-git': 'Email/github.com/alice' }, at: 1 } },
  // A legacy single write-back binding, which names no store.
  { id: 'vi_old', type: 'api-key', label: 'Old key', envVar: 'OLD_KEY', fields: ['secret'], policy: {},
    provenance: { source: 'manual', externalId: 'karmax/vi_old.api-key', at: 1 } },
  // A live reference into a linked 1Password.
  { id: 'vi_ref', type: 'login', label: 'Stripe', fields: ['password'], policy: {},
    reference: { managerId: 'pm1', ref: 'op://Ops/Stripe' }, provenance: { source: 'manual', at: 1 } },
  // A one-way file import: its vendor id is no place in a connected store.
  { id: 'vi_imp', type: 'login', label: 'Imported', fields: ['password'], policy: {},
    provenance: { source: 'import:bitwarden', externalId: '7f1c0b9e-1111-2222-3333-444455556666', at: 1 } },
].map((item) => ({ canManage: true, canReveal: true, ...item }));

// A plain-http test origin has no navigator.clipboard: record what is copied.
const recordClipboard = (context) => context.addInitScript(() => {
  let copied = '';
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; }, readText: async () => copied } });
});

// [text, store, copied]: the tooltip is "<store>: <the full value>".
const chips = (row) => row.locator('[data-copy-place]').evaluateAll((all) => all.map((chip) => [chip.textContent,
  chip.title.endsWith(`: ${chip.dataset.copyPlace}`) ? chip.title.slice(0, -chip.dataset.copyPlace.length - 2) : `tooltip lacks the value: ${chip.title}`, chip.dataset.copyPlace]));

// On a phone each chip stays on one line: a long one keeps its first segment and
// its end (`tavya/…c80014.login`), cut between them.
const oneLine = (scope) => scope.locator('[data-copy-place]').evaluateAll((all) => all.map((chip) => {
  const box = chip.getBoundingClientRect();
  const rest = chip.querySelector('.vault-place-rest');
  const cut = rest.firstElementChild;
  return { value: chip.dataset.copyPlace, oneLine: box.height < 2 * parseFloat(getComputedStyle(chip).fontSize),
    endShown: rest.getBoundingClientRect().right <= box.right + 0.5, cut: cut.scrollWidth > cut.clientWidth + 0.5 };
}));

async function settingsVault(browser, viewport = { width: 1200, height: 800 }) {
  const context = await browser.newContext({ viewport });
  await recordClipboard(context);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('http://vplaces.test/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/vault/items') return route.fulfill({ json: items });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
    const file = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
    if (!fs.existsSync(file)) return route.abort();
    let body = fs.readFileSync(file, 'utf8');
    if (pathname === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, `
      S.organizationId = 'org_personal';
      document.querySelector('#app').innerHTML = '<main style="padding:16px;max-width:900px">' + passwordsCard() + '</main>';
      wireVaultCards('org_personal'); bindKeys();
      window.applied = [];
      window.openPicker = () => openVaultGrantPicker(${JSON.stringify(items)}, new Set(), {}, (ids) => window.applied.push([...ids]));`);
    return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('http://vplaces.test/');
  return { context, page, errors };
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    // ── Settings → Vaults: the vault manager ──
    {
      const { context, page, errors } = await settingsVault(browser);
      await page.locator('#vault-manage-open:not([disabled])').click();
      const dialog = page.getByRole('dialog', { name: 'Vault' });
      const row = (id) => dialog.locator(`[data-vi="${id}"]`);
      await row(GOOGLE).waitFor();

      // The id, then each store's own path, named by its tooltip; in the meta line.
      assert.deepEqual(await chips(row(GOOGLE)), [
        [GOOGLE, 'Vault item id', GOOGLE],
        [`tavya/${GOOGLE}.login`, 'unix pass (Git)', `tavya/${GOOGLE}.login`],
        [`karmax/${GOOGLE}.login`, 'unix pass', `karmax/${GOOGLE}.login`],
      ]);
      assert.equal(await row(GOOGLE).locator('.vm-meta [data-copy-place]').count(), 3, 'the chips sit in the existing meta line');
      // One entry mirrored in and written back to: one chip, not two.
      assert.deepEqual(await chips(row('vi_gh')), [['vi_gh', 'Vault item id', 'vi_gh'], ['Email/github.com/alice', 'unix pass (Git)', 'Email/github.com/alice']]);
      assert.deepEqual(await chips(row('vi_old')), [['vi_old', 'Vault item id', 'vi_old'], ['karmax/vi_old.api-key', 'Password store', 'karmax/vi_old.api-key']]);
      assert.deepEqual(await chips(row('vi_ref')), [['vi_ref', 'Vault item id', 'vi_ref'], ['op://Ops/Stripe', '1Password', 'op://Ops/Stripe']]);
      assert.deepEqual(await chips(row('vi_imp')), [['vi_imp', 'Vault item id', 'vi_imp']], 'a file import is a snapshot, in no store');

      // A click copies the path pass takes (no .gpg), says so, and does nothing else.
      await row(GOOGLE).locator(`[data-copy-place="tavya/${GOOGLE}.login"]`).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `tavya/${GOOGLE}.login`);
      assert.equal(await page.locator('.toast .toast-text').last().innerText(), 'Copied');
      assert.equal(await row(GOOGLE).locator('.vault-manage-pick').isChecked(), false, 'copying does not tick the row');
      await row(GOOGLE).locator(`[data-copy-place="${GOOGLE}"]`).press('Enter');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), GOOGLE, 'a chip is a button: the keyboard copies too');

      // The search matches ids and store paths.
      const search = dialog.locator('.vault-search');
      const shown = () => dialog.locator('[data-vi]:not([hidden])').evaluateAll((rows) => rows.map((r) => r.dataset.vi));
      await search.fill('mxnwa82');
      assert.deepEqual(await shown(), [GOOGLE]);
      await search.fill('email/github.com');
      assert.deepEqual(await shown(), ['vi_gh']);
      await search.fill('op://ops');
      assert.deepEqual(await shown(), ['vi_ref']);
      await search.fill('karmax/');
      assert.deepEqual((await shown()).sort(), [GOOGLE, 'vi_old'].sort());
      await search.fill('');
      await page.keyboard.press('Escape');

      // ── The credential picker (task form, Parameters, defaults, a request's binding) ──
      await page.evaluate(() => window.openPicker());
      const picker = page.getByRole('dialog', { name: 'Vault' });
      const prow = (id) => picker.locator(`[data-vault-item="${id}"]`);
      await prow(GOOGLE).waitFor();
      assert.deepEqual((await chips(prow(GOOGLE))).map(([text]) => text), [GOOGLE, `tavya/${GOOGLE}.login`, `karmax/${GOOGLE}.login`]);
      assert.equal(await prow(GOOGLE).locator('.vault-grant-meta [data-copy-place]').count(), 3, 'in the picker’s meta line');
      await prow(GOOGLE).locator(`[data-copy-place="tavya/${GOOGLE}.login"]`).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `tavya/${GOOGLE}.login`);
      assert.equal(await prow(GOOGLE).locator('.vault-grant-pick').isChecked(), false, 'copying inside the row’s label does not tick it');
      await picker.locator('.vault-search').fill(`tavya/${GOOGLE}`);
      assert.deepEqual(await picker.locator('[data-vault-item]:not([hidden])').evaluateAll((rows) => rows.map((r) => r.dataset.vaultItem)), [GOOGLE]);

      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Phone width: one line per chip ──
    {
      const { context, page, errors } = await settingsVault(browser, { width: 390, height: 844 });
      await page.locator('#vault-manage-open:not([disabled])').click();
      const dialog = page.getByRole('dialog', { name: 'Vault' });
      await dialog.locator(`[data-vi="${GOOGLE}"]`).waitFor();
      const shown = await oneLine(dialog);
      assert.deepEqual(shown.filter((chip) => !chip.oneLine || !chip.endShown), [], 'every chip on one line, its tail shown');
      assert.ok(shown.find((chip) => chip.value === `tavya/${GOOGLE}.login`).cut, 'a path too long for the line is cut after its first segment');
      await dialog.locator(`[data-copy-place="tavya/${GOOGLE}.login"]`).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `tavya/${GOOGLE}.login`, 'a cut chip copies the whole value');
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.openPicker());
      const picker = page.getByRole('dialog', { name: 'Vault' });
      await picker.locator(`[data-vault-item="${GOOGLE}"]`).waitFor();
      assert.deepEqual((await oneLine(picker)).filter((chip) => !chip.oneLine || !chip.endShown), [], 'in the picker too');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── Profile → Vault & payments: a person's own items ──
    {
      const project = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
      const personal = [
        { id: 'vi_mine', type: 'login', label: 'Bank', domains: ['bank.example'], username: 'ada', fields: ['password'], ownerUserId: 'u',
          sharing: { visibility: 'private', ownTasks: 'ask', decides: 'me' }, reference: { managerId: 'pm1', ref: 'op://Personal/Bank' }, provenance: { source: 'manual', at: 1 } },
      ];
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
      await recordClipboard(context);
      await fakeConsole(context, { project, api(p) {
        if (p === '/api/user/vault/items') return personal;
        if (p === '/api/user/personal-avatars') return { organizations: [] };
        if (p === '/api/user/app-grants') return { grants: [], levels: [] };
      } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/profile#vault');
      const row = page.locator('.profile-page .personal-row[data-pi="vi_mine"]');
      await row.waitFor();
      assert.deepEqual(await chips(row), [['vi_mine', 'Vault item id', 'vi_mine'], ['op://Personal/Bank', '1Password', 'op://Personal/Bank']]);
      await row.locator('[data-copy-place="op://Personal/Bank"]').click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'op://Personal/Bank');
      assert.equal(await page.locator('.toast .toast-text').last().innerText(), 'Copied');
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('vault places ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
