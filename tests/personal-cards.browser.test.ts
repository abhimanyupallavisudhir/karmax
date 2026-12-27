import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium, openConsole, signIn } from './helpers/browser.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';

/** Profile → Vault & payments → Saved cards (wiki features/personal-items § Cards): register
 * a card you hold, share it, change its limit and remove it, on the page. */
let f: AppGrantFixture;
let browser: Browser;
beforeAll(async () => {
  f = await appGrantFixture(({ store, broker }) => {
    const registry = new PaymentRegistry(store);
    registry.register(new MockPaymentProvider(store));
    registry.register(new VaultCardProvider(store, broker));
    return { paymentRegistry: registry };
  });
  browser = await launchChromium();
});
afterAll(async () => { await browser?.close(); await f?.g.close(); });

it('registers, shares, limits and removes a card of your own', async () => {
  const console = await openConsole(browser, { ip: '192.0.2.81', viewport: { width: 1200, height: 900 } });
  const { page } = console;
  try {
    await signIn(console.context, f.g.url, f.user.email, f.password);
    await page.goto(`${f.g.url}/profile#vault`);
    const section = page.locator('.profile-page [data-personal="cards"]');
    await console.step('shows the empty section with its Add form', async () => {
      await section.locator('.personal-cards', { hasText: 'None yet.' }).waitFor();
      await section.locator('.personal-card-add summary').click();
    });
    await console.step('adds a card', async () => {
      const form = section.locator('.personal-card-add');
      await form.locator('.pc-label').fill('Visa');
      await form.locator('.pc-cap').fill('50');
      await form.locator('.pc-number').fill('4242424242424242');
      await form.locator('.pc-expiry').fill('1235');
      await form.locator('.pc-cvc').fill('123');
      await form.locator('.pc-add').click();
      await section.locator('.personal-row', { hasText: 'Visa' }).waitFor();
      expect(await form.locator('.pc-number').inputValue()).toBe('');
    });
    const row = section.locator('.personal-row', { hasText: 'Visa' });
    expect(await row.locator('summary').innerText()).toMatch(/•••• 4242[\s\S]*\$50\.00 of \$50\.00 left/);
    await row.locator('summary').click();
    expect(await row.locator('.personal-limit').inputValue()).toBe('50.00');
    if (process.env.KARMAX_SCREENSHOT_DIR) await section.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/personal-cards.png` });
    await console.step('shares it with only your tasks (who decides is Profile → Autonomy\'s: no own-tasks or decides select here)', async () => {
      await row.locator('select[data-sharing="visibility"]').selectOption('private');
      await expect.poll(async () => (await f.call('GET', '/api/user/cards')).body[0]?.sharing?.visibility).toBe('private');
      expect(await row.locator('select[data-sharing="decides"], select[data-sharing="ownTasks"]').count()).toBe(0);
    });
    await console.step('notes it for agents and limits its merchants (wiki features/payments § Card notes)', async () => {
      await row.locator('.card-note-input').fill('Compute only');
      await row.locator('.card-note-input').dispatchEvent('change');
      await expect.poll(async () => (await f.call('GET', '/api/user/cards')).body[0]?.note).toBe('Compute only');
      await row.locator('.card-lock-input').fill('hetzner.com, aws.amazon.com');
      await row.locator('.card-lock-input').dispatchEvent('change');
      await expect.poll(async () => (await f.call('GET', '/api/user/cards')).body[0]?.merchantLock).toEqual(['hetzner.com', 'aws.amazon.com']);
      if (process.env.KARMAX_SCREENSHOT_DIR) await section.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/personal-card-note.png` });
    });
    await console.step('raises its limit', async () => {
      await section.locator('.personal-row .personal-limit').fill('80');
      await section.locator('.personal-row .personal-limit').dispatchEvent('change');
      await expect.poll(async () => (await f.call('GET', '/api/user/cards')).body[0]?.cap).toBe(8_000);
    });
    await console.step('removes it', async () => {
      await section.locator('.personal-row [data-pc-delete]').click();
      await section.locator('.personal-cards', { hasText: 'None yet.' }).waitFor();
    });
    expect(console.errors).toEqual([]);
  } finally { await console.context.close(); }
});

it('notes an organization’s card and limits its merchants in Settings → Payments (wiki features/payments § Card notes)', async () => {
  const card = await f.call('POST', `/api/cards?organizationId=${f.organization.id}`, { cookie: f.cookie }, { label: 'Company', cap: 25_000, provider: 'mock' });
  expect(card.status, JSON.stringify(card.body)).toBe(200);
  const console = await openConsole(browser, { ip: '192.0.2.82', viewport: { width: 1200, height: 900 } });
  const { page } = console;
  try {
    await signIn(console.context, f.g.url, f.user.email, f.password);
    await page.goto(`${f.g.url}/${f.organization.slug}/settings#settings-payments`);
    const row = page.locator('.cards-list .card-row', { hasText: 'Company' });
    await row.locator('summary').click();
    await row.locator('.card-note-input').waitFor();
    await row.locator('.card-note-input').fill('Compute only');
    await row.locator('.card-note-input').dispatchEvent('change');
    await expect.poll(async () => (await f.g.store.getCard(card.body.id)).note).toBe('Compute only');
    await row.locator('.card-lock-input').fill('hetzner.com, cloud.google.com');
    await row.locator('.card-lock-input').dispatchEvent('change');
    await expect.poll(async () => (await f.g.store.getCard(card.body.id)).merchantLock).toEqual(['hetzner.com', 'cloud.google.com']);
    await row.locator('.card-lock-input:not([disabled])').waitFor();
    expect(await row.locator('.card-note-input').inputValue()).toBe('Compute only');
    if (process.env.KARMAX_SCREENSHOT_DIR) await page.waitForTimeout(4_000).then(() => page.locator('.cards-list').screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/org-card-note.png` }));
  } finally { await console.context.close(); }
});
