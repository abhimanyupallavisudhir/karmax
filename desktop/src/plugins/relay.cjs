// TavyaRelay (wiki features/browsing-relay): "Route agents' browsing through
// this computer". When on, main holds one WebSocket to tavya and opens the
// TCP connections tavya passes on for the tasks it serves (the person's own,
// and others' they allowed), so sites see this computer's address for those
// tasks' browsing. Off, or quitting the app, closes it at once: every
// connection it carries ends and tasks browse from their own computers again.
// The relay itself is src/relay/tunnel.mjs (a byte-identical copy of the
// repository's, checked by tests/relay-desktop-copy.test.ts): no other
// download, no VPN or system driver, nothing that needs admin rights.
//   get() → {enabled, status, detail, active, tasks, recent, caps, lan}
//   set({enabled?, lan?, caps?}) → the same · event 'relayStatus'
'use strict';
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const TUNNEL = pathToFileURL(path.join(__dirname, '..', 'relay', 'tunnel.mjs')).href;

/**
 * @param {{ origin: string, settings: {get: Function, set: Function}, deviceToken: {accessToken: () => Promise<string | null>, has: () => boolean},
 *   session: Electron.Session, version: string, onChange: (state: object) => void, label?: string, log?: Function,
 *   load?: () => Promise<typeof import('../relay/tunnel.mjs')> }} options
 */
function createRelay({ origin, settings, deviceToken, session, version, onChange, label = os.hostname(), log = () => {},
  load = () => import(TUNNEL) }) {
  let handle = null;
  let last = { status: 'stopped', detail: '', active: 0, tasks: [], recent: [] };
  let timer = null;

  const config = () => ({ enabled: false, lan: [], caps: {}, ...settings.get('relay', {}) });

  /** How the relay signs in as this person: the app's device token, else the window's own session. */
  async function headers() {
    const token = deviceToken.has() ? await deviceToken.accessToken().catch(() => null) : null;
    if (token) return { authorization: `Bearer ${token}` };
    const cookies = await session.cookies.get({ url: origin });
    if (!cookies.length) return null;
    return { cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') };
  }

  /** The state the console and the tray show, sent at most every 500 ms while connections come and go. */
  function changed(immediately) {
    if (!handle) last = { ...last, status: 'stopped', active: 0, tasks: [] };
    else last = handle.status();
    if (immediately) { clearTimeout(timer); timer = null; onChange(view()); return; }
    if (timer) return;
    timer = setTimeout(() => { timer = null; if (handle) last = handle.status(); onChange(view()); }, 500);
  }

  function view() {
    const { enabled, lan } = config();
    return { enabled, status: last.status, detail: last.detail, active: last.active ?? 0, tasks: last.tasks ?? [],
      recent: (last.recent ?? []).slice(0, 20).map(({ task, host, outcome, bytes }) => ({ task, host, outcome, bytes })),
      caps: last.caps ?? null, lan, label };
  }

  async function start() {
    if (handle) return;
    const { startRelay } = await load();
    if (handle || !config().enabled) return;
    const url = new URL('/ws/relay', origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const { lan, caps } = config();
    handle = startRelay({ url: url.href, headers, label, version: `desktop ${version}`, lan, caps,
      onEvent: (event) => {
        if (event.type === 'status') { log('relay', event.status, event.detail || ''); changed(true); }
        else changed(false);
      } });
    changed(true);
  }

  function stop() {
    const running = handle;
    handle = null;
    running?.stop();
    changed(true);
  }

  return {
    /** At start: on again if it was on when the app last ran. */
    resume() { if (config().enabled) void start().catch((error) => log('relay', error.message)); },
    async get() { return view(); },
    async set({ enabled, lan, caps } = {}) {
      const next = { ...config() };
      if (Array.isArray(lan)) next.lan = lan.map(String).map((entry) => entry.trim()).filter(Boolean).slice(0, 50);
      if (caps && typeof caps === 'object') next.caps = caps;
      if (typeof enabled === 'boolean') next.enabled = enabled;
      settings.set('relay', next);
      // New exceptions or limits take effect on a fresh connection.
      if (handle && (lan !== undefined || caps !== undefined)) stop();
      if (next.enabled) await start(); else stop();
      return view();
    },
    /** Signed in again (a new device token): reconnect with it now. */
    reconnect() { handle?.reconnect(); },
    stop,
    view,
  };
}

/** The tray's lines for it: the switch, and what it carries now. */
function relayTrayItems(state, toggle) {
  const items = [{ label: 'Route agents’ browsing through this computer', type: 'checkbox', checked: !!state.enabled, click: (item) => toggle(item.checked) }];
  if (!state.enabled) return items;
  const tasks = (state.tasks ?? []).map((task) => (task.num != null ? `#${task.num}` : task.title || 'a task'));
  const status = state.status === 'online'
    ? (tasks.length ? `Browsing for ${tasks.slice(0, 4).join(', ')}${tasks.length > 4 ? ` and ${tasks.length - 4} more` : ''}` : 'Ready for your agents’ browsing')
    : { connecting: 'Connecting…', offline: state.detail || 'Offline', replaced: state.detail, refused: state.detail, stopped: 'Off' }[state.status] ?? state.status;
  items.push({ label: status, enabled: false });
  const recent = [];
  for (const entry of state.recent ?? []) {
    const line = `${entry.host}${entry.task?.num != null ? ` · #${entry.task.num}` : ''}${entry.outcome === 'refused' ? ' · refused' : ''}`;
    if (!recent.includes(line)) recent.push(line);
    if (recent.length >= 8) break;
  }
  if (recent.length) items.push({ label: 'Recent sites', submenu: recent.map((label) => ({ label, enabled: false })) });
  return items;
}

/** The tray tooltip's addition while it carries traffic. */
function relayTooltip(state) {
  if (!state.enabled || state.status !== 'online' || !state.tasks?.length) return '';
  return ` · browsing for ${state.tasks.map((task) => (task.num != null ? `#${task.num}` : 'a task')).slice(0, 3).join(', ')}`;
}

module.exports = { createRelay, relayTrayItems, relayTooltip };
