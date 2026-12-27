// Announcements in the real console (wiki features/announcements): Installation →
// Announcements previews and sends through a real gateway, the banner reads and
// dismisses, and Profile → Notifications' Product news switch is the server's
// setting. The console's announcement routes are proxied to a stub gateway with a
// capturing mailer, so what the page shows is what the server answered.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/announcements.browser.test.ts
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage, type ApiCall } from './helpers/console-page.js';
import { stubGateway } from './helpers/stub-gateway.js';
import { roleCeiling } from '../src/contrib/manifests.js';
import type { EmailMessage } from '../src/autonomy/email.js';

const SHOTS = process.env.KARMAX_SHOTS;
let h: Awaited<ReturnType<typeof stubGateway>>;
let operator: string, ana: string;
const sent: EmailMessage[] = [];
const users = [
  { id: 'u-ana', email: 'ana@example.com', name: 'Ana', emailVerified: true, role: 'user', createdAt: new Date() },
  { id: 'u-bo', email: 'bo@example.com', name: 'Bo', emailVerified: true, role: 'user', createdAt: new Date() },
];

beforeAll(async () => {
  h = await stubGateway({
    identity: { listUsers: async () => users, userById: async (id: string) => users.find((user) => user.id === id),
      connectOrganizationNames: () => {}, session: async () => null } as any,
    email: { configured: async () => true, send: async (msg: EmailMessage) => { sent.push(msg); }, provider: async () => 'resend' } as any,
  });
  const root = await h.tokens.mintPrincipal('user:root', ['*']);
  await h.store.putScopedToken(crypto.createHash('sha256').update(root.token).digest('hex'), root.record.id,
    { ...root.record, humanSubject: { kind: 'user', userId: 'root', presence: 'delegated' } } as any, root.record.expiresAt);
  operator = root.token;
  const org = await h.store.createOrganization({ name: 'Team', ownerUserId: 'u-ana' });
  const human = await h.tokens.mintPrincipal('user:u-ana', ['*'], undefined, undefined, org.id);
  const delegation = (await h.tokens.delegateHuman(human.token, { taskId: 't-ana', organizationId: org.id }))!;
  ana = (await h.tokens.mint({ taskId: 't-ana', principal: 'task:t-ana', profileId: 'member', organizationId: org.id,
    delegationId: delegation.id, ceiling: roleCeiling('do'), grantorCaps: ['*'] })).token;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
}, 60_000);
afterAll(async () => { await closeConsoleBrowser(); await h?.close(); });

/** The page's /api, answered by the real gateway as `token` for the routes this feature owns. */
const proxy = (token: () => string, more: (call: ApiCall) => unknown = () => undefined) => async (call: ApiCall) => {
  if (/^\/api\/(settings\/announcements|user\/product-news|user\/announcement)/.test(call.path)) {
    const res = await fetch(`${h.base}${call.path}`, { method: call.method, headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
      ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}) });
    return { status: res.status, json: await res.json() };
  }
  return more(call) ?? (call.method === 'GET' ? {} : undefined);
};

const message = 'tavya’s Android app is in a closed test on Google Play. Three steps:\n\n1. Join https://groups.google.com/g/tavya-testers\n2. Opt in at https://play.google.com/apps/testing/io.tavya.app\n3. Keep it installed for **14 days**.';

it('Installation → Announcements previews the email and its count, then sends once after a confirm', async () => {
  const ui = await consolePage({ api: proxy(() => operator) });
  ui.page.on('dialog', (dialog) => { expect(dialog.message()).toContain('to 2 people'); void dialog.accept(); });
  await ui.run(`S.meta = { hosted: true, siteName: 'tavya' }; S.tab = 'installation';
    document.getElementById('main').innerHTML = '<div class="main-inner">' + installationView() + '</div>'; wireAnnouncementsCard();`);
  expect(await ui.page.locator('.settings-nav a[href="#installation-announcements"]').textContent()).toBe('Announcements');
  await ui.page.locator('#ann-subject').fill('Help test tavya on Android');
  await ui.page.locator('#ann-body').fill(message);
  await ui.page.locator('#ann-link').fill('https://groups.google.com/g/tavya-testers');
  await ui.page.locator('#ann-reply').fill('hello@tavya.io');
  await ui.page.locator('#ann-preview').click();
  await expect.poll(() => ui.page.locator('.ann-preview-head b').textContent()).toBe('2');
  const frame = ui.page.frameLocator('.ann-frame');
  await expect.poll(() => frame.locator('h1').textContent()).toBe('Help test tavya on Android');
  expect(await frame.locator('ol li').count()).toBe(3);
  expect(await frame.locator('a', { hasText: 'Unsubscribe' }).count()).toBe(1);
  expect(sent).toHaveLength(0);
  await ui.page.locator('#announcements-card').scrollIntoViewIfNeeded();
  if (SHOTS) await ui.page.locator('#announcements-card').screenshot({ path: path.join(SHOTS, 'announcements-preview.png') });
  await ui.page.locator('#ann-send').click();
  await expect.poll(() => ui.page.locator('.ann-history .chip').first().textContent(), { timeout: 10_000 }).toBe('Sent');
  expect(sent.map((msg) => msg.to).sort()).toEqual(['ana@example.com', 'bo@example.com']);
  expect(sent.every((msg) => msg.replyTo === 'hello@tavya.io' && msg.headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click')).toBe(true);
  expect(await ui.page.locator('.ann-history .ann-count').textContent()).toContain('2 of 2');
  // Send again with the same words: nobody is mailed twice.
  await ui.page.locator('#ann-send').click();
  await expect.poll(() => ui.toasts()).toContain('Already sent: nobody was mailed again');
  expect(sent).toHaveLength(2);
  if (SHOTS) await ui.page.locator('#announcements-card').screenshot({ path: path.join(SHOTS, 'announcements-sent.png') });
  expect(ui.errors).toEqual([]);
  await ui.close();
}, 60_000);

it('the banner shows the announcement, Read opens it, and ✕ dismisses it for good', async () => {
  const patches: unknown[] = [];
  const ui = await consolePage({ api: proxy(() => ana, (call) => {
    if (call.method === 'PATCH' && call.path === '/api/user/preferences') { patches.push(call.body); return { dismissed: ['announcement:x'] }; }
  }) });
  const { announcement } = await (await fetch(`${h.base}/api/user/announcement`, { headers: { authorization: `Bearer ${ana}` } })).json() as any;
  expect(announcement.subject).toBe('Help test tavya on Android');
  await ui.run(`S.meta = { siteName: 'tavya' }; S.preferences = { dismissed: [] }; S.announcement = ${JSON.stringify(announcement)};
    document.getElementById('app').insertAdjacentHTML('afterbegin', announcementBanner()); wireAnnouncementBanner();`);
  const banner = ui.page.locator('#announcement-banner');
  await expect.poll(() => banner.locator('b').textContent()).toBe('Help test tavya on Android');
  expect(await banner.locator('#announcement-open').getAttribute('href')).toBe('https://groups.google.com/g/tavya-testers');
  if (SHOTS) await banner.screenshot({ path: path.join(SHOTS, 'announcement-banner.png') });
  await banner.locator('#announcement-read').click();
  const dialog = ui.page.locator('.announcement-card');
  await expect.poll(() => dialog.locator('ol li').count()).toBe(3);
  if (SHOTS) await ui.page.screenshot({ path: path.join(SHOTS, 'announcement-read.png') });
  await dialog.locator('.announcement-done').click();
  await banner.locator('#announcement-dismiss').click();
  await expect.poll(() => banner.count()).toBe(0);
  expect(patches).toEqual([{ dismiss: [`announcement:${announcement.id}`] }]);
  expect(ui.errors).toEqual([]);
  await ui.close();
}, 60_000);

it('Profile → Notifications’ Product news switch turns the server’s setting off and on', async () => {
  const ui = await consolePage({ api: proxy(() => ana) });
  await ui.run(`S.meta = { siteName: 'tavya', deliveryChannels: ['browser'] }; S.organizationId = 'o';
    document.getElementById('main').innerHTML = '<div class="main-inner">' + notificationsCard() + '</div>'; wireNotificationsCard();`);
  const toggle = ui.page.locator('#product-news');
  await expect.poll(() => toggle.isDisabled()).toBe(false);
  expect(await toggle.isChecked()).toBe(true);
  if (SHOTS) await ui.page.locator('#product-news-row').screenshot({ path: path.join(SHOTS, 'product-news-row.png') });
  await toggle.click();
  const subscribed = async () => ((await (await fetch(`${h.base}/api/user/product-news`, { headers: { authorization: `Bearer ${ana}` } })).json()) as any).subscribed;
  await expect.poll(subscribed).toBe(false);
  // Off: no banner, and the next announcement's count leaves her out.
  expect(((await (await fetch(`${h.base}/api/user/announcement`, { headers: { authorization: `Bearer ${ana}` } })).json()) as any).announcement).toBeNull();
  await toggle.click();
  await expect.poll(subscribed).toBe(true);
  await ui.close();
}, 60_000);
