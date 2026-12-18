// Screenshots of task titles (wiki features/task-titles) against a running tavya
// seeded by design/task-page/seed.cjs (a mock-agent app on port 48950).
// Usage: OUT=design/task-titles/after node design/task-titles/shoot.cjs
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const APP = process.env.APP || 'http://127.0.0.1:48950';
const STATE = process.env.STATE || '/tmp/shots/state.json';
const OUT = process.env.OUT || 'design/task-titles/after';
const PROJECT = '/personal/video-studio';
const PROMPT = 'Add a dark-mode toggle to the settings page, and make it remember the choice across reloads.\n\nIt should follow the system setting until someone picks one.';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const shots = async (name, viewport, { mobile = false, scheme = 'light' } = {}) => {
    const context = await browser.newContext({ storageState: STATE, viewport, colorScheme: scheme, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.error('pageerror', e.message));
    const shot = (what) => page.screenshot({ path: path.join(OUT, `${name}-${what}.png`) });

    // A new task: the title is automatic, and follows the prompt as it is typed.
    await page.goto(`${APP}${PROJECT}`);
    await page.locator('#expand-task').click();
    await page.locator('#tf-title').waitFor();
    await page.mouse.move(1, 1);
    await page.waitForTimeout(800);
    await shot('1-new-empty');
    const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
    await prompt.click();
    await page.keyboard.type(PROMPT, { delay: 0 });
    await page.waitForTimeout(600);
    await shot('2-new-automatic');
    // Typed over: someone's own title, in full ink.
    await page.locator('#tf-title').click();
    await page.keyboard.type('Dark mode that remembers');
    await page.waitForTimeout(300);
    await shot('3-new-typed');
    await page.locator('#tf-close').click();
    await page.waitForTimeout(1500);

    // A task's page: its title is the heading, renamed in place.
    await page.goto(`${APP}${PROJECT}/tasks/2`);
    await page.locator('.task-page:not([aria-busy="true"]) #tp-title').waitFor();
    await page.mouse.move(1, 1);
    await page.waitForTimeout(1500);
    await shot('4-page');
    await page.locator('#tp-title-input').hover();
    await page.waitForTimeout(200);
    await shot('5-page-hover');
    await page.locator('#tp-title-input').click();
    await page.keyboard.press('End');
    await page.keyboard.type(', remembered across reloads and devices');
    await page.waitForTimeout(200);
    await shot('6-page-editing');
    await page.keyboard.press('Escape');
    // Fork from here: the fork's form is named after the task it forks.
    await page.locator('.msg-fork').last().click({ force: true });
    await page.locator('.fork-menu').getByRole('menuitem', { name: 'New task' }).click();
    await page.locator('#tf-title').waitFor();
    await page.waitForTimeout(1500);
    await shot('7-fork');
    await page.locator('#tf-close').click();
    await context.close();
  };
  await shots('desktop', { width: 1440, height: 900 });
  await shots('phone', { width: 390, height: 844 }, { mobile: true });
  if (process.env.DARK) await shots('desktop-dark', { width: 1440, height: 900 }, { scheme: 'dark' });
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
