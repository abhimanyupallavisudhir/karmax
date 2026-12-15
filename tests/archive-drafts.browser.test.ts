// Task #1324 (2026-12-08): "Drafts should have archive buttons, in addition to
// the delete button." A draft's row (and its own page) has the console's
// Archive icon beside Delete; archived, the draft keeps its draft row under
// Archived with Unarchive in place of Archive, and opens as its form, whose
// Unarchive brings it back as it was. Archive asks nothing (it is undone in one
// click); a task waiting for its trigger is disarmed by it and stays a draft
// when unarchived.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('a draft is archived from its row, its page and the keyboard, and unarchived as it was; an armed one is disarmed', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.94', viewport: { width: 1280, height: 860 } });
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const create = (body: Record<string, unknown>) => consoleRequest(context, g.url, 'POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', ...body });
    const footer = await create({ params: { prompt: 'Fix the footer' }, draft: true });
    const waiting = await create({ params: { prompt: 'Announce the release', triggers: [{ kind: 'event', type: 'deploy.done' }] } });
    expect(waiting.params.triggerState).toBe('armed');
    const stored = async (id: string) => (await g.store.getTask(id))!.params;
    const draftRow = (id: string) => page.locator(`#main .task-row[data-draft="${id}"]`);
    const toast = page.locator('.toast').last();

    await step('a draft row has Archive beside Delete, and archiving asks nothing', async () => {
      // Drafts ask nothing, so they are in the Drafts view, not For me.
      await page.goto(`${g.url}/acme/website?q=${encodeURIComponent('is:my-draft -is:archived')}`);
      const row = draftRow(footer.id);
      await row.waitFor();
      await row.hover();
      const buttons = await row.locator('.task-right button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || el.textContent!.trim()));
      expect(buttons).toEqual(['Run task', 'Archive', 'Delete']);
      if (process.env.KARMAX_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/draft-row.png` });
      expect(await row.locator('[data-archive]').getAttribute('title')).toBe('Archive — hide from the list');
      // The same control as a started task's row: the same icon.
      expect(await row.locator('[data-archive] svg').innerHTML()).toContain('<rect x="3" y="4" width="18" height="4" rx="1"></rect>');
      await row.locator('[data-archive]').click();
      await expect.poll(() => row.count()).toBe(0);
      await expect.poll(() => toast.innerText()).toMatch(/Archived “Fix the footer”\s*Undo/);
      expect((await stored(footer.id)).archived).toBe(true);
      expect(dialogs).toEqual([]);
    });

    await step('Undo brings it back, and e on the row puts it away again', async () => {
      await toast.locator('.toast-action').click();
      await draftRow(footer.id).waitFor();
      expect((await stored(footer.id)).archived).toBe(false);
      await draftRow(footer.id).focus();
      await page.keyboard.press('e');
      await expect.poll(async () => (await stored(footer.id)).archived).toBe(true);
      await expect.poll(() => draftRow(footer.id).count()).toBe(0);
    });

    await step('a task waiting for its trigger is disarmed by Archive', async () => {
      await page.goto(`${g.url}/acme/website?q=-is%3Aarchived`);
      const row = page.locator(`#main .task-row[data-armed="${waiting.id}"]`);
      await row.waitFor();
      await row.hover();
      expect(await row.locator('[data-archive]').getAttribute('title')).toBe('Archive — hide from the list; its trigger stops');
      await row.locator('[data-archive]').click();
      await expect.poll(() => row.count()).toBe(0);
      await expect.poll(() => toast.innerText()).toMatch(/its trigger stopped/);
      const params = await stored(waiting.id);
      expect(params).toMatchObject({ archived: true, draft: true, triggers: [{ kind: 'event', type: 'deploy.done' }] });
      expect(params.triggerState).toBeUndefined();
      expect(dialogs).toEqual([]);
    });

    await step('under Archived both are draft rows with Unarchive and Delete', async () => {
      await page.goto(`${g.url}/acme/website?q=is%3Aarchived`);
      for (const task of [footer, waiting]) {
        const row = draftRow(task.id);
        await row.waitFor();
        await row.hover();
        expect(await row.locator('.task-state').innerText()).toMatch(/^Draft/);
        expect(await row.locator('.task-title .chip').innerText()).toMatch(/archived/i);
        const buttons = await row.locator('.task-right button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || el.textContent!.trim()));
        expect(buttons).toEqual(['Unarchive', 'Delete']);
      }
      if (process.env.KARMAX_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/archived-drafts.png` });
    });

    await step('an archived draft opens as its form, whose Unarchive brings it back as it was', async () => {
      await draftRow(footer.id).click();
      const button = page.locator('#tf-archive');
      await button.waitFor();
      expect(await button.getAttribute('aria-label')).toBe('Unarchive');
      await expect.poll(() => page.locator('#tf-archived').count()).toBe(1);
      expect(await page.locator('#tf-body textarea[data-field="prompt"]').inputValue()).toBe('Fix the footer');
      if (process.env.KARMAX_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/archived-draft-page.png` });
      await button.click();
      await expect.poll(() => button.getAttribute('aria-label')).toBe('Archive');
      expect(await page.locator('#tf-archived').count()).toBe(0);
      expect(await stored(footer.id)).toMatchObject({ archived: false, draft: true, prompt: 'Fix the footer' });
    });

    await step("Archive on the draft's own page keeps what was typed and leaves the page", async () => {
      const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
      await prompt.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' and the header');
      await page.locator('#tf-archive').click();
      await expect.poll(() => page.locator('#tf-page').count()).toBe(0);
      await expect.poll(async () => (await stored(footer.id))).toMatchObject({ archived: true, draft: true, prompt: 'Fix the footer and the header' });
      expect(dialogs).toEqual([]);
    });

    await step('unarchived, the armed one stays a draft', async () => {
      await page.goto(`${g.url}/acme/website?q=is%3Aarchived`);
      const row = draftRow(waiting.id);
      await row.hover();
      await row.locator('[data-unarchive]').click();
      await expect.poll(() => row.count()).toBe(0);
      const params = await stored(waiting.id);
      expect(params).toMatchObject({ archived: false, draft: true });
      expect(params.triggerState).toBeUndefined();
      await page.goto(`${g.url}/acme/website?q=-is%3Aarchived`);
      await draftRow(waiting.id).waitFor();
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
