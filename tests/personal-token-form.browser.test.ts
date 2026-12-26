import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium, openConsole, signIn, type ConsolePage } from './helpers/browser.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

/**
 * Profile → Apps and tokens → New token: how long it lasts (Never too) and
 * where it reaches (an organization, by default the one the console is in, and
 * its projects). The API behind it: tests/oauth-device-flow.test.ts and
 * tests/personal-token-organization.test.ts.
 */
let f: AppGrantFixture;
let browser: Browser;
let studio: { id: string };
beforeAll(async () => {
  f = await appGrantFixture();
  // Ada also owns a second organization, with a project of its own.
  studio = await f.g.store.createOrganization({ name: 'Studio', ownerUserId: f.user.id });
  await f.g.authorization.bootstrapOrganizationOwner('system:test', f.user.id, studio.id);
  await f.g.store.createProject('Film', undefined, studio.id);
  browser = await launchChromium();
});
afterAll(async () => { await browser?.close(); await f?.g.close(); });

async function openForm(console: ConsolePage) {
  const { page } = console;
  await page.goto(`${f.g.url}/profile#access`);
  await page.locator('#app-token-open').click();
  const form = page.locator('.app-token-form');
  await form.waitFor();
  return form;
}

/** What the form sent to POST /api/user/tokens, and the token it was shown. */
async function create(console: ConsolePage, name: string) {
  const { page } = console;
  const form = page.locator('.app-token-form');
  await form.locator('input[name=name]').fill(name);
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.url().endsWith('/api/user/tokens') && request.method() === 'POST'),
    form.locator('[type=submit]').click(),
  ]);
  const token = await page.locator('.app-token-once input').inputValue();
  await page.locator('.app-token-once [data-done]').click();
  return { body: request.postDataJSON(), token };
}

it('offers Never as the last expiry, says what it means, and lists and revokes such a token', async () => {
  const console = await openConsole(browser, { ip: '192.0.2.81' });
  const { page } = console;
  try {
    await signIn(console.context, f.g.url, f.user.email, f.password);
    const form = await console.step('open the form', () => openForm(console));
    const days = form.locator('select[name=days]'), hint = form.locator('.app-token-never');
    await console.step('30 days by default; Never last, with one line only when chosen', async () => {
      expect(await days.inputValue()).toBe('30');
      expect(await days.locator('option').allInnerTexts()).toEqual(['7 days', '30 days', '90 days', '1 year', 'Never']);
      expect(await hint.isHidden()).toBe(true);
      await days.selectOption('never');
      expect(await hint.innerText()).toBe('Works until you revoke it.');
      await days.selectOption('90');
      expect(await hint.isHidden()).toBe(true);
      await days.selectOption('never');
    });
    const made = await console.step('create it', () => create(console, 'Nightly backup'));
    expect(made.body.expiresInDays).toBeNull();
    expect((await f.call('GET', '/api/user/me', { bearer: made.token })).body.via).toMatchObject({ kind: 'token', expiresAt: null });
    await console.step('listed as never expiring, beside a dated one', async () => {
      await page.locator('#app-token-open').click();
      await create(console, 'Release CI');
      const row = page.locator('.app-grant-row', { hasText: 'Nightly backup' });
      await expect.poll(() => row.innerText()).toContain('never expires');
      expect(await page.locator('.app-grant-row', { hasText: 'Release CI' }).innerText()).toMatch(/expires [A-Z][a-z]{2} \d+, \d{4}/);
    });
    await console.step('revoked like any other', async () => {
      const row = page.locator('.app-grant-row', { hasText: 'Nightly backup' });
      await row.locator('[data-revoke-grant]').click();
      await row.waitFor({ state: 'detached' });
      expect((await f.call('GET', '/api/user/me', { bearer: made.token })).status).toBe(401);
    });
    expect(console.errors).toEqual([]);
  } finally { await console.context.close(); }
});

it('limits a new token to the organization the console is in, lists only its projects, and names it in the list', async () => {
  const console = await openConsole(browser, { ip: '192.0.2.82' });
  const { page } = console;
  try {
    await signIn(console.context, f.g.url, f.user.email, f.password);
    const form = await console.step('open the form', () => openForm(console));
    await form.locator('.grant-limit summary').click();
    const org = form.locator('[data-grant-org]');
    const projects = () => form.locator('.grant-limit-projects label:not([hidden])').allInnerTexts().then((names) => names.map((name) => name.trim()));
    await console.step('the console\'s organization by default, with only its projects', async () => {
      expect(await org.locator('option').allInnerTexts()).toEqual(['All my organizations', 'Acme', 'Studio']);
      expect(await org.inputValue()).toBe(f.organization.id);
      expect((await projects()).sort()).toEqual(['Docs', 'Site']);
      expect(await form.locator('.grant-limit-value').innerText()).toBe('Your access · Acme');
    });
    await console.step('another organization: its projects; All: every project, named with its organization', async () => {
      await form.locator('.grant-limit-projects label', { hasText: 'Site' }).locator('input').check();
      await org.selectOption(studio.id);
      expect(await projects()).toEqual(['Film']);
      expect(await form.locator('.grant-limit-value').innerText()).toBe('Your access · Studio');
      await org.selectOption('');
      expect((await projects()).sort()).toEqual(['Acme · Docs', 'Acme · Site', 'Studio · Film']);
      // Site was unticked when Studio hid it.
      expect(await form.locator('.grant-limit-projects input:checked').count()).toBe(0);
      expect(await form.locator('.grant-limit-value').innerText()).toBe('Your access');
    });
    const all = await console.step('All my organizations sends no organization', () => create(console, 'Everywhere'));
    expect(all.body).not.toHaveProperty('organizationId');
    await console.step('Acme, Site and a role: sent, and summed up in the list', async () => {
      await page.locator('#app-token-open').click();
      await form.locator('.grant-limit summary').click();
      await form.locator('[data-grant-level]').selectOption('developer');
      await form.locator('.grant-limit-projects label', { hasText: 'Site' }).locator('input').check();
      expect(await form.locator('.grant-limit-value').innerText()).toBe('Developer · Acme · Site');
    });
    const scoped = await create(console, 'Site deploys');
    expect(scoped.body).toMatchObject({ organizationId: f.organization.id, projectIds: [f.site.id], level: 'developer' });
    await expect.poll(() => page.locator('.app-grant-row', { hasText: 'Site deploys' }).innerText()).toContain('Developer · Acme · Site');
    expect(await page.locator('.app-grant-row', { hasText: 'Everywhere' }).locator('.task-sub').innerText()).toMatch(/^Your access · never used/);
    // It reaches Site, and nothing in Studio.
    expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer: scoped.token })).status).toBe(200);
    const film = (await f.g.store.listOrganizationProjects(studio.id))[0]!;
    expect((await f.call('GET', `/api/projects/${film.id}`, { bearer: scoped.token })).status).toBe(403);
    expect(console.errors).toEqual([]);
  } finally { await console.context.close(); }
});
