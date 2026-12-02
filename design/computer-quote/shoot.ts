// Screens of the computer quote under the task form's Computer (wiki
// features/compute-routing § Quote), in each of its states, drawn by the
// console's own code and styles: npx tsx design/computer-quote/shoot.ts
import path from 'node:path';
import { closeConsoleBrowser, consolePage } from '../../tests/helpers/console-page.js';

const OUT = path.resolve('design/computer-quote');
const CONNECTIONS = [
  { provider: 'e2b', enabled: true, credentialConfigured: true, limits: { cpu: 8, memoryMb: 8192, diskGb: 29, source: {} }, features: { desktop: true, allowlist: true } },
  { provider: 'hetzner', enabled: true, credentialConfigured: true, managed: true, limits: { cpu: 4, memoryMb: 8192, diskGb: 200, source: {} }, features: { desktop: false, allowlist: false } },
  { provider: 'aws', enabled: true, credentialConfigured: true, managed: true, limits: { cpu: 16, memoryMb: 65536, diskGb: 2048, source: {} }, features: { desktop: false, allowlist: false } },
];
const hetzner = (price: number) => ({ provider: 'hetzner', funding: 'managed', machine: { cpu: 2, memoryMb: 4096, diskGb: 20 }, priceMicrosPerHour: price,
  listMicrosPerHour: price / 2, reason: 'cheapest that fits', next: [{ provider: 'gcp', funding: 'managed', priceMicrosPerHour: 131_000 },
    { provider: 'aws', funding: 'managed', priceMicrosPerHour: 194_000 }], rejected: [], quote: { provider: 'hetzner', priceMicrosPerHour: price } });
const STATES: Record<string, unknown> = {
  'managed': hetzner(85_000),
  'own-account': { provider: 'e2b', funding: 'own', machine: { cpu: 2, memoryMb: 2048, diskGb: 22 }, priceMicrosPerHour: 0, listMicrosPerHour: 133_200,
    reason: 'your own account', next: [{ provider: 'hetzner', funding: 'managed', priceMicrosPerHour: 85_000 }], rejected: [], quote: { provider: 'e2b', priceMicrosPerHour: 0 } },
  'waits': { provider: 'any', funding: 'managed', waits: true, reason: "Every computer this task can use is full (Hetzner (tavya's): all 4 in use; AWS (tavya's): 62 of its 64 CPUs in use). Waiting for one to free up.",
    next: [], rejected: [], quote: { provider: 'any', priceMicrosPerHour: 194_000 } },
  'no-fit': { provider: 'any', funding: 'managed', reason: "No computer this organization can use fits this task: Hetzner (tavya's): at most 4 CPU; AWS (tavya's): at most 2048 GB disk.", next: [], rejected: [] },
};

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
          { provider: 'any', flavor: 'headless', network: { unrestricted: true } }, false, undefined, { price: true }) + computerQuoteHtml() + '</section></div></div>';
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
      // A changed price, highlighted (a Run refused because it now costs more, or the 30 s re-read).
      await ui.run(`quote.show(${JSON.stringify(hetzner(97_000))})`);
      await ui.page.waitForTimeout(100);
      await area.screenshot({ path: path.join(OUT, `changed-${theme}.png`), animations: 'allow' });
      // Tapped (or hovered on a computer): the details, as the console's toast shows them,
      // once the highlight has faded.
      await ui.page.waitForTimeout(2600);
      await ui.run(`document.querySelector('#tf-page .tf-main').insertAdjacentHTML('beforeend',
        '<div class="toast" style="position:static;margin-top:12px;max-width:560px;opacity:1;transform:none"><span>' + esc(document.getElementById('tf-quote').title) + '</span></div>')`);
      await area.screenshot({ path: path.join(OUT, `details-${theme}.png`) });
    }
    await ui.close();
  }
  // A task waiting because only dearer computers have room: the wait notice's fix.
  const ui = await consolePage({ viewport: { width: 760, height: 200 } });
  await ui.page.addStyleTag({ path: path.resolve('web/styles.css') });
  await ui.run(`
    document.documentElement.dataset.theme = '${theme}';
    const reason = "Every computer this task can use at up to $0.085/h is full (Hetzner (tavya's): all 4 in use). Waiting for one to free up, or run on AWS (tavya's) at $0.194/h.";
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
