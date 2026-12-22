// #1673: an old ask must never be announced as if it had just arrived.
//
// A page reads the newest 200 rows of each organization's inbox and announces
// the unread ones it had not seen (In app banner, sound; a popup before #1673). The owner's
// inbox held 1,097 rows, 934 of them unread "task finished" notices; whenever a
// row left the window (a task resumed, an ask was answered) an older one slid
// in and was announced. On 2026-12-20 a notice from 17 Nov popped 13 times.
//
// Real path: a hosted gateway, the real console and service worker, the page's
// own inbox reads after a change notice. The person has every level's In app
// banner and sound on (Profile → Notifications), so anything announced shows;
// this browser also still holds the old System popup choice for every level,
// which the page drops (#1673: pages post no notifications of their own).
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { hostedGateway, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 1673';
const DAY = 86_400_000;
/** A page spaces its inbox reads out (spaceOut): a change notice is read within seconds, not at once. */
const READ = { timeout: 15_000 };

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  g = await hostedGateway(() => ({ deliveryChannels: ['browser'] }));
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

/** Every level shows its banner and sounds (and the old System choice is on); every popup and sound is counted. */
const EVERYTHING_ON = () => {
  const w = globalThis as any;
  const all = { notify: true, sound: true, visual: true };
  w.localStorage.setItem('karmax-notify', JSON.stringify({ critical: all, high: all, normal: all, low: all }));
  w.__popups = [];
  const Native = w.Notification;
  if (Native) w.Notification = class extends Native { constructor(title: string, options: any = {}) { super(title, options); w.__popups.push(title); } };
  w.__sounds = 0;
  const Audio = w.AudioContext;
  if (Audio) { const create = Audio.prototype.createOscillator; Audio.prototype.createOscillator = function (this: unknown) { w.__sounds++; return create.call(this); }; }
};
/** What this page announced so far: popups (the worker's and its own), banners, sounds. */
async function announced(page: Page) {
  return page.evaluate(async () => {
    const w = globalThis as any;
    const registration = await w.navigator.serviceWorker.getRegistration();
    const worker = registration ? (await registration.getNotifications()).map((n: any) => n.data?.ask) : [];
    return { popups: [...worker, ...w.__popups], banners: [...w.document.querySelectorAll('#notification-alerts > .notification-alert')].map((el: any) => el.dataset.id),
      sounds: w.__sounds as number };
  });
}

it('announces a new ask once, and never an old one the inbox window lets back in', async () => {
  const { user, organization } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const db = (g.store as any).db;
  let seq = 0;
  const insert = (id: string, createdAt: number, urgency = 0, kind = 'update', heldUntil: number | null = null) => db.prepare(`INSERT INTO inbox
    (id, organizationId, userId, eventSeq, taskId, kind, urgency, unread, actionable, createdAt, heldUntil) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`)
    .run(id, organization.id, user.id, ++seq, `task_${id}`, kind, urgency, createdAt, heldUntil);
  // 210 unread "task finished" notices from the last month: the page reads the newest 200.
  const now = Date.now();
  for (let index = 0; index < 210; index++) await insert(`old${String(index).padStart(3, '0')}`, now - 34 * DAY + index * 3_600_000);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  await context.grantPermissions(['notifications'], { origin: g.url });
  await context.addInitScript(EVERYTHING_ON);
  await signIn(context, g.url, 'abhi@example.test', PASSWORD);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // What the page last read of its inbox (each organization's GET /api/inbox).
  let read: string[] = [];
  page.on('response', async (response) => {
    if (!/\/api\/inbox\?organizationId=/.test(response.url()) || response.request().method() !== 'GET') return;
    read = ((await response.json().catch(() => [])) as Array<{ id: string }>).map((item) => item.id);
  });
  await page.goto(`${g.url}/`);
  await page.locator('#rail').waitFor();
  await page.evaluate(() => (globalThis as any).navigator.serviceWorker.ready);
  // The first read only seeds what the page has seen: nothing is announced.
  await expect.poll(() => read.length, READ).toBe(200);
  await page.waitForTimeout(500);
  expect(await announced(page)).toEqual({ popups: [], banners: [], sounds: 0 });

  // Rows leave the window (their tasks resumed): the oldest ones slide back in. Old news: nothing is announced.
  for (const id of ['old209', 'old208', 'old207', 'old206', 'old205']) await db.prepare('DELETE FROM inbox WHERE id=?').run(id);
  g.gateway.inboxChanged([user.id]);
  await expect.poll(() => read.includes('old005'), READ).toBe(true);
  await page.waitForTimeout(500);
  expect(await announced(page)).toEqual({ popups: [], banners: [], sounds: 0 });

  // A genuinely new ask arrives (and pushes one old row out): it alone is announced, once.
  await insert('fresh', Date.now(), 2, 'escalated');
  g.gateway.inboxChanged([user.id]);
  await expect.poll(() => read.includes('fresh'), READ).toBe(true);
  await expect.poll(async () => (await announced(page)).banners, READ).toEqual(['fresh']);
  const after = await announced(page);
  expect(after.popups).toEqual([]);
  expect(after.sounds).toBeGreaterThan(0);

  // An ask held for an Authorizer (Authorizer first) is listed when its hold ends, minutes after it was raised:
  // older than the newest row the page has read (the one just announced), yet new to the person, so it is announced.
  await insert('held', Date.now() - 6 * 60_000, 2, 'escalated', Date.now() - 1_000);
  g.gateway.inboxChanged([user.id]);
  await expect.poll(() => read.includes('held'), READ).toBe(true);
  await expect.poll(async () => (await announced(page)).banners, READ).toContain('held');
  expect((await announced(page)).popups).toEqual([]);

  // An old row re-enters again (the new ones answered and gone): still nothing more.
  await db.prepare('DELETE FROM inbox WHERE id=?').run('fresh');
  await db.prepare('DELETE FROM inbox WHERE id=?').run('held');
  await db.prepare('DELETE FROM inbox WHERE id=?').run('old204');
  g.gateway.inboxChanged([user.id]);
  await expect.poll(() => read.includes('old004'), READ).toBe(true);
  await page.waitForTimeout(500);
  const last = await announced(page);
  expect(last.banners.filter((id: string) => !['fresh', 'held'].includes(id))).toEqual([]);
  expect(last.popups.filter((id: string) => !['fresh', 'held'].includes(id))).toEqual([]);

  // The old System choice is gone from this browser; its Sound and In app stay.
  expect(await page.evaluate(() => JSON.parse((globalThis as any).localStorage.getItem('karmax-notify')).low)).toEqual({ sound: true, visual: true });
  expect(errors).toEqual([]);
  await context.close();
}, 120_000);
