// #1596 (pramana #292, 2026-12-18): an agent asked its owner critically twice;
// no box, no sound and no popup stood on his screen, while Profile's Test
// alert worked. Three causes, each driven here through the real path — the
// agent's notify / escalate_to_human, the inbox row, the outbox, the push
// adapter, a stand-in push service, the real service worker (web/service-worker.js)
// and the real console:
//
//  1. Every ask put up two system notifications on a device with push on: the
//     page's `new Notification` and the push, which Chrome keeps apart whatever
//     their tag. On Linux the desktop closed one at once. Since #1673 a page
//     posts none at all: the push is the only notification, however many tabs
//     are open, in front or hidden.
//  2. The ask went to his other account (signed in in another Chrome profile).
//     Linked accounts: its high and critical asks alert here too, title and
//     link only, once per ask.
//  3. Profile's Test skipped the inbox, the outbox and the page's arrival path.
//     Now it is a real ask that goes through all three.
//
// Each case counts what the browser shows: the worker's notifications
// (getNotifications) and what any page posted itself (`new Notification` or
// registration.showNotification, counted by an init script: never anything),
// per tag — exactly one, a push, wherever the page is: in front, on another
// tavya page, in several tabs, or in a hidden tab.
//
// Notifications need full Chromium in its new headless mode (`channel: 'chromium'`).
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';
import { consoleRequest, hostedGateway, signIn, type HostedGateway } from './helpers/browser.js';
import { browserKeys, decryptPush } from './helpers/web-push-reader.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { roleCeiling } from '../src/contrib/manifests.js';
import { KarmaxApi } from '../src/platform/api.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { pushTag } from '../src/domain/alert-text.js';
import { testAskTaskId } from '../src/store/db.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 96';
const bus = new KarmaxBus();
const vapid = generateVapidKeys();
const PUSH_SETTLE_MS = 500;
/** KARMAX_SCREENSHOT_DIR=<dir>: screens of the linked-accounts settings, a linked alert and the other-account page. */
const shots = process.env.KARMAX_SCREENSHOT_DIR;

/** Workflow stand-in: escalate_to_human stops a run and starts the next; nothing else is asked of it. */
const client = { workflow: {
  getHandle: (id: string) => ({ terminate: async () => undefined, signal: async () => undefined,
    query: async (name: string) => name === 'view' ? (await g.store.getTask(id))?.lastView : [],
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }) }),
  start: async () => ({ runId: 'run-2' }),
} } as any;

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  g = await hostedGateway(() => ({ bus, client, pushKeys: async () => vapid, deliveryChannels: ['browser', 'push'] }));
  // As src/main.ts wires it: a linked account's ask makes the other account's pages read again.
  g.store.linkedAsksChanged = (userIds) => g.gateway.inboxChanged(userIds);
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

/** Counts what a page posts itself: `new Notification` (which getNotifications() never lists) and registration.showNotification. */
const COUNT_PAGE_POPUPS = () => {
  const w = globalThis as any;
  const Native = w.Notification;
  if (!Native) return;
  w.__pagePopups = [];
  w.__pagePosted = 0;
  const show = w.ServiceWorkerRegistration?.prototype.showNotification;
  if (show) w.ServiceWorkerRegistration.prototype.showNotification = function (this: unknown, ...args: unknown[]) { w.__pagePosted++; return show.apply(this, args); };
  class Counted extends Native {
    constructor(title: string, options: any = {}) {
      super(title, options);
      w.__pagePosted++;
      const record = { title, tag: options.tag ?? '', open: true };
      w.__pagePopups.push(record);
      this.addEventListener('close', () => { record.open = false; });
    }
  }
  w.Notification = Counted;
  w.__sounds = 0;
  const Audio = w.AudioContext;
  if (Audio) {
    const create = Audio.prototype.createOscillator;
    Audio.prototype.createOscillator = function (this: unknown) { w.__sounds++; return create.call(this); };
  }
};

interface Shown { tag: string; title: string; body?: string; from: 'worker' | 'page'; surface?: string }
/** Every system notification this browser profile shows now: the worker's, and the page's own (one per tag, as the OS keeps them). */
async function shown(page: Page): Promise<Shown[]> {
  return page.evaluate(async () => {
    const w = globalThis as any;
    const worker = (await (await w.navigator.serviceWorker.ready).getNotifications())
      .map((n: any) => ({ tag: n.tag, title: n.title, body: n.body, from: 'worker', surface: n.data?.surface }));
    const own = [...new Map((w.__pagePopups ?? []).filter((p: any) => p.open).map((p: any) => [p.tag, p])).values()]
      .map((p: any) => ({ tag: p.tag, title: p.title, from: 'page' }));
    return [...worker, ...own];
  });
}
/** How many notifications a page posted itself (#1673: none, ever). */
const pagePosted = (page: Page) => page.evaluate(() => (globalThis as any).__pagePosted as number);
const sounds = (page: Page) => page.evaluate(() => (globalThis as any).__sounds as number);
const banners = (page: Page) => page.locator('#notification-alerts > .notification-alert');

/** A signed-in browser profile with push on: its own context, the real worker, and DevTools as its push service. */
async function profile(email: string, ip: string, userId: string) {
  const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': ip }, viewport: { width: 1200, height: 800 } });
  context.setDefaultTimeout(10_000);
  await context.grantPermissions(['notifications'], { origin: g.url });
  await context.addInitScript(COUNT_PAGE_POPUPS);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await signIn(context, g.url, email, PASSWORD);
  await page.goto(`${g.url}/profile`);
  await page.evaluate(() => (globalThis as any).navigator.serviceWorker.ready);
  const cdp: CDPSession = await context.newCDPSession(page);
  let registrationId = '';
  cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
    for (const registration of event.registrations) if (!registration.isDeleted) registrationId = registration.registrationId;
  });
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => registrationId).not.toBe('');
  const device = browserKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/${userId}`;
  await g.store.savePushSubscription(userId, { endpoint, keys: device.keys, label: 'Chrome on Linux' });
  return { context, page, errors, cdp, device, endpoint, registrationId: () => registrationId };
}
type Profile = Awaited<ReturnType<typeof profile>>;

it('one alert per ask wherever the page is, for a linked account too, and Profile\'s Test goes the same way', async () => {
  const main = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const second = await g.owner({ name: 'Nisada', email: 'nisada@example.test', password: PASSWORD, organization: 'Pramana' });
  const api = new KarmaxApi({ store: g.store, client, taskQueue: 'test', tokens: g.tokens, authorization: g.authorization, bus, hosted: true } as any);
  const profiles: Profile[] = [];
  const received: Array<{ endpoint: string; message: any }> = [];
  // The push service: each push reaches the browser profile it was for, as a real one would, a moment later.
  const fetcher = (async (url: string, init: RequestInit) => {
    const target = profiles.find((candidate) => candidate.endpoint === url);
    if (target) {
      const data = decryptPush(Buffer.from(init.body as Uint8Array), target.device.ecdh.getPrivateKey(), target.device.ecdh.getPublicKey(), target.device.auth);
      received.push({ endpoint: url, message: JSON.parse(data) });
      await target.cdp.send('ServiceWorker.deliverPushMessage', { origin: g.url, registrationId: target.registrationId(), data });
      await new Promise((resolve) => setTimeout(resolve, PUSH_SETTLE_MS));
    }
    return new Response(null, { status: 201 });
  }) as unknown as typeof fetch;
  const push = new PushDeliveryAdapter({ store: g.store, keys: async () => vapid, fetcher, publicUrl: g.url, siteName: async () => 'tavya' });
  // With the people's names, as src/main.ts gives it.
  const dispatcher = new DeliveryDispatcher(g.store, { browser: new BrowserDeliveryAdapter(), push }, async (id) => {
    const user = await g.identity.userById(id);
    return user ? { id: user.id, name: user.name, email: user.email } : undefined;
  });
  // The dispatcher's loop, as production runs it.
  let pumping = true;
  const pump = (async () => {
    while (pumping) {
      await dispatcher.drain().catch(() => undefined);
      await push.sweepClears().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();

  const setup = (owner: typeof main, context: BrowserContext) =>
    consoleRequest<{ id: string }>(context, g.url, 'POST', `/api/organizations/${owner.organization.id}/projects`, { name: 'Site' });
  const agentTask = async (owner: typeof main, projectId: string, title: string) => {
    const task = await g.store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: title, 'agent:do': { provider: 'mock' } } as any, createdBy: { kind: 'user', userId: owner.user.id } });
    await g.store.numberTask(task.id);
    await g.store.saveView(task.id, { taskId: task.id, title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [{ id: 'm0', role: 'user', text: title, ts: Date.now() - 60_000 }], actions: [], state: {}, updatedAt: Date.now() } as any);
    const token = (await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId,
      organizationId: owner.organization.id, ceiling: roleCeiling('do'), grantorCaps: ['*'] } as any)).token;
    return { task: (await g.store.getTask(task.id))!, token };
  };
  const exactlyOne = async (page: Page, tag: string) => {
    const arrived = async () => (await shown(page)).some((n) => n.tag === tag);
    // One that never shows says how far it got: what was pushed, and what a push service refused.
    await expect.poll(arrived, { timeout: 10_000 }).toBe(true).catch(async () => {
      throw new Error(`no notification ${tag} within 10 s; pushed: ${JSON.stringify(received.map((r) => r.message.tag))}; `
        + `refused: ${JSON.stringify((await g.store.deliveryFailures()).map((f) => [f.taskId, f.channel, f.lastError]))}`);
    });
    // Both the page and the push have had their turn: still one.
    await page.waitForTimeout(1_500);
    const now = (await shown(page)).filter((n) => n.tag === tag);
    expect(now, JSON.stringify(now)).toHaveLength(1);
    // The server's push, never the page's own.
    expect(now[0]).toMatchObject({ from: 'worker', surface: 'push' });
    for (const tab of page.context().pages()) expect(await pagePosted(tab)).toBe(0);
    return now[0]!;
  };

  try {
    const a = await profile('abhi@example.test', '192.0.2.196', main.user.id);
    profiles.push(a);
    const acmeSite = await setup(main, a.context);

    await it_step('another tavya page in front, two more tabs open: one notification (the push), the box and the sound', async () => {
      const tabs = [await a.context.newPage(), await a.context.newPage()];
      for (const tab of [a.page, ...tabs]) {
        await tab.goto(`${g.url}/acme/site`);
        await tab.waitForResponse((response) => response.url().includes('/api/inbox?'), { timeout: 10_000 }).catch(() => undefined);
      }
      const { task, token } = await agentTask(main, acmeSite.id, 'Rotate the API key');
      await api.notify(token, { to: ['@creator'], message: 'Approve the new key in the console now.', urgency: 'critical', headline: 'Approve the new key' });
      const one = await exactlyOne(a.page, pushTag(task.id));
      expect(one).toMatchObject({ from: 'worker', title: 'Approve the new key' });
      await expect.poll(() => banners(a.page).count()).toBe(1);
      await expect.poll(() => sounds(a.page)).toBeGreaterThan(0);
      // The push was sent once (critical rings at once); no page posted one of its own.
      expect(received.filter((r) => r.message.tag === pushTag(task.id))).toHaveLength(1);
      // What each surface did, from the receipts.
      const row = (await g.store.listInbox(main.user.id, main.organization.id)).find((item) => item.taskId === task.id)!;
      await expect.poll(async () => (await g.store.alertReceiptsFor(main.user.id, row.id)).map((r) => `${r.surface}:${r.outcome}`).sort(), { timeout: 10_000 })
        .toEqual(expect.arrayContaining(['inbox:asked', 'in-app:shown', 'sound:shown', 'push:shown']));
      const receipts = await g.store.alertReceiptsFor(main.user.id, row.id);
      expect(receipts.filter((r) => r.surface === 'push' && r.outcome === 'shown')).toHaveLength(1);
      expect(receipts.filter((r) => r.surface === 'popup')).toEqual([]);
      for (const tab of tabs) await tab.close();
      const visible = (await g.store.alertReceiptsFor(main.user.id, row.id)).find((r) => r.surface === 'in-app')!;
      expect(visible).toMatchObject({ visible: true });
      await g.store.markInbox(main.user.id, row.id, false);
    });

    await it_step('the tab hidden behind another: still one notification', async () => {
      // Headless Chromium shows every page (another tab, a minimized window: still `visible`), so the
      // page is hidden the way it reads it: visibilityState, hidden and hasFocus, and the event.
      const hide = (hidden: boolean) => a.page.evaluate((hidden) => {
        const d = (globalThis as any).document;
        Object.defineProperty(d, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
        Object.defineProperty(d, 'hidden', { configurable: true, get: () => hidden });
        d.hasFocus = () => !hidden;
        d.dispatchEvent(new Event('visibilitychange'));
      }, hidden);
      await hide(true);
      const { task, token } = await agentTask(main, acmeSite.id, 'Renew the certificate');
      await api.escalateToHuman(token, { audience: ['@creator'], message: 'Renew now?', urgency: 'critical', headline: 'Renew the certificate' });
      await exactlyOne(a.page, pushTag(task.id));
      const row = (await g.store.listInbox(main.user.id, main.organization.id)).find((item) => item.taskId === task.id)!;
      await expect.poll(async () => (await g.store.alertReceiptsFor(main.user.id, row.id)).find((r) => r.surface === 'in-app')?.visible, { timeout: 10_000 }).toBe(false);
      await hide(false);
      await g.store.markInbox(main.user.id, row.id, false);
    });

    await it_step('on the task\'s own page: the box, and at most the push', async () => {
      const { task, token } = await agentTask(main, acmeSite.id, 'Pay the invoice');
      await a.page.goto(`${g.url}/acme/site/tasks/${task.num}`);
      await a.page.waitForResponse((response) => response.url().includes('/api/inbox?'), { timeout: 10_000 }).catch(() => undefined);
      await api.notify(token, { to: ['@creator'], message: 'Pay it?', urgency: 'critical', headline: 'Pay the invoice' });
      await expect.poll(() => banners(a.page).count(), { timeout: 10_000 }).toBeGreaterThan(0);
      await a.page.waitForTimeout(1_500);
      expect((await shown(a.page)).filter((n) => n.tag === pushTag(task.id)).length).toBeLessThanOrEqual(1);
      expect(await pagePosted(a.page)).toBe(0);
    });

    // The owner's second account, in a second Chrome profile on the same machine (pramana #292).
    const b = await profile('nisada@example.test', '192.0.2.197', second.user.id);
    profiles.push(b);
    const pramanaSite = await setup(second, b.context);

    await it_step('linking takes both accounts, each freshly signed in', async () => {
      await consoleRequest(a.context, g.url, 'POST', '/api/user/account-links', { email: 'nisada@example.test' });
      const incoming = await consoleRequest(b.context, g.url, 'GET', '/api/user/account-links');
      expect(incoming).toMatchObject({ fresh: true, links: [], incoming: [{ userId: main.user.id, name: 'Abhi' }] });
      await consoleRequest(b.context, g.url, 'POST', `/api/user/account-links/${main.user.id}/accept`);
      expect((await consoleRequest(a.context, g.url, 'GET', '/api/user/account-links')).links).toEqual([expect.objectContaining({ userId: second.user.id, name: 'Nisada' })]);
      // The console learns it at its next boot.
      await a.page.goto(`${g.url}/acme/site`);
      await a.page.waitForResponse((response) => response.url().includes('/api/inbox/linked'), { timeout: 10_000 });
      await b.page.goto(`${g.url}/pramana/site`);
      await b.page.waitForResponse((response) => response.url().includes('/api/inbox?'), { timeout: 10_000 }).catch(() => undefined);
    });

    await it_step('a critical ask to the other account: one alert in this profile, saying whose, title and link only', async () => {
      const { task, token } = await agentTask(second, pramanaSite.id, 'Verify the domain');
      await api.notify(token, { to: ['@creator'], message: 'The DNS code is 482913, paste it in the form.', urgency: 'critical', headline: 'Verify the domain' });
      const one = await exactlyOne(a.page, pushTag(task.id));
      expect(one.title).toBe('Verify the domain');
      await expect.poll(() => banners(a.page).count(), { timeout: 10_000 }).toBe(1);
      expect(await banners(a.page).innerText()).toContain('for Nisada');
      if (shots) await a.page.screenshot({ path: `${shots}/linked-alert.png` });
      // Its own profile rings too: two profiles on one machine both ring (a stated trade-off).
      await exactlyOne(b.page, pushTag(task.id));
      // What reached this profile's push service: the title and the link, never the ask's words.
      const linked = received.filter((r) => r.endpoint === a.endpoint && r.message.tag === pushTag(task.id));
      expect(linked).toHaveLength(1);
      expect(linked[0]!.message).toMatchObject({ title: 'Verify the domain', body: 'For Nisada' });
      expect(linked[0]!.message.url).toContain(`as=${second.user.id}`);
      expect(JSON.stringify(linked[0]!.message)).not.toMatch(/482913|DNS code|form/);
      // Opening it in this profile: whose it is and a link to copy; no silent account switch.
      await a.page.goto(`${g.url}${linked[0]!.message.url}`);
      await expect.poll(() => a.page.locator('.other-account').innerText().catch(() => ''), { timeout: 10_000 }).toContain('Open in your Nisada window');
      expect(await a.page.locator('#other-account-url').inputValue()).not.toContain('as=');
      if (shots) await a.page.screenshot({ path: `${shots}/other-account.png` });
      expect((await consoleRequest(a.context, g.url, 'GET', '/api/session')).user.id).toBe(main.user.id);
      // Read in its own account: both profiles' notifications go.
      const row = (await g.store.listInbox(second.user.id, second.organization.id)).find((item) => item.taskId === task.id)!;
      await consoleRequest(b.context, g.url, 'PATCH', `/api/inbox?organizationId=${second.organization.id}`, { ids: [row.id] });
      await expect.poll(async () => (await shown(a.page)).filter((n) => n.tag === pushTag(task.id)).length, { timeout: 15_000 }).toBe(0);
    });

    await it_step('a normal ask to the other account never crosses', async () => {
      const before = received.filter((r) => r.endpoint === a.endpoint).length;
      const { task, token } = await agentTask(second, pramanaSite.id, 'Tidy the README');
      await api.notify(token, { to: ['@creator'], message: 'FYI', urgency: 'normal' });
      expect(await g.store.linkedAsks(main.user.id)).toEqual([]);
      await a.page.waitForTimeout(1_000);
      expect(received.filter((r) => r.endpoint === a.endpoint).length).toBe(before);
      expect((await shown(a.page)).filter((n) => n.tag === pushTag(task.id))).toEqual([]);
    });

    await it_step('Profile\'s Test is a real ask: the arrival path shows it, the push is its one notification, the toast says what happened', async () => {
      await a.page.goto(`${g.url}/profile#notifications`);
      await a.page.locator('[data-notify-test="critical"]').waitFor();
      if (shots) {
        await a.page.locator('.account-link').first().waitFor();
        await a.page.locator('#notifications-card').screenshot({ path: `${shots}/linked-accounts.png` });
      }
      const soundsBefore = await sounds(a.page);
      const asked = a.page.waitForResponse((response) => response.url().includes('/api/user/alert-test'));
      await a.page.locator('[data-notify-test="critical"]').click();
      expect((await asked).status()).toBe(200);
      const tag = pushTag(testAskTaskId(main.user.id));
      const one = await exactlyOne(a.page, tag);
      expect(one.title).toBe('Test critical notification');
      await expect.poll(() => banners(a.page).count(), { timeout: 10_000 }).toBe(1);
      expect(await sounds(a.page)).toBeGreaterThan(soundsBefore);
      await expect.poll(() => a.page.locator('.toast').last().innerText().catch(() => ''), { timeout: 15_000 }).toMatch(/Shown here: banner, sound; 1 device\./);
      // It never crosses to the linked account.
      expect(received.filter((r) => r.endpoint === b.endpoint && r.message.tag === tag)).toEqual([]);
      // It ends by itself.
      const ended = await g.store.expireTestAsks(Date.now() + 3 * 60_000);
      expect(ended).toEqual([main.user.id]);
    });

    for (const p of profiles) expect(p.errors).toEqual([]);
  } finally {
    pumping = false;
    await pump;
    for (const p of profiles) await p.context.close();
  }
}, 180_000);

/** A named step: a failure says which. */
async function it_step(name: string, run: () => Promise<void>) {
  try { await run(); } catch (error: any) { throw new Error(`${name}: ${error?.message ?? error}`); }
}
