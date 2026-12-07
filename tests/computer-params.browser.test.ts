import { afterAll, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

/** A running task's Computer in its Parameters tab: it can grow (CPU, memory,
 * disk) and change when it hibernates, but stays the same provider, experience
 * and network — those would be a different computer. */
it('lets a running task resize its computer, and nothing else about it', async () => {
  const ui = await consolePage();
  const render = (editable: string[]) => ui.run(`
    S.tasks = [{ id: 't', projectId: 'p', workflow: 'software-dev', params: { computer: { diskGb: 40 } } }];
    S.schema = [{ name: 'software-dev', params: [{ name: 'computer', type: 'computer', label: 'Computer', scopes: ['task', 'project', 'global'], bind: 'computer', mutable: 'always' }] }];
    S.paramDefaults = { computer: { provider: 'e2b', cpu: 2, memoryMb: 2048, flavor: 'headless', network: { unrestricted: true } } };
    S.worldProviderConnections = [{ provider: 'e2b', enabled: true, credentialConfigured: true }];
    document.getElementById('main').innerHTML = paramsSection({ taskId: 't', workflow: 'software-dev', stage: 'do',
      editableParams: ${JSON.stringify(editable)}, agents: {}, messages: [], participants: [] });
  `);
  await render(['computer']);
  const block = ui.page.locator('#tp-params .tp-computer .computer-field');
  const disabled = () => block.evaluate((box) => Object.fromEntries(['provider', 'cpu', 'memory', 'disk', 'flavor', 'hibernate', 'network']
    .map((key) => [key, box.querySelector(`.cf-${key}`)!.matches(':disabled')])));
  // It can also move to another connected cloud provider (at its next pause).
  expect(await disabled()).toEqual({ provider: false, cpu: false, memory: false, disk: false, flavor: true, hibernate: false, network: true });
  await block.locator('.cf-disk').fill('50');
  expect(await ui.run(`collectParamEdits(document.getElementById('tp-params'), paramFields({ workflow: 'software-dev', taskId: 't' }))`))
    .toEqual({ computer: { provider: 'e2b', cpu: 2, memoryMb: 2048, diskGb: 50, flavor: 'headless', network: { unrestricted: true } } });
  // When the browser goes through the person's computer can change too (wiki features/browsing-relay).
  expect(await block.locator('.cf-browse').evaluate((select) => (select as unknown as { disabled: boolean }).disabled)).toBe(false);
  await block.locator('.computer-more summary').click();
  await block.locator('.cf-browse').selectOption('always');
  expect(await ui.run(`collectParamEdits(document.getElementById('tp-params'), paramFields({ workflow: 'software-dev', taskId: 't' }))`))
    .toMatchObject({ computer: { diskGb: 50, browseVia: 'always' } });
  // Once used up (past the point of no return, or finished), the whole block is frozen.
  await render([]);
  expect(Object.values(await disabled()).every(Boolean)).toBe(true);
  expect(await ui.page.locator('#tp-params .tp-computer .pf-lock').count()).toBe(1);
  expect(ui.errors).toEqual([]);
  await ui.close();
});

// pramana#3: 50 GB was saved while the task waited on a job, and nothing said
// the computer would only move once the task paused with nothing running.
it('marks a size the running computer has not reached yet', async () => {
  const ui = await consolePage();
  const render = (change: unknown) => ui.run(`
    S.tasks = [{ id: 't', projectId: 'p', workflow: 'software-dev', params: { computer: { diskGb: 50 } } }];
    S.schema = [{ name: 'software-dev', params: [{ name: 'computer', type: 'computer', label: 'Computer', scopes: ['task', 'project', 'global'], bind: 'computer', mutable: 'always' }] }];
    S.paramDefaults = { computer: { provider: 'e2b', cpu: 2, memoryMb: 2048, flavor: 'headless', network: { unrestricted: true } } };
    S.worldProviderConnections = [{ provider: 'e2b', enabled: true, credentialConfigured: true }];
    document.getElementById('main').innerHTML = paramsSection({ taskId: 't', workflow: 'software-dev', stage: 'do', status: 'waiting',
      editableParams: ['computer'], agents: {}, messages: [], participants: [], computerChange: ${JSON.stringify(change)} });
  `);
  await render({ from: { cpu: 2, memoryMb: 2048 }, to: { cpu: 2, memoryMb: 2048, diskGb: 50 } });
  const chip = ui.page.locator('#tp-params .tp-computer .computer-pending');
  expect(await chip.textContent()).toBe('Moves at next pause');
  expect(await chip.getAttribute('title'))
    .toBe('Still 2 CPU · 2 GB. Moves to 2 CPU · 2 GB · 50 GB disk when the task next pauses with nothing running.');
  await render(null);
  expect(await chip.count()).toBe(0);
  expect(ui.errors).toEqual([]);
  await ui.close();
});

// A task's max price (wiki features/compute-routing § Max price) shows on its
// Computer beside More, and its tip says who set it or that it is a Task
// default; with none, nothing extra (owner, 2026-12-07: it could not be found).
it('shows an existing task\'s max price beside More, with who set it, and edits it', async () => {
  const ui = await consolePage();
  const render = (params: unknown, defaults: unknown = {}, editable = ['computer']) => ui.run(`
    S.tasks = [{ id: 't', projectId: 'p', workflow: 'software-dev', params: ${JSON.stringify(params)} }];
    S.schema = [{ name: 'software-dev', params: [{ name: 'computer', type: 'computer', label: 'Computer', scopes: ['task', 'project', 'global'], bind: 'computer', mutable: 'always' }] }];
    S.paramDefaults = { computer: { provider: 'any', flavor: 'headless', network: { unrestricted: true }, ...${JSON.stringify(defaults)} } };
    S.meta = { ...(S.meta || {}), hosted: true };
    S.worldProviderConnections = [{ provider: 'hetzner', enabled: true, credentialConfigured: true, managed: true }];
    document.getElementById('main').innerHTML = paramsSection({ taskId: 't', workflow: 'software-dev', stage: 'do', status: 'waiting',
      editableParams: ${JSON.stringify(editable)}, agents: {}, messages: [], participants: [] });
  `);
  const block = ui.page.locator('#tp-params .tp-computer .computer-field');
  const chip = block.locator('.computer-more > summary .cf-price-chip');
  const tip = () => block.locator('.cf-max-price').evaluate((input) => input.closest('label')!.querySelector('.info-dot')!.getAttribute('title'));
  // Set by a person: beside More, and who in the tips.
  await render({ computer: { cpu: 8, maxPriceMicrosPerHour: 332_000 }, _maxPriceBy: { by: 'user:u1', label: 'Abhimanyu', at: 1 } });
  expect(await chip.textContent()).toBe('· Max $0.332/h');
  expect(await chip.getAttribute('title')).toBe('Set by Abhimanyu');
  expect(await tip()).toMatch(/^Set by Abhimanyu\. The most an hour of its computer may take from your credits\..*Blank: no limit\.$/);
  // Editable like the rest of its Computer: changed, saved as the task's own.
  await block.locator('.computer-more summary').click();
  expect(await block.locator('.cf-max-price').inputValue()).toBe('0.332');
  await block.locator('.cf-max-price').fill('0.352');
  await block.locator('.cf-max-price').dispatchEvent('change');
  expect(await chip.textContent()).toBe('· Max $0.352/h');
  expect(await ui.run(`collectParamEdits(document.getElementById('tp-params'), paramFields({ workflow: 'software-dev', taskId: 't' }))`))
    .toMatchObject({ computer: { cpu: 8, maxPriceMicrosPerHour: 352_000 } });
  // Cleared: no limit, sent as null so the edit drops it.
  await block.locator('.cf-max-price').fill('');
  await block.locator('.cf-max-price').dispatchEvent('change');
  expect(await chip.count()).toBe(0);
  expect(await ui.run(`collectParamEdits(document.getElementById('tp-params'), paramFields({ workflow: 'software-dev', taskId: 't' }))`))
    .toMatchObject({ computer: { maxPriceMicrosPerHour: null } });
  // From a Task default.
  await render({ computer: { cpu: 8 } }, { maxPriceMicrosPerHour: 500_000 });
  expect(await chip.textContent()).toBe('· Max $0.50/h');
  expect(await chip.getAttribute('title')).toBe('From Task defaults');
  // None: nothing beside More, and the field says so.
  await render({ computer: { cpu: 8 } });
  expect(await chip.count()).toBe(0);
  expect(await block.locator('.cf-max-price').getAttribute('placeholder')).toBe('No limit');
  expect(await tip()).toMatch(/^The most an hour.*Blank: no limit\.$/);
  // A finished task shows it, frozen.
  await render({ computer: { maxPriceMicrosPerHour: 97_000 }, _maxPriceBy: { by: 'task:x', label: '#12\'s agent', at: 1 } }, {}, []);
  expect(await chip.getAttribute('title')).toBe('Set by #12\'s agent');
  expect(await block.locator('.cf-max-price').isDisabled()).toBe(true);
  expect(ui.errors).toEqual([]);
  await ui.close();
});
