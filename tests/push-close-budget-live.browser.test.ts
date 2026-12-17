// #1546: how many silent pushes Google Chrome lets a site send before it shows
// its own "This site has been updated in the background" notification. A
// close ({close: tag}) shows nothing, so when it takes away a site's last
// notification Chrome counts it against the site's budget (userVisibleOnly);
// with another of the site's notifications still showing, it costs nothing.
//
// Real Chrome, a real subscription at Google's push service (FCM), the real
// service worker, no tavya page open (an open page of the site exempts every
// push). The result is written to benchmarks/results/push-close-budget-<date>.json.
//
// Needs KARMAX_RUN_LIVE=1, Google Chrome (`npx playwright install chrome`), a
// display (headed: Chrome's push needs it) and the internet:
//   Xvfb :99 & KARMAX_RUN_LIVE=1 DISPLAY=:99 npx vitest run tests/push-close-budget-live.browser.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PushDeliveryAdapter, vaultVapidKeys } from '../src/collaboration/push-delivery.js';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';
import type { PageNavigator } from './helpers/web-push-reader.js';

declare const navigator: PageNavigator;

const chrome = ['/usr/bin/google-chrome', '/opt/google/chrome/chrome'].find((file) => fs.existsSync(file));
const runnable = process.env.KARMAX_RUN_LIVE === '1' && !!chrome && (process.platform !== 'linux' || !!process.env.DISPLAY);
const PASSWORD = 'correct horse battery staple 46';
const ROUNDS = Number(process.env.KARMAX_LIVE_CLOSE_ROUNDS ?? 10);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!runnable)('the silent-push budget for closing notifications, in Google Chrome', () => {
  let g: HostedGateway, context: BrowserContext, profile: string;
  beforeAll(async () => {
    g = await hostedGateway(({ broker }) => ({ pushKeys: vaultVapidKeys(broker), deliveryChannels: ['browser', 'push'] }));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-chrome-'));
    context = await chromium.launchPersistentContext(profile, { executablePath: chrome, headless: false, viewport: { width: 1280, height: 800 } });
  }, 60_000);
  afterAll(async () => { await context?.close(); await g?.close(); fs.rmSync(profile, { recursive: true, force: true }); });

  it('measures how many closes of a site\'s last notification Chrome allows before it shows its own', async () => {
    const { user, organization } = await g.owner({ name: 'Ann', email: 'ann@example.test', password: PASSWORD, organization: 'Live' });
    const project = await g.store.createProject('Site', {}, organization.id);
    const signedIn = await context.request.post(`${g.url}/api/auth/sign-in/email`, { headers: { origin: g.url }, data: { email: 'ann@example.test', password: PASSWORD } });
    expect(signedIn.status()).toBe(200);
    await context.grantPermissions(['notifications'], { origin: g.url });
    const page = await context.newPage();
    await page.goto(`${g.url}/`);
    await page.locator('#rail').waitFor({ timeout: 20_000 });
    // Push on for this browser, as Profile → Notifications does.
    const vapid = (await (await context.request.get(`${g.url}/api/push/key`)).json()).publicKey as string;
    await page.evaluate(async (key) => {
      const registration = await navigator.serviceWorker.ready;
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - key.length % 4) % 4)), (c) => c.charCodeAt(0));
      const subscription = (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw })).toJSON();
      const response = await fetch('/api/user/push-subscriptions', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: subscription.endpoint, keys: subscription.keys, label: 'Chrome on Linux' }) });
      if (!response.ok) throw new Error(`subscribe: ${response.status} ${await response.text()}`);
    }, vapid);
    expect((await g.store.listPushSubscriptions(user.id))[0]).toMatchObject({ endpoint: expect.stringMatching(/^https:\/\/fcm\.googleapis\.com\//) });
    // No page of the site open: an open one exempts every push.
    await page.goto('about:blank');

    const logs: string[] = [];
    const push = new PushDeliveryAdapter({ store: g.store, keys: vaultVapidKeys(g.broker), siteName: async () => 'tavya', publicUrl: 'https://tavya.io', log: (line) => logs.push(line) });
    // What the site shows, read from a page of it opened only after the push was handled (open while it
    // arrives, it would exempt the push), then left again.
    const shown = async (close = false) => {
      await page.goto(`${g.url}/brand/icon-192.png`);
      const list = await page.evaluate(async (close) => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        const all = await registration!.getNotifications();
        if (close) for (const x of all) x.close();
        return all.map((n) => ({ tag: n.tag, title: n.title, body: n.body }));
      }, close);
      await page.goto('about:blank');
      return list;
    };
    const forced = (list: Array<{ tag: string; title: string; body: string }>) => list.filter((n) => !n.tag.startsWith('tavya:'));
    let n = 0;
    const ring = async () => {
      const task = await g.store.createTask({ projectId: project.id, title: `Live ask ${++n}`, workflow: 'just-do', workflowVersion: '1',
        params: { prompt: 'x' }, createdBy: { kind: 'user', userId: user.id } });
      await g.store.appendEvent({ taskId: task.id, type: 'credential.approval-requested', ts: Date.now(), payload: { urgency: 'critical', requestId: `req_${n}` } });
      const row = (await g.store.listInbox(user.id, organization.id)).find((item) => item.taskId === task.id)!;
      await push.deliver({ inbox: row, task: { id: task.id, num: task.num, title: task.title, projectId: project.id }, queuedAt: Date.now() });
      const sent = Date.now();
      await expect.poll(async () => (await shown()).some((x) => x.tag === `tavya:${task.id}`), { timeout: 120_000, interval: 3_000 }).toBe(true);
      console.log(`ring ${n} shown after ${Date.now() - sent} ms`);
      return { task, row };
    };
    const answer = async (asked: { row: { id: string } }) => {
      await g.store.markInbox(user.id, asked.row.id, false);
      expect(await push.sweepClears()).toBe(1);
    };

    // A: each close takes away the site's only notification.
    const lastOnly: Array<{ round: number; forced: boolean; shownAfter: number }> = [];
    for (let round = 1; round <= ROUNDS; round++) {
      const asked = await ring();
      await answer(asked);
      await sleep(8_000);
      const after = await shown();
      lastOnly.push({ round, forced: forced(after).length > 0, shownAfter: after.length });
      // Clear Chrome's own notice, as a person would, so the next round starts from none.
      await shown(true);
      await sleep(2_000);
    }
    // B: another of the site's notifications stays up while one is closed.
    const keep = await ring();
    const withOther: Array<{ round: number; forced: boolean }> = [];
    for (let round = 1; round <= Math.min(ROUNDS, 5); round++) {
      const asked = await ring();
      await answer(asked);
      await sleep(8_000);
      withOther.push({ round, forced: forced(await shown()).length > 0 });
    }
    await answer(keep);
    const result = { chrome: (await context.browser()?.version()) ?? 'unknown', at: new Date().toISOString(),
      closesOfLastNotification: lastOnly, firstForcedAt: lastOnly.find((r) => r.forced)?.round ?? null,
      forcedOfLast: lastOnly.filter((r) => r.forced).length, closesWithAnotherShowing: withOther,
      forcedWithAnother: withOther.filter((r) => r.forced).length, logs };
    const out = path.join('benchmarks', 'results', `push-close-budget-${result.at.slice(0, 10)}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
    expect(logs).toEqual([]);
    // A close that leaves another notification up is free.
    expect(result.forcedWithAnother).toBe(0);
  }, 3_000_000);
});
