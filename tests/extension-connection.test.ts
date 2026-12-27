import { readFileSync } from 'node:fs';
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
/** Chrome APIs a test answers itself (dotted path → value), over the stand-in's defaults. */
let overrides: Record<string, unknown>;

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
      if (next in overrides) return overrides[next];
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
  overrides = {};
  fetchAnswer = async () => new Response('{}', { status: 500 });
  // The backoff's jitter at its top (each wait = the whole backoff), unless a test says otherwise.
  vi.spyOn(Math, 'random').mockReturnValue(1);
  for (const key of ['chrome', 'WebSocket', 'self', 'fetch']) saved[key] = (globalThis as any)[key];
  Object.assign(globalThis, {
    chrome: fakeChrome(), WebSocket: FakeSocket, self: new EventTarget(),
    fetch: (url: string, init: RequestInit) => { fetches.push({ url: String(url), init }); return fetchAnswer(String(url), init); },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    expect(ws.sent[0]).toMatchObject({ type: 'hello', device: { version: '9.9.9' }, policy: { identity: 1 } });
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

/** A message from the popup, answered as the popup would be. */
async function popupSays(message: Record<string, unknown>): Promise<Record<string, any>> {
  const [onMessage] = listeners['runtime.onMessage']!;
  return new Promise((resolve) => onMessage!(message, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));
}

describe('the extension comes back by itself, and nothing is done twice (tavya #1648)', () => {
  it('every reconnect waits a random moment within the backoff (at least 0.5 s), so browsers dropped together spread out', async () => {
    const close = async (ws: FakeSocket, code = 1006) => { ws.readyState = 3; ws.onclose?.({ code }); await vi.advanceTimersByTimeAsync(0); };
    vi.mocked(Math.random).mockReturnValue(0);
    await start();
    await close(FakeSocket.all[0]!);
    await vi.advanceTimersByTimeAsync(499);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(2);
    // Half-way into a 2 s backoff: 1.25 s.
    vi.mocked(Math.random).mockReturnValue(0.5);
    await close(FakeSocket.all[1]!);
    await vi.advanceTimersByTimeAsync(1_249);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it('tavya restarting (a deploy, 1012) spreads the return over the first 8 s, and a welcome resets it', async () => {
    await start();
    await welcomed(FakeSocket.all[0]!);
    const ws = FakeSocket.all[0]!;
    ws.readyState = 3;
    ws.onclose?.({ code: 1012 });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(2);
    await welcomed(FakeSocket.all[1]!);
    FakeSocket.all[1]!.readyState = 3;
    FakeSocket.all[1]!.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it('says it keeps receipts; a command that acted, answered into a dead socket, is told from its receipt on the next one — a read keeps none', async () => {
    await start();
    const first = FakeSocket.all[0]!;
    await welcomed(first);
    expect(first.sent[0]).toMatchObject({ type: 'hello', capabilities: { credentials: 1, receipts: 1 } });
    first.from({ type: 'command', id: 'cmd-1', name: 'close_page', args: { page_id: 7 }, task: { id: 'task_1', num: 1 } });
    first.from({ type: 'command', id: 'cmd-2', name: 'list_pages', args: {}, task: { id: 'task_1', num: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    const answered = first.sent.find((m) => m.type === 'result' && m.id === 'cmd-1');
    expect(answered).toBeTruthy();
    // The route dies (nothing more heard); the heartbeat drops it, and the next socket is asked.
    await vi.advanceTimersByTimeAsync(61_000);
    const second = FakeSocket.all.at(-1)!;
    expect(second).not.toBe(first);
    await welcomed(second);
    for (const of of ['cmd-1', 'cmd-2', 'never-sent']) second.from({ type: 'result-of', id: `q-${of}`, of });
    await vi.advanceTimersByTimeAsync(0);
    const asked = (of: string) => second.sent.find((m) => m.type === 'result' && m.id === `q-${of}`);
    expect(asked('cmd-1')).toEqual({ type: 'result', id: 'q-cmd-1', ok: true, data: { receipt: 'done', answer: answered } });
    expect(asked('cmd-2')!.data).toEqual({ receipt: 'unknown' });
    expect(asked('never-sent')!.data).toEqual({ receipt: 'unknown' });
  });

  it('a receipt that cannot be written never swallows the answer: the command runs, answers, and a later result-of says unknown', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    // The task's page 7 is tab 7 in its group; closing it is a command that acts.
    sessionArea.agents = { tabs: { 7: { taskId: 'task_1', pageId: 7 } }, tasks: { task_1: { groupId: 3, selected: 7 } }, windowId: 1 };
    const removed: number[] = [];
    overrides['tabs.get'] = async (id: number) => ({ id, groupId: 3 });
    overrides['tabs.remove'] = async (id: number) => { removed.push(id); };
    overrides['debugger.sendCommand'] = async (_target: unknown, method: string) => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main' } } } : {});
    // Session storage refuses the receipts (its quota is full); everything else is written as usual.
    const session = (globalThis as any).chrome.storage.session;
    const set = session.set;
    overrides['storage.session'] = { ...session, set: async (values: Record<string, unknown>) => {
      if ('receipts' in values) throw new Error('QUOTA_BYTES quota exceeded');
      return set(values);
    } };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ws.from({ type: 'command', id: 'cmd-1', name: 'close_page', args: { page_id: 7 }, task: { id: 'task_1', num: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(removed).toEqual([7]);
    expect(ws.sent.find((m) => m.type === 'result' && m.id === 'cmd-1')).toEqual({ type: 'result', id: 'cmd-1', ok: true, data: { closed: 7 } });
    expect(sessionArea.receipts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('receipt running of cmd-1 not kept'), expect.any(Error));
    // No receipt: tavya is told 'unknown' (the agent checks the page), never that it can send the click again.
    ws.from({ type: 'result-of', id: 'q-1', of: 'cmd-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sent.find((m) => m.type === 'result' && m.id === 'q-1')!.data).toEqual({ receipt: 'unknown' });
    // Receipts that cannot even be read answer the same, and still answer.
    overrides['storage.session'] = { ...session, get: async (keys?: string | string[]) => {
      if (keys === 'receipts') throw new Error('storage unavailable');
      return session.get(keys);
    } };
    ws.from({ type: 'result-of', id: 'q-2', of: 'cmd-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sent.find((m) => m.type === 'result' && m.id === 'q-2')).toEqual({ type: 'result', id: 'q-2', ok: true, data: { receipt: 'unknown' } });
  });

  it('keeps the last 50 receipts only', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    for (let i = 0; i < 55; i++) {
      ws.from({ type: 'command', id: `cmd-${i}`, name: 'close_page', args: { page_id: 7 }, task: { id: 'task_1', num: 1 } });
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(Object.keys(sessionArea.receipts)).toHaveLength(50);
    expect(sessionArea.receipts['cmd-4']).toBeUndefined();
    expect(sessionArea.receipts['cmd-54']).toMatchObject({ state: 'done' });
  });

  it('a Resume made while tavya was out of reach is said in the next hello, naming the stop it lifts; tavya’s answer settles it', async () => {
    await start();
    const first = FakeSocket.all[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(0);
    first.from({ type: 'welcome', user: { id: 'ada', name: 'Ada' }, policy: { policyVersion: 1, sites: {}, stopped: true, stoppedAt: 1234 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(localArea.stopped).toBe(true);
    // The route dies; the person clicks Resume meanwhile (nothing is sent into the dead socket).
    await vi.advanceTimersByTimeAsync(61_000);
    const sentBefore = first.sent.length;
    expect(await popupSays({ type: 'resume' })).toEqual({ ok: true });
    expect(first.sent).toHaveLength(sentBefore);
    expect(localArea).toMatchObject({ stopped: false, resumed: { of: 1234 } });
    const second = FakeSocket.all.at(-1)!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent[0]).toMatchObject({ type: 'hello', stopped: false, resumed: { of: 1234 } });
    second.from({ type: 'welcome', user: { id: 'ada', name: 'Ada' }, policy: { policyVersion: 1, sites: {}, stopped: false } });
    await vi.advanceTimersByTimeAsync(0);
    expect(localArea.resumed).toBeUndefined();
    expect(localArea.stopped).toBe(false);
  });

  it('a newer stop made elsewhere wins over a Resume made away: tavya still says stopped, and it stops again', async () => {
    await start();
    const first = FakeSocket.all[0]!;
    first.open();
    await vi.advanceTimersByTimeAsync(0);
    first.from({ type: 'welcome', user: { id: 'ada', name: 'Ada' }, policy: { policyVersion: 1, sites: {}, stopped: true, stoppedAt: 1234 } });
    await vi.advanceTimersByTimeAsync(61_000);
    await popupSays({ type: 'resume' });
    const second = FakeSocket.all.at(-1)!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    second.from({ type: 'welcome', user: { id: 'ada', name: 'Ada' }, policy: { policyVersion: 1, sites: {}, stopped: true, stoppedAt: 5678 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(localArea).toMatchObject({ stopped: true });
    expect(localArea.resumed).toBeUndefined();
  });

  it('a socket closing fails what waited on it at once, not at its time limit', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    const answer = popupSays({ type: 'handover-list' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sent.find((m) => m.type === 'request' && m.op === 'handover-list')).toBeTruthy();
    ws.readyState = 3;
    ws.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await answer).toEqual({ error: 'Not connected to tavya' });
  });

  it('a sign-in being given is sent once more after a drop, under the same giveId, and only once', async () => {
    const sites = readFileSync(new URL('../browser-extension/lib/sites.json', import.meta.url), 'utf8');
    fetchAnswer = async (url) => url.endsWith('/lib/sites.json') ? new Response(sites, { status: 200 }) : new Response('{}', { status: 500 });
    overrides['permissions.contains'] = async () => true;
    overrides['cookies.getAll'] = async () => [{ name: 'sid', value: 'v', domain: '.shop.example', path: '/', secure: true, httpOnly: true,
      sameSite: 'lax', hostOnly: false, session: false, expirationDate: Date.now() / 1000 + 3600, storeId: '0' }];
    await start();
    const first = FakeSocket.all[0]!;
    await welcomed(first);
    sessionArea.handover = { id: 'h1', at: Date.now(), site: 'shop.example', taskId: 'task_1', num: 1, scope: 'mine', tabId: 5 };
    const outcome = popupSays({ type: 'handover-give' });
    await vi.advanceTimersByTimeAsync(0);
    const gives = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'request' && m.op === 'handover-give');
    expect(gives(first)).toHaveLength(1);
    const { giveId } = gives(first)[0]!;
    expect(giveId).toEqual(expect.any(String));
    // The answer is lost with the socket; the give waits for tavya to come back, then goes again.
    first.readyState = 3;
    first.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1_000);
    const second = FakeSocket.all.at(-1)!;
    expect(second).not.toBe(first);
    await welcomed(second);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gives(second)).toHaveLength(1);
    expect(gives(second)[0]).toMatchObject({ giveId, taskId: 'task_1', site: 'shop.example', scope: 'mine' });
    second.from({ type: 'response', id: gives(second)[0]!.id, ok: true, data: { given: { id: 'vi_1' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome).toMatchObject({ given: { id: 'vi_1' }, cookies: 1 });
    // A second drop after the answer sends nothing more.
    second.readyState = 3;
    second.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.all.flatMap(gives)).toHaveLength(2);
  });
});

describe('only borrowing an identity asks (1.5.0)', () => {
  /** A task's page 7 (tab 7, on news.example.org), tavya's identity policy, and what the debugger answers. */
  async function agentTab(cookies: (url: string) => Array<{ name: string }> | Error, usage = 0) {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    ws.from({ type: 'policy', policy: { policyVersion: 2, identity: 1, sites: { 'lent.example': { access: 'allowed' } } }, consoleHosts: ['tavya.test'] });
    await vi.advanceTimersByTimeAsync(0);
    sessionArea.agents = { tabs: { 7: { taskId: 'task_1', pageId: 7 } }, tasks: { task_1: { groupId: 3, selected: 7 } }, windowId: 1 };
    overrides['tabs.get'] = async (id: number) => ({ id, groupId: 3 });
    const calls: Array<{ tabId: number; method: string; params: any }> = [];
    let url = 'https://news.example.org/';
    overrides['debugger.sendCommand'] = async (target: { tabId: number }, method: string, params: any) => {
      calls.push({ tabId: target.tabId, method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 0, url }] };
      if (method === 'Page.navigate') { url = params.url; return {}; }
      if (method === 'Network.getCookies') { const answer = cookies(params.urls[0]); if (answer instanceof Error) throw answer; return { cookies: answer }; }
      if (method === 'Storage.getUsageAndQuota') return { usage, quota: 1e9 };
      if (method === 'DOMStorage.getDOMStorageItems') return { entries: [] };
      return {};
    };
    const command = async (id: string, name: string, args: Record<string, unknown>) => {
      ws.from({ type: 'command', id, name, args, task: { id: 'task_1', num: 1 } });
      await vi.advanceTimersByTimeAsync(16_000);
      return ws.sent.find((m) => m.type === 'result' && m.id === id)!;
    };
    return { ws, calls, command };
  }

  it('a site Chrome sends sign-in cookies to asks (needs_site, signed-in); analytics cookies alone do not; a minute’s answer is kept', async () => {
    const { calls, command } = await agentTab((url) => (url.includes('mail.example.com') ? [{ name: '_ga' }, { name: 'SID' }] : [{ name: '_ga' }, { name: 'OptanonConsent' }]));
    const refused = await command('c1', 'navigate_page', { url: 'https://mail.example.com/inbox' });
    expect(refused).toMatchObject({ ok: false, code: 'needs_site', site: 'example.com', url: 'https://mail.example.com/inbox', acted: false, reason: 'signed-in' });
    expect(calls.filter((c) => c.method === 'Network.getCookies')).toEqual([{ tabId: 7, method: 'Network.getCookies', params: { urls: ['https://mail.example.com/inbox'] } }]);
    expect(calls.some((c) => c.method === 'Page.navigate')).toBe(false);
    // Asked again within the minute: the answer kept, not looked up again.
    await command('c2', 'navigate_page', { url: 'https://mail.example.com/inbox' });
    expect(calls.filter((c) => c.method === 'Network.getCookies')).toHaveLength(1);
    // Only analytics and consent cookies, no stored data: it goes.
    expect(await command('c3', 'navigate_page', { url: 'https://docs.example.net/' })).toMatchObject({ ok: true, data: { url: 'https://docs.example.net/' } });
    expect(calls.filter((c) => c.method === 'Storage.getUsageAndQuota').map((c) => c.params)).toEqual([{ origin: 'https://docs.example.net' }]);
    // A lent site is never looked at.
    expect(await command('c4', 'navigate_page', { url: 'https://lent.example/' })).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.method === 'Network.getCookies')).toHaveLength(2);
  });

  it('stored data (quota usage) counts as signed in', async () => {
    const stored = await agentTab(() => [], 4096);
    expect(await stored.command('c1', 'navigate_page', { url: 'https://app.example.com/' })).toMatchObject({ ok: false, code: 'needs_site', reason: 'signed-in' });
  });

  it('an error looking counts as signed in', async () => {
    const failing = await agentTab(() => new Error('Debugger is not attached'));
    expect(await failing.command('c1', 'navigate_page', { url: 'https://app.example.com/' })).toMatchObject({ ok: false, code: 'needs_site', reason: 'signed-in' });
  });

  it('the popup lists the lent sites and revokes one through tavya (DELETE /api/user/lent/sites/<site>, the extension’s token)', async () => {
    await start();
    const ws = FakeSocket.all[0]!;
    await welcomed(ws);
    ws.from({ type: 'policy', policy: { policyVersion: 2, identity: 1, sites: { 'b.example': { access: 'allowed' }, 'a.example': { access: 'allowed' } } } });
    await vi.advanceTimersByTimeAsync(0);
    expect((await popupState()).lent).toEqual(['a.example', 'b.example']);
    fetchAnswer = async () => new Response(null, { status: 204 });
    const [onMessage] = listeners['runtime.onMessage']!;
    const answer = await new Promise((resolve) => onMessage!({ type: 'revoke-site', site: 'a.example' }, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));
    expect(answer).toEqual({ ok: true });
    const revoke = fetches.find((f) => f.url.includes('/api/user/lent/sites/'))!;
    expect(revoke.url).toBe('https://tavya.test/api/user/lent/sites/a.example');
    expect(revoke.init).toMatchObject({ method: 'DELETE', headers: { authorization: 'Bearer tva_live' } });
    expect((await popupState()).lent).toEqual(['b.example']);
  });
});
