import { afterAll, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

// The computer quote (wiki features/compute-routing § Quote): one line under the
// task form's Computer says where the task would run, the machine it gets and
// what an hour costs; why and the others are on hover. It follows the Computer's
// fields and the clock, and a changed price is highlighted.
const FIXTURE = `window.fixture = () => document.getElementById('fixture')
  || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'fixture' }));`;
const CONNECTIONS = `[
  { provider: 'hetzner', enabled: true, credentialConfigured: true, managed: true,
    limits: { cpu: 4, memoryMb: 8192, diskGb: 200, source: {} }, features: { desktop: false, allowlist: false } },
  { provider: 'aws', enabled: true, credentialConfigured: true, managed: true,
    limits: { cpu: 16, memoryMb: 65536, diskGb: 2048, source: {} }, features: { desktop: false, allowlist: false } },
]`;
const hetzner = (price = 85_000) => ({ provider: 'hetzner', funding: 'managed', machine: { cpu: 2, memoryMb: 4096, diskGb: 20 },
  priceMicrosPerHour: price, listMicrosPerHour: price / 2, reason: 'cheapest that fits',
  next: [{ provider: 'aws', funding: 'managed', priceMicrosPerHour: 194_000 }], rejected: [],
  quote: { provider: 'hetzner', priceMicrosPerHour: price } });
const aws = { provider: 'aws', funding: 'managed', machine: { cpu: 8, memoryMb: 16384, diskGb: 20 }, priceMicrosPerHour: 728_000,
  listMicrosPerHour: 364_000, reason: 'cheapest that fits', next: [], rejected: [{ provider: 'hetzner', funding: 'managed', reason: 'at most 4 CPU' }],
  quote: { provider: 'aws', priceMicrosPerHour: 728_000 } };

it('shows where the task would run and its price, follows the Computer and the clock, and highlights a change', async () => {
  let price = 85_000;
  const ui = await consolePage({ clock: true, api: ({ path }) => path.startsWith('/api/projects/p1/computer-route')
    ? (path.includes('cpu=8') ? aws : hetzner(price)) : undefined });
  await ui.run(FIXTURE);
  await ui.run(`
    S.meta = { ...(S.meta || {}), hosted: true };
    S.worldProviderConnections = ${CONNECTIONS};
    fixture().innerHTML = '<div id="tf-page">' + computerBlockHtml('computer', undefined, { provider: 'any', flavor: 'headless', network: { unrestricted: true } }, { price: true })
      + computerQuoteHtml() + '</div>';
    window.quote = wireComputerQuote(document.getElementById('tf-page'), 'p1');
  `);
  const row = ui.page.locator('#tf-quote');
  await expect.poll(() => row.textContent()).toBe('Hetzner · 2 CPU · 4 GB · 20 GB disk · $0.085/h of credits');
  expect(await row.getAttribute('title')).toBe('Chosen: cheapest that fits. At most $0.085/h of credits: it never runs on a dearer computer, '
    + 'and waits instead. Next: AWS $0.194/h.');
  // What Run sends: the quote on the line.
  expect(await ui.run('quote.forStart()')).toEqual({ provider: 'hetzner', priceMicrosPerHour: 85_000 });
  // Any change to the Computer asks again.
  await ui.page.locator('#fixture .cf-cpu').fill('8');
  await expect.poll(() => row.textContent()).toBe('AWS · 8 CPU · 16 GB · 20 GB disk · $0.728/h of credits');
  expect(ui.calls.at(-1)?.path).toBe('/api/projects/p1/computer-route?cpu=8');
  expect(await row.getAttribute('title')).toContain('Can’t use: Hetzner (at most 4 CPU).');
  expect(await row.evaluate((el) => el.classList.contains('flash'))).toBe(true);
  // …and so does the clock, every 30 s: a new price is highlighted.
  await ui.page.locator('#fixture .cf-cpu').fill('');
  await expect.poll(() => row.textContent()).toBe('Hetzner · 2 CPU · 4 GB · 20 GB disk · $0.085/h of credits');
  await row.evaluate((el) => el.classList.remove('flash'));
  price = 97_000;
  const before = ui.calls.length;
  await ui.page.clock.runFor(30_000);
  await expect.poll(() => row.textContent()).toBe('Hetzner · 2 CPU · 4 GB · 20 GB disk · $0.097/h of credits');
  expect(ui.calls.length).toBeGreaterThan(before);
  expect(await row.evaluate((el) => el.classList.contains('flash'))).toBe(true);
  // A Run refused because it now costs more: the new line, highlighted; the next Run sends it.
  await row.evaluate((el) => el.classList.remove('flash'));
  await ui.run(`quote.show(${JSON.stringify(hetzner(120_000))})`);
  expect(await row.textContent()).toBe('Hetzner · 2 CPU · 4 GB · 20 GB disk · $0.12/h of credits');
  expect(await row.evaluate((el) => el.classList.contains('flash'))).toBe(true);
  expect(await ui.run('quote.forStart()')).toEqual({ provider: 'hetzner', priceMicrosPerHour: 120_000 });
  // The max price field, under More, is the ceiling; cleared, it says so.
  await ui.page.locator('#fixture summary').click();
  await ui.page.locator('#fixture .cf-max-price').fill('0.2');
  expect(await ui.run(`computerOverride(document.querySelector('#fixture .computer-field'))`)).toEqual({ maxPriceMicrosPerHour: 200_000 });
  expect(ui.errors).toEqual([]);
  await ui.close();
});

it('says when a task would use its own account, wait, or find no computer, and offers a raise when only dearer ones have room', async () => {
  const ui = await consolePage();
  const views = await ui.run<Array<{ text: string; tip: string; state?: string } | null>>(`[
    computerQuoteView({ provider: 'e2b', funding: 'own', machine: { cpu: 2, memoryMb: 2048, diskGb: 22 }, priceMicrosPerHour: 0, listMicrosPerHour: 133200,
      reason: 'your own account', next: [{ provider: 'hetzner', funding: 'managed', priceMicrosPerHour: 85000 }], rejected: [], quote: { provider: 'e2b', priceMicrosPerHour: 0 } }),
    computerQuoteView({ provider: 'any', funding: 'managed', waits: true, reason: 'Every computer this task can use is full (Hetzner (tavya’s): all 4 in use). Waiting for one to free up.',
      next: [], rejected: [], quote: { provider: 'any', priceMicrosPerHour: 85000 } }),
    computerQuoteView({ provider: 'any', funding: 'managed', reason: 'No computer this organization can use fits this task: Hetzner (tavya’s): at most 4 CPU.', next: [], rejected: [] }),
    computerQuoteView({ provider: 'none', funding: 'own', reason: 'no computer', next: [], rejected: [], quote: { provider: 'none', priceMicrosPerHour: 0 } }),
  ]`);
  expect(views[0]).toEqual({ text: 'E2B · 2 CPU · 2 GB · 22 GB disk · your account',
    tip: 'Chosen: your own account. On your E2B account, about $0.133/h on its bill; nothing from credits. Next: Hetzner $0.085/h.' });
  expect(views[1]).toMatchObject({ text: 'Waits for a computer · up to $0.085/h', state: 'waits' });
  expect(views[2]).toMatchObject({ text: 'No computer fits', state: 'unfit' });
  expect(views[3]).toBeNull();
  // The wait's fix: start it on the cheapest with room, at its price.
  const fixes = await ui.run(`setupFixes("Every computer this task can use at up to $0.085/h is full (Hetzner (tavya's): all 4 in use). Waiting for one to free up, or run on AWS (tavya's) at $0.194/h.", 'p1', 't1')`);
  expect(fixes).toEqual([{ label: 'Run on AWS at $0.194/h', title: 'Let it cost up to $0.194 an hour of credits, and try now',
    action: { computerPrice: 194_000, taskId: 't1' } }]);
  await ui.run(`document.getElementById('main').innerHTML = '<div class="wait-notice">Waiting for a machine' + fixesHtml(setupFixes("No computer this task can use costs up to $0.00/h. Waiting for one, or run on Hetzner (tavya's) at $0.085/h.", 'p1', 't1')) + '</div>'; installComputerPriceFix();`);
  await ui.page.getByRole('button', { name: 'Run on Hetzner at $0.085/h' }).click();
  await expect.poll(() => ui.calls.find((call) => call.path === '/api/tasks/t1/computer-price')?.body).toEqual({ maxPriceMicrosPerHour: 85_000 });
  expect(ui.errors).toEqual([]);
  await ui.close();
});
