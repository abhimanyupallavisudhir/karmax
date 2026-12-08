import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium, openConsole, signIn } from './helpers/browser.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { MockPaymentProvider, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';

/** Profile → Personal → Cards (wiki features/personal-items § Cards): register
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
    await page.goto(`${f.g.url}/profile`);
    const section = page.locator('#profile-personal [data-personal="cards"]');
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
    expect(await row.innerText()).toContain('•••• 4242');
    expect(await row.locator('.personal-limit').inputValue()).toBe('50.00');
    if (process.env.KARMAX_SCREENSHOT_DIR) await section.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/personal-cards.png` });
    await console.step('shares it with only your tasks, and lets your authorized agent decide', async () => {
      await row.locator('select[data-sharing="visibility"]').selectOption('private');
      await expect.poll(async () => (await f.call('GET', '/api/user/cards')).body[0]?.sharing?.visibility).toBe('private');
      await section.locator('.personal-row select[data-sharing="decides"]').selectOption('avatar');
      await expect.poll(async () => (await f.call('GET', '/api/user/cards')).body[0]?.sharing?.decides).toBe('avatar');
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
