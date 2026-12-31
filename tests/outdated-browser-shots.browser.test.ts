// Outdated browsers (wiki features/person-devices § Outdated browsers; indike #96, 2026-12-30): the real gateway and
// console. A copy of the tavya extension too old for agents' input (1.0.0, which never updates) says hello: its person
// sees one step at once in For me — "Update the tavya extension from the Chrome Web Store", with Add to Chrome — and
// Profile → Browser & computer marks the browser Outdated with the same button. The store's copy signing in ticks it.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/outdated-browser-shots.browser.test.ts (light and dark, laptop and phone).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { storedDevice } from '../src/platform/person-browser.js';
import { EXTENSION_STORE_URL } from '../src/domain/person-devices.js';
import { STORE_EXTENSION_IDS } from '../src/auth/browser-extension-ids.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
let browser: Browser, g: HostedGateway;
beforeAll(async () => { browser = await launchChromium(); g = await hostedGateway(); }, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('an outdated extension’s hello: one step in For me with Add to Chrome, an Outdated row in Profile; the store’s copy ticks it', async () => {
  const { user } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Northwind' });
  await setRolloutStage(g.store, 'person-browser', 'on');
  const grants = (g.gateway as any).appGrants;
  const service = (g.gateway as any).personBrowser;
  const hub = (g.gateway as any).browserHub;
  const connection = (grantId: string, version: string, extras: Record<string, unknown> = {}) => ({ id: `c-${grantId}`, kind: 'extension', userId: user.id, grantId,
    device: { id: `d-${grantId}`, browser: 'Chromium on Linux', version }, pages: new Set<string>(), attached: new Map(), pending: new Map(), alive: true,
    lastHeard: Date.now(), connectedAt: Date.now(), helloAt: Date.now(), policy: { version: 0, json: '' }, ws: { readyState: 1 }, ...extras });
  const old = connection((await grants.create({ userId: user.id, kind: 'browser', clientId: 'tavya-browser', name: 'tavya in your browser' })).id, '1.0.0',
    { credentials: false });
  const online: any[] = [old];
  Object.assign(hub, { online: (_user: string, kind = 'extension') => kind === 'extension' || kind === 'any' ? online : [] });
  // Its hello, as the gateway takes it (PersonBrowserRoutes.hubEvents().hello): remembered, then connected.
  await service.rememberDevice(old.grantId, storedDevice(old as any));
  await service.connected(old);

  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.75', viewport: { width: 1280, height: 860 } });
  await signIn(context, g.url, 'ada@example.test', PASSWORD);
  const shoot = async (name: string, target: Page | ReturnType<Page['locator']>) => {
    if (!SHOTS) return;
    await page.addStyleTag({ content: '.verify-banner { display: none !important; }' });
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.evaluate(() => (globalThis as any).document.fonts.ready);
    await page.waitForTimeout(200);
    await target.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const title = 'Update the tavya extension from the Chrome Web Store';
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const [device, size] of [['laptop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(size);
      await step(`${theme} ${device}: the step in For me`, async () => {
        await page.goto(`${g.url}/inbox`);
        const row = page.locator('.inbox-row', { hasText: title }).first();
        await row.waitFor();
        expect(await row.locator('.task-state').innerText()).toContain('Outdated');
        const add = row.locator('[data-device-link]');
        expect(await add.innerText()).toContain('Add to Chrome');
        expect(await add.getAttribute('href')).toBe(EXTENSION_STORE_URL);
        expect(await row.getAttribute('aria-label')).toBe(title);
        expect(await row.locator('.task-title').getAttribute('title')).toContain('In chrome://extensions, remove the old tavya.');
        if (device === 'phone') expect(await row.evaluate((el: any) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await shoot(`step-${theme}-${device}`, page);
      });
      await step(`${theme} ${device}: Profile → Browser & computer`, async () => {
        await page.goto(`${g.url}/profile#browser`);
        const row = page.locator('.browser-row', { hasText: 'Chromium on Linux' }).first();
        await row.waitFor();
        expect(await row.locator('.browser-outdated .chip').innerText()).toBe('Outdated');
        expect(await row.locator('[data-browser-update]').getAttribute('href')).toBe(EXTENSION_STORE_URL);
        expect(await row.locator('.info-dot').getAttribute('title')).toMatch(/^Agents’ clicks may not register in 1\.0\.0: they need 1\.7\.1 or later\./);
        if (device === 'phone') expect(await row.evaluate((el: any) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await shoot(`profile-${theme}-${device}`, await row.isVisible() ? page.locator('.personal-browser').first() : page);
      });
    }
  }

  // The store's copy signs in beside it: the step ticks itself, and the old row stays marked until it is removed.
  const current = connection((await grants.create({ userId: user.id, kind: 'browser', clientId: 'tavya-browser', name: 'tavya in your browser' })).id, '1.9.0',
    { credentials: true, focused: true, device: { id: 'd-new', browser: 'Chromium on Linux', version: '1.9.0', extensionId: STORE_EXTENSION_IDS.chrome } });
  online.unshift(current);
  await service.rememberDevice(current.grantId, storedDevice(current as any));
  await service.connected(current);
  expect(await (g.gateway as any).personDevices.openAsk(user.id, 'browser')).toBeUndefined();
  await page.goto(`${g.url}/inbox`);
  await page.waitForLoadState('networkidle');
  await expect.poll(() => page.locator('.inbox-row', { hasText: title }).count()).toBe(0);
  expect(errors).toEqual([]);
  await context.close();
}, 180_000);
