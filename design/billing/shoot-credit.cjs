// Screens of Plan & billing after task #1276 (one-time $10 packs, next bill,
// + tax, Pay now beside a gift, monthly packs being retired) and the credit pack
// dialog, rendered from the real app.js functions and styles.
// Run: node design/billing/shoot-credit.cjs [outDir]  (default /tmp/billing-credit)
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');
const src = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
function fn(name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`Missing function: ${name}`);
  let depth = 0;
  for (let i = src.indexOf('{', src.indexOf(')', start)); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`Unterminated function: ${name}`);
}
const line = (pattern) => { const match = src.match(pattern); if (!match) throw new Error(`Missing ${pattern}`); return match[0]; };
const constant = (name) => { const start = src.indexOf(`const ${name} = `); return src.slice(start, src.indexOf('\n};\n', start) + 3); };
const out = process.argv[2] || '/tmp/billing-credit';
fs.mkdirSync(out, { recursive: true });
const GB = 1024 ** 3;
const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 5, 12);
const catalog = [
  { id: 'free', name: 'Free', monthlyBasePriceCents: 0, maxMembers: 1, maxActiveAgentRuns: 5, storageBytes: 5 * GB, computeCreditMicros: 0 },
  { id: 'individual', name: 'Individual', monthlyBasePriceCents: 900, maxMembers: 1, maxActiveAgentRuns: 10, storageBytes: 50 * GB, computeCreditMicros: 5e6 },
  { id: 'team', name: 'Team', monthlyBasePriceCents: 1900, monthlyAdditionalActiveUserPriceCents: 500, maxActiveAgentRuns: 20, additionalActiveUserAgentRuns: 5,
    storageBytes: 100 * GB, additionalActiveUserStorageBytes: 10 * GB, computeCreditMicros: 10e6, additionalActiveUserComputeCreditMicros: 3e6 },
];
const month = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1), providers: ['hetzner', 'e2b'] };
const base = { deployment: 'hosted', currentMemberCount: 1, overMemberLimit: false, activeAgentRuns: 0, queuedAgentRuns: 0, storagePackBytes: 100 * GB,
  storagePacks: 0, giftedStoragePacks: 0, computePacks: 0, giftedComputePacks: 0, computePackCreditMicros: 10e6, now };
const packs = { storagePack: { bytes: 100 * GB, monthlyPriceCents: 400, available: true },
  computePack: { creditMicros: 10e6, priceCents: 1000, expiryMonths: 12, available: true }, credit: { method: 'saved', maxPacks: 100 } };
const individual = { ...base, plan: 'individual', planName: 'Individual', currentMonthlyPriceCents: 900, maxMembers: 1, maxActiveAgentRuns: 10,
  storageQuotaBytes: 50 * GB, includedStorageBytes: 50 * GB, storageUsedBytes: 18 * GB, includedComputeCreditMicros: 5e6 };
const screens = {
  // A paid Individual plan with $14.20 of packs left: the month's $5 first, then packs oldest first.
  'plan-prepaid-next-bill': [{ ...individual, computeCreditMicros: 5e6,
    compute: { ...month, usedMicros: 6.4e6, creditMicros: 5e6, topUpMicros: 14.2e6, heldMicros: 0.3e6,
      byProvider: [{ provider: 'hetzner', usedMicros: 4.1e6 }, { provider: 'openrouter', usedMicros: 2.3e6 }] } },
  { managed: true, providerConfigured: true, plan: 'individual', billedPlan: 'individual', status: 'active', catalog, canManage: true, organizationId: 'o1', ...packs,
    currentPeriodEnd: Date.UTC(2027, 0, 3), prepaid: { balanceMicros: 14.2e6, nextExpiry: { micros: 4.2e6, at: Date.UTC(2027, 9, 2) } },
    autoTopUp: { enabled: true, offered: true, capCents: 3000, amountCents: 1000, spentCents: 1000 } }, ['compute', 'next-bill'],
  { at: Date.UTC(2027, 0, 3), currency: 'USD', subtotalCents: 900, taxCents: 162, totalCents: 1062,
    lines: [{ name: 'Individual', quantity: 1, subtotalCents: 900, taxCents: 162, totalCents: 1062 }] }],
  // A gifted plan with a storage pack bought beside it, its payment failed: grace date and Pay now (DB-6).
  'plan-past-due-beside-gift': [{ ...individual, storageQuotaBytes: 150 * GB, storagePacks: 1, computeCreditMicros: 5e6,
    compute: { ...month, usedMicros: 2.1e6, creditMicros: 5e6 } },
  { managed: true, providerConfigured: true, plan: 'individual', billedPlan: 'free', status: 'past_due', catalog, canManage: true, organizationId: 'o2',
    gift: { plan: 'individual' }, ...packs, credit: { method: 'checkout', maxPacks: 100 }, storagePacks: 1, billedMonthlyPriceCents: 400,
    currentPeriodEnd: Date.UTC(2027, 0, 3), graceEndsAt: Date.UTC(2026, 11, 10) }, [], null],
  // DharmaArtha's case: two monthly compute packs held from before, kept until the renewal, then gone (never bought again for them).
  'plan-monthly-packs-retiring': [{ ...individual, computeCreditMicros: 25e6, computePacks: 2,
    compute: { ...month, usedMicros: 11.8e6, creditMicros: 25e6 } },
  { managed: true, providerConfigured: true, plan: 'individual', billedPlan: 'individual', status: 'active', catalog, canManage: true, organizationId: 'o3', ...packs,
    monthlyComputePacks: 2, monthlyComputePacksUntil: Date.UTC(2027, 0, 3), currentPeriodEnd: Date.UTC(2027, 0, 3) }, ['compute'],
  { at: Date.UTC(2027, 0, 3), currency: 'USD', subtotalCents: 900, taxCents: 162, totalCents: 1062,
    lines: [{ name: 'Individual', quantity: 1, subtotalCents: 900, taxCents: 162, totalCents: 1062 }] }],
};
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 860, height: 600 }, deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'UTC' });
  await page.route('http://shots.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(path.join(root, 'web', pathname)), contentType: 'font/woff2' });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html data-theme="light"><body><main class="main"><div class="main-inner" style="padding:20px;max-width:820px"><div class="settings-section-title"><div>Plan &amp; billing</div></div><div class="card plan-card" id="shot"></div></div></main></body></html>' });
  });
  await page.goto('http://shots.test/');
  await page.addStyleTag({ path: path.join(root, 'web/styles.css') });
  await page.addScriptTag({ path: path.join(root, 'web/site.js') });
  await page.addScriptTag({ content: `
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const siteName = () => 'tavya';
    const S = { launch: { paidLaunch: true, ready: true, acceptance: { checkout: { terms: 'v', billing: 'v' } } } };
    const policyLinks = () => '<a href="#">Terms</a> and <a href="#">Billing terms</a>';
    ${constant('COMPUTER_PROVIDERS')}
    const PLAN_ACTIVE = ['active', 'trialing', 'past_due'];
    ${line(/^const CONCEPTS = .*;$/m)}
    ${line(/^const PLAN_TAX = .*;$/m)}
    ${['conceptText', 'formatBytes', 'policyTip', 'policyAcceptanceMarkup', 'planMoney', 'planDollars', 'planCents', 'planMeter', 'planPackName', 'planStepper',
      'planRow', 'planLines', 'planCreditUse', 'checkoutTermsTip', 'paymentProcessorNote', 'pastDueStops', 'planNextBillRow', 'planBillingMarkup', 'openCreditDialog'].map(fn).join('\n')}` });
  for (const [name, [e, state, open, bill]] of Object.entries(screens)) {
    await page.evaluate(([e, state, open, bill]) => { S.planInfoOpen = new Set(open || []); S.planNextBill = { [state.organizationId]: bill };
      document.querySelector('#shot').innerHTML = planBillingMarkup(e, state); }, [e, state, open, bill]);
    await page.locator('.main-inner').screenshot({ path: path.join(out, `${name}.png`) });
  }
  // The dialog: two packs, the total today with tax from Paddle's preview.
  await page.setViewportSize({ width: 560, height: 460 });
  await page.evaluate((state) => {
    document.querySelector('#shot').innerHTML = '';
    const post = async (what, body) => what === 'credit-preview'
      ? { preview: { now: { subtotalCents: 1000 * body.packs, taxCents: 180 * body.packs, totalCents: 1180 * body.packs }, creditCents: 0, next: null, currency: 'USD' } } : {};
    openCreditDialog(state, post, () => {});
    document.querySelector('.credit-more').click();
  }, screens['plan-prepaid-next-bill'][1]);
  await page.getByText('Total today $23.60').waitFor();
  await page.screenshot({ path: path.join(out, 'credit-dialog.png') });
  await browser.close();
  console.log(`wrote ${Object.keys(screens).length + 1} screens to ${out}`);
})();
