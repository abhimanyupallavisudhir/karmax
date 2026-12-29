// tavya-error b362bb0c3ec80770: the push log recorded no tap in a week (98 rings,
// 42 swipes, 0 taps). A tap was recorded only by the service worker's own report,
// so one that never arrived left no trace. Now the page a notification opens names
// its push (`?push=<push log id>`) and records the tap itself, whichever shell
// opened it, and the server writes the ask's `opened` receipt with it.
//
// A real tap: a real push notification in Chromium, shown by Chromium's own
// notification popup on an X display (there is no notification server, so it does
// not hand it to a desktop), clicked with xdotool. CI installs Xvfb and xdotool
// (ci.yml, "Install password-store interoperability tools"); without them the
// tapping cases skip and the landing case still runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type BrowserContext, type CDPSession, type Page } from 'playwright';
import { consoleRequest, hostedGateway, signIn, type HostedGateway } from './helpers/browser.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { RING_FLOOR_MS } from '../src/domain/alert-reach.js';
import { browserKeys, decryptPush, type PageNavigator } from './helpers/web-push-reader.js';

declare const navigator: PageNavigator;

const PASSWORD = 'correct horse battery staple 46';
const SCREEN = { width: 1280, height: 800 };
const tools = ['Xvfb', 'xdotool'].every((tool) => spawnSync('which', [tool]).status === 0);
if (!tools) console.warn('[push-tap] tapping skipped: needs Xvfb and xdotool (CI installs them)');

let g: HostedGateway, context: BrowserContext, profile: string, xvfb: ChildProcess | undefined, display = '';
/** The page DevTools plays the push service through: open throughout (closing it ends that session). */
let anchor: Page;
let ownerId = '';
const vapid = generateVapidKeys();
let ringAsk: () => Promise<{ sendId: string; path: string; url: string }>;

beforeAll(async () => {
  if (tools) {
    for (let n = 120; n < 140 && !xvfb; n++) {
      if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
      xvfb = spawn('Xvfb', [`:${n}`, '-screen', '0', `${SCREEN.width}x${SCREEN.height}x24`], { stdio: 'ignore' });
      display = `:${n}`;
    }
    for (let waited = 0; waited < 10_000 && !fs.existsSync(`/tmp/.X11-unix/X${display.slice(1)}`); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  g = await hostedGateway(() => ({ pushKeys: async () => vapid, deliveryChannels: ['browser', 'push'] }));
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-push-tap-'));
  // A persistent profile: notifications show as they do for a person (not as in an off-the-record context).
  context = await chromium.launchPersistentContext(profile, {
    headless: !tools, viewport: { width: 1000, height: 600 }, extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.147' },
    args: ['--no-sandbox', '--window-position=0,0', '--window-size=1000,700'],
    ...(tools ? { env: { ...process.env, DISPLAY: display } } : {}),
  });
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  await context.grantPermissions(['notifications'], { origin: g.url });
  await signIn(context, g.url, 'ada@example.test', PASSWORD);
  const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Site' });
  anchor = context.pages()[0] ?? await context.newPage();
  await anchor.goto(`${g.url}/acme/site`);
  await anchor.evaluate(() => navigator.serviceWorker.ready);
  // The browser's push service, played by DevTools: what the server sent is handed to the worker.
  const cdp: CDPSession = await context.newCDPSession(anchor);
  let registrationId = '';
  cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
    for (const registration of event.registrations) if (!registration.isDeleted) registrationId = registration.registrationId;
  });
  await cdp.send('ServiceWorker.enable');
  for (let waited = 0; waited < 10_000 && !registrationId; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!registrationId) throw new Error('the service worker never registered');
  const device = browserKeys();
  await g.store.savePushSubscription(user.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/ada-laptop', keys: device.keys, label: 'Chrome on Linux' });
  const received = new Map<string, { url: string }>();
  const fetcher = (async (_url: string, init: RequestInit) => {
    const data = decryptPush(Buffer.from(init.body as Uint8Array), device.ecdh.getPrivateKey(), device.ecdh.getPublicKey(), device.auth);
    const message = JSON.parse(data);
    received.set(message.id, message);
    await cdp.send('ServiceWorker.deliverPushMessage', { origin: g.url, registrationId, data });
    return new Response(null, { status: 201 });
  }) as unknown as typeof fetch;
  // Each ask a minute after the last on a simulated clock: a person's rings are spaced (RING_FLOOR_MS).
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const push = new PushDeliveryAdapter({ store: g.store, keys: async () => vapid, fetcher, publicUrl: g.url, siteName: async () => 'tavya', now });
  const dispatcher = new DeliveryDispatcher(g.store, { browser: new BrowserDeliveryAdapter(), push }, undefined, 1_000, undefined, 5_000, now);
  let asked = 0;
  ringAsk = async () => {
    ahead += RING_FLOOR_MS + 1_000;
    const created = await g.store.createTask({ projectId: project.id, title: `Deploy ${++asked}`, workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.numberTask(created.id);
    const task = (await g.store.getTask(created.id))!;
    const requestId = `req_${asked}`;
    const requests = `vault:requests:${organization.id}`;
    await g.store.kvSet(requests, JSON.stringify([...JSON.parse((await g.store.kvGet(requests)) ?? '[]'),
      { id: requestId, taskId: task.id, projectId: project.id, domain: 'example.com', mode: 'use', status: 'pending', createdAt: now() }]));
    await g.store.appendEvent({ taskId: task.id, type: 'credential.approval-requested', ts: now(), payload: { urgency: 'critical', requestId, itemType: 'ssh-key' } });
    await dispatcher.drain();
    const send = (await g.store.listPushSends(user.id)).find((entry) => entry.taskId === task.id)!;
    return { sendId: send.id!, path: `/acme/site/tasks/${task.num}/status?item=${requestId}`, url: received.get(send.id!)!.url };
  };
  ownerId = user.id;
}, 90_000);
afterAll(async () => {
  await context?.close();
  await g?.close();
  xvfb?.kill();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
});

const sendOf = async (id: string) => (await g.store.listPushSends(ownerId)).find((send) => send.id === id)!;
const opened = async (id: string) => (await g.store.alertReceiptsFor(ownerId, (await sendOf(id)).inboxId!)).filter((receipt) => receipt.outcome === 'opened');
const xdotool = (...args: string[]) => spawnSync('xdotool', args, { env: { ...process.env, DISPLAY: display }, encoding: 'utf8' });

/** Chromium's notification popup: a visible window without a name, smaller than the screen. */
function popup(): { x: number; y: number; width: number; height: number } | undefined {
  for (const id of xdotool('search', '--onlyvisible', '--name', '').stdout.split('\n').filter(Boolean)) {
    if (xdotool('getwindowname', id).stdout.trim()) continue;
    const geometry = xdotool('getwindowgeometry', '--shell', id).stdout;
    const value = (key: string) => Number(geometry.match(new RegExp(`^${key}=(\\d+)`, 'm'))?.[1]);
    const box = { x: value('X'), y: value('Y'), width: value('WIDTH'), height: value('HEIGHT') };
    if (box.width >= 200 && box.width < SCREEN.width && box.height >= 50 && box.height < SCREEN.height / 2) return box;
  }
  return undefined;
}
/** A person's tap on the notification's text (not its close or settings buttons, top right). */
async function tap(): Promise<void> {
  await expect.poll(() => popup(), { timeout: 10_000 }).toBeTruthy();
  const box = popup()!;
  xdotool('mousemove', String(box.x + Math.round(box.width / 3)), String(box.y + Math.round(box.height * 0.6)));
  xdotool('click', '1');
}
const consolePage = (pathname: string) => context.pages().find((page) => new URL(page.url()).pathname === pathname);

describe.skipIf(!tools)('a tap on a real notification', () => {
  it('with no tavya page open, opens the ask and records the tap once, even when the service worker\'s report is lost', async () => {
    for (const page of context.pages()) if (page !== anchor) await page.close();
    await anchor.goto('about:blank');
    // The worker's report never arrives (the worker stopped, the network dropped it): the page it opened records the tap.
    await context.route('**/api/push/events', (route) => route.request().serviceWorker() ? route.abort() : route.continue());
    try {
      const { sendId, path: askPath } = await ringAsk();
      await tap();
      await expect.poll(() => consolePage(askPath.split('?')[0]!), { timeout: 15_000 }).toBeTruthy();
      const page = consolePage(askPath.split('?')[0]!)!;
      await expect.poll(async () => (await sendOf(sendId)).openedAt, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(await sendOf(sendId)).toMatchObject({ openedVia: 'page' });
      // The address keeps the ask, not the push it came from.
      expect(new URL(page.url()).search).toBe(`?${askPath.split('?')[1]}`);
      expect(await opened(sendId)).toHaveLength(1);
      await page.close();
    } finally {
      await context.unroute('**/api/push/events');
    }
  }, 60_000);

  it('with a tavya page open, routes it to the ask in place and records the tap once', async () => {
    for (const other of context.pages()) if (other !== anchor) await other.close();
    const page = await context.newPage();
    await page.goto(`${g.url}/acme/site`);
    await page.locator('#rail').waitFor({ timeout: 20_000 });
    // In a tab behind another (a console in front shows the ask itself, and its notification closes).
    await anchor.goto('about:blank');
    await anchor.bringToFront();
    const { sendId, path: askPath } = await ringAsk();
    await tap();
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe(askPath.split('?')[0]);
    await expect.poll(async () => (await sendOf(sendId)).openedAt, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(new URL(page.url()).searchParams.has('push')).toBe(false);
    // The worker and the page both report it: one tap, one receipt.
    await page.waitForTimeout(500);
    expect(await opened(sendId)).toHaveLength(1);
  }, 60_000);
});

// The phone app and the desktop app open a tapped notification's address in the console
// themselves (no service worker): the page records the tap.
it('records a tap from the page the notification opened, in any shell', async () => {
  const { sendId, path: askPath, url } = await ringAsk();
  expect(url).toBe(`${askPath}&push=${sendId}`);
  const page = await context.newPage();
  await page.goto(`${g.url}${url}`);
  await expect.poll(async () => (await sendOf(sendId)).openedAt, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(await sendOf(sendId)).toMatchObject({ openedVia: 'page' });
  expect(new URL(page.url()).search).toBe(`?${askPath.split('?')[1]}`);
  expect(await opened(sendId)).toHaveLength(1);
  await page.close();
}, 60_000);
