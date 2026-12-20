import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The extension's own connection checks (wiki features/browser-extension §
 * Connection; tavya #1644): the real background.js, in a stand-in for
 * Chrome's service worker (fake `chrome`, `WebSocket`, `self`, and the clock).
 *
 * On 19–20 Dec 2026 a VPN switch left the extension's socket "open" and dead
 * for over an hour: it only asked `readyState === OPEN`, so it never
 * reconnected and its popup said connected. Here a socket that goes silent,
 * never opens, or does not answer after Chrome reports a network change is
 * replaced through the backoff, and the popup says so.
 */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, any>> = [];
  closed?: { code?: number; reason?: string };
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string, readonly protocols: string[]) { FakeSocket.all.push(this); }
  send(raw: string) { if (this.readyState !== 1) throw new Error('not open'); this.sent.push(JSON.parse(raw)); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.readyState = 3; }
  /** The server: open it, then say what tavya says. */
  open() { this.readyState = 1; this.onopen?.(); }
  from(message: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

type Listener = (...args: any[]) => any;
const saved: Record<string, unknown> = {};
let listeners: Record<string, Listener[]>;
let localArea: Record<string, any>;
let sessionArea: Record<string, any>;
let fetches: Array<{ url: string; init: RequestInit }>;
let fetchAnswer: (url: string, init: RequestInit) => Promise<Response>;

/** A `chrome` whose every API exists: events record their listeners; storage and the bits connect() reads are real. */
function fakeChrome() {
  const area = (data: () => Record<string, any>) => ({
    get: async (keys?: string | string[]) => {
      const all = data();
      if (keys === undefined) return { ...all };
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in all).map((k) => [k, structuredClone(all[k])]));
    },
    set: async (values: Record<string, any>) => { for (const [k, v] of Object.entries(values)) if (v !== undefined) data()[k] = structuredClone(v); },
    remove: async (keys: string | string[]) => { for (const k of Array.isArray(keys) ? keys : [keys]) delete data()[k]; },
  });
  const known: Record<string, unknown> = {
    'runtime.id': 'ext',
    'runtime.getManifest': () => ({ version: '9.9.9' }),
    'runtime.getURL': (p: string) => `chrome-extension://ext/${p}`,
    'storage.local': area(() => localArea),
    'storage.session': area(() => sessionArea),
  };
  const make = (path: string): any => new Proxy(function stub() {}, {
    get(_target, key) {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      const next = path ? `${path}.${key}` : key;
      if (next in known) return known[next];
      if (key === 'addListener') return (fn: Listener) => { (listeners[path] ??= []).push(fn); };
      return make(next);
    },
    apply() { return Promise.resolve(undefined); },
  });
  return make('');
}

async function start(auth: Record<string, unknown> = { access: 'tva_live', refresh: 'r1', expiresAt: Date.now() + 86_400_000 }) {
  localArea = { server: 'https://tavya.test', auth };
  // @ts-expect-error -- the extension is plain JavaScript without declarations (it runs for its side effects).
  await import('../browser-extension/background.js');
  await vi.advanceTimersByTimeAsync(0);
}

/** What the popup reads. */
async function popupState(): Promise<Record<string, any>> {
  const [onMessage] = listeners['runtime.onMessage']!;
  return new Promise((resolve) => onMessage!({ type: 'state' }, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));
}

/** A socket opened and welcomed by tavya. */
async function welcomed(ws: FakeSocket) {
  ws.open();
  await vi.advanceTimersByTimeAsync(0);
  ws.from({ type: 'welcome', user: { id: 'ada', name: 'Ada' }, policy: { policyVersion: 1, sites: {} } });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.resetModules();
  FakeSocket.all = [];
  listeners = {};
  sessionArea = {};
  fetches = [];
  fetchAnswer = async () => new Response('{}', { status: 500 });
  for (const key of ['chrome', 'WebSocket', 'self', 'fetch']) saved[key] = (globalThis as any)[key];
  Object.assign(globalThis, {
    chrome: fakeChrome(), WebSocket: FakeSocket, self: new EventTarget(),
    fetch: (url: string, init: RequestInit) => { fetches.push({ url: String(url), init }); return fetchAnswer(String(url), init); },
  });
});

afterEach(() => {
  vi.useRealTimers();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete (globalThis as any)[key]; else (globalThis as any)[key] = value;
  }
});

describe('the extension notices a dead connection (tavya #1644)', () => {
  it('connects, says hello, and the popup says connected once tavya answers', async () => {
    await start();
    expect(FakeSocket.all).toHaveLength(1);
    const ws = FakeSocket.all[0]!;
    expect(ws.url).toBe('wss://tavya.test/ws/browser');
    expect(ws.protocols).toEqual(['tavya-browser.v1', 'tva_live']);
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sent[0]).toMatchObject({ type: 'hello', device: { version: '9.9.9' }, policy: { decide: 1 } });
    // Just opened counts as heard; it stays live only while tavya keeps talking.
    expect((await popupState()).online).toBe(true);
    ws.from({ type: 'welcome', user: { id: 'ada', name: 'Ada' }, policy: { policyVersion: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await popupState()).toMatchObject({ online: true, link: { online: true } });
    expect(ws.sent.at(-1)).toEqual({ type: 'policy-ack', version: 1 });
  });

  it('tavya’s pings keep it: five quiet minutes with a ping every 20 s, no reconnect', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    for (let i = 0; i < 15; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      ws.from({ type: 'ping' });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(ws.sent.filter((m) => m.type === 'pong')).toHaveLength(15);
    expect(ws.closed).toBeUndefined();
    expect(FakeSocket.all).toHaveLength(1);
    expect((await popupState()).online).toBe(true);
  });

  it('a socket "open" but silent (a VPN switched) is dropped within a minute, the popup says so, and a new one is opened', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    // One late ping is no reconnect: 45 s of silence keeps it.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(ws.closed).toBeUndefined();
    // The heartbeat gives up past 50 s (it looks every 10 s).
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.closed).toEqual({ code: 4000, reason: 'no heartbeat' });
    const state = await popupState();
    expect(state).toMatchObject({ online: false, link: { online: false, why: 'no heartbeat' } });
    expect(state.link.since).toBeGreaterThan(0);
    // Through the backoff (1 s first): a new socket, and connected again once tavya answers.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    await welcomed(FakeSocket.all[1]!);
    expect(await popupState()).toMatchObject({ online: true, link: { online: true } });
    // The dead socket finishing its close much later changes nothing.
    ws.onclose?.({ code: 1006 });
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('Chrome says the network changed: a socket that answers its ping is kept; one that does not is replaced at once', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    (globalThis as any).self.dispatchEvent(new Event('online'));
    expect(ws.sent.at(-1)).toEqual({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(1_000);
    ws.from({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.closed).toBeUndefined();
    expect(FakeSocket.all).toHaveLength(1);

    (globalThis as any).self.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ws.closed).toEqual({ code: 4000, reason: 'network changed' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('a socket that never opens is given up after 15–25 s', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.closed).toEqual({ code: 4000, reason: 'did not open' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('a closed socket is retried with a growing backoff, reset once tavya answers', async () => {
    await start();
    const close = async (ws: FakeSocket) => { ws.readyState = 3; ws.onclose?.({ code: 1006 }); await vi.advanceTimersByTimeAsync(0); };
    await close(FakeSocket.all[0]!);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    await close(FakeSocket.all[1]!);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(3);
    await welcomed(FakeSocket.all[2]!);
    await close(FakeSocket.all[2]!);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(4);
  });

  it('the token request has a time limit, and a failed one is retried through the backoff', async () => {
    await start({ access: 'old', refresh: 'r1', expiresAt: Date.now() - 1 });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toBe('https://tavya.test/oauth/token');
    expect(fetches[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(FakeSocket.all).toHaveLength(0);
    expect(await popupState()).toMatchObject({ online: false, link: { online: false, why: 'unreachable' } });
    fetchAnswer = async () => new Response(JSON.stringify({ access_token: 'tva_new', refresh_token: 'r2', expires_in: 3600 }), { status: 200 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetches).toHaveLength(2);
    expect(FakeSocket.all).toHaveLength(1);
    expect(FakeSocket.all[0]!.protocols).toEqual(['tavya-browser.v1', 'tva_new']);
  });
});
