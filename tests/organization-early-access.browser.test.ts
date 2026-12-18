// An organization's Early access switch lives in Organization settings →
// Advanced (wiki features/early-access): the owner turns it on there, a member
// sees it there without being able to change it, and links to its old place
// (People, or the box's own id) still open it — through the real console
// against a hosted gateway.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { organizationScope } from '../src/platform/authorization.js';
import { hasEarlyAccess } from '../src/platform/early-access.js';
import { policyVersions } from '../src/launch/legal.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

/** The settings pane a page shows, and whether the Early access card is in it. */
const shownPane = (page: Page) => page.locator('.settings-pane.active').getAttribute('data-pane');

it('shows Early access under Advanced, for the owner to change and a member to read', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  await g.store.setOrganizationPlan(organization.id, 'team');
  const member = await g.identity.createUser({ name: 'Bea', email: 'bea@example.test', password: PASSWORD });
  await g.store.setOrganizationMembership(organization.id, member.id, 'member');
  await g.authorization.grant('system:test', { principalId: `user:${member.id}`, scopeKey: organizationScope(organization.id), profileId: 'viewer' });
  await g.store.recordPolicyAcceptance({ userId: member.id, context: 'signup', versions: policyVersions('signup') });

  const owner = await openConsole(browser, { ip: '192.0.2.51', viewport: { width: 1280, height: 800 } });
  try {
    const { page, step, context } = owner;
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });

    await step('Advanced holds the card, People no longer does', async () => {
      await page.goto(`${g.url}/acme/settings#settings-advanced`);
      const card = page.locator('.settings-pane[data-pane="settings-advanced"] #settings-early-access');
      await expect.poll(() => card.isVisible()).toBe(true);
      await expect.poll(() => page.locator('.settings-pane[data-pane="settings-people"] #early-access-toggle').count()).toBe(0);
      await expect.poll(() => page.locator('#early-access-toggle').isEnabled()).toBe(true);
    });
    await step('the owner turns it on there', async () => {
      await page.locator('#early-access-toggle').check();
      await expect.poll(() => hasEarlyAccess(g.store, organization.id)).toBe(true);
    });
    for (const hash of ['settings-early-access', 'organization-early-access']) {
      await step(`#${hash} opens Advanced at the card`, async () => {
        await page.goto(`${g.url}/acme/settings#${hash}`);
        await expect.poll(() => shownPane(page)).toBe('settings-advanced');
        await expect.poll(() => page.locator('#early-access-toggle').isChecked()).toBe(true);
      });
    }
    if (shots) {
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((t) => localStorage.setItem('karmax-theme', t), theme);
        for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['narrow', { width: 390, height: 844 }]] as const) {
          await page.setViewportSize(viewport);
          await page.goto(`${g.url}/acme/settings#settings-advanced`);
          // Only the hash may differ from the page shown: reload, so the theme applies.
          await page.reload();
          await page.locator('#early-access-toggle').waitFor();
          await page.waitForTimeout(2500); // the toast from turning it on fades
          await page.screenshot({ path: `${shots}/early-access-advanced-${theme}-${name}.png` });
        }
      }
    }
    expect(owner.errors).toEqual([]);
  } finally { await owner.context.close(); }

  const reader = await openConsole(browser, { ip: '192.0.2.52' });
  try {
    const { page, step, context } = reader;
    await signIn(context, g.url, 'bea@example.test', PASSWORD);
    await step('a member reads it under Advanced, and cannot change it', async () => {
      await page.goto(`${g.url}/acme/settings#settings-early-access`);
      await expect.poll(() => shownPane(page)).toBe('settings-advanced');
      await expect.poll(() => page.locator('.settings-nav a[href="#settings-advanced"]').isVisible()).toBe(true);
      await expect.poll(() => page.locator('#early-access-toggle').isChecked()).toBe(true);
      expect(await page.locator('#early-access-toggle').isDisabled()).toBe(true);
    });
    await step('the cards only an editor can use stay hidden', async () => {
      // Settings access has answered once the card's own read has; the hidden cards never show.
      await expect.poll(() => page.locator('#organization-name').isVisible()).toBe(false);
      expect(await page.locator('#settings-experimental').isVisible()).toBe(false);
    });
    expect(reader.errors).toEqual([]);
  } finally { await reader.context.close(); }
}, 120_000);
