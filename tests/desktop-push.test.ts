import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { DesktopPushSockets } from '../src/collaboration/desktop-push.js';
import { Gateway } from '../src/gateway/server.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import type { InboxItem } from '../src/domain/types.js';
import { PresenceBoard } from '../src/collaboration/presence.js';

/**
 * Push to the desktop apps (wiki features/desktop-apps, planned/native-apps-round-2
 * § contracts 4): a device of kind `desktop` in the person's push devices, with
 * the same Push column and levels as browsers and phones. A push reaches it over
 * the person's own `/ws` connections that announced that device — the desktop
 * app's console — and is dropped when none is connected (the inbox keeps it).
 */
const sockets = new DesktopPushSockets();
const presence = new PresenceBoard();
let f: AppGrantFixture;
const vapid = generateVapidKeys();
beforeAll(async () => { f = await appGrantFixture({ desktopPush: sockets, presence, pushKeys: async () => vapid, deliveryChannels: ['browser', 'push'] } as any); });
afterAll(async () => { await f.g.close(); });

/** The console's live connection, as the desktop app opens it. */
async function connect(cookie: string) {
  const ws = new WebSocket(`${f.g.url.replace('http:', 'ws:')}/ws`, { headers: { cookie, origin: f.g.url } });
  const received: any[] = [];
  ws.on('message', (data) => { try { received.push(JSON.parse(data.toString())); } catch { /* not JSON */ } });
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  return { ws, received, announce: async (deviceId: string) => { ws.send(JSON.stringify({ type: 'push-device', deviceId })); await waitFor(() => true, 150); } };
}
async function waitFor(check: () => boolean, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (check() && ms > 200) return; await new Promise((r) => setTimeout(r, 25)); }
}

function adapter(now?: number) {
  return new PushDeliveryAdapter({ store: f.g.store, keys: async () => vapid, siteName: async () => 'tavya', desktop: sockets,
    fetcher: (async () => new Response(null, { status: 201 })) as unknown as typeof fetch, ...(now ? { now: () => now } : {}) });
}
/** Midday in the time zone a test below gives the person (Asia/Kolkata): outside quiet hours whenever the suite runs. */
const KOLKATA_NOON = Date.UTC(2026, 11, 18, 6, 30);
const inbox = (id: string, urgency: InboxItem['urgency'] = 'high'): InboxItem => ({ id, organizationId: f.organization.id, userId: f.user.id,
  eventSeq: 1, taskId: 'task_x', kind: 'review-requested', urgency, unread: true, actionable: true, createdAt: Date.now() });

describe('desktop push devices', () => {
  it('registers as kind desktop, again under the same key keeps its id, and is never read back by its key', async () => {
    const first = await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-0123456789abcdef', label: 'tavya on Mac' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ kind: 'desktop', label: 'tavya on Mac' });
    expect(JSON.stringify(first.body)).not.toContain('desk-key-0123456789abcdef');
    const again = await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-0123456789abcdef', label: 'tavya on Mac' });
    expect(again.body.id).toBe(first.body.id);
    const listed = (await f.call('GET', '/api/user/push-subscriptions', { cookie: f.cookie })).body as any[];
    expect(listed.filter((device) => device.kind === 'desktop')).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('desk-key');
    expect((await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'short' })).status).toBe(400);
  });

  it('reaches the connections that announced the device, and only them', async () => {
    const device = (await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-reach-000000000', label: 'tavya on Linux' })).body;
    const app = await connect(f.cookie);
    const tab = await connect(f.cookie);
    await app.announce(device.id);
    // Queued past its grace (ring-policy.ts), so a high ask rings now.
    await adapter().deliver({ inbox: inbox('inbox_reach'), task: { id: 'task_x', num: 7, title: 'Fix the login' }, queuedAt: Date.now() - 10 * 60_000 });
    await waitFor(() => app.received.some((m) => m.type === 'push'));
    expect(app.received.find((m) => m.type === 'push')).toEqual({ type: 'push', deviceId: device.id, title: 'Review #7',
      body: 'Fix the login', url: '/inbox', tag: 'tavya:task_x', urgency: 'high', id: expect.any(String), ask: 'inbox_reach' });
    expect(tab.received.some((m) => m.type === 'push')).toBe(false);
    const listed = (await f.call('GET', '/api/user/push-subscriptions', { cookie: f.cookie })).body as any[];
    expect(listed.find((entry) => entry.id === device.id).lastPushedAt).toBeGreaterThan(0);
    app.ws.close(); tab.ws.close();
  });

  // #1546: a person at a visible, used page is not rung for what is in front of them; the page also says their time zone.
  it('counts a person as present while a page of theirs is shown and used, and keeps their time zone', async () => {
    const page = await connect(f.cookie);
    expect(presence.activeUntil(f.user.id)).toBeUndefined();
    page.ws.send(JSON.stringify({ type: 'presence', visible: true, active: true, timeZone: 'Asia/Kolkata' }));
    await waitFor(() => !!presence.activeUntil(f.user.id));
    expect(presence.activeUntil(f.user.id)).toBeGreaterThan(Date.now());
    await waitFor(() => false, 300);
    expect(await f.g.store.userTimeZone(f.user.id)).toBe('Asia/Kolkata');
    // Not a zone: ignored.
    page.ws.send(JSON.stringify({ type: 'presence', visible: true, active: true, timeZone: '../etc/passwd' }));
    page.ws.send(JSON.stringify({ type: 'presence', visible: false }));
    await waitFor(() => !presence.activeUntil(f.user.id));
    expect(presence.activeUntil(f.user.id)).toBeUndefined();
    expect(await f.g.store.userTimeZone(f.user.id)).toBe('Asia/Kolkata');
    // A page that closes stops counting.
    page.ws.send(JSON.stringify({ type: 'presence', visible: true, active: true }));
    await waitFor(() => !!presence.activeUntil(f.user.id));
    page.ws.close();
    await waitFor(() => !presence.activeUntil(f.user.id));
    expect(presence.activeUntil(f.user.id)).toBeUndefined();
  });

  it('a ring it missed while closed rings once when the app connects, while its ask is still open (G10)', async () => {
    const device = (await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-catchup-00000000', label: 'tavya on Mac' })).body;
    const push = adapter();
    sockets.onArrive = (userId, deviceId) => push.catchUpDesktop(userId, deviceId);
    const open = vi.spyOn(f.g.store, 'openPushTags').mockResolvedValue(['tavya:task_cu']);
    try {
      // Rung while the app is closed: nothing reaches it, and nothing is lost.
      await push.deliver({ inbox: { ...inbox('inbox_cu'), taskId: 'task_cu' }, task: { id: 'task_cu', num: 8, title: 'Approve the plan' }, queuedAt: Date.now() - 10 * 60_000 });
      const app = await connect(f.cookie);
      await app.announce(device.id);
      await waitFor(() => app.received.some((m) => m.type === 'push'));
      expect(app.received.filter((m) => m.type === 'push')).toEqual([expect.objectContaining({ title: 'Review #8', body: 'Approve the plan', tag: 'tavya:task_cu', renotify: true })]);
      // Once: reconnecting does not ring it again.
      app.ws.close();
      await waitFor(() => sockets.connected(device.id) === 0);
      const again = await connect(f.cookie);
      await again.announce(device.id);
      await waitFor(() => again.received.some((m) => m.type === 'push'), 400);
      expect(again.received.filter((m) => m.type === 'push')).toEqual([]);
      again.ws.close();
      // An ask answered meanwhile (nothing unread about it) never rings late.
      open.mockResolvedValue([]);
      await f.g.store.kvDelete(`push:last:${f.user.id}:tavya:task_cu`);
      await push.deliver({ inbox: { ...inbox('inbox_cu2'), taskId: 'task_cu2' }, task: { id: 'task_cu2', num: 9, title: 'Old' }, queuedAt: Date.now() - 10 * 60_000 });
      const later = await connect(f.cookie);
      await later.announce(device.id);
      await waitFor(() => later.received.some((m) => m.type === 'push'), 400);
      expect(later.received.filter((m) => m.type === 'push')).toEqual([]);
      later.ws.close();
    } finally { open.mockRestore(); sockets.onArrive = undefined; }
  });

  it('is skipped, not retried, while no connection announced it', async () => {
    await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-absent-00000000' });
    await expect(adapter(KOLKATA_NOON).deliver({ inbox: inbox('inbox_absent'), queuedAt: KOLKATA_NOON - 10 * 60_000 })).resolves.toBeUndefined();
  });

  // The console announces its device in the socket's onopen, before the gateway
  // has decided who the socket is (CI #3338: a reload's announcement was lost
  // and the desktop app got no push on that connection).
  it('keeps an announcement sent as the connection opens, before the gateway has read who it is', async () => {
    const device = (await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-early-000000000' })).body;
    // Reading who the socket is takes a moment, as on a loaded host.
    const proto = Gateway.prototype as any;
    const socketAuth = proto.socketAuth;
    proto.socketAuth = async function (this: unknown, ...args: unknown[]) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return socketAuth.apply(this, args);
    };
    try {
      const ws = new WebSocket(`${f.g.url.replace('http:', 'ws:')}/ws`, { headers: { cookie: f.cookie, origin: f.g.url } });
      ws.once('open', () => ws.send(JSON.stringify({ type: 'push-device', deviceId: device.id })));
      await waitFor(() => sockets.connected(device.id) === 1);
      expect(sockets.connected(device.id)).toBe(1);
      ws.close();
    } finally { proto.socketAuth = socketAuth; }
  });

  it('ignores an announcement of a device that is not the person\'s own, and stops at sign-out', async () => {
    const other = await f.g.owner({ name: 'Bo', email: 'bo@example.test', password: 'long-fixture-password', organization: 'Bo Co' });
    const theirs = await f.g.store.savePushSubscription(other.user.id, { kind: 'desktop', key: 'desk-key-theirs-0000000' });
    const mine = (await f.call('POST', '/api/user/push-subscriptions', { cookie: f.cookie }, { kind: 'desktop', key: 'desk-key-mine-00000000000' })).body;
    const app = await connect(f.cookie);
    await app.announce(theirs.id);
    expect(sockets.connected(theirs.id)).toBe(0);
    await app.announce(mine.id);
    expect(sockets.connected(mine.id)).toBe(1);
    app.ws.close();
    await waitFor(() => sockets.connected(mine.id) === 0, 2000);
    expect(sockets.connected(mine.id)).toBe(0);
  });
});
