import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserHub, type BrowserConnection } from '../src/gateway/browser-hub.js';
import { addBrowserEvents, browserCloseOf, browserLogLine, lastDrop, BROWSER_EVENTS_LIMIT, type BrowserEvent } from '../src/domain/browser-connections.js';

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(raw: string) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    // Alive: it answers pings (but nothing else unless a test says so).
    if (message.type === 'ping') queueMicrotask(() => this.from({ type: 'pong' }));
  }
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.close(); }
  from(message: Record<string, unknown>) { this.emit('message', Buffer.from(JSON.stringify(message))); }
}

async function connect() {
  let connection!: BrowserConnection;
  const hub = new BrowserHub({ hello: async (c) => { connection = c; }, message: async () => {}, grantLive: async () => true });
  const ws = new FakeSocket();
  hub.accept(ws as never, { id: 'grant_1', userId: 'ada' });
  ws.from({ type: 'hello', device: { id: 'd1', browser: 'Chrome', version: '1' }, policy: { identity: 1 } });
  await vi.waitFor(() => expect(connection).toBeDefined());
  return { hub, ws, connection };
}

/** The policy (which sites are lent; wiki features/simple-permissions) goes to the browser when it changes, and only then. */
describe('policy', () => {
  it('is sent once per change, with no command behind it', async () => {
    const { hub, ws, connection } = await connect();
    const first = hub.pushPolicy(connection, { identity: 1, sites: {} });
    expect(hub.pushPolicy(connection, { identity: 1, sites: {} })).toBe(first);
    const next = hub.pushPolicy(connection, { identity: 1, sites: { 'github.com': { access: 'allowed' } } });
    expect(next).toBe(first + 1);
    expect(ws.sent.filter((m) => m.type === 'policy').map((m) => m.policy.policyVersion)).toEqual([first, next]);
    expect(ws.sent.some((m) => m.type === 'command')).toBe(false);
  });
});

/** A page held on its way to a site (lib/held-page.js) stays open: the refusal naming it makes it the task's page (Show tab, list). */
describe('pages', () => {
  it('a refusal that names its page records that page, with the address it is held at', async () => {
    let changed = 0;
    let connection!: BrowserConnection;
    const hub = new BrowserHub({ hello: async (c) => { connection = c; }, message: async () => {}, grantLive: async () => true, pagesChanged: async () => { changed++; } });
    const ws = new FakeSocket();
    hub.accept(ws as never, { id: 'grant_1', userId: 'ada' });
    ws.from({ type: 'hello', device: { id: 'd1', browser: 'Chrome', version: '1.9.0' }, policy: { identity: 1 } });
    await vi.waitFor(() => expect(connection).toBeDefined());
    const answer = hub.commandOn(connection, { taskId: 'task_96', name: 'new_page', args: { url: 'https://en.wikipedia.org/wiki/Special:UserLogin' } }, 5_000, 'c1');
    ws.from({ type: 'result', id: 'c1', ok: false, error: 'asks', code: 'needs_site', site: 'wikimedia.org', url: 'https://auth.wikimedia.org/login', acted: true, method: 'GET', page_id: 40 });
    expect(await answer).toMatchObject({ code: 'needs_site', page_id: 40 });
    expect(connection.pages.has('task_96:40')).toBe(true);
    expect(connection.pageInfo.get('task_96:40')).toMatchObject({ url: 'https://auth.wikimedia.org/login' });
    expect(changed).toBe(1);
  });
});

/**
 * Connects and drops (wiki features/browser-extension § Connection; tavya #1644): the hub says
 * who ended a connection and why, answers the extension's own ping, lets the same browser
 * profile's new socket replace its dead one at once, and wakes commands waiting for a browser.
 */
describe('connections', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A socket that can go silent (`dead`), like one whose route a VPN switch took away. */
  class Socket extends FakeSocket {
    dead = false;
    override send(raw: string) { if (!this.dead) super.send(raw); }
    override close(code = 1005, reason = '') { this.readyState = 3; this.emit('close', code, Buffer.from(reason)); }
    override terminate() { this.readyState = 3; this.emit('close', 1006, Buffer.from('')); }
  }
  function hubWith() {
    const closes: Array<{ id: string; code: number; reason: string; endedBy?: string; lastHeard: number }> = [];
    const hellos: BrowserConnection[] = [];
    const hub = new BrowserHub({ hello: async (c) => { hellos.push(c); }, message: async () => {}, grantLive: async () => true,
      closed: async (c, close) => { closes.push({ id: c.id, ...close, lastHeard: c.lastHeard }); } });
    const open = async (device = 'profile-1', grant = 'grant_1', hello: Record<string, unknown> = {}) => {
      const ws = new Socket();
      hub.accept(ws as never, { id: grant, userId: 'ada' });
      ws.from({ type: 'hello', device: { id: device, browser: 'Chrome on macOS', version: '1.3.0' }, policy: { decide: 1 }, ...hello });
      await vi.waitFor(() => expect(hellos.at(-1)?.ws).toBe(ws));
      return { ws, connection: hellos.at(-1)! };
    };
    return { hub, open, closes, hellos };
  }

  it('a browser that stops answering is ended by the heartbeat within 40 s, recorded as such with when it was last heard', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { hub, open, closes } = hubWith();
    const { ws, connection } = await open();
    const heard = connection.lastHeard;
    ws.dead = true;
    await vi.advanceTimersByTimeAsync(41_000);
    expect(hub.online('ada')).toEqual([]);
    expect(closes).toEqual([expect.objectContaining({ code: 1006, endedBy: 'heartbeat', lastHeard: heard })]);
  });

  it('answers the extension’s own ping (its check after a network change)', async () => {
    const { open } = hubWith();
    const { ws } = await open();
    ws.from({ type: 'ping' });
    expect(ws.sent.at(-1)).toEqual({ type: 'pong' });
  });

  it('the same profile reconnecting replaces its dead socket at once: its commands fail now, its tasks stay attached', async () => {
    const { hub, open, closes } = hubWith();
    const first = await open();
    first.connection.attached.set('task_1', { organizationId: 'o', projectId: 'p', at: 1 });
    first.ws.dead = true;
    const waiting = hub.commandOn(first.connection, { taskId: 'task_1', name: 'click', args: {} }, 60_000);
    const second = await open();
    expect(await waiting).toMatchObject({ ok: false, code: 'offline' });
    expect(hub.online('ada')).toEqual([second.connection]);
    expect(second.connection.attached.has('task_1')).toBe(true);
    expect(closes).toEqual([expect.objectContaining({ id: first.connection.id, endedBy: 'replaced' })]);
    // Another profile of the same person is another browser: both stay.
    await open('profile-2', 'grant_2');
    expect(hub.online('ada')).toHaveLength(2);
  });

  it('a socket tavya is closing carries nothing: it is no longer offered for commands or policies (#1646)', async () => {
    const { hub, open } = hubWith();
    const first = await open();
    // tavya closed it (1012, moving); the close handshake is under way, so it is still in the set.
    (first.ws as any).readyState = 2;
    expect(hub.online('ada')).toEqual([]);
    expect(hub.pick('ada', 'task_1')).toBeUndefined();
    const second = await open('profile-2', 'grant_2');
    expect(hub.pick('ada', 'task_1')).toBe(second.connection);
  });

  it('after a drop, a command’s receipt is asked of the browser that is back (#1648): its own answer, or none', async () => {
    const { hub, open } = hubWith();
    const first = await open();
    first.ws.dead = true;
    const waiting = hub.commandOn(first.connection, { taskId: 'task_1', name: 'click', args: { uid: '1' } }, 60_000, 'cmd-1');
    const second = await open();
    expect(await waiting).toMatchObject({ ok: false, code: 'offline' });
    // A closed socket sends nothing, and says so.
    expect(await hub.commandOn(first.connection, { taskId: 'task_1', name: 'click', args: {} }, 1_000)).toMatchObject({ code: 'offline', unsent: true });
    // An extension without receipts is not asked.
    expect(await hub.receipt(second.connection, 'cmd-1', 1_000)).toBeUndefined();
    // The same browser, now an extension that keeps receipts (1.3.x).
    const capable = await open('profile-1', 'grant_1', { capabilities: { receipts: 1 } });
    expect(capable.connection.receipts).toBe(true);
    const asked = hub.receipt(capable.connection, 'cmd-1', 1_000);
    const query = capable.ws.sent.at(-1)!;
    expect(query).toMatchObject({ type: 'result-of', of: 'cmd-1' });
    capable.ws.from({ type: 'result', id: query.id, ok: true, data: { receipt: 'done', answer: { type: 'result', id: 'cmd-1', ok: true, data: { clicked: 'Go' } } } });
    expect(await asked).toEqual({ ok: true, data: { clicked: 'Go' } });
    const none = hub.receipt(capable.connection, 'cmd-2', 1_000);
    capable.ws.from({ type: 'result', id: capable.ws.sent.at(-1)!.id, ok: true, data: { receipt: 'unknown' } });
    expect(await none).toBeUndefined();
  });

  it('tavya restarting closes with 1012 (#1648)', async () => {
    const { hub, open, closes } = hubWith();
    await open();
    await hub.close();
    expect(closes.at(-1)).toMatchObject({ code: 1012, endedBy: 'restarting' });
  });

  it('a close the extension sends, a revoked sign-in and tavya stopping each say who ended it', async () => {
    const { hub, open, closes } = hubWith();
    (await open()).ws.close(1001, '');
    expect(closes.at(-1)).toMatchObject({ code: 1001 });
    expect(closes.at(-1)!.endedBy).toBeUndefined();
    await open();
    hub.disconnectGrant('grant_1');
    expect(closes.at(-1)).toMatchObject({ code: 4003, endedBy: 'signed out' });
    await open();
    await hub.close();
    expect(closes.at(-1)).toMatchObject({ endedBy: 'restarting' });
  });

  it('a browser that just left is out at once, and closesWritten waits until its close is in the history', async () => {
    let release!: () => void;
    const written: string[] = [];
    const hellos: BrowserConnection[] = [];
    const hub = new BrowserHub({ hello: async (c) => { hellos.push(c); }, message: async () => {}, grantLive: async () => true,
      closed: async (_c, close) => { await new Promise<void>((resolve) => { release = resolve; }); written.push(close.reason); } });
    const ws = new Socket();
    hub.accept(ws as never, { id: 'grant_1', userId: 'ada' });
    ws.from({ type: 'hello', device: { id: 'p1', browser: 'Chrome', version: '1.5.0' } });
    await vi.waitFor(() => expect(hellos).toHaveLength(1));
    ws.close(1000, 'closed by the person');
    expect(hub.online('ada')).toEqual([]);
    let settled = false;
    const waiting = hub.closesWritten().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release();
    await waiting;
    expect(written).toEqual(['closed by the person']);
  });

  it('a socket that never says hello is not a browser: nothing recorded', async () => {
    const { hub, closes } = hubWith();
    const ws = new Socket();
    hub.accept(ws as never, { id: 'grant_1', userId: 'ada' });
    ws.close(1006);
    expect(closes).toEqual([]);
  });

  it('whenOnline: true when one of the person’s browsers says hello in time; false on time-out or abort', async () => {
    const { hub, open } = hubWith();
    const back = hub.whenOnline('ada', 5_000);
    const other = hub.whenOnline('bob', 30);
    await open();
    expect(await back).toBe(true);
    expect(await other).toBe(false);
    const abort = new AbortController();
    const aborted = hub.whenOnline('ada', 5_000, abort.signal);
    abort.abort();
    expect(await aborted).toBe(false);
  });
});

describe('the history of a person’s browsers', () => {
  const at = Date.UTC(2026, 11, 20, 5, 58);
  const online = (t: number, device = 'p1'): BrowserEvent => ({ at: t, event: 'online', grant: 'g1', device, browser: 'Chrome on macOS', version: '1.3.0' });
  const closed = (t: number, extra: Partial<BrowserEvent> = {}): BrowserEvent => ({ ...online(t), event: 'closed', code: 1006, closer: 'network', up: 20, ...extra });

  it('who ended it: tavya with its reason, the network (no close), or the extension in its own words', () => {
    expect(browserCloseOf(1006, '', 'heartbeat')).toEqual({ closer: 'tavya', reason: 'heartbeat' });
    expect(browserCloseOf(1006, '')).toEqual({ closer: 'network' });
    expect(browserCloseOf(1001, '')).toEqual({ closer: 'browser', reason: 'going away' });
    expect(browserCloseOf(4000, 'no heartbeat<script>')).toEqual({ closer: 'browser', reason: 'no heartbeatscript' });
    expect(browserLogLine(closed(at, { heard: at - 39_000 }), 'ada'))
      .toBe('[browser] closed: user ada browser g1 profile p1 (Chrome on macOS 1.3.0) code 1006 by the connection (ended without a close: network, VPN, sleep); 39000 ms since last heard, up 20 s');
  });

  it('a flapping network is one pair counted up, not a flood; the history stays bounded', () => {
    let events: BrowserEvent[] = [];
    for (let i = 0; i < 50; i++) events = addBrowserEvents(events, [online(at + i * 30_000), closed(at + i * 30_000 + 20_000)], at + 2 * 3_600_000);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ count: 50, first: at + 20_000, at: at + 49 * 30_000 + 20_000 });
    // Another kind of close starts a new pair.
    events = addBrowserEvents(events, [online(at + 3_000_000), closed(at + 3_000_100, { closer: 'tavya', reason: 'heartbeat' })], at + 2 * 3_600_000);
    expect(events).toHaveLength(4);
    let many: BrowserEvent[] = [];
    for (let i = 0; i < 300; i++) many = addBrowserEvents(many, [online(at + i, `p${i}`)], at + 1_000);
    expect(many).toHaveLength(BROWSER_EVENTS_LIMIT);
  });

  it('what tavya last knew skips a socket replaced by the same browser reconnecting', () => {
    const drop = closed(at + 50, { closer: 'tavya', reason: 'heartbeat' });
    expect(lastDrop([online(at), drop])).toBe(drop);
    expect(lastDrop([online(at), drop, online(at + 60), closed(at + 61, { closer: 'tavya', reason: 'replaced' })])).toMatchObject({ event: 'online', at: at + 60 });
    expect(lastDrop([])).toBeUndefined();
  });
});
