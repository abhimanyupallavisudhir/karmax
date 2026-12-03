// Screens of the computer quote under the task form's Computer (wiki
// features/compute-routing § Quote), in each of its states, drawn by the
// console's own code and styles: npx tsx design/computer-quote/shoot.ts
import path from 'node:path';
import { closeConsoleBrowser, consolePage } from '../../tests/helpers/console-page.js';
import type { ComputerFeatures, ComputerLimits } from '../../src/domain/computer-limits.js';
import { computeNeeds, previewOf, rankComputeOptions, type ComputeOption, type RoutePreview } from '../../src/world/compute-router.js';
import { COMPUTE_PRICE_MULTIPLIER } from '../../src/domain/entitlements.js';

const OUT = path.resolve('design/computer-quote');

// tavya.io's accounts on 2026-12-02 (list_world_providers for org_personal):
// its own E2B and Daytona (basic internet), and tavya's Hetzner, AWS, Google
// Cloud, Fly.io and Agent37. Every line below is what the real router makes of
// them (rankComputeOptions + previewOf at the default 2× multiplier), not a
// hand-written answer.
type Account = { provider: string; managed?: boolean; region?: 'eu' | 'us'; limits: ComputerLimits; features: ComputerFeatures };
const lim = (cpu: number, memoryMb: number, diskGb: number) => ({ cpu, memoryMb, diskGb, source: {} }) as ComputerLimits;
const vm = { desktop: false, allowlist: false, internet: 'full' } as ComputerFeatures;
const E2B: Account = { provider: 'e2b', region: 'us', limits: lim(8, 8192, 29), features: { desktop: true, allowlist: true, internet: 'full' } as ComputerFeatures };
const DAYTONA: Account = { provider: 'daytona', limits: lim(4, 8192, 10), features: { desktop: true, allowlist: false, internet: 'basic' } as ComputerFeatures };
const MANAGED: Account[] = [
  { provider: 'hetzner', managed: true, region: 'eu', limits: lim(20, 196608, 1024), features: vm },
  { provider: 'aws', managed: true, region: 'eu', limits: lim(96, 1572864, 16384), features: vm },
  { provider: 'gcp', managed: true, region: 'eu', limits: lim(24, 131072, 5000), features: vm },
  { provider: 'fly', managed: true, limits: lim(16, 131072, 500), features: vm },
  { provider: 'agent37', managed: true, region: 'eu', limits: lim(8, 65536, 100), features: vm },
];
const option = (account: Account, busy?: string): ComputeOption => ({ provider: account.provider, funding: account.managed ? 'managed' : 'own',
  limits: account.limits, features: account.features, ...(account.region ? { region: account.region } : {}), ...(busy ? { busy } : {}) });
const PRICING = { multiplier: COMPUTE_PRICE_MULTIPLIER, metered: true };
/** The form's Computer: Any, default sizes, full internet. */
const COMPUTER = { provider: 'any', flavor: 'headless', network: { unrestricted: true } };
const DEFAULT = computeNeeds({ network: { unrestricted: true } } as any);
const route = (accounts: Account[], options: { needs?: object; busy?: Record<string, string>; ceiling?: number } = {}) =>
  previewOf(rankComputeOptions({ ...DEFAULT, ...options.needs }, accounts.map((account) => option(account, options.busy?.[account.provider])),
    undefined, { ...PRICING, ...(options.ceiling != null ? { ceiling: options.ceiling } : {}) }));
const ALL_BUSY = { agent37: 'all 6 in use', hetzner: 'all 4 in use', gcp: '22 of its 24 CPUs in use', aws: '94 of its 96 CPUs in use', fly: 'all 8 in use' };

// An organization on tavya's computers only (most), and one with its own accounts (this one).
const managed = route(MANAGED);
const STATES: Record<string, unknown> = {
  'managed': managed,
  'own-account': route([E2B, DAYTONA, ...MANAGED]),
  'waits': route(MANAGED, { busy: ALL_BUSY }),
  'no-fit': route(MANAGED, { needs: { diskGb: 20000 } }),
};
// Agent37 filled up between the quote and Run: the 409's new line.
const changed = route(MANAGED, { busy: { agent37: 'all 6 in use' } });
// Started at Agent37's price, then Agent37 filled up: only dearer ones have room.
const aboveCeiling = route(MANAGED, { busy: { agent37: 'all 6 in use' }, ceiling: (managed as RoutePreview).quote!.priceMicrosPerHour });
const CONNECTIONS = [E2B, DAYTONA, ...MANAGED].map((account) => ({ provider: account.provider, enabled: true, credentialConfigured: true,
  ...(account.managed ? { managed: true } : {}), limits: account.limits, features: account.features }));

async function shoot(theme: 'light' | 'dark') {
  for (const [name, route] of Object.entries(STATES)) {
    const ui = await consolePage({ viewport: { width: 760, height: name === 'managed' ? 420 : 360 }, api: ({ path: p }) => (p.includes('/computer-route') ? route : undefined) });
    await ui.page.addStyleTag({ path: path.resolve('web/styles.css') });
    await ui.run(`
      document.documentElement.dataset.theme = '${theme}';
      S.meta = { ...(S.meta || {}), hosted: true };
      S.worldProviderConnections = ${JSON.stringify(CONNECTIONS)};
      document.getElementById('main').innerHTML = '<div class="task-form-page" id="tf-page" style="padding:20px 24px;max-width:700px"><div class="tf-main parameter-fields">'
        + '<section class="tf-section tf-computer">' + renderField({ name: 'computer', type: 'computer', label: 'Computer' }, undefined,
          ${JSON.stringify(COMPUTER)}, false, undefined, { price: true }) + computerQuoteHtml() + '</section></div></div>';
      window.quote = wireComputerQuote(document.getElementById('tf-page'), 'p1');
      installInfoDotTips();
    `);
    await ui.page.waitForFunction(() => !document.getElementById('tf-quote')!.hidden);
    const area = ui.page.locator('#tf-page');
    await area.screenshot({ path: path.join(OUT, `${name}-${theme}.png`) });
    if (name === 'managed') {
      // Under More: the price ceiling, blank for "as shown when it runs".
      await ui.page.locator('#tf-page summary').click();
      await area.screenshot({ path: path.join(OUT, `max-price-${theme}.png`) });
      await ui.page.locator('#tf-page summary').click();
      // Tapped (or hovered on a computer): the details, as the console's toast shows them.
      await ui.run(`document.querySelector('#tf-page .tf-main').insertAdjacentHTML('beforeend',
        '<div class="toast" style="position:static;margin-top:12px;max-width:560px;opacity:1;transform:none"><span>' + esc(document.getElementById('tf-quote').title) + '</span></div>')`);
      await area.screenshot({ path: path.join(OUT, `details-${theme}.png`) });
      await ui.run(`document.querySelector('#tf-page .toast').remove()`);
      // A changed price, highlighted (a Run refused because it now costs more, or the 30 s re-read).
      await ui.run(`quote.show(${JSON.stringify(changed)})`);
      await ui.page.waitForTimeout(100);
      await area.screenshot({ path: path.join(OUT, `changed-${theme}.png`), animations: 'allow' });
    }
    await ui.close();
  }
  // A task waiting because only dearer computers have room: the wait notice's fix.
  const ui = await consolePage({ viewport: { width: 760, height: 200 } });
  await ui.page.addStyleTag({ path: path.resolve('web/styles.css') });
  await ui.run(`
    document.documentElement.dataset.theme = '${theme}';
    const reason = ${JSON.stringify((aboveCeiling as RoutePreview).reason)};
    document.getElementById('main').innerHTML = '<div style="padding:20px;max-width:700px"><div class="msg system wait-notice" role="status" title="' + esc(reason) + '">Waiting for a machine'
      + setupFixHtml(reason, 'p1', 't1') + '</div></div>';
  `);
  await ui.page.locator('#main > div').screenshot({ path: path.join(OUT, `wait-fix-${theme}.png`) });
  await ui.close();
}

await shoot('light');
await shoot('dark');
await closeConsoleBrowser();
console.log('screens in', OUT);
