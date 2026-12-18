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
    fixture().innerHTML = '<div id="tf-page">' + computerBlockHtml('computer', undefined, { provider: 'any', flavor: 'headless', network: { unrestricted: true } })
      + computerQuoteHtml() + '</div>';
    window.quote = wireComputerQuote(document.getElementById('tf-page'), 'p1');
  `);
  const row = ui.page.locator('#tf-quote');
  await expect.poll(() => row.textContent()).toBe('Hetzner · 2 CPU · 4 GB · 20 GB disk · $0.085/h of credits');
  expect(await row.getAttribute('title')).toBe('Chosen: cheapest that fits. An estimate as things stand, not a limit: '
    + 'set a max price under More to cap it. Next: AWS $0.194/h.');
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
  // Run never makes the quote a max price: that is only what is typed under More, shown beside it.
  await ui.page.locator('#fixture summary').click();
  expect(await ui.page.locator('#fixture .cf-max-price').getAttribute('placeholder')).toBe('No limit');
  expect(await ui.page.locator('#fixture .cf-price-chip').count()).toBe(0);
  await ui.page.locator('#fixture .cf-max-price').fill('0.2');
  await ui.page.locator('#fixture .cf-max-price').dispatchEvent('change');
  expect(await ui.run(`computerOverride(document.querySelector('#fixture .computer-field'))`)).toEqual({ maxPriceMicrosPerHour: 200_000 });
  expect(await ui.page.locator('#fixture .cf-price-chip').textContent()).toBe('· Max $0.20/h');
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

it('stops a task whose max price is below every computer that fits with one short line, the detail folded, and both ways out (pramana #230)', async () => {
  const ui = await consolePage();
  const said = "This task's max price, $0.332/h, is below every computer that can take it: the cheapest is Hetzner (tavya's) at $0.352/h "
    + "for 8 CPU · 8 GB · 217 GB disk (the disk holds this project's data, 193 GB); 16 of its 20 CPUs in use. "
    + "Run on Google Cloud (tavya's) at $0.536/h to start now, or allow $0.352/h to wait for Hetzner (tavya's).";
  expect(await ui.run(`plainTaskError(${JSON.stringify(said)})`)).toMatchObject({
    summary: 'Its max price ($0.332/h) is below every computer that can take it.', detail: said, generic: false });
  expect(await ui.run(`setupFixes(${JSON.stringify(said)}, 'p1', 't1')`)).toEqual([
    { label: 'Run on Google Cloud at $0.536/h', title: 'Let it cost up to $0.536 an hour of credits, and try now', action: { computerPrice: 536_000, taskId: 't1' } },
    { label: 'Allow $0.352/h', title: 'Let it cost up to $0.352 an hour of credits: it waits for Hetzner to have room', action: { computerPrice: 352_000, taskId: 't1' } }]);
  // Only the cheaper way when none with room is left; only the one way when the cheapest has room.
  expect(await ui.run(`setupFixes("This task's max price, $0.33/h, is below every computer that can take it: the cheapest is Hetzner (tavya's) at $0.352/h; all 4 in use. Allow $0.352/h to wait for Hetzner (tavya's).", 'p1', 't1').map((fix) => fix.label)`))
    .toEqual(['Allow $0.352/h']);
  // A named provider's: said as what it costs.
  expect((await ui.run<{ summary: string }>(`plainTaskError("This task's max price, $0.10/h, is below AWS (tavya's), the computer it names, at $0.19/h. Run on AWS (tavya's) at $0.19/h to start it, or change its Computer.")`)).summary)
    .toBe('Its max price ($0.10/h) is below what AWS costs.');
  // On the page: the short line, both buttons (the second quieter), the full text folded under Details; the second raises the price too.
  await ui.run(`document.getElementById('main').innerHTML = taskErrorHtml(${JSON.stringify(said)}, 'p1', 't1'); installComputerPriceFix();`);
  expect(await ui.page.locator('#main .msg-text').textContent()).toMatch(/^Its max price \(\$0\.332\/h\) is below every computer that can take it\.\s*Run on Google Cloud at \$0\.536\/h\s*Allow \$0\.352\/h$/);
  expect(await ui.page.getByRole('button', { name: 'Allow $0.352/h' }).evaluate((el) => el.classList.contains('ghost'))).toBe(true);
  expect(await ui.page.locator('#main .error-details pre').textContent()).toBe(said);
  await ui.page.getByRole('button', { name: 'Allow $0.352/h' }).click();
  await expect.poll(() => ui.calls.find((call) => call.path === '/api/tasks/t1/computer-price')?.body).toEqual({ maxPriceMicrosPerHour: 352_000 });
  // The Parameters line of such a task: what it takes, the reason on hover.
  expect(await ui.run(`computerQuoteView({ provider: 'any', funding: 'managed', reason: ${JSON.stringify(said)}, ceilingMicrosPerHour: 332000, minimumMicrosPerHour: 352000, next: [], rejected: [] })`))
    .toEqual({ text: 'Max price too low · needs $0.352/h', state: 'unfit', tip: said });
  expect(ui.errors).toEqual([]);
  await ui.close();
});

// pramana #231 (2026-12-18): "Waiting for a machine" with a tooltip and an
// "Open hetzner.com" button. The line says why; its buttons each end the wait in one click.
it('says in its line why a task waits for a machine, and offers only one-click fixes, Remove max price among them', async () => {
  const ui = await consolePage({ api: ({ path }) => path === '/api/tasks/t1/computer-price' ? { maxPriceMicrosPerHour: null, applied: ['computer'], retried: true, retryAvailable: true } : undefined });
  const detail = "Every computer this task can use at up to $0.357/h is full (Hetzner (tavya's): Hetzner refused a 8-CPU, 16 GB server: "
    + "tavya's Hetzner account has no 8 CPUs free. tavya waits until there is room, or runs the task elsewhere). "
    + "Waiting for one to free up, or run on Google Cloud (tavya's) at $0.547/h.";
  const waiting = (params: object) => `S.tasks = [{ id: 't1', params: ${JSON.stringify(params)} }];
    document.getElementById('main').innerHTML = conversationWaitNotice({ taskId: 't1', projectId: 'p1', status: 'waiting',
      waitingFor: { kind: 'retry', summary: 'Waiting for a machine', detail: ${JSON.stringify(detail)}, ahead: 1 } });`;
  await ui.run(`installComputerPriceFix(); ${waiting({ computer: { cpu: 8, maxPriceMicrosPerHour: 357_000 }, _maxPriceBy: { by: 'user:u1', label: 'Ann' } })}`);
  const line = ui.page.locator('#main .wait-notice');
  expect(await line.innerText()).toMatch(/^Waiting for a machine · Hetzner at its CPU limit; others above max \$0\.357\/h · 1 ahead\s*Run on Google Cloud at \$0\.547\/h\s*Remove max price$/);
  expect(await line.getAttribute('title')).toBe(detail);
  expect(await line.locator('a').count()).toBe(0);
  await ui.page.getByRole('button', { name: 'Remove max price' }).click();
  await expect.poll(() => ui.calls.find((call) => call.path === '/api/tasks/t1/computer-price')?.body).toEqual({ maxPriceMicrosPerHour: null });
  await expect.poll(() => ui.page.locator('.toast span').first().textContent()).toBe('No max price: trying now');
  // Its price is a Task default's: removing the task's own would change nothing, so it is not offered.
  await ui.run(waiting({ computer: { cpu: 8 } }));
  expect(await line.locator('button').evaluateAll((buttons) => buttons.map((button) => button.textContent))).toEqual(['Run on Google Cloud at $0.547/h']);
  // tavya's own account full, nothing to choose: the line says which limit, and offers nothing.
  await ui.run(`document.getElementById('main').innerHTML = conversationWaitNotice({ taskId: 't1', projectId: 'p1', status: 'waiting',
    waitingFor: { kind: 'retry', summary: 'Waiting for a machine', detail: "tavya's Hetzner Cloud computers are using 9 of their 16 CPUs (Hetzner Cloud's own limit, which counts machines tavya does not run); waiting for room." } });`);
  expect(await line.innerText()).toBe('Waiting for a machine · Hetzner Cloud: 9 of 16 CPUs in use (its own limit)');
  expect(await line.locator('a, button').count()).toBe(0);
  expect(ui.errors).toEqual([]);
  await ui.close();
});

it('says what the price button did: trying now, or saved and press Retry (pramana #230)', async () => {
  // pramana #230's card, in the release-before-last's words: stopped on "No machine for a day".
  const said = "No machine for a day: Every computer this task can use at up to $0.332/h is full (Hetzner (tavya's): $0.352/h, above $0.332/h). "
    + "Waiting for one to free up, or run on Google Cloud (tavya's) at $0.536/h.";
  let answer: Record<string, unknown> = { maxPriceMicrosPerHour: 536_000, applied: ['computer'], retried: true, retryAvailable: true };
  const ui = await consolePage({ api: ({ path }) => path === '/api/tasks/t1/computer-price' ? answer : undefined });
  const press = async () => {
    await ui.run(`document.querySelectorAll('.toast').forEach((t) => t.remove());
      document.getElementById('main').innerHTML = taskErrorHtml(${JSON.stringify(said)}, 'p1', 't1');`);
    await ui.page.getByRole('button', { name: 'Run on Google Cloud at $0.536/h' }).click();
    const shown = ui.page.locator('.toast span').first();
    await expect.poll(() => shown.textContent()).not.toBeNull();
    return shown.textContent();
  };
  await ui.run('installComputerPriceFix()');
  expect(await press()).toBe('Up to $0.536/h: trying now');
  expect(ui.calls.find((call) => call.path === '/api/tasks/t1/computer-price')?.body).toEqual({ maxPriceMicrosPerHour: 536_000 });
  // Saved, but nothing tried it: the toast says what to press, never "trying now".
  answer = { maxPriceMicrosPerHour: 536_000, applied: ['computer'], retried: false, retryAvailable: true };
  expect(await press()).toBe('Up to $0.536/h saved. Press Retry to run it');
  answer = { maxPriceMicrosPerHour: 536_000, applied: ['computer'], retried: false, retryAvailable: false };
  expect(await press()).toBe('Up to $0.536/h saved');
  expect(ui.errors).toEqual([]);
  await ui.close();
});
