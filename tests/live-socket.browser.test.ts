import { afterAll, expect, it } from 'vitest';
import type { WebSocketRoute } from 'playwright';
import { closeConsoleBrowser, consolePage, signedIn } from './helpers/console-page.js';

/**
 * A socket that dies without a close (the laptop slept, the network changed)
 * used to look open forever: no event arrived, no reconnect happened, and the
 * task list kept saying "working" for a task that had long been waiting for
 * input, until the page was reloaded.
 */
afterAll(closeConsoleBrowser);

function fixture(options: { answerFirstSocket: boolean }) {
  const sockets: Array<{ route: WebSocketRoute; received: string[] }> = [];
  let status: 'active' | 'waiting' = 'active';
  const task = () => ({ id: 't1', num: 1, projectId: 'p', title: 'Ship the fix', workflow: 'software-dev',
    lastView: status === 'active' ? { stage: 'do', status: 'active' }
      : { stage: 'do', status: 'waiting', waitingFor: { kind: 'human' } } });
  return {
    sockets,
    setWaiting: () => { status = 'waiting'; },
    webSocket: (route: WebSocketRoute) => {
      const socket = { route, received: [] as string[] };
      const answers = sockets.push(socket) > 1 || options.answerFirstSocket;
      // This gateway replays nothing: a page coming back is told to read again.
      route.send(JSON.stringify({ type: 'hello', seq: 0, cursor: `g:${sockets.length}`, ...(sockets.length > 1 ? { resync: true } : {}) }));
      route.onMessage((message) => {
        socket.received.push(String(message));
        if (answers && JSON.parse(String(message)).type === 'ping') route.send('{"type":"pong"}');
      });
    },
    api: signedIn(({ method, path }) => {
      if (method !== 'GET') return undefined;
      if (path.startsWith('/api/projects/p/tasks?')) return { tasks: [task()], total: 1 };
      if (path.startsWith('/api/projects/p/search?')) return { tasks: [task()] };
      return undefined;
    }),
  };
}

async function openList(options: { answerFirstSocket: boolean }) {
  const f = fixture(options);
  const ui = await consolePage({ api: f.api, webSocket: f.webSocket, clock: true });
  await ui.run(`(async () => {
    S.projects = [{ id: 'p', organizationId: 'o', name: 'Workspace', config: {} }];
    S.projectId = 'p'; S.tab = 'tasks'; S.selected = null; S.user ||= { id: 'u' };
    document.body.insertAdjacentHTML('beforeend', '<span class="ws-offline hidden" id="ws-offline" role="status">Reconnecting</span>');
    await loadTasks(); await runSearch(); renderMain();
    connectWs(); watchWsLiveness();
  })()`);
  await expect.poll(() => f.sockets.length).toBe(1);
  await expect.poll(() => ui.page.locator('#main').textContent()).toContain('Working');
  return { ui, ...f };
}

it('notices a socket that went silent, reconnects and shows the task as it is now', async () => {
  const { ui, sockets, setWaiting } = await openList({ answerFirstSocket: false });
  try {
    setWaiting(); // the event saying so is lost with the dead socket
    await ui.page.clock.runFor(45_000);
    expect(sockets[0]!.received.map((m) => JSON.parse(m).type)).toContain('ping');
    await expect.poll(() => sockets.length).toBe(2);
    await expect.poll(() => ui.page.locator('#main').textContent()).toContain('Needs you: an answer');
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
});

it('keeps a socket that answers, however long it stays quiet', async () => {
  const { ui, sockets } = await openList({ answerFirstSocket: true });
  try {
    // Step the fake clock one liveness tick at a time and let each pong (a
    // real socket message) land: a single long jump would outrun every answer.
    for (let tick = 0; tick < 120; tick++) {
      await ui.page.clock.runFor(5_000);
      await expect.poll(() => ui.run('wsPingSentAt')).toBe(0);
    }
    expect(sockets[0]!.received.filter((m) => JSON.parse(m).type === 'ping').length).toBeGreaterThan(5);
    expect(sockets.length).toBe(1);
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
});

it('reconnects at once when the browser comes back online', async () => {
  const { ui, sockets, setWaiting } = await openList({ answerFirstSocket: true });
  try {
    setWaiting();
    await ui.run("window.dispatchEvent(new Event('online'))");
    await expect.poll(() => sockets.length).toBe(2);
    await expect.poll(() => ui.page.locator('#main').textContent()).toContain('Needs you: an answer');
  } finally { await ui.close(); }
});

/**
 * A tab the browser froze in the background, or a laptop that slept, stops
 * answering the gateway's pings, and the gateway drops its socket. The console
 * then said "Reconnecting — live updates paused" for at least the 1.5 s before
 * its first retry, every time someone came back to the tab, although the next
 * connection worked at once and the page re-read what it had missed.
 */
it('a dropped socket comes straight back without saying live updates paused', async () => {
  const { ui, sockets, setWaiting } = await openList({ answerFirstSocket: true });
  try {
    setWaiting();
    await sockets[0]!.route.close({ code: 1001 });
    await ui.page.clock.runFor(100);
    await expect.poll(() => sockets.length).toBe(2);
    await expect.poll(() => ui.page.locator('#main').textContent()).toContain('Needs you: an answer');
    await ui.page.clock.runFor(10_000);
    expect(await ui.page.locator('#ws-offline').isVisible()).toBe(false);
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
});

it('says live updates are paused only while the gateway stays away', async () => {
  const { ui, sockets } = await openList({ answerFirstSocket: true });
  try {
    // The gateway is down (a deploy): every new connection fails.
    await ui.run(`window.gatewayDown = true; const Native = WebSocket;
      window.WebSocket = class extends Native {
        constructor(url) { super(window.gatewayDown ? 'ws://127.0.0.1:9/down' : url); }
      }`);
    await sockets[0]!.route.close({ code: 1001 });
    await ui.page.clock.runFor(1_000);
    expect(await ui.page.locator('#ws-offline').isVisible()).toBe(false);
    await expect.poll(async () => { await ui.page.clock.runFor(1_000); return ui.page.locator('#ws-offline').isVisible(); }).toBe(true);
    // Back up: the next retry connects and the notice goes.
    await ui.run('window.gatewayDown = false');
    await expect.poll(async () => { await ui.page.clock.runFor(1_000); return sockets.length; }).toBe(2);
    await expect.poll(() => ui.page.locator('#ws-offline').isVisible()).toBe(false);
  } finally { await ui.close(); }
});

/**
 * #1666: while the gateway was saturated (4–5 s freezes, task reads of 2–8 s),
 * every reconnect that met a freeze took over 4 s to open, and the page said
 * "Reconnecting — live updates paused" each time although nothing was lost:
 * the connection opened, sent what the page had missed, and the page was live
 * again. A connection still opening is now given 15 s before the notice; a
 * gateway that refuses connections (above) is still announced at 4 s.
 */
it('a busy gateway, slow to open the next connection, is retried quietly before saying live updates paused', async () => {
  const { ui, sockets } = await openList({ answerFirstSocket: true });
  const paused = () => ui.page.locator('#ws-offline').isVisible();
  try {
    // The gateway is still opening the next connection: it stays connecting.
    await ui.run(`window.slowGateway = true; window.opening = []; const Native = WebSocket;
      window.WebSocket = class extends Native {
        constructor(url) {
          if (!window.slowGateway) { super(url); return; }
          const pending = { url, readyState: Native.CONNECTING, send() { throw new Error('not open'); }, close() { this.readyState = Native.CLOSED; } };
          window.opening.push(pending);
          return pending;
        }
      }`);
    await sockets[0]!.route.close({ code: 1001 });
    await expect.poll(() => ui.run('window.opening.length')).toBe(1);
    for (let second = 1; second <= 13; second++) {
      await ui.page.clock.runFor(1_000);
      expect(await paused()).toBe(false);
    }
    // Still not open after 15 s: now it says so.
    await expect.poll(async () => { await ui.page.clock.runFor(1_000); return paused(); }).toBe(true);
    // That attempt fails; the gateway answers the next, which opens, and the notice goes.
    await ui.run(`window.slowGateway = false; for (const pending of window.opening) { pending.readyState = 3; pending.onclose?.({ code: 1006 }); }`);
    await expect.poll(async () => { await ui.page.clock.runFor(1_000); return sockets.length; }).toBe(2);
    await expect.poll(paused).toBe(false);
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
});

/**
 * A hidden tab used to drop every event, the ones that ask for its person
 * included: the count in the tab's title, the in-app alert and its sound came
 * only once they looked at the tab again — when none of them was needed.
 * It posts no OS notification of its own (#1673): the server's ring does, once
 * per device, under the ring policy.
 */
it('a background tab still counts and announces what asks for its person, and posts no notification of its own', async () => {
  const sockets: WebSocketRoute[] = [];
  let inbox: unknown[] = [];
  const ui = await consolePage({ webSocket: (route) => { sockets.push(route); route.onMessage(() => {}); },
    api: signedIn(({ method, path }) => (method === 'GET' && path.startsWith('/api/inbox?') ? inbox
      // For me's one count (CC-4): what the server counts as waiting on this person.
      : method === 'GET' && path.startsWith('/api/search?') && path.includes('countBy=project')
        ? { total: inbox.length, counts: { p: inbox.length }, organizations: { o: inbox.length } } : undefined)) });
  try {
    await ui.run(`(async () => {
      window.announced = [];
      window.Notification = class { static permission = 'granted'; constructor(title, options) { window.announced.push(title + ' — ' + options.body); } close() {} };
      S.organizations = [{ id: 'o', name: 'Organization', slug: 'org' }];
      S.projects = [{ id: 'p', organizationId: 'o', name: 'Workspace', config: {} }];
      S.organizationId = 'o'; S.projectId = 'p'; S.tab = 'tasks'; S.selected = null; S.user = { id: 'u' };
      await loadInbox();
      connectWs();
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    await expect.poll(() => sockets.length).toBe(1);
    const before = ui.calls.length;
    // Critical: this browser's In app and Sound are on for it by default (Notify is the server's ring).
    inbox = [{ id: 'i1', organizationId: 'o', taskId: 't1', kind: 'escalated', urgency: 'critical', notify: true, unread: true, actionable: true,
      task: { id: 't1', num: 7, title: 'Pick the launch date', projectId: 'p' },
      // What the inbox API adds (src/domain/alert-text.ts): the same words and tag as the push.
      alert: { title: 'Reply to #7', body: 'Pick the launch date', tag: 'tavya:t1' } }];
    // Work the hidden page does not show changes nothing; an ask is fetched and announced.
    sockets[0]!.send(JSON.stringify({ type: 'agent.activity', taskId: 't1', projectId: 'p', payload: {} }));
    sockets[0]!.send(JSON.stringify({ type: 'task.escalated', taskId: 't1', projectId: 'p', payload: {} }));
    await expect.poll(() => ui.page.title()).toMatch(/^\(1\) /);
    await expect.poll(() => ui.run(`[...document.querySelectorAll('#notification-alerts > .notification-alert')].map((alert) => alert.dataset.id)`)).toEqual(['i1']);
    expect(await ui.run('window.announced')).toEqual([]);
    // Only the inbox, For me's count (the title's number) and the alert's own answers (#1883) were read: the list waits until someone looks.
    // Its receipt is posted once its answers are drawn.
    await expect.poll(() => ui.calls.slice(before).some((call) => call.path === '/api/inbox/receipts')).toBe(true);
    const after = ui.calls.slice(before);
    expect(after.filter((call) => call.method === 'GET').map((call) => call.path.split('?')[0]).sort()).toEqual(['/api/inbox', '/api/inbox/i1/answers', '/api/search']);
    // The one write is the alert's receipt (#1596): shown in app while the tab was hidden; no 'popup' surface.
    expect(after.filter((call) => call.method !== 'GET').map((call) => call.path)).toEqual(['/api/inbox/receipts']);
    const receipts = (after.find((call) => call.path === '/api/inbox/receipts')?.body as { receipts?: { surface: string }[] } | undefined)?.receipts ?? [];
    expect(receipts).toEqual(expect.arrayContaining([expect.objectContaining({ inboxId: 'i1', surface: 'in-app', visible: false })]));
    expect(receipts.map((receipt) => receipt.surface)).not.toContain('popup');
    await expect.poll(() => ui.run('[...heldReads.keys()].sort()')).toEqual(['search']);
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
});

/**
 * A laptop that slept with the page on screen: no visibilitychange, and the
 * socket died without a close. The page used to wait for its next liveness
 * tick and then ten seconds more for an answer; it now sees that its timers
 * were stopped, has the socket prove itself in three seconds, and resumes from
 * where it stopped.
 */
it('wakes from sleep: the socket proves itself at once and the page resumes from its cursor', async () => {
  const { ui, sockets, setWaiting } = await openList({ answerFirstSocket: false });
  try {
    setWaiting();
    await ui.page.clock.fastForward(10 * 60_000); // asleep: every timer late at once
    await ui.page.clock.runFor(5_000);
    await expect.poll(() => sockets.length).toBe(2);
    expect(sockets[1]!.route.url()).toMatch(/[?&]after=0&notices=g%3A1(&|$)/);
    await expect.poll(() => ui.page.locator('#main').textContent()).toContain('Needs you: an answer');
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
});

it('the phone app brought back to the front catches up as a shown tab does', async () => {
  const { ui, sockets } = await openList({ answerFirstSocket: false });
  try {
    await ui.run(`(() => {
      window.appListeners = {};
      window.Capacitor = { isNativePlatform: () => true, isPluginAvailable: () => true, getPlatform: () => 'android',
        Plugins: { App: { addListener: (name, run) => { window.appListeners[name] = run; } } } };
      S.user = S.user || { id: 'u' };
      watchConsoleRevision();
      window.appListeners.resume();
    })()`);
    expect(sockets[0]!.received.map((m) => JSON.parse(m).type)).toContain('ping');
    await ui.page.clock.runFor(3_500);
    await expect.poll(() => sockets.length).toBe(2);
  } finally { await ui.close(); }
});
