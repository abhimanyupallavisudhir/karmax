import { describe, expect, it } from 'vitest';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { DesktopPushSockets } from '../src/collaboration/desktop-push.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { PresenceBoard } from '../src/collaboration/presence.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { ALERT_HEADLINE_MAX, alertText, headlineOf, pushTag, scrubHeadline } from '../src/domain/alert-text.js';
import { PRESENCE_IDLE_MS, PRESENCE_RECHECK_MS, quietHoursEnd, RING_GRACE_MS, ringDecision, RINGS_PER_DAY } from '../src/domain/ring-policy.js';
import { storeBackends } from './helpers/store-backends.js';
import { browserKeys, decryptPush } from './helpers/web-push-reader.js';

/**
 * #1546 (2026-12-17): Chrome on Android warned that tavya's notifications
 * looked like spam. In 30 hours its owner got 18 rings — three for one ask,
 * several answered within a minute at the keyboard, none tapped — titled with
 * raw first lines of agents' messages or "escalated". What rings now, and how:
 *
 *  - one notification per task (its tag), replaced by the next; it alerts again
 *    only when louder (`renotify`), and it is closed once nothing about the
 *    task is unread: by a running desktop app's connection, never by a silent
 *    push to a browser (#1673: Chrome's "updated in the background" notice);
 *  - critical rings at once; anything else waits two minutes (answered at the
 *    keyboard, it never rings), waits while the person is at a tavya page,
 *    waits out their quiet hours, and at most six ring a day;
 *  - its words say what is wanted ("Approve SSH key use for #12") and name the
 *    task; an agent's own headline is scrubbed of digits, links and contacts.
 */

describe('what a notification says (alert-text.ts)', () => {
  const task = { num: 12, title: 'Publish the browser extension' };

  it('asks for what is wanted, and names the task in its body', () => {
    expect(alertText({ kind: 'approval-requested', task, event: { type: 'credential.approval-requested', payload: { itemType: 'ssh-key' } } }))
      .toMatchObject({ title: 'Approve SSH key use for #12', body: 'Publish the browser extension' });
    // Borrowing an identity (wiki features/simple-permissions): a site of the person's own Chrome, their browser, an app.
    for (const [site, title] of [['x.com', 'Lend x.com to #12'], ['*', 'Lend your browser to #12'], ['app:figma', 'Lend figma to #12']])
      expect(alertText({ kind: 'approval-requested', task, event: { type: 'credential.approval-requested', payload: { site } } }).title).toBe(title);
    expect(alertText({ kind: 'escalated', task, event: { type: 'task.escalated', payload: { detail: 'Please open https://x.example/verify?code=123' } } }))
      .toEqual({ title: 'Reply to #12', body: 'Publish the browser extension' });
    expect(alertText({ kind: 'review-requested', task }).title).toBe('Review #12');
    // A payment its agent reported failed asks whether the card was charged, never for an approval.
    expect(alertText({ kind: 'approval-requested', task, event: { type: 'spend.approval-requested', payload: { requestId: 'r1', fillReport: '3-D Secure failed' } } }).title)
      .toBe('Was a payment for #12 charged?');
    expect(alertText({ kind: 'approval-requested', task, event: { type: 'spend.approval-requested', payload: { requestId: 'r1' } } }).title).toBe('Approve a payment for #12');
  });

  it('uses an agent\'s headline only once scrubbed, and falls back to "Reply to #N" when nothing is left', () => {
    expect(scrubHeadline('Approve the launch plan')).toBe('Approve the launch plan');
    // Codes, amounts, phone numbers, emails and links are what scam texts carry.
    expect(scrubHeadline('Enter code 482913 at g.co/verify')).toBe('Enter code at');
    expect(scrubHeadline('Pay $49.99 now')).toBe('Pay now');
    expect(scrubHeadline('Call +1 (415) 555-0100 or mail ops@example.com')).toBe('Call or mail');
    expect(scrubHeadline('https://evil.example/login')).toBe('');
    expect(scrubHeadline('x'.repeat(10) + ' word'.repeat(30)).length).toBeLessThanOrEqual(ALERT_HEADLINE_MAX);
    expect(alertText({ kind: 'escalated', task, event: { type: 'task.escalated', payload: { headline: 'Approve the launch plan' } } }))
      .toEqual({ title: 'Approve the launch plan', body: '#12 · Publish the browser extension' });
    expect(alertText({ kind: 'escalated', task, event: { type: 'task.escalated', payload: { headline: '482913' } } }).title).toBe('Reply to #12');
    expect(headlineOf('  two\nlines  ')).toBe('two lines');
    expect(headlineOf('')).toBeUndefined();
  });

  it('keeps contact details and links out of a task title it shows', () => {
    expect(alertText({ kind: 'review-requested', task: { num: 3, title: 'Email ada@example.com about https://x.example' } }).body)
      .not.toMatch(/@|https?:/);
  });
});

describe('when a ring goes (ring-policy.ts)', () => {
  const now = Date.UTC(2026, 11, 17, 14, 0, 0); // 23:00 in Tokyo (UTC+9)
  const base = { urgency: 'high' as const, queuedAt: now - RING_GRACE_MS, now, unread: true, ringsToday: 0 };

  it('rings critical at once, even at night, past the cap, and while the person is at a page', () => {
    expect(ringDecision({ ...base, urgency: 'critical', queuedAt: now, activeUntil: now + 60_000, ringsToday: 99,
      quiet: { on: true, timeZone: 'Asia/Tokyo' } })).toEqual({ ring: true, renotify: true });
  });

  it('never rings for what was read', () => {
    expect(ringDecision({ ...base, urgency: 'critical', unread: false })).toEqual({ drop: 'read' });
  });

  it('holds anything else for its grace, while the person is at a page, and in their quiet hours', () => {
    expect(ringDecision({ ...base, queuedAt: now })).toEqual({ hold: now + RING_GRACE_MS, why: 'grace' });
    expect(ringDecision({ ...base, activeUntil: now + PRESENCE_IDLE_MS })).toEqual({ hold: now + PRESENCE_RECHECK_MS, why: 'presence' });
    // 21:00 in Tokyo is not quiet; 23:00 is, until 08:00.
    expect(ringDecision({ ...base, now: now - 2 * 3_600_000, queuedAt: 0, quiet: { on: true, timeZone: 'Asia/Tokyo' } })).toMatchObject({ ring: true });
    expect(ringDecision({ ...base, quiet: { on: true, timeZone: 'Asia/Tokyo' } })).toEqual({ hold: now + 9 * 3_600_000, why: 'quiet' });
    expect(ringDecision({ ...base, quiet: { on: false, timeZone: 'Asia/Tokyo' } })).toMatchObject({ ring: true });
    // No time zone known yet: no quiet hours.
    expect(ringDecision({ ...base, quiet: { on: true } })).toMatchObject({ ring: true });
    expect(quietHoursEnd(now, 'Europe/London')).toBeUndefined();
  });

  it('rings at most six a day, and alerts again only when louder', () => {
    expect(ringDecision({ ...base, ringsToday: RINGS_PER_DAY })).toEqual({ drop: 'cap' });
    expect(ringDecision({ ...base, last: { urgency: 'high' } })).toEqual({ ring: true, renotify: false });
    expect(ringDecision({ ...base, last: { urgency: 'normal' } })).toEqual({ ring: true, renotify: true });
  });
});

describe.each(storeBackends)('what rings ($name)', ({ open }) => {
  async function fixture() {
    const store = await open();
    const org = await store.createOrganization({ name: 'Rings', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, org.id);
    const vapid = generateVapidKeys();
    const phone = browserKeys();
    const phoneUrl = 'https://fcm.googleapis.com/fcm/send/phone';
    const device = await store.savePushSubscription('owner', { endpoint: phoneUrl, keys: phone.keys, label: 'Chrome on Android' });
    const sent: Array<Record<string, any>> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url === phoneUrl) sent.push({ ...JSON.parse(decryptPush(Buffer.from(init.body as Uint8Array), phone.ecdh.getPrivateKey(),
        phone.ecdh.getPublicKey(), phone.auth)), topic: (init.headers as Record<string, string>).topic });
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    let ahead = 0;
    const now = () => Date.now() + ahead;
    const later = (ms: number) => { ahead += ms; };
    const presence = new PresenceBoard(now);
    const desktop = new DesktopPushSockets();
    const push = new PushDeliveryAdapter({ store, keys: async () => vapid, fetcher, publicUrl: 'https://tavya.example',
      siteName: async () => 'tavya', now, presence: (userId) => presence.activeUntil(userId), desktop });
    const dispatcher = new DeliveryDispatcher(store, { browser: new BrowserDeliveryAdapter(), push }, undefined, 1_000, undefined, 5_000, now);
    const newTask = (title: string) => store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } });
    const approval = async (urgency: string, title = `${urgency} ask`, task?: { id: string }) => {
      const asking = task ?? await newTask(title);
      await store.appendEvent({ taskId: asking.id, type: 'credential.approval-requested', ts: now(),
        payload: { urgency, requestId: `req_${Math.random().toString(36).slice(2)}`, itemType: 'ssh-key' } });
      return asking;
    };
    const row = async (taskId: string) => (await store.listInbox('owner', org.id)).find((item) => item.taskId === taskId)!;
    const rings = () => sent.filter((message) => !message.close);
    return { store, org, project, device, sent, rings, later, now, presence, desktop, push, dispatcher, approval, newTask, row };
  }

  it('rings critical at once and high after two minutes; normal and low never, by default', async () => {
    const f = await fixture();
    try {
      await f.approval('critical', 'Rotate the leaked key');
      const high = await f.approval('high', 'Ship the release');
      await f.approval('normal');
      await f.approval('low');
      await f.dispatcher.drain();
      expect(f.rings().map((message) => [message.title, message.body])).toEqual([
        [expect.stringMatching(/^Approve SSH key use for #\d+$/), 'Rotate the leaked key']]);
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.rings()).toHaveLength(2);
      expect(f.rings()[1]).toMatchObject({ body: 'Ship the release', tag: pushTag(high.id), urgency: 'high' });
      // The tap opens the ask itself, on the task's Status tab.
      expect(f.rings()[1]!.url).toMatch(/^\/rings\/app\/tasks\/\d+\/status\?item=req_/);
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.rings()).toHaveLength(2);
    } finally { await f.store.close(); }
  });

  it('carries the ask\'s one-tap answers for its person, read when it rings, and the item they answer (#1852)', async () => {
    const f = await fixture();
    try {
      const asked: string[] = [];
      f.push.answersOf = async (inbox) => { asked.push(inbox.kind); return { item: 'credential:req_1', answers: [
        { id: 'deny', label: 'Deny', negative: true }, { id: 'allow', label: 'Allow', primary: true, unlock: true }] }; };
      await f.approval('critical', 'Use the deploy key');
      await f.dispatcher.drain();
      expect(asked).toEqual(['approval-requested']);
      expect(f.rings()[0]).toMatchObject({ item: 'credential:req_1', unlock: true,
        answers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }] });
      // The push log says how many it carried (#1883: "no buttons" is then read from the log, not inferred).
      expect((await f.store.listPushSends('owner')).map((send) => send.answers)).toEqual([2]);
      // Its answers unreadable: it rings all the same, only opening the task.
      f.push.answersOf = async () => { throw new Error('down'); };
      await f.approval('critical', 'Another');
      await f.dispatcher.drain();
      expect(f.rings()[1]).not.toHaveProperty('answers');
      expect((await f.store.listPushSends('owner')).map((send) => send.answers)).toEqual([0, 2]);
    } finally { await f.store.close(); }
  });

  it('does not ring for an ask answered within its grace', async () => {
    const f = await fixture();
    try {
      const task = await f.approval('high');
      await f.dispatcher.drain();
      await f.store.markInbox('owner', (await f.row(task.id)).id, false);
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.sent).toEqual([]);
    } finally { await f.store.close(); }
  });

  it('holds a ring while the person is at a tavya page, and rings once the page is hidden or idle', async () => {
    const f = await fixture();
    try {
      f.presence.report('page-1', 'owner', { visible: true, active: true });
      const first = await f.approval('high', 'First');
      f.later(RING_GRACE_MS);
      f.presence.report('page-1', 'owner', { visible: true, active: true }); // in use (a page reports every 30 s of use)
      await f.dispatcher.drain();
      expect(f.rings()).toEqual([]);
      // Still at it: still held. Then the tab goes to the background.
      f.later(PRESENCE_RECHECK_MS);
      f.presence.report('page-1', 'owner', { visible: true, active: true });
      await f.dispatcher.drain();
      expect(f.rings()).toEqual([]);
      f.presence.report('page-1', 'owner', { visible: false });
      f.later(PRESENCE_RECHECK_MS);
      await f.dispatcher.drain();
      expect(f.rings().map((message) => message.body)).toEqual(['First']);
      expect(f.rings()[0]!.tag).toBe(pushTag(first.id));

      // A page left open and untouched stops counting after PRESENCE_IDLE_MS.
      await f.approval('high', 'Second');
      f.later(RING_GRACE_MS - 1_000);
      f.presence.report('page-2', 'owner', { visible: true, active: true });
      f.later(1_000);
      await f.dispatcher.drain();
      expect(f.rings()).toHaveLength(1);
      f.later(PRESENCE_IDLE_MS);
      await f.dispatcher.drain();
      expect(f.rings().map((message) => message.body)).toEqual(['First', 'Second']);
    } finally { await f.store.close(); }
  });

  it('waits out quiet hours in the person\'s time zone unless they turned them off; critical still rings', async () => {
    const f = await fixture();
    try {
      // A zone where it is 23:00 now.
      const hour = new Date(f.now()).getUTCHours();
      const offset = ((23 - hour) % 24 + 24) % 24;
      const zone = offset === 0 ? 'Etc/UTC' : offset <= 12 ? `Etc/GMT-${offset}` : `Etc/GMT+${24 - offset}`;
      await f.store.setUserTimeZone('owner', zone);
      await f.approval('high', 'At night');
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.rings()).toEqual([]);
      await f.approval('critical', 'Urgent at night');
      await f.dispatcher.drain();
      expect(f.rings().map((message) => message.body)).toEqual(['Urgent at night']);
      // Morning: the held ask rings.
      f.later(10 * 3_600_000);
      await f.dispatcher.drain();
      expect(f.rings().map((message) => message.body)).toEqual(['Urgent at night', 'At night']);

      await f.store.setDeliveryPreferences({ userId: 'owner', organizationId: f.org.id, browser: true, email: false, slack: false,
        routine: true, quietHours: false });
      expect((await f.store.getDeliveryPreferences('owner', f.org.id)).quietHours).toBe(false);
      f.later(13 * 3_600_000); // 23:00 again
      await f.approval('high', 'Quiet hours off');
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.rings().at(-1)!.body).toBe('Quiet hours off');
    } finally { await f.store.close(); }
  });

  it('rings at most six non-critical asks a day; the rest wait in the Inbox, and critical still rings', async () => {
    const f = await fixture();
    try {
      for (let i = 0; i < RINGS_PER_DAY + 2; i++) await f.approval('high', `Ask ${i}`);
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.rings()).toHaveLength(RINGS_PER_DAY);
      expect((await f.store.listInbox('owner', f.org.id)).filter((item) => item.unread)).toHaveLength(RINGS_PER_DAY + 2);
      await f.approval('critical', 'Still rings');
      await f.dispatcher.drain();
      expect(f.rings()).toHaveLength(RINGS_PER_DAY + 1);
      // A day later the count starts again.
      f.later(24 * 3_600_000);
      await f.approval('high', 'Tomorrow');
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      expect(f.rings().at(-1)!.body).toBe('Tomorrow');
    } finally { await f.store.close(); }
  });

  it('shows one notification per task: the next replaces it, alerting again only when louder', async () => {
    const f = await fixture();
    try {
      const task = await f.approval('high', 'One task');
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      await f.approval('high', 'One task', task);
      f.later(RING_GRACE_MS);
      await f.dispatcher.drain();
      await f.approval('critical', 'One task', task);
      await f.dispatcher.drain();
      const rings = f.rings();
      expect(rings).toHaveLength(3);
      expect(new Set(rings.map((message) => message.tag))).toEqual(new Set([pushTag(task.id)]));
      expect(new Set(rings.map((message) => message.topic)).size).toBe(1);
      expect(rings.map((message) => message.renotify ?? false)).toEqual([false, false, true]);
    } finally { await f.store.close(); }
  });

  it('closes a notification once its task has nothing unread: on a running desktop app, never by a silent push to a browser', async () => {
    const f = await fixture();
    try {
      // The person's desktop app, running: its connection takes what is sent to it.
      const app = await f.store.savePushSubscription('owner', { kind: 'desktop', key: 'desk-key-0123456789abcdef', label: 'tavya on Mac' });
      const onApp: Array<{ type: string; close?: string }> = [];
      f.desktop.announce(app.id, 'owner', (message) => (onApp.push(message), true));
      const task = await f.approval('critical', 'Answer me');
      await f.dispatcher.drain();
      expect(f.rings()).toHaveLength(1);
      expect(onApp.filter((message) => !('close' in message))).toHaveLength(1);
      expect(await f.push.sweepClears()).toBe(0);
      expect(await f.store.openPushTags('owner')).toEqual([pushTag(task.id)]);
      // Answered on another device: read there.
      await f.store.markInbox('owner', (await f.row(task.id)).id, false);
      expect(await f.store.openPushTags('owner')).toEqual([]);
      expect(await f.push.sweepClears()).toBe(1);
      // #1673: the browser gets nothing (a push that shows nothing spends Chrome's silent budget, and then
      // Chrome posts its own "updated in the background"); its service worker closes it on its next push or page.
      expect(f.sent.filter((message) => message.close)).toEqual([]);
      expect(onApp.at(-1)).toMatchObject({ type: 'push', close: pushTag(task.id) });
      expect(await f.push.sweepClears()).toBe(0);
      const log = await f.store.listPushSends('owner');
      expect(log.filter((send) => send.kind === 'clear').map((send) => send.deviceId)).toEqual([app.id]);
      // A close is never a device's "Last alert".
      const devices = await f.store.listPushDevices('owner');
      expect(devices.find((device) => device.id === app.id)?.lastSend).toMatchObject({ kind: 'ring' });
    } finally { await f.store.close(); }
  });

  it('settles a close it sends nowhere: only browsers were rung', async () => {
    const f = await fixture();
    try {
      const task = await f.approval('critical', 'Answer me');
      await f.dispatcher.drain();
      await f.store.markInbox('owner', (await f.row(task.id)).id, false);
      expect(await f.push.sweepClears()).toBe(1);
      expect(f.sent.filter((message) => message.close)).toEqual([]);
      expect(await f.push.sweepClears()).toBe(0);
      const log = await f.store.listPushSends('owner');
      expect(log.map((send) => send.kind).sort()).toEqual(['clear', 'ring']);
      expect((await f.store.listPushDevices('owner'))[0]!.lastSend).toMatchObject({ kind: 'ring', service: 'fcm.googleapis.com' });
    } finally { await f.store.close(); }
  });

  it('keeps taps and dismissals on the push log, for the person\'s own sends only', async () => {
    const f = await fixture();
    try {
      await f.approval('critical');
      await f.dispatcher.drain();
      const ring = f.rings()[0]!;
      const id = ring.id as string;
      expect(id).toMatch(/^pushsend/);
      // The page it opens names it too, so the page a tap lands on can record it (tavya-error b362bb0c3ec80770).
      expect(new URL(ring.url as string, 'https://tavya.test').searchParams.get('push')).toBe(id);
      expect(await f.store.recordPushInteraction('someone-else', id, 'opened')).toBe(false);
      const now = f.now();
      expect(await f.store.recordPushInteraction('owner', id, 'opened', now, 'page')).toBe(true);
      expect(await f.store.recordPushInteraction('owner', id, 'opened', now + 1_000, 'worker')).toBe(false); // the first tap counts
      expect(await f.store.recordPushInteraction('owner', id, 'dismissed', now + 2_000)).toBe(true);
      const send = (await f.store.listPushSends('owner')).find((entry) => entry.id === id)!;
      expect(send).toMatchObject({ openedAt: now, openedVia: 'page', dismissedAt: now + 2_000, kind: 'ring' });
      // The tap is its ask's `opened` receipt, written once whoever reported it.
      const receipts = await f.store.alertReceiptsFor('owner', send.inboxId!);
      expect(receipts.filter((receipt) => receipt.outcome === 'opened')).toEqual([expect.objectContaining({ surface: 'push', at: now })]);
    } finally { await f.store.close(); }
  });

  it('sends a Test whatever the rules: at once, at night, past the cap', async () => {
    const f = await fixture();
    try {
      const hour = new Date(f.now()).getUTCHours();
      const offset = ((23 - hour) % 24 + 24) % 24;
      await f.store.setUserTimeZone('owner', offset === 0 ? 'Etc/UTC' : offset <= 12 ? `Etc/GMT-${offset}` : `Etc/GMT+${24 - offset}`);
      for (const urgency of ['high', 'normal'] as const) {
        const sends = await f.push.test('owner', urgency);
        expect(sends.map((send) => send.outcome)).toEqual(['accepted']);
      }
      expect(f.sent.map((message) => [message.tag, message.renotify])).toEqual([['test-high', true], ['test-normal', true]]);
      // Not counted against the day's rings.
      expect(await f.store.pushRingsSince('owner', 0)).toBe(0);
    } finally { await f.store.close(); }
  });

  it('says an agent\'s headline for its ask, scrubbed', async () => {
    const f = await fixture();
    try {
      const task = await f.newTask('Launch');
      await f.store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: f.now(), payload: { recipients: ['@creator'], by: 'do',
        text: 'Long message the shade never shows', urgency: 'critical', headline: 'Approve the launch at 09:00' } });
      await f.dispatcher.drain();
      expect(f.rings()[0]).toMatchObject({ title: 'Approve the launch at', body: expect.stringMatching(/^#\d+ · Launch$/) });
    } finally { await f.store.close(); }
  });
});
