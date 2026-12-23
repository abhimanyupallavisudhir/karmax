// Zero data retention, an organization setting (Settings → Agents), off by
// default (the owner, 2026-12-23: tavya itself must not require it). The real
// hosted gateway and console: the owner turns it on and the store has it; a
// member sees it and cannot change it.
//
// ZDR_SHOTS=<dir> also saves the row at desktop and phone width.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, signIn, type HostedGateway } from './helpers/browser.js';
import { zeroDataRetention } from '../src/agent/openrouter-routing.js';
import { organizationScope } from '../src/platform/authorization.js';
import { policyVersions } from '../src/launch/legal.js';
import { hostedOnboardingKey } from '../src/gateway/hosted-onboarding.js';

const SHOTS = process.env.ZDR_SHOTS;
let browser: Browser, g: HostedGateway;
beforeAll(async () => { browser = await launchChromium(); g = await hostedGateway(); }, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

async function settings(email: string, slug: string, viewport = { width: 1280, height: 860 }) {
  const context = await browser.newContext({ viewport, ...(viewport.width < 600 ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
  await signIn(context, g.url, email, 'correct horse battery staple');
  const page = await context.newPage();
  await page.goto(`${g.url}/${slug}/settings#settings-agents`);
  await page.locator('#organization-zdr .setting-label').waitFor();
  return { context, page };
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.locator('#settings-agents').evaluate((card) => (card as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

it('is off for an organization until its owner turns it on; a member sees it but cannot change it', async () => {
  const { user, organization } = await g.owner({ name: 'Olive Owner', email: 'olive@example.com', password: 'correct horse battery staple', organization: 'Acme Labs' });
  expect(await zeroDataRetention(g.store, organization.id)).toBe(false);
  const { context, page } = await settings('olive@example.com', organization.slug);
  const toggle = page.locator('#zero-data-retention');
  expect(await page.locator('#organization-zdr .setting-label').innerText()).toMatch(/^Zero data retention/);
  expect(await page.locator('#organization-zdr .info-dot').getAttribute('title'))
    .toBe('Only use AI providers that keep no prompts or outputs. Some models (e.g. Lyria music, some image and video models) then aren’t available.');
  expect(await toggle.isChecked()).toBe(false);
  expect(await toggle.isEnabled()).toBe(true);
  // In the Agents section, beside where Ask goes.
  expect(await page.locator('#organization-ask + #organization-zdr').count()).toBe(1);

  await toggle.click();
  await expect.poll(() => zeroDataRetention(g.store, organization.id)).toBe(true);
  await page.locator('.toast', { hasText: 'Only providers that keep no data' }).waitFor();
  await shoot(page, 'zdr-desktop');
  // Audited, like the organization's other policies.
  const audit = await (g.store as any).db.prepare("SELECT principalId, detail FROM audit_log WHERE action='organization.zero-data-retention.changed'").all();
  expect(audit).toEqual([{ principalId: `user:${user.id}`, detail: JSON.stringify({ enabled: true }) }]);
  await page.reload();
  await page.locator('#zero-data-retention:checked').waitFor();

  // At phone width the row fits.
  const phone = await settings('olive@example.com', organization.slug, { width: 390, height: 844 });
  const box = await phone.page.locator('#organization-zdr').boundingBox();
  const toggleBox = await phone.page.locator('#zero-data-retention').boundingBox();
  expect(toggleBox!.x + toggleBox!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
  await shoot(phone.page, 'zdr-phone');
  await phone.context.close();

  // A member reads it; only those who may edit the organization change it.
  const member = await g.identity.createUser({ name: 'Mo Member', email: 'mo@example.com', password: 'correct horse battery staple' });
  await g.store.setOrganizationPlan(organization.id, 'team');
  await g.store.setOrganizationMembership(organization.id, member.id, 'member');
  await g.authorization.grant('system:test', { principalId: `user:${member.id}`, scopeKey: organizationScope(organization.id), profileId: 'viewer' });
  await g.store.recordPolicyAcceptance({ userId: member.id, context: 'signup', versions: policyVersions('signup') });
  await g.store.kvSet(hostedOnboardingKey(member.id, organization.id), JSON.stringify({ display: 'closed' }));
  const seen = await settings('mo@example.com', organization.slug);
  expect(await seen.page.locator('#zero-data-retention').isChecked()).toBe(true);
  expect(await seen.page.locator('#zero-data-retention').isDisabled()).toBe(true);
  await expect(consoleRequest(seen.context, g.url, 'PUT', `/api/organizations/${organization.id}/zero-data-retention`, { enabled: false }))
    .rejects.toThrow(/HTTP 403/);
  await seen.context.close();
  expect(await zeroDataRetention(g.store, organization.id)).toBe(true);

  await toggle.click();
  await expect.poll(() => zeroDataRetention(g.store, organization.id)).toBe(false);
  await context.close();
}, 90_000);
