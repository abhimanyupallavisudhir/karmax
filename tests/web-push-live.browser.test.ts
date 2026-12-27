// Web Push end to end through a real push service (wiki features/push-and-voice
// § Phones in a browser): Google Chrome turns push on from the banner an ask
// shows, subscribes at Google's push service (FCM, the service Chrome on
// Android uses too), and the server's push travels through it to the console's
// service worker, which shows the notification. Nothing is a stand-in except
// the person's click.
//
// Needs KARMAX_RUN_LIVE=1, Google Chrome (`npx playwright install chrome`), a
// display (headed: Chrome's push needs it) and the internet. Screens:
//   KARMAX_RUN_LIVE=1 KARMAX_SHOTS=dir DISPLAY=:99 npx vitest run tests/web-push-live.browser.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium, type BrowserContext } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PushDeliveryAdapter, vaultVapidKeys } from '../src/collaboration/push-delivery.js';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';

const chrome = ['/usr/bin/google-chrome', '/opt/google/chrome/chrome'].find((file) => fs.existsSync(file));
const runnable = process.env.KARMAX_RUN_LIVE === '1' && !!chrome && (process.platform !== 'linux' || !!process.env.DISPLAY);
const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';

describe.skipIf(!runnable)('Web Push through Google\'s push service, in Google Chrome', () => {
  let g: HostedGateway, context: BrowserContext, profile: string;
  beforeAll(async () => {
    g = await hostedGateway(({ broker }) => ({ pushKeys: vaultVapidKeys(broker), deliveryChannels: ['browser', 'push'] }));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-chrome-'));
    context = await chromium.launchPersistentContext(profile, { executablePath: chrome, headless: false, viewport: { width: 1280, height: 800 } });
  }, 60_000);
  afterAll(async () => { await context?.close(); await g?.close(); fs.rmSync(profile, { recursive: true, force: true }); });

  it('turns push on from an ask\'s banner and rings through FCM to the service worker', async () => {
    const { user, organization } = await g.owner({ name: 'Ann', email: 'ann@example.test', password: PASSWORD, organization: 'Live' });
    const project = await g.store.createProject('Site', {}, organization.id);
    const signedIn = await context.request.post(`${g.url}/api/auth/sign-in/email`, { headers: { origin: g.url }, data: { email: 'ann@example.test', password: PASSWORD } });
    expect(signedIn.status()).toBe(200);
    // The person allows notifications when Chrome asks (Playwright answers Chrome's prompt as they would).
    await context.grantPermissions(['notifications'], { origin: g.url });
    const page = await context.newPage();
    await page.goto(`${g.url}/`);
    await page.locator('#rail').waitFor({ timeout: 20_000 });

    const task = await g.store.createTask({ projectId: project.id, title: 'Approve the DNS change', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['@creator'], by: 'do', text: 'May I switch the DNS now?', urgency: 'normal' } });
    const banner = page.locator('#alert-banner');
    await banner.waitFor({ timeout: 20_000 });
    await banner.getByRole('button', { name: 'Notify this device', exact: true }).click();
    await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).length, { timeout: 30_000 }).toBe(1);
    const [device] = await g.store.listPushSubscriptions(user.id);
    // A real subscription at Google's push service.
    expect(device).toMatchObject({ kind: 'web', endpoint: expect.stringMatching(/^https:\/\/fcm\.googleapis\.com\//) });

    // The server pushes a critical ask through FCM, as its delivery would.
    const logs: string[] = [];
    const push = new PushDeliveryAdapter({ store: g.store, keys: vaultVapidKeys(g.broker), siteName: async () => 'tavya', publicUrl: 'https://tavya.io', log: (line) => logs.push(line) });
    const urgent = await g.store.createTask({ projectId: project.id, title: 'Verify the store account', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: user.id } });
    await push.deliver({ inbox: { id: 'inbox_live_1', organizationId: organization.id, userId: user.id, eventSeq: 1, taskId: urgent.id,
      kind: 'escalated', urgency: 'critical', unread: true, actionable: true, createdAt: Date.now() },
      task: { id: urgent.id, num: urgent.num, title: urgent.title, projectId: project.id } });
    expect(logs).toEqual([]);
    expect((await g.store.listPushSubscriptions(user.id))[0]?.lastPushedAt).toBeGreaterThan(0);
    // It arrives: the service worker showed it.
    await expect.poll(() => page.evaluate(async () => (await (await (globalThis as any).navigator.serviceWorker.ready).getNotifications() as Array<{ title: string; tag: string }>)
      .map((shown) => [shown.title, shown.tag])), { timeout: 60_000 }).toEqual([[`Reply to #${urgent.num}`, `tavya:${urgent.id}`]]);
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.waitForTimeout(800);
      if (spawnSync('import', ['-version']).status === 0) spawnSync('import', ['-window', 'root', path.join(SHOTS, 'web-push-live-chrome.png')]);
    }
  }, 180_000);
});
