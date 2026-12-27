// #1546: the real service worker (web/service-worker.js) in Chromium, fed by
// the real push adapter through a stand-in push service: a task shows one
// notification, replaced by its next; once the task is answered on another
// device it closes when a later push finds it no longer unread, and when a
// tavya page reads the inbox here. The server sends browsers no silent close
// (#1673: once Chrome's silent budget is spent, it posts "This site has been
// updated in the background" in its place).
//
// Notifications need full Chromium in its new headless mode (`channel:
// 'chromium'`); the headless shell shows none.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/push-service-worker.browser.test.ts
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type CDPSession, type Page } from 'playwright';
import { consoleRequest, hostedGateway, signIn, type HostedGateway } from './helpers/browser.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { RING_FLOOR_MS } from '../src/domain/alert-reach.js';
import { browserKeys, decryptPush, type PageNavigator } from './helpers/web-push-reader.js';

declare const navigator: PageNavigator;

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 46';
const vapid = generateVapidKeys();
/** How long the worker gets to show a delivered push (~20 ms when measured) before the test reads it. */
const PUSH_SETTLE_MS = 500;

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--no-sandbox'] });
  g = await hostedGateway(() => ({ pushKeys: async () => vapid, deliveryChannels: ['browser', 'push'] }));
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

/** What this browser's service worker shows now. */
const shown = (page: Page) => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
  .map((n) => ({ tag: n.tag, title: n.title, body: n.body })).sort((a, b) => a.tag.localeCompare(b.tag)));

it('one notification per task, replaced by its next, closed once answered anywhere', async () => {
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.146' }, viewport: { width: 1200, height: 800 } });
  await context.grantPermissions(['notifications'], { origin: g.url });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Site' });
    await page.goto(`${g.url}/acme/site`);
    await page.evaluate(() => navigator.serviceWorker.ready);
    // The browser's push service, played by DevTools: what the server sent is handed to the worker.
    const cdp: CDPSession = await context.newCDPSession(page);
    let registrationId = '';
    cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
      for (const registration of event.registrations) if (!registration.isDeleted) registrationId = registration.registrationId;
    });
    await cdp.send('ServiceWorker.enable');
    await expect.poll(() => registrationId).not.toBe('');
    const device = browserKeys();
    await g.store.savePushSubscription(user.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/ada-laptop', keys: device.keys, label: 'Chrome on Linux' });
    const received: any[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const data = decryptPush(Buffer.from(init.body as Uint8Array), device.ecdh.getPrivateKey(), device.ecdh.getPublicKey(), device.auth);
      received.push(JSON.parse(data));
      await cdp.send('ServiceWorker.deliverPushMessage', { origin: g.url, registrationId, data });
      // DevTools answers once the push is dispatched, before the worker has
      // shown it, and says nothing when the worker is done. A
      // getNotifications() that lands while showNotification() is still under
      // way drops that notification for good (Chromium prunes what it has
      // stored but not yet displayed), so this test read [] about one run in
      // three (CI #4622). The device gets its push the way a real one does:
      // later, by itself. Here, before anything looks.
      await new Promise((resolve) => setTimeout(resolve, PUSH_SETTLE_MS));
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    let ahead = 0;
    const now = () => Date.now() + ahead;
    const push = new PushDeliveryAdapter({ store: g.store, keys: async () => vapid, fetcher, publicUrl: g.url, siteName: async () => 'tavya', now });
    const dispatcher = new DeliveryDispatcher(g.store, { browser: new BrowserDeliveryAdapter(), push }, undefined, 1_000, undefined, 5_000, now);
    const task = async (title: string) => {
      const created = await g.store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1',
        params: { prompt: 'x' }, createdBy: { kind: 'user', userId: user.id } });
      await g.store.numberTask(created.id);
      return (await g.store.getTask(created.id))!;
    };
    const ask = async (taskId: string, itemType: string) => {
      // The request's own record (VaultItems' list), then its announcement: a row whose request has no open record is dropped.
      const requestId = `req_${Math.random().toString(36).slice(2)}`;
      const requests = `vault:requests:${organization.id}`;
      await g.store.kvSet(requests, JSON.stringify([...JSON.parse((await g.store.kvGet(requests)) ?? '[]'),
        { id: requestId, taskId, projectId: project.id, domain: 'example.com', mode: 'use', status: 'pending', createdAt: now() }]));
      await g.store.appendEvent({ taskId, type: 'credential.approval-requested', ts: now(),
        payload: { urgency: 'critical', requestId, itemType } });
      await dispatcher.drain();
    };
    const row = async (taskId: string) => (await g.store.listInbox(user.id, organization.id)).find((item) => item.taskId === taskId)!;

    const deploy = await task('Deploy the site');
    await ask(deploy.id, 'ssh-key');
    await expect.poll(() => shown(page)).toEqual([{ tag: `tavya:${deploy.id}`, title: `Approve SSH key use for #${deploy.num}`, body: 'Deploy the site' }]);

    // Its next ask replaces it: still one.
    ahead += RING_FLOOR_MS + 1_000;
    await ask(deploy.id, 'api-key');
    await expect.poll(() => shown(page)).toEqual([{ tag: `tavya:${deploy.id}`, title: `Approve API key use for #${deploy.num}`, body: 'Deploy the site' }]);
    const billing = await task('Renew the domain');
    await ask(billing.id, 'card');
    await expect.poll(async () => (await shown(page)).map((n) => n.tag)).toEqual([`tavya:${deploy.id}`, `tavya:${billing.id}`].sort());

    // Answered on another device, with no tavya page open here (one would read the inbox and close it):
    // no silent push closes it (that would spend Chrome's budget).
    await page.goto(`${g.url}/app.webmanifest`);
    await g.store.markInbox(user.id, (await row(deploy.id)).id, false);
    const sent = received.length;
    expect(await push.sweepClears()).toBe(1);
    expect(received).toHaveLength(sent);
    await page.waitForTimeout(PUSH_SETTLE_MS);
    expect((await shown(page)).map((n) => n.tag)).toEqual([`tavya:${deploy.id}`, `tavya:${billing.id}`].sort());

    // The next push finds both read (one more answered meanwhile) and closes them.
    await g.store.markInbox(user.id, (await row(billing.id)).id, false);
    const report = await task('Send the report');
    await ask(report.id, 'login');
    await expect.poll(() => shown(page)).toEqual([{ tag: `tavya:${report.id}`, title: `Approve sign-in use for #${report.num}`, body: 'Send the report' }]);

    // Read in this console: the page asks the worker to look again, and it goes.
    await page.goto(`${g.url}/acme/site/tasks/${report.num}`);
    await expect.poll(async () => (await row(report.id))?.unread ?? false, { timeout: 10_000 }).toBe(false);
    await expect.poll(() => shown(page), { timeout: 10_000 }).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
