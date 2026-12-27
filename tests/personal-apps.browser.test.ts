import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { openConsole, signIn } from './helpers/browser.js';
import { CONNECTION_PREFIX } from '../src/integrations/connection-requests.js';
import { DEFAULT_SHARING } from '../src/domain/personal-items.js';

/**
 * Profile → Vault & payments → Connected apps in the console (wiki features/personal-items §
 * App connections): one row per account, naming its organization, with the
 * same sharing controls as the person's logins (who sees it; their own tasks
 * use it without asking); changing one saves it.
 * `PERSONAL_APPS_SCREENSHOT=<path>` saves what it looks like.
 */
let f: AppGrantFixture;
let browser: Browser;
beforeAll(async () => {
  f = await appGrantFixture();
  const lab = await f.g.store.createOrganization({ name: 'Lab', ownerUserId: f.user.id });
  const account = (id: string, organizationId: string, label: string, extra: Record<string, unknown> = {}) =>
    f.g.store.kvSet(CONNECTION_PREFIX + id, JSON.stringify({ id, organizationId, ownerId: f.user.id, toolkit: 'gmail', label, projectIds: [],
      status: 'active', accountId: `ca_${id}`, sessionId: `s_${id}`, createdAt: 1, updatedAt: 1, sharing: { ...DEFAULT_SHARING }, ...extra }));
  await account('conn_acme_mail', f.organization.id, 'Gmail');
  await account('conn_lab_notion', lab.id, 'Notion', { toolkit: 'notion', sharing: { visibility: 'private', ownTasks: 'ask', decides: 'me' } });
  browser = await chromium.launch();
});
afterAll(async () => { await browser?.close(); await f.g.close(); });

describe('Profile → Vault & payments → Connected apps', () => {
  it('lists each account with its organization and saves its sharing', async () => {
    const { context, page, errors, step } = await openConsole(browser, { ip: '198.51.100.7', viewport: { width: 1280, height: 900 } });
    await signIn(context, f.g.url, f.user.email, f.password);
    await page.goto(`${f.g.url}/profile#vault`);
    const apps = page.locator('.profile-page .personal-apps');
    await step('rows', async () => {
      await expect.poll(() => apps.locator('.fold-row > summary').allInnerTexts()).toEqual(['Gmail', 'Notion']);
      for (const app of await apps.locator('.fold-row > summary').all()) await app.click();
    });
    const gmail = apps.locator('.app-account[data-pa="conn_acme_mail"]');
    expect(await gmail.locator('.setting-label').innerText()).toMatch(/Added [\s\S]*Acme/);
    expect(await apps.locator('.app-account[data-pa="conn_lab_notion"] .setting-label').innerText()).toMatch(/Lab/);
    expect(await apps.locator('.app-account[data-pa="conn_lab_notion"] select[data-sharing="visibility"]').inputValue()).toBe('private');
    expect(await page.getByRole('link', { name: 'Connect an app' }).getAttribute('href')).toMatch(/\/settings#settings-connections$/);
    if (process.env.PERSONAL_APPS_SCREENSHOT) await page.locator('[data-personal="apps"]').screenshot({ path: process.env.PERSONAL_APPS_SCREENSHOT });
    await step('save', async () => {
      // Who sees it is the only choice: own tasks never ask, and old fields have no select.
      expect(await apps.locator('select[data-sharing="ownTasks"], select[data-sharing="decides"]').count()).toBe(0);
      await gmail.locator('select[data-sharing="visibility"]').selectOption('private');
      await expect.poll(async () => JSON.parse((await f.g.store.kvGet(CONNECTION_PREFIX + 'conn_acme_mail'))!).sharing.visibility).toBe('private');
    });
    expect(errors).toEqual([]);
    await context.close();
  });
});
