// Task titles in the shipped console (wiki features/task-titles): the new-task
// form's title field follows the prompt while nobody typed in it, keeps what
// someone typed, and goes back to following once cleared; a task's page
// renames it in place at any stage (Enter or leaving saves, Esc puts it back),
// on a desktop and a phone. Screens land in design/task-titles/ when SHOTS=1.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn } from './helpers/browser.js';
import { artifactGalleryFixture } from './helpers/artifact-gallery-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); }, 60_000);
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'task-titles', 'tests') : '';
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
};
const PASSWORD = 'correct horse battery staple 42';

it('the new-task form: the title follows the prompt, keeps what is typed, and follows again once cleared', async () => {
  const g = await hostedGateway();
  cleanups.push(() => g.close());
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.71', viewport: { width: 1280, height: 860 } });
  cleanups.push(() => context.close());
  await signIn(context, g.url, 'ada@example.test', PASSWORD);
  const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
  const draft = async () => (await g.store.listTasks(project.id)).find((task) => task.params?.draft && !task.params?.coordinator);
  const title = page.locator('#tf-title');
  const field = page.locator('.tf-title .title-field');
  const prompt = page.locator('#tf-body textarea[data-field="prompt"]');

  await step('an empty form: a placeholder, no label', async () => {
    await page.goto(`${g.url}/acme/website`);
    await page.locator('#expand-task').click();
    await title.waitFor();
    expect(await title.getAttribute('placeholder')).toBe('Title');
    expect(await title.inputValue()).toBe('');
    expect(await field.getAttribute('class')).toContain('untitled');
    expect(await page.locator('label[for="tf-title"]').count()).toBe(0);
  });

  await step('typing the prompt names it, live and as the server does', async () => {
    await prompt.click();
    await page.keyboard.type('Fix the login\nIt fails on Safari.');
    expect(await title.getAttribute('placeholder')).toBe('Fix the login');
    expect(await field.getAttribute('class')).toMatch(/\bauto\b/);
    await expect.poll(async () => (await draft())?.title, { timeout: 10_000 }).toBe('Fix the login');
    expect((await draft())?.titleManual).toBe(false);
    await shoot(page, 'form-automatic');
  });

  await step('typing a title overrides it; editing the prompt then leaves it alone', async () => {
    await title.click();
    await page.keyboard.type('Login, finally');
    expect(await field.getAttribute('class')).not.toMatch(/\bauto\b/);
    await expect.poll(async () => (await draft())?.title, { timeout: 10_000 }).toBe('Login, finally');
    expect((await draft())?.titleManual).toBe(true);
    // Enter moves on to the prompt (the title is one line).
    await title.press('Enter');
    expect(await page.evaluate(() => (globalThis as any).document.activeElement?.dataset?.field)).toBe('prompt');
    await prompt.press('Control+Home');
    await page.keyboard.type('Please: ');
    await expect.poll(async () => (await draft())?.params?.prompt, { timeout: 10_000 }).toMatch(/^Please: Fix the login/);
    expect((await draft())?.title).toBe('Login, finally');
    expect(await title.inputValue()).toBe('Login, finally');
    await shoot(page, 'form-typed');
  });

  await step('clearing it gives the automatic title back, which follows the prompt again', async () => {
    await title.fill('');
    expect(await title.getAttribute('placeholder')).toBe('Please: Fix the login');
    await expect.poll(async () => (await draft())?.titleManual, { timeout: 10_000 }).toBe(false);
    expect((await draft())?.title).toBe('Please: Fix the login');
    await prompt.fill('Add a dark mode');
    expect(await title.getAttribute('placeholder')).toBe('Add a dark mode');
    await expect.poll(async () => (await draft())?.title, { timeout: 10_000 }).toBe('Add a dark mode');
  });

  await step('reopened, the draft keeps whose title it is', async () => {
    await title.fill('Dark mode');
    await expect.poll(async () => (await draft())?.title, { timeout: 10_000 }).toBe('Dark mode');
    await page.locator('#tf-close').click();
    await page.locator('.task-row[data-draft]', { hasText: 'Dark mode' }).click();
    await title.waitFor();
    expect(await title.inputValue()).toBe('Dark mode');
  });
  expect(errors).toEqual([]);
}, 120_000);

for (const device of [
  { name: 'desktop', viewport: { width: 1280, height: 860 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]) {
  it(`a task's page renames it in place at any stage (${device.name})`, async () => {
    const f = await artifactGalleryFixture(cleanups);
    const { page, errors, step, context } = await openConsole(browser, device);
    cleanups.push(() => context.close());
    const input = page.locator('#tp-title-input');
    const stored = async (id: string) => (await f.store.getTask(id))!;

    for (const [stage, status] of [['review', 'waiting'], ['done', 'done'], ['cancelled', 'cancelled']] as const) {
      const task = await f.task(`Fix the login (${stage})`, status, []);
      await step(`${stage}: Enter saves, and the page, list and record agree`, async () => {
        await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
        await input.waitFor();
        expect(await input.inputValue()).toBe(`Fix the login (${stage})`);
        await input.click();
        await input.fill(`Login, finally (${stage})`);
        await input.press('Enter');
        await expect.poll(async () => (await stored(task.id)).title).toBe(`Login, finally (${stage})`);
        expect((await stored(task.id)).titleManual).toBe(true);
        // Its prompt is untouched.
        expect((await stored(task.id)).params.prompt).toBe(`Fix the login (${stage})`);
        await expect.poll(() => page.title()).toContain(`Login, finally (${stage})`);
        // A reload reads it back.
        await page.reload();
        await input.waitFor();
        expect(await input.inputValue()).toBe(`Login, finally (${stage})`);
      });
    }

    const task = await f.task('Ship the release', 'waiting', []);
    await step('Esc puts it back and stays on the page; leaving the field saves', async () => {
      await page.goto(`${f.server.url}/projects/site-builder/tasks/${task.num}`);
      await input.waitFor();
      await shoot(page, `${device.name}-page`);
      await input.click();
      await input.press('End');
      await page.keyboard.type(' to everyone');
      await shoot(page, `${device.name}-page-editing`);
      await input.press('Escape');
      expect(await input.inputValue()).toBe('Ship the release');
      expect(page.url()).toContain(`/tasks/${task.num}`);
      expect((await stored(task.id)).title).toBe('Ship the release');
      await input.click();
      await input.fill('Ship 2.0');
      // Somewhere blank: between where the task lives and its stage (the breadcrumb is a link up to its top).
      // The page may redraw its header just after loading (on master too): measure the line once it is there.
      const topline = page.locator('.tp-topline');
      let line: { width: number; height: number } | null = null;
      await expect.poll(async () => (line = await topline.boundingBox())).not.toBeNull();
      await topline.click({ position: { x: line!.width / 2, y: line!.height / 2 } });
      await expect.poll(async () => (await stored(task.id)).title).toBe('Ship 2.0');
    });

    await step('cleared, it is named by its prompt again', async () => {
      await input.click();
      await input.fill('');
      await input.press('Enter');
      await expect.poll(async () => (await stored(task.id)).titleManual).toBe(false);
      expect((await stored(task.id)).title).toBe('Ship the release');
      await expect.poll(() => input.inputValue()).toBe('Ship the release');
    });
    expect(errors).toEqual([]);
  }, 120_000);
}
