// Screens of a task's Max price on its Computer (wiki features/compute-routing
// § Quote and max price): an existing task's Parameters, with who set it, on a
// desktop and a phone, drawn by the console's own code and styles, and the new
// task form's empty field. npx tsx design/max-price/shoot.ts
import path from 'node:path';
import { closeConsoleBrowser, consolePage } from '../../tests/helpers/console-page.js';

const OUT = path.resolve('design/max-price');
const CONNECTIONS = ['hetzner', 'aws', 'gcp', 'agent37'].map((provider) => ({ provider, enabled: true, credentialConfigured: true, managed: true,
  limits: { cpu: 20, memoryMb: 196608, diskGb: 1024, source: {} }, features: { desktop: false, allowlist: false } }));
// A waiting task like pramana #230 after its owner allowed the cheapest computer that holds its data.
const TASK = { computer: { provider: 'any', cpu: 8, memoryMb: 8192, diskGb: 217, maxPriceMicrosPerHour: 352_000 },
  _maxPriceBy: { by: 'user:u1', label: 'Abhimanyu', at: Date.UTC(2026, 11, 7, 18) } };
const SCHEMA = [{ name: 'software-dev', params: [{ name: 'computer', type: 'computer', label: 'Computer', scopes: ['task', 'project', 'global'], bind: 'computer', mutable: 'always' }] }];

async function shoot(name: string, viewport: { width: number; height: number }) {
  const ui = await consolePage({ viewport });
  await ui.page.addStyleTag({ path: path.resolve('web/styles.css') });
  await ui.run(`
    S.meta = { ...(S.meta || {}), hosted: true };
    S.worldProviderConnections = ${JSON.stringify(CONNECTIONS)};
    S.tasks = [{ id: 't', projectId: 'p', workflow: 'software-dev', params: ${JSON.stringify(TASK)} }];
    S.schema = ${JSON.stringify(SCHEMA)};
    S.paramDefaults = { computer: { provider: 'any', flavor: 'headless', network: { unrestricted: true } } };
    document.getElementById('main').innerHTML = '<div style="padding:16px;max-width:760px">' + paramsSection({ taskId: 't', workflow: 'software-dev',
      stage: 'do', status: 'waiting', editableParams: ['computer'], agents: {}, messages: [], participants: [] }) + '</div>';
    installInfoDotTips();
  `);
  const area = ui.page.locator('#main > div');
  // Folded: the price beside More.
  await area.screenshot({ path: path.join(OUT, `${name}-folded.png`) });
  // Open, with the field's tip tapped (a toast, as on a phone; hover shows the same on a computer).
  await ui.page.locator('.computer-more > summary').click();
  // The tip's own text, as the console's toast shows it when ⓘ is tapped.
  await ui.run(`const tip = document.querySelector('.cf-max-price').closest('label').querySelector('.info-dot').title;
    document.querySelector('#tp-params .tp-computer').insertAdjacentHTML('beforeend',
      '<div class="toast" style="position:static;margin-top:10px;max-width:560px;opacity:1;transform:none"><span>' + esc(tip) + '</span></div>')`);
  await ui.page.locator('#tp-params .tp-computer').screenshot({ path: path.join(OUT, `${name}-tip.png`) });
  if (ui.errors.length) throw new Error(ui.errors.join('\n'));
  await ui.close();
}

// The task form: no max price unless one is typed or a Task default sets one.
async function form() {
  const ui = await consolePage({ viewport: { width: 900, height: 300 }, api: () => undefined });
  await ui.page.addStyleTag({ path: path.resolve('web/styles.css') });
  await ui.run(`
    S.meta = { ...(S.meta || {}), hosted: true };
    S.worldProviderConnections = ${JSON.stringify(CONNECTIONS)};
    document.getElementById('main').innerHTML = '<div class="task-form-page" id="tf-page" style="padding:20px 24px;max-width:700px"><div class="tf-main parameter-fields">'
      + '<section class="tf-section tf-computer">' + renderField({ name: 'computer', type: 'computer', label: 'Computer' }, undefined,
        { provider: 'any', flavor: 'headless', network: { unrestricted: true } }, false, undefined, { task: true }) + '</section></div></div>';
  `);
  await ui.page.locator('#tf-page summary').click();
  await ui.page.locator('#tf-page').screenshot({ path: path.join(OUT, 'form-empty.png') });
  await ui.close();
}

await shoot('desktop', { width: 1100, height: 520 });
await shoot('phone', { width: 390, height: 844 });
await form();
await closeConsoleBrowser();
console.log('screens in', OUT);
