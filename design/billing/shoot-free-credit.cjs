// Plan & billing on Free, where credit packs are sold since the owner's
// decision of 2026-12-21/22 (storage packs stay with a plan): no credits yet,
// the free trial, packs bought, and the buy dialog (a checkout of its own), on
// a desktop and a phone, rendered from the real app.js functions and styles.
// Run: node design/billing/shoot-free-credit.cjs [outDir] [before|after]
//   (default /tmp/billing-free-credit, after). `before` renders the server's
//   old answer (credit packs refused on Free); APP_JS=<file> renders another
//   app.js, e.g. `git show <base>:web/app.js > /tmp/app-before.js`.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');
const src = fs.readFileSync(process.env.APP_JS || path.join(root, 'web/app.js'), 'utf8');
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
const out = process.argv[2] || '/tmp/billing-free-credit';
const mode = process.argv[3] || 'after';
fs.mkdirSync(out, { recursive: true });
const GB = 1024 ** 3;
const catalog = [
  { id: 'free', name: 'Free', monthlyBasePriceCents: 0, maxMembers: 1, maxActiveAgentRuns: 5, storageBytes: 5 * GB, computeCreditMicros: 0 },
  { id: 'individual', name: 'Individual', monthlyBasePriceCents: 900, maxMembers: 1, maxActiveAgentRuns: 10, storageBytes: 50 * GB, computeCreditMicros: 5e6 },
  { id: 'team', name: 'Team', monthlyBasePriceCents: 1900, monthlyAdditionalActiveUserPriceCents: 500, maxActiveAgentRuns: 20, additionalActiveUserAgentRuns: 5,
    storageBytes: 100 * GB, additionalActiveUserStorageBytes: 10 * GB, computeCreditMicros: 10e6, additionalActiveUserComputeCreditMicros: 3e6 },
];
const month = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1), providers: ['e2b', 'hetzner'] };
const e = (compute) => ({ deployment: 'hosted', plan: 'free', planName: 'Free', currentMonthlyPriceCents: 0, maxMembers: 1, currentMemberCount: 1,
  overMemberLimit: false, maxActiveAgentRuns: 5, activeAgentRuns: 0, queuedAgentRuns: 0, storageQuotaBytes: 5 * GB, includedStorageBytes: 5 * GB,
  storageUsedBytes: 1.2 * GB, storagePacks: 0, giftedStoragePacks: 0, storagePackBytes: 100 * GB, computeCreditMicros: 0, includedComputeCreditMicros: 0,
  computePacks: 0, giftedComputePacks: 0, computePackCreditMicros: 10e6, compute: { ...month, usedMicros: 0, heldMicros: 0, topUpMicros: 0, ...compute } });
// What GET …/subscription/status says to a Free organization's owner: before,
// buying was refused (method null); now a checkout of its own.
const credit = mode === 'before' ? { method: null, reason: 'credit packs need a plan: choose Individual or Team first', maxPacks: 100 }
  : { method: 'checkout', maxPacks: 100 };
const status = (extra = {}) => ({ managed: true, providerConfigured: true, plan: 'free', billedPlan: 'free', status: 'none', catalog, canManage: true,
  storagePack: { bytes: 100 * GB, monthlyPriceCents: 400, available: true }, computePack: { creditMicros: 10e6, priceCents: 1000, expiryMonths: 12, available: true },
  credit, autoTopUp: { enabled: false, offered: false, reason: 'auto top-up needs an active paid subscription', capCents: 5000, amountCents: 1000, spentCents: 0 },
  ...extra });
const screens = {
  'free-no-credit': [e({}), status()],
  'free-trial': [e({ usedMicros: 1.3e6, trial: { creditMicros: 5e6, startsAt: Date.UTC(2026, 11, 14), endsAt: Date.UTC(2026, 11, 28), usedMicros: 1.3e6, leftMicros: 3.7e6, monthMicros: 5e6 } }), status()],
  ...(mode === 'before' ? {} : {
    // Two packs bought at checkout, $6.40 of them used, folded open.
    'free-packs': [e({ usedMicros: 6.4e6, topUpMicros: 20e6, byProvider: [{ provider: 'e2b', usedMicros: 4.1e6 }, { provider: 'openrouter', usedMicros: 2.3e6 }] }),
      status({ prepaid: { balanceMicros: 13.6e6, nextExpiry: { at: Date.UTC(2027, 11, 21), micros: 13.6e6 },
        grants: [{ id: 'topup_1', kind: 'manual', packs: 2, creditMicros: 20e6, settledAt: Date.UTC(2026, 11, 21), expiresAt: Date.UTC(2027, 11, 21), leftMicros: 13.6e6 }], upcoming: [] } }),
      ['compute']],
  }),
};
const viewports = { desktop: { width: 860, height: 600 }, phone: { width: 390, height: 800 } };
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  let count = 0;
  for (const [device, viewport] of Object.entries(viewports)) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'UTC', isMobile: device === 'phone' });
    await page.route('http://shots.test/**', (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/fonts/')) return route.fulfill({ body: fs.readFileSync(path.join(root, 'web', pathname)), contentType: 'font/woff2' });
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html data-theme="light"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main class="main"><div class="main-inner" style="padding:${device === 'phone' ? 12 : 20}px;max-width:820px"><div class="settings-section-title"><div>Plan &amp; billing</div></div><div class="card plan-card" id="shot"></div></div></main></body></html>` });
    });
    await page.goto('http://shots.test/');
    await page.addStyleTag({ path: path.join(root, 'web/styles.css') });
    await page.addScriptTag({ path: path.join(root, 'web/site.js') });
    await page.addScriptTag({ content: `
      const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
      const siteName = () => 'tavya';
      const S = { launch: { paidLaunch: true, ready: true, acceptance: { checkout: { terms: 'v', billing: 'v' } } } };
      const policyLinks = () => '<a href="#">Terms</a> and <a href="#">Billing terms</a>';
      const toast = () => {};
      ${constant('COMPUTER_PROVIDERS')}
      const PLAN_ACTIVE = ['active', 'trialing', 'past_due'];
      ${line(/^const CONCEPTS = .*;$/m)}
      ${line(/^const PLAN_TAX = .*;$/m)}
      ${['conceptText', 'formatBytes', 'policyTip', 'policyAcceptanceMarkup', 'planMoney', 'planDollars', 'planCents', 'planMeter', 'planPackName', 'planStepper',
        'planRow', 'planLines', 'planCreditUse', 'checkoutTermsTip', 'paymentProcessorNote', 'pastDueStops', 'planNextBillRow', 'planBillingMarkup', 'openCreditDialog'].map(fn).join('\n')}` });
    for (const [name, [entitlements, state, open]] of Object.entries(screens)) {
      await page.evaluate(([entitlements, state, open]) => { S.planInfoOpen = new Set(open || []);
        document.querySelector('#shot').innerHTML = planBillingMarkup(entitlements, state); }, [entitlements, state, open]);
      await page.locator('.main-inner').screenshot({ path: path.join(out, `${mode}-${device}-${name}.png`) });
      count++;
    }
    // Buy $10 packs on Free: a checkout of its own (tax shown there), its policies accepted.
    if (mode !== 'before') {
      await page.evaluate((state) => { document.querySelector('#shot').innerHTML = ''; openCreditDialog(state, async () => ({}), () => {}); }, status());
      await page.getByText('+ tax, shown at checkout').waitFor();
      await page.screenshot({ path: path.join(out, `${mode}-${device}-free-buy-dialog.png`) });
      count++;
    }
    await page.close();
  }
  await browser.close();
  console.log(`wrote ${count} screens to ${out}`);
})();
