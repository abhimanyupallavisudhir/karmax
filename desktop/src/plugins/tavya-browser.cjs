// tavya's browser on this computer (wiki features/computer-browser): the tray's "Open tavya's browser" opens a
// Chrome window of its own for an account's agents, as `tavya relay` does. It is the same launcher, never a copy:
// src/relay/local-browser.mjs, bundled into src/relay/local-browser.bundle.mjs by scripts/bundle-browser.cjs at
// build time (an unpackaged app loads the repository's source). So the profile is the CLI's too
// (<CLI config>/browser/<host>/<account id>), and only one of them runs it at a time: the second says where it is
// open ("open in tavya relay") and takes over once the first stops.
//   view() → {enabled, status, detail, checked, label}; set({enabled}); resume() at start; nudge() on wake.
// Several accounts (wiki features/apps-multi-account): one per account signed in, each with its own switch and
// sign-in (the account's device token: the server admits a whole desktop sign-in as this person's browser).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BUNDLE = path.join(__dirname, '..', 'relay', 'local-browser.bundle.mjs');
const SOURCE = path.join(__dirname, '..', '..', '..', 'src', 'relay', 'local-browser.mjs');
/** The launcher: the repository's own source beside an unpackaged app, else the bundle built into the package. */
const loadLauncher = (packaged) => import(pathToFileURL(!packaged && fs.existsSync(SOURCE) ? SOURCE : BUNDLE).href);

const ITEM = 'Open tavya’s browser';
/** Statuses in which it is on (open, opening, reconnecting, or open in another program). */
const ON = new Set(['opening', 'online', 'offline', 'elsewhere']);

/**
 * One account's browser.
 * @param {{ origin: string, settings: {get: Function, set: Function}, version: string, account: () => ({id: string, name?: string, email?: string} | null),
 *   deviceToken: {has: () => boolean, secure: () => boolean, accessToken: (options?: {renew?: boolean}) => Promise<string | null>},
 *   onChange: (view: object) => void, load: () => Promise<object>, log?: Function, env?: NodeJS.ProcessEnv }} options
 */
function createBrowser({ origin, settings, version, account, deviceToken, onChange, load, log = () => {} }) {
  let browser = null;
  let state = { status: 'off', detail: '' };
  const saved = () => settings.get('tavyaBrowser', {});
  const enabled = () => { const id = account()?.id; return !!id && !!saved().accounts?.[id]; };

  function changed(status, detail = '') {
    state = { status, detail };
    onChange(view());
  }

  function view() {
    const on = enabled();
    const status = on ? state.status : 'off';
    return { enabled: on, status, detail: on ? state.detail : '', checked: on && ON.has(status), label: itemLabel(status, state.detail) };
  }

  async function start() {
    if (!enabled() || (browser && !browser.ended)) return;
    const who = account();
    if (!who?.id) return;
    if (!deviceToken.has()) {
      changed('unavailable', deviceToken.secure() ? 'sign in again' : 'needs your system keychain');
      return;
    }
    const launcher = await load();
    if (!enabled() || (browser && !browser.ended)) return;
    const chrome = launcher.findBrowser();
    const cannot = launcher.noDisplay() ?? (chrome ? undefined : 'needs Chrome');
    if (cannot) { changed('unavailable', cannot); return; }
    const own = new launcher.LocalBrowser({
      server: origin, chrome, profile: launcher.profileDir(launcher.tavyaConfigDir(), origin, who.id), version, app: 'desktop',
      title: `tavya — ${who.name || who.email || 'tavya'}`,
      closedText: `You closed tavya’s browser: tick ${ITEM} in the tavya menu to open it again.`,
      token: async ({ renew = false } = {}) => {
        const token = await deviceToken.accessToken({ renew });
        if (!token) throw Object.assign(new Error('signed out of tavya here'), { refused: true });
        return token;
      },
      onEvent: (event) => {
        if (event.type !== 'status' || browser !== own) return;
        log('tavya’s browser', event.status, event.detail || '');
        changed(event.status, event.detail ?? '');
      },
    });
    browser = own;
    try { await own.start(); } catch (error) {
      log('tavya’s browser', error.message);
      if (browser === own) { browser = null; changed('unavailable', error.message); }
    }
  }

  async function stop() {
    const running = browser;
    browser = null;
    if (running) await running.stop().catch((error) => log('tavya’s browser', error.message));
    changed('off');
  }

  function remember(on) {
    const id = account()?.id;
    if (!id) return;
    const next = saved();
    const accounts = { ...next.accounts };
    if (on) accounts[id] = true; else delete accounts[id];
    settings.set('tavyaBrowser', { ...next, accounts });
  }

  return {
    view,
    /** At start (and when the account's page is signed in): open again if it was on. The person's last choice stands
     *  across restarts, so a computer that comes back brings its browser back with it. */
    resume() { void start().catch((error) => log('tavya’s browser', error.message)); },
    async set({ enabled: on } = {}) {
      if (typeof on === 'boolean') remember(on);
      if (enabled()) await start(); else await stop();
      return view();
    },
    /** Woke from sleep, or the network came back: reconnect now rather than at the next check. */
    nudge() {
      if (browser && !browser.ended) browser.nudge();
      else if (enabled() && ['unavailable'].includes(state.status)) void start().catch(() => {});
    },
    /** A new device token was saved: an account that had none opens now. */
    signedIn() { if (enabled() && !(browser && !browser.ended)) void start().catch((error) => log('tavya’s browser', error.message)); },
    stop,
    /** Signed out of this account here (or it was removed): closed, and its switch forgotten. */
    async forget() { await stop(); remember(false); },
  };
}

/** The menu item's words: the switch, and why it is not open when it is not. */
function itemLabel(status, detail = '') {
  const plain = String(detail).replace(/`/g, '');
  const why = {
    offline: 'reconnecting',
    elsewhere: plain,
    unavailable: plain,
    ended: plain.replace(/^Stopped: /, '').replace(/\.$/, ''),
  }[status];
  return why ? `${ITEM} (${why})` : ITEM;
}

/**
 * One browser per account signed in.
 * @param {{ origin: string, settings: object, version: string, onChange: (slot: string, view: object) => void,
 *   packaged?: boolean, log?: Function, load?: () => Promise<object> }} options
 */
function createBrowsers({ origin, settings, version, onChange, packaged = false, log = () => {}, load = () => loadLauncher(packaged) }) {
  const browsers = new Map();
  return {
    ensure(slot, { deviceToken, account }) {
      if (!browsers.has(slot)) browsers.set(slot, createBrowser({ origin, settings, version, account, deviceToken, load, log,
        onChange: (view) => onChange(slot, view) }));
      return browsers.get(slot);
    },
    get: (slot) => browsers.get(slot) ?? null,
    async drop(slot) { const browser = browsers.get(slot); browsers.delete(slot); await browser?.forget(); },
    stopAll: () => Promise.all([...browsers.values()].map((browser) => browser.stop())),
    nudgeAll() { for (const browser of browsers.values()) browser.nudge(); },
    entries: () => [...browsers.entries()],
  };
}

/** The tray's one item: a checkbox for one account; for several, a submenu with one per account. */
function browserTrayItem(entries, toggle) {
  if (entries.length <= 1) {
    const [slot, view] = entries[0] ?? [null, { checked: false, label: ITEM }];
    return { label: view.label, type: 'checkbox', checked: !!view.checked, enabled: !!slot, click: (item) => toggle(slot, item.checked) };
  }
  return { label: ITEM, submenu: entries.map(([slot, view, name]) => ({
    label: view.label === ITEM ? name : `${name} ${view.label.slice(ITEM.length + 1)}`, type: 'checkbox', checked: !!view.checked,
    click: (item) => toggle(slot, item.checked) })) };
}

module.exports = { createBrowser, createBrowsers, browserTrayItem, itemLabel, ITEM, loadLauncher };
