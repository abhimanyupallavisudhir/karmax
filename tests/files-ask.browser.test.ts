import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import { consoleRequest, launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

// Ask about this… and Start a task with it… in the shipped console (wiki
// features/project-files § Ask and tasks on files): what is picked in Files —
// one row, a selection, the open folder — goes to Ask or the task form as
// references, shown as chips, sent with the question and kept with the task.
// A real gateway with real Git remotes and restic data. Screens land in
// design/files/ when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';

it('asks about one file or a selection, and starts a task with a folder, its references visible and kept', async () => {
  const f = await projectFilesFixture(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 900 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const pages = `${f.server.url}/personal/site-builder/files/site/data/raw/pages`;
  const ask = page.locator('dialog.ask-dialog');
  const chips = ask.locator('.file-ref-chip');
  // What an Ask sends: answered with a draft of this project, so its page opens (this fixture runs no workflows).
  const asked: any[] = [];
  const answer = await consoleRequest(context, f.server.url, 'POST', `/api/projects/${f.project.id}/tasks`, { draft: true, prompt: 'Stand-in' });
  await page.route('**/api/organizations/*/ask', async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
  });
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

  await step('a row\'s menu offers both, with their keys', async () => {
    await page.goto(pages);
    await page.locator('.files-link', { hasText: 'a.txt' }).waitFor();
    await page.locator('.files-row', { hasText: 'a.txt' }).click({ button: 'right' });
    const items = page.locator('.files-menu button');
    await items.first().waitFor();
    const texts = await items.allInnerTexts();
    expect(texts).toEqual(expect.arrayContaining([expect.stringMatching(/^Ask about this…\s*⇧?A$/), expect.stringMatching(/^Start a task with it…\s*⇧?N$/)]));
    expect(await page.locator('.files-menu button', { hasText: 'Ask about this…' }).getAttribute('title')).toMatch(/as you can/);
  });

  await step('Ask about this… opens Ask with the file attached; the question goes with it', async () => {
    await page.locator('.files-menu button', { hasText: 'Ask about this…' }).click();
    await chips.first().waitFor();
    expect(await chips.allInnerTexts()).toEqual([expect.stringContaining('a.txt')]);
    expect(await chips.first().getAttribute('title')).toBe('Site Builder / site/data/raw/pages/a.txt');
    await ask.locator('textarea').fill('What does this say?');
    await shoot('ask-about-file');
    await ask.locator('button[value="submit"]').click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toEqual({ prompt: 'What does this say?', projectFiles: [{ projectId: f.project.id, path: 'site/data/raw/pages/a.txt', kind: 'file' }] });
    await ask.waitFor({ state: 'detached' });
  });

  await step('a selection: ⇧A attaches every row picked; ✕ takes one off; the draft keeps them', async () => {
    await page.goto(pages);
    await page.locator('.files-row', { hasText: 'a.txt' }).locator('.files-link').click({ modifiers: [mod] });
    await page.locator('.files-row', { hasText: 'b.csv' }).locator('.files-link').click({ modifiers: [mod] });
    expect(await page.locator('#files-body .files-row.selected').count()).toBe(2);
    await page.keyboard.press('Shift+A');
    await chips.nth(1).waitFor();
    expect(await chips.allInnerTexts()).toEqual([expect.stringContaining('a.txt'), expect.stringContaining('b.csv')]);
    await shoot('ask-about-selection');
    // The right-click menu says "these" for several.
    await page.keyboard.press('Escape');
    await ask.waitFor({ state: 'detached' });
    await page.locator('.files-row', { hasText: 'b.csv' }).click({ button: 'right' });
    expect(await page.locator('.files-menu button').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringMatching(/^Ask about these…/), expect.stringMatching(/^Start a task with them…/)]));
    await page.keyboard.press('Escape');
    // Ask again: the draft kept both; ✕ removes one.
    await page.locator('.files-row', { hasText: 'b.csv' }).locator('.files-link').focus();
    await page.keyboard.press('Shift+A');
    await chips.nth(1).waitFor();
    await chips.first().locator('.file-chip-x').click();
    expect(await chips.allInnerTexts()).toEqual([expect.stringContaining('b.csv')]);
    await ask.locator('textarea').fill('And this one?');
    await ask.locator('button[value="submit"]').click();
    await expect.poll(() => asked.length).toBe(2);
    expect(asked[1].projectFiles).toEqual([{ projectId: f.project.id, path: 'site/data/raw/pages/b.csv', kind: 'file' }]);
  });

  await step('Start a task with it…: the task form with the folder attached, kept with the draft it saves', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site`);
    await page.locator('.files-link', { hasText: 'docs' }).first().waitFor();
    await page.locator('.files-row[data-name="docs"] .files-link').focus();
    await page.keyboard.press('Shift+N');
    const formChips = page.locator('#tf-project-files .file-ref-chip');
    await formChips.first().waitFor();
    expect(await formChips.allInnerTexts()).toEqual([expect.stringContaining('docs')]);
    expect(await formChips.first().getAttribute('title')).toBe('Site Builder / site/docs');
    await page.locator('textarea[data-field="prompt"]').fill('Tidy the guide in this folder');
    await shoot('start-task-with-folder');
    // Saved as a draft: the reference checked and filled in by the server.
    await expect.poll(async () => {
      const tasks = await consoleRequest(context, f.server.url, 'GET', `/api/projects/${f.project.id}/tasks`);
      return tasks.find((task: any) => task.params?.prompt === 'Tidy the guide in this folder')?.params?.projectFiles;
    }, { timeout: 15_000 }).toEqual([expect.objectContaining({ projectId: f.project.id, path: 'site/docs', kind: 'folder' })]);
  });

  await step('the open folder\'s own menu offers both too', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files/site/docs`);
    await page.locator('.files-link', { hasText: 'guide.md' }).waitFor();
    // Right-click the folder itself: below its last row.
    const last = (await page.locator('#files-body .files-row').last().boundingBox())!;
    const box = (await page.locator('#files-body').boundingBox())!;
    expect(box.y + box.height).toBeGreaterThan(last.y + last.height + 1);
    await page.mouse.click(box.x + 300, (last.y + last.height + box.y + box.height) / 2, { button: 'right' });
    await page.locator('.files-menu button', { hasText: 'Ask about this…' }).waitFor();
    await page.locator('.files-menu button', { hasText: 'Ask about this…' }).click();
    await chips.first().waitFor();
    expect(await chips.allInnerTexts()).toEqual([expect.stringContaining('docs')]);
  });

  expect(errors).toEqual([]);
}, 180_000);
