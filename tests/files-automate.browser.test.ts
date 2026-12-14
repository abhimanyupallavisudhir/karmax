import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { TriggerScheduler } from '../src/platform/trigger-scheduler.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import type { KarmaxApi } from '../src/platform/api.js';

// Automate… in the shipped console (wiki planned/files-drive Phase 3
// "Automations"; features/project-files § Automations): a folder's ⋯ opens
// the task form with a `file.added` trigger for that folder, filled in; once
// saved, the folder shows a mark naming the automation. Real gateway, real Git
// remote and restic data, the real trigger dispatcher. Screens land in
// design/files/ when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

it('a folder\'s ⋯ → Automate… opens the task form with its trigger; saved, the folder is marked with what watches it', async () => {
  const f = await projectFilesFixture(cleanups);
  const api = (f.gateway as any).deps.api as KarmaxApi;
  const scheduler = new TriggerScheduler({ store: f.store, bus: new KarmaxBus(), reconcileMs: 0, inboxSweepMs: 0, fire: async () => ({}),
    mayReadFile: (task, event) => api.fileEventReadable(task, event) });
  api.setTriggerArmer(scheduler);
  await scheduler.start();
  cleanups.push(() => scheduler.stop());
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.waitForTimeout(400); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const pages = page.locator('.files-row', { hasText: 'pages' });

  await step('the folder\'s ⋯ menu offers Automate…; a file\'s does not', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw`);
    await pages.waitFor();
    await page.locator('.files-row', { hasText: 'big.bin' }).click({ button: 'right' });
    await page.locator('.files-menu button', { hasText: 'Copy' }).waitFor();
    expect(await page.locator('.files-menu button', { hasText: 'Automate…' }).count()).toBe(0);
    await page.keyboard.press('Escape');
    await pages.locator('.files-more').click();
    const automate = page.locator('.files-menu button', { hasText: 'Automate…' });
    await automate.waitFor();
    expect(await automate.getAttribute('title')).toBe('Run a task each time a file lands in this folder');
    expect(await pages.locator('.automation-mark').count()).toBe(0);
    await shoot('automate-menu');
    await automate.click();
  });

  await step('the task form opens with the trigger filled in: file.added, path is like the folder, repeatable', async () => {
    const form = page.locator('#tf-page:not([aria-busy])');
    await form.waitFor();
    expect(await form.locator('#ev-type').inputValue()).toBe('file.added');
    expect(await form.locator('#ev-conds .ev-path').inputValue()).toBe('path');
    expect(await form.locator('#ev-conds .ev-op').inputValue()).toBe('glob');
    expect(await form.locator('#ev-conds .ev-val').inputValue()).toBe('site/data/raw/pages/**');
    expect(await form.locator('#trig-repeatable').isChecked()).toBe(true);
    // A name pattern narrows it, written into the same condition.
    await form.locator('#ev-conds .ev-val').fill('site/data/raw/pages/**/*.csv');
    await form.locator('[data-field="prompt"]').fill('Summarize the new CSV file in one line.');
    await form.locator('#ev-trigger').scrollIntoViewIfNeeded();
    await shoot('automate-form');
    await form.locator('#tf-queue').click();
    await form.waitFor({ state: 'detached' });
  });

  await step('saved: armed and repeatable with the trigger as filled in; the folder shows a mark naming it', async () => {
    const saved = (await f.store.listTasks(f.project.id)).find((task) => (task.params?.triggers as any)?.[0]?.type === 'file.added')!;
    expect(saved, 'the automation was saved').toBeTruthy();
    expect(saved.params.repeatable).toBe(true);
    expect(saved.params.triggerState).toBe('armed');
    expect(saved.params.triggers).toEqual([{ kind: 'event', type: 'file.added', source: 'files', where: { path: { glob: 'site/data/raw/pages/**/*.csv' } }, recurring: true }]);
    await page.goto(`${f.server.url}/personal/site-builder/files/site/data/raw`);
    const mark = pages.locator('.automation-mark');
    await mark.waitFor();
    expect(await mark.getAttribute('title')).toMatch(/^When a file lands here: (#\d+ )?Summarize the new CSV file in one line\.? \(\*\.csv\)$/);
    expect(await page.locator('.files-row', { hasText: 'big.bin' }).locator('.automation-mark').count()).toBe(0);
    await pages.hover();
    await shoot('automate-mark');
  });
  expect(errors).toEqual([]);
}, 120_000);
