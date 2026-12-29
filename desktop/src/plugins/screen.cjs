// "Let agents use this screen" (wiki features/person-computer-use): the person's yes for this computer. On, the app
// holds one socket to tavya (/ws/screen, the account's device token) and runs the desktop tool's actions that tasks
// of this person send — on this screen, under the rules the computer itself judges (screen/controller.cjs): tavya's
// own windows and the system's password prompts never, browsers hidden and refused, apps holding the person's
// identity once lent, password fields never typed into but by tavya's fill_credential (a saved login the agent never
// holds); the person's own mouse or keys pause agents, Esc stops them.
//   view() → {enabled, status, detail, checked, label}; set({enabled}); resume(); nudge(); stopAgents(); resumeAgents().
// Several accounts (wiki features/apps-multi-account): one switch and socket per account; one screen, so one
// controller for all (one action at a time, one Stop).
'use strict';
const crypto = require('node:crypto');
const os = require('node:os');

const ITEM = 'Let agents use this screen';
const SCREEN_PROTOCOL = 'tavya-screen.v1';
/** tavya pings every 20 s: nothing heard for this long and the socket is dead. */
const HEARD_WITHIN_MS = 50_000;
const OPEN_WITHIN_MS = 15_000;
const CHECK_MS = 10_000;
/** Closed by tavya for good: signed out (4003), or a hello it refused (4001). */
const ENDED_CODES = new Set([4001, 4003]);
const ON = new Set(['connecting', 'online', 'offline', 'stopped']);

/**
 * The screen all accounts share: its backend opened on first use, one controller, the overlay, Stop and Resume.
 * @param {{ open: () => Promise<object>, overlay?: (hooks: {onStop: Function, onResume: Function}) => object,
 *   locked?: () => boolean, settleMs?: number }} options
 */
function createSharedScreen({ open, overlay: makeOverlay, locked = () => false, settleMs }) {
  let controller;
  let opening;
  let overlay;
  let owed = false;
  let lockTimer;
  const listeners = new Set();
  const tell = (event) => { for (const listener of listeners) listener(event); };

  const shared = {
    listeners,
    get stopped() { return !!controller?.stopped; },
    async controller() {
      if (controller) return controller;
      opening ??= (async () => {
        const { ScreenController } = require('../screen/controller.cjs');
        const backend = await open();
        const hooks = { onStop: () => shared.stop(), onResume: () => shared.resume() };
        // GNOME on Wayland draws the frame and pill itself (no app may place windows there); elsewhere the app does.
        overlay = backend.overlay?.(hooks) ?? makeOverlay?.(hooks);
        backend.locked = locked;
        let pausedTimer;
        controller = new ScreenController({ backend, settleMs, passThrough: (w) => !!overlay?.passThrough(w), beforePointer: (x, y) => overlay?.dodge?.(x, y),
          onActing: (what) => overlay?.acting(what),
          onState: (state) => { overlay?.stopped(state.stopped); tell({ type: 'state', ...state }); if (!state.stopped) shared.available(); } });
        // The person's input: the pill says agents wait, until a few seconds after it stops.
        const unwatch = backend.watch?.(() => {
          overlay?.paused(true);
          clearTimeout(pausedTimer);
          pausedTimer = setTimeout(() => overlay?.paused(false), 5000);
          pausedTimer.unref?.();
        });
        // The Mac: while secure keyboard entry hides keys from tavya, the pill says Esc is off (Stop still works).
        const unhidden = backend.escapeHidden?.((on) => overlay?.escapeHidden?.(on));
        const close = controller.close.bind(controller);
        controller.close = () => { unwatch?.(); unhidden?.(); clearTimeout(pausedTimer); close(); };
        return controller;
      })().finally(() => { opening = undefined; });
      return opening;
    },
    /** Run one command from tavya; a refusal that holds the task (stopped, locked) owes it an `available` later. */
    async run(message) {
      const c = await shared.controller();
      try { return await c.run(message); } catch (error) {
        const code = error?.extra?.code;
        if (code === 'stopped' || code === 'locked') { owed = true; if (code === 'locked') shared.watchUnlock(); }
        throw error;
      }
    },
    stop() { controller?.stop('stop'); },
    resume() { if (!controller?.resume()) shared.available(); },
    /** Tasks held by a stop or a locked screen are told they may go on (once). */
    available() {
      if (!owed || controller?.stopped || locked()) return;
      owed = false;
      tell({ type: 'available' });
    },
    watchUnlock() {
      if (lockTimer) return;
      lockTimer = setInterval(() => { if (!locked()) { clearInterval(lockTimer); lockTimer = undefined; shared.available(); } }, 3000);
      lockTimer.unref?.();
    },
    /** No account uses the screen any more: let it go. */
    release() {
      if (listeners.size) return;
      clearInterval(lockTimer); lockTimer = undefined;
      controller?.close(); controller = undefined;
      overlay?.close(); overlay = undefined;
    },
  };
  return shared;
}

/**
 * One account's switch and socket.
 * @param {{ origin: string, settings: {get: Function, set: Function}, version: string, account: () => ({id: string} | null),
 *   deviceToken: {has: () => boolean, secure: () => boolean, accessToken: (o?: {renew?: boolean}) => Promise<string | null>},
 *   shared: ReturnType<typeof createSharedScreen>, unavailable: () => string | undefined, onChange: (view: object) => void,
 *   log?: Function, label?: string, WebSocket?: typeof globalThis.WebSocket }} options
 */
function createScreen({ origin, settings, version, account, deviceToken, shared, unavailable, onChange, log = () => {},
  label = os.hostname(), WebSocket: WS = globalThis.WebSocket }) {
  let state = { status: 'off', detail: '' };
  let socket;
  let lastHeard = 0;
  let retryMs = 1000;
  let retryTimer;
  let checkTimer;
  let running = false;
  let connecting = false;
  const saved = () => settings.get('screen', {});
  const enabled = () => { const id = account()?.id; return !!id && !!saved().accounts?.[id]; };
  const deviceId = () => {
    let id = saved().deviceId;
    if (!id) { id = crypto.randomUUID(); settings.set('screen', { ...saved(), deviceId: id }); }
    return id;
  };

  function changed(status, detail = '') { state = { status, detail }; onChange(view()); }
  function view() {
    const on = enabled();
    const status = on ? state.status : 'off';
    return { enabled: on, status, detail: on ? state.detail : '', checked: on && ON.has(status), label: itemLabel(status, state.detail) };
  }

  const listener = (event) => {
    if (event.type === 'available') send({ type: 'available' });
    if (event.type === 'state' && running) changed(event.stopped ? 'stopped' : socket?.readyState === 1 ? 'online' : 'offline');
  };

  function send(message) { if (socket?.readyState === 1) socket.send(JSON.stringify(message)); }

  async function start() {
    if (!enabled() || running) return;
    const why = unavailable();
    if (why) { changed('unavailable', why); return; }
    if (!deviceToken.has()) { changed('unavailable', deviceToken.secure() ? 'sign in again' : 'needs your system keychain'); return; }
    try { await shared.controller(); } catch (error) {
      changed('unavailable', error.message);
      // Waiting on the person (macOS's Screen Recording and Accessibility): looked at again until they allow it.
      if (error.retryMs) { clearTimeout(retryTimer); retryTimer = setTimeout(() => { retryTimer = undefined; if (!running && enabled()) void start().catch(() => {}); }, error.retryMs); retryTimer.unref?.(); }
      return;
    }
    if (!enabled() || running) return;
    running = true;
    shared.listeners.add(listener);
    changed(shared.stopped ? 'stopped' : 'connecting');
    checkTimer = setInterval(check, CHECK_MS);
    checkTimer.unref?.();
    await connect();
  }

  async function connect(renew = false) {
    if (!running || connecting || (socket && socket.readyState <= 1)) return;
    connecting = true;
    try {
      let token;
      try { token = await deviceToken.accessToken({ renew }); } catch { token = undefined; }
      if (!running) return;
      if (token === null) { end('signed out of tavya here'); return; }
      if (!token) { changed('offline', 'tavya is out of reach'); retry(); return; }
      const ws = new WS(`${origin.replace(/^http/, 'ws')}/ws/screen`, [SCREEN_PROTOCOL, token]);
      ws.startedAt = Date.now();
      socket = ws;
      ws.onopen = () => {
        lastHeard = Date.now();
        // It types saved logins tavya sends (fill_credential, the controller's): `fills`.
        send({ type: 'hello', device: { id: deviceId(), browser: label, version: `desktop ${version}` }, capabilities: { fills: 1 } });
        retryMs = 1000;
        changed(shared.stopped ? 'stopped' : 'online');
      };
      ws.onmessage = (event) => { lastHeard = Date.now(); void onMessage(ws, event.data); };
      ws.onclose = (event) => {
        if (socket !== ws) return;
        socket = undefined;
        if (!running) return;
        if (ENDED_CODES.has(event.code)) { end(event.reason || 'signed out of tavya'); return; }
        changed('offline', event.code === 1000 ? 'closed' : `connection lost (${event.code})`);
        retry(!lastHeard || lastHeard < ws.startedAt);
      };
      ws.onerror = () => {};
    } finally { connecting = false; }
  }

  async function onMessage(ws, data) {
    let message;
    try { message = JSON.parse(String(data)); } catch { return; }
    const reply = (answer) => { if (ws.readyState === 1) ws.send(JSON.stringify(answer)); };
    if (message.type === 'ping') return reply({ type: 'pong' });
    if (message.type !== 'command' || typeof message.id !== 'string') return;
    if (message.name !== 'desktop') return reply({ type: 'result', id: message.id, ok: false, error: `unknown command ${message.name}`, code: 'bad_request' });
    try {
      reply({ type: 'result', id: message.id, ok: true, data: await shared.run(message) });
    } catch (error) {
      if (!error?.extra) log('screen', error?.message ?? error);
      reply({ type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), code: 'failed', ...error?.extra });
    }
  }

  function retry(renew = false) {
    clearTimeout(retryTimer);
    if (!running) return;
    const wait = 500 + Math.random() * (retryMs - 500);
    retryMs = Math.min(retryMs * 2, 60_000);
    retryTimer = setTimeout(() => { retryTimer = undefined; void connect(renew); }, wait);
    retryTimer.unref?.();
  }

  function check() {
    const ws = socket;
    if (!running) return;
    if (!ws) { if (!retryTimer && !connecting) void connect(); return; }
    const dead = (ws.readyState === 0 && Date.now() - ws.startedAt > OPEN_WITHIN_MS) || (ws.readyState === 1 && Date.now() - lastHeard > HEARD_WITHIN_MS);
    if (!dead) return;
    socket = undefined;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(4000, 'no heartbeat'); } catch {}
    changed('offline', 'no answer from tavya');
    retry();
  }

  function halt() {
    running = false;
    clearTimeout(retryTimer); retryTimer = undefined;
    clearInterval(checkTimer); checkTimer = undefined;
    const ws = socket;
    socket = undefined;
    if (ws) { ws.onclose = null; try { ws.close(1000, 'off'); } catch {} }
    shared.listeners.delete(listener);
    shared.release();
  }

  function end(why) { halt(); changed('ended', why); }

  function remember(on) {
    const id = account()?.id;
    if (!id) return;
    const next = saved();
    const accounts = { ...next.accounts };
    if (on) accounts[id] = true; else delete accounts[id];
    settings.set('screen', { ...next, accounts });
  }

  return {
    view,
    /** At start: on again if it was on (the person's choice stands across restarts and sleeps). */
    resume() { void start().catch((error) => log('screen', error.message)); },
    async set({ enabled: on } = {}) {
      if (typeof on === 'boolean') remember(on);
      if (enabled()) { if (state.status === 'ended' || state.status === 'unavailable') state = { status: 'off', detail: '' }; await start(); }
      else { halt(); changed('off'); }
      return view();
    },
    /** Woke from sleep, or the network came back: reconnect now. */
    nudge() {
      if (running) { retryMs = 1000; if (!socket) { clearTimeout(retryTimer); retryTimer = undefined; void connect(); } else { check(); send({ type: 'ping' }); } }
      else if (enabled() && state.status === 'unavailable') void start().catch(() => {});
    },
    signedIn() { if (enabled() && !running) void start().catch((error) => log('screen', error.message)); },
    async stop() { halt(); changed('off'); },
    async forget() { halt(); changed('off'); remember(false); },
  };
}

function itemLabel(status, detail = '') {
  const why = { offline: 'reconnecting', stopped: 'stopped', unavailable: detail, ended: detail }[status];
  return why ? `${ITEM} (${why})` : ITEM;
}

/**
 * One switch per account signed in, sharing this computer's screen.
 * @param {{ origin: string, settings: object, version: string, onChange: (slot: string, view: object) => void,
 *   shared: ReturnType<typeof createSharedScreen>, unavailable: () => string | undefined, log?: Function, WebSocket?: any }} options
 */
function createScreens({ origin, settings, version, onChange, shared, unavailable, log = () => {}, WebSocket }) {
  const screens = new Map();
  return {
    shared,
    ensure(slot, { deviceToken, account }) {
      if (!screens.has(slot)) screens.set(slot, createScreen({ origin, settings, version, account, deviceToken, shared, unavailable, log, WebSocket,
        onChange: (view) => onChange(slot, view) }));
      return screens.get(slot);
    },
    get: (slot) => screens.get(slot) ?? null,
    async drop(slot) { const screen = screens.get(slot); screens.delete(slot); await screen?.forget(); },
    stopAll: () => Promise.all([...screens.values()].map((screen) => screen.stop())),
    nudgeAll() { for (const screen of screens.values()) screen.nudge(); },
    entries: () => [...screens.entries()],
  };
}

/** The tray: the switch (one per account under a submenu when several), and Resume after a stop. */
function screenTrayItems(entries, toggle, { stopped = false, resume } = {}) {
  const items = [];
  if (entries.length <= 1) {
    const [slot, view] = entries[0] ?? [null, { checked: false, label: ITEM }];
    items.push({ label: view.label, type: 'checkbox', checked: !!view.checked, enabled: !!slot, click: (item) => toggle(slot, item.checked) });
  } else {
    items.push({ label: ITEM, submenu: entries.map(([slot, view, name]) => ({
      label: view.label === ITEM ? name : `${name} ${view.label.slice(ITEM.length + 1)}`, type: 'checkbox', checked: !!view.checked,
      click: (item) => toggle(slot, item.checked) })) });
  }
  if (stopped && resume) items.push({ label: 'Resume agents on this screen', click: () => resume() });
  return items;
}

module.exports = { createSharedScreen, createScreen, createScreens, screenTrayItems, itemLabel, ITEM, SCREEN_PROTOCOL };
