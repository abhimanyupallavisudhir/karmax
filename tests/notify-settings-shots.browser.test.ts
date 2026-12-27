// #1673: Profile → Notifications as a person sees it, at a phone's width (390 px)
// and a laptop's (1280 px), from the real console against a hosted gateway with
// push and email on. Each shot's browser is one of the person's two push devices
// (the phone's shot: Chrome on Android; the laptop's: Chrome on Linux), and every
// column header must sit exactly over its column's boxes.
// Headless Chromium cannot subscribe to push, so this browser's subscription is a
// stand-in (getSubscription answers the endpoint saved for it); the rest is real.
// Screens: KARMAX_SHOTS=<dir> [KARMAX_SHOTS_TAG=after] npx vitest run tests/notify-settings-shots.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { hostedGateway, signIn, type HostedGateway } from './helpers/browser.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { browserKeys } from './helpers/web-push-reader.js';

// The page's own globals, for the geometry read in it.
declare const document: any, getComputedStyle: any, innerWidth: number;
type Element = any;

const SHOTS = process.env.KARMAX_SHOTS;
const TAG = process.env.KARMAX_SHOTS_TAG || 'now';
const PASSWORD = 'correct horse battery staple 73';
let browser: Browser, g: HostedGateway;
const vapid = generateVapidKeys();
const PHONE = 'https://fcm.googleapis.com/fcm/send/phone', LAPTOP = 'https://fcm.googleapis.com/fcm/send/laptop';

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--no-sandbox'] });
  g = await hostedGateway(() => ({ pushKeys: async () => vapid, deliveryChannels: ['browser', 'push', 'email'] }));
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('shows one Notify per level, what is this device\'s, and every header over its column', async () => {
  const { user } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const phone = await g.store.savePushSubscription(user.id, { endpoint: PHONE, keys: browserKeys().keys, label: 'Chrome on Android' });
  const laptop = await g.store.savePushSubscription(user.id, { endpoint: LAPTOP, keys: browserKeys().keys, label: 'Chrome on Linux' });
  // Each was last rung a while ago, as a person's devices are.
  for (const [device, minutes] of [[phone, 12], [laptop, 12]] as const)
    await g.store.recordPushSends(user.id, [{ id: `pushsend_${device.id}`, deviceId: device.id, kind: 'web', label: device.label, service: 'fcm.googleapis.com', outcome: 'accepted', status: 201 }],
      { at: Date.now() - minutes * 60_000, kind: 'ring', urgency: 'high', tag: 'tavya:task_x', taskId: 'task_x' });
  for (const [width, height, name, endpoint] of [[390, 844, 'phone', PHONE], [1280, 900, 'laptop', LAPTOP]] as const) {
    const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '192.0.2.182' }, viewport: { width, height }, deviceScaleFactor: 2, isMobile: width < 500, hasTouch: width < 500 });
    await context.grantPermissions(['notifications'], { origin: g.url });
    await context.addInitScript((own) => {
      const manager = (globalThis as any).PushManager?.prototype;
      if (manager) manager.getSubscription = async () => ({ endpoint: own, options: {} });
    }, endpoint);
    await signIn(context, g.url, 'abhi@example.test', PASSWORD);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${g.url}/profile#notifications`);
    const card = page.locator('#notifications-card');
    await card.waitFor();
    await expect.poll(() => page.locator('#push-this-device').isChecked()).toBe(true);
    await expect.poll(() => page.locator('[data-notify="high:email"]').isDisabled()).toBe(false);
    await page.locator('#account-links .setting-row').first().waitFor();
    // Every header's centre is its boxes' centre; each group caption spans exactly its two columns.
    const geometry = await page.evaluate(() => {
      const centre = (el: Element) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
      const heads = [...document.querySelectorAll('.notify-head > span')].slice(1, -1);
      const rows = [...document.querySelectorAll('.notify-row[data-notify-level]')];
      const boxes = rows.map((row) => [...row.querySelectorAll('input[type=checkbox]')]);
      const scope = [...document.querySelectorAll('.notify-scope > span')].slice(1, 3).map((el) => el.getBoundingClientRect());
      // The column tracks, from the grid's resolved columns and gap.
      const gridEl = document.querySelector('.notify-grid')!;
      const style = getComputedStyle(gridEl);
      const widths = style.gridTemplateColumns.split(' ').map(parseFloat), gap = parseFloat(style.columnGap);
      const start = gridEl.getBoundingClientRect().left + parseFloat(style.paddingLeft);
      const track = (index: number) => { const left = start + widths.slice(0, index).reduce((a: number, w: number) => a + w + gap, 0); return { left, right: left + widths[index] }; };
      const cells = (index: number) => track(index + 1);
      const tests = [...document.querySelectorAll('[data-notify-test]')].map((el) => el.getBoundingClientRect().right);
      const grid = document.querySelector('.notify-grid')!.getBoundingClientRect();
      // "Notify this device" and the other devices: each value's left edge and top, and its own name's.
      const devices = [...document.querySelectorAll('#push-devices > .setting-row')].map((row) => {
        const label = row.querySelector('.setting-label').getBoundingClientRect(), value = row.querySelector('.setting-value > *')?.getBoundingClientRect();
        return { valueLeft: value?.left, valueTop: value?.top, labelBottom: label.bottom,
          actionRight: row.querySelector('.setting-actions > *').getBoundingClientRect().right };
      });
      const quietRight = document.querySelector('#notify-quiet-hours').getBoundingClientRect().right;
      return { devices, quietRight, drift: heads.flatMap((head, index) => boxes.map((row) => Math.abs(centre(head) - centre(row[index])))),
        scopes: scope.map((rect, index) => [rect.left - cells(index * 2).left, rect.right - cells(index * 2 + 1).right]),
        overflow: Math.max(...tests) - grid.right, gridRight: grid.right, viewport: innerWidth };
    });
    expect(Math.max(...geometry.drift)).toBeLessThanOrEqual(1);
    for (const edge of geometry.scopes.flat()) expect(Math.abs(edge)).toBeLessThanOrEqual(1);
    // Every device row's value starts where "Notify this device"'s does, beside its name, never wrapped under it.
    expect(geometry.devices).toHaveLength(2);
    const lefts = geometry.devices.map((device: { valueLeft?: number }) => device.valueLeft!);
    expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1);
    for (const device of geometry.devices) expect(device.valueTop!).toBeLessThan(device.labelBottom);
    // …and its switch or bin ends at the card's right edge, with Quiet at night's.
    for (const device of geometry.devices) expect(Math.abs(device.actionRight - geometry.quietRight)).toBeLessThanOrEqual(1);
    expect(geometry.overflow).toBeLessThanOrEqual(0);
    expect(geometry.gridRight).toBeLessThan(geometry.viewport);
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await card.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      // The card and the page's margin around it, so its right edge shows against the page's own.
      const box = (await card.boundingBox())!;
      const margin = 12;
      await page.screenshot({ path: path.join(SHOTS, `notifications-${TAG}-${name}.png`), fullPage: true,
        clip: { x: Math.max(0, box.x - margin), y: box.y, width: Math.min(width, box.width + 2 * margin), height: box.height + margin } });
    }
    expect(errors).toEqual([]);
    await context.close();
  }
}, 120_000);
