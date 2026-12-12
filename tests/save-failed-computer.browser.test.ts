import { afterAll, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

// A task whose computer was stopped because its last save failed (world/save-failure.ts;
// pramana #204, task #1297): one small "Not saved" mark beside Free computer, the why on
// hover; Free computer (which asks first) lets the unsaved changes go.
it('marks a computer whose save failed and explains it on hover, beside Free computer', async () => {
  const ui = await consolePage();
  const failed = { provider: 'fly', state: 'parked', saveFailed: { error: 'restic: no space left on device', at: 1 } };
  const html = await ui.run<string>(`freeComputerButton({ status: 'cancelled', heldComputer: ${JSON.stringify(failed)} })`);
  await ui.run(`document.getElementById('main').innerHTML = ${JSON.stringify(html)}`);
  const mark = ui.page.locator('#main .save-failed');
  expect(await mark.textContent()).toBe('Not saved');
  expect(await mark.getAttribute('title')).toBe('Its computer is stopped: saving it failed (restic: no space left on device). Its disk is kept, '
    + 'costing a little, until you free it. Freeing deletes the machine and disk; what changed since its last save is lost.');
  expect(await ui.page.locator('#main #free-computer').textContent()).toBe('Free computer');
  // An ordinary held computer has no mark.
  expect(await ui.run<string>(`freeComputerButton({ status: 'cancelled', heldComputer: { provider: 'fly', state: 'parked' } })`)).not.toContain('Not saved');
  expect(ui.errors).toEqual([]);
  await ui.close();
});
