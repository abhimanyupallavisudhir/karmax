import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';

// Can edit reaches only the repository or data folder it is made in (wiki
// features/project-files § Sharing; review of #1368, item 5). The Share
// dialog's Can edit says so, in a tooltip, exactly where a folder holds other
// repositories or data: the project's root, a repository holding data. A plain
// folder, a data folder, says nothing. Shipped console, real gateway.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });

it('says on Can edit that repositories and data inside stay read-only, only where a shared folder holds some', { timeout: 120_000 }, async () => {
  const f = await projectFilesFixture(cleanups);
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 820 } });
  cleanups.push(() => context.close());
  const dialog = page.locator('.files-share-dialog');
  /** The Can edit choices' tooltips in the Share dialog of `filesPath` (the add form's, and each person's). */
  const tips = async (filesPath: string, row: string) => {
    await page.goto(`${f.server.url}/personal/site-builder/files${filesPath ? `/${filesPath}` : ''}`);
    await page.locator(`.files-row[data-name="${row}"]`).waitFor();
    await page.locator('#files-share:not([hidden])').click();
    await dialog.waitFor();
    const found = await dialog.locator('[data-access] option[value="write"]').evaluate((option: any) => option.getAttribute('title'));
    await dialog.locator('[data-close]').click();
    await dialog.waitFor({ state: 'detached' }).catch(() => dialog.waitFor({ state: 'hidden' }));
    return found;
  };
  await step('the project root holds the repositories and data: Can edit says they stay read-only', async () => {
    expect(await tips('', 'site')).toBe('Repositories and data folders inside stay read-only');
  });
  await step('a repository holding data: Can edit says its data folders stay read-only', async () => {
    expect(await tips('site', 'docs')).toBe('Data folders inside stay read-only');
  });
  await step('a data folder and a plain folder: no tooltip', async () => {
    expect(await tips('site/data/raw', 'pages')).toBeNull();
    expect(await tips('site/src', 'app.ts')).toBeNull();
  });
  await step('choosing Can edit on the root shows it on the choice too', async () => {
    await page.goto(`${f.server.url}/personal/site-builder/files`);
    await page.locator('.files-row[data-name="site"]').waitFor();
    await page.locator('#files-share:not([hidden])').click();
    await dialog.locator('[data-access]').selectOption('write');
    expect(await dialog.locator('[data-access]').getAttribute('title')).toBe('Repositories and data folders inside stay read-only');
    await dialog.locator('[data-access]').selectOption('read');
    expect(await dialog.locator('[data-access]').getAttribute('title')).toBe('');
  });
  expect(errors).toEqual([]);
});
