// tavya's browser on a person's computer (wiki features/computer-browser): `tavya relay`
// starts a Chrome of its own here — a dedicated profile per tavya account, the person's to see, sign in
// to and close — and connects it to tavya as one more of that person's browsers (`/ws/browser`, the
// socket the tavya extension uses). Agents drive it with `person_browser {browser: "computer"}`.
//
// What crosses the network is the extension's own protocol (high-level commands), never the DevTools protocol:
// CDP stays on this computer, on the pipe this process holds to its Chrome (`--remote-debugging-pipe`),
// so no port is open, not even on loopback, and no other program here can drive it. The commands are
// the extension's (browser-extension/lib/commands.js and driver.js), so site checks, vault fills and
// receipts are the same code. It never asks the person anything: its own profile holds no identity of
// theirs to borrow (no `signedIn` check, and no single sign-on check). Unlike the extension it can work on pages Chrome forbids
// every extension to script (the Chrome Web Store and its developer console).
//
// Plain JavaScript, Node built-ins only: bundled into the tavya CLI (scripts/build-cli.mjs) and, the same
// source, into the desktop app (desktop/scripts/bundle-browser.cjs). Either opens it; only one at a time
// per account (§ Who holds it), and the other one says so and leaves it to the first.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cdp from '../../browser-extension/driver.js';
import { agentCommands, openedNote, refuse } from '../../browser-extension/lib/commands.js';
import { liveViews } from '../../browser-extension/lib/live-view.js';
import { raiseWindow } from './raise-window.mjs';
import { Transfers } from './transfers.mjs';

export const BROWSER_PROTOCOL = 'tavya-browser.v1';
/** tavya pings every 20 s: nothing heard for this long and the socket is dead (as the extension). */
const HEARD_WITHIN_MS = 50_000;
const OPEN_WITHIN_MS = 15_000;
const WINDOW_WITHIN_MS = 10_000;
const CHECK_MS = 10_000;
const RECEIPTS_KEPT = 50;
const LOG_KEPT = 300;
/** Commands that only read: tavya sends them again after a drop, so they need no receipt. */
const READS = new Set(['list_pages', 'take_snapshot', 'take_screenshot', 'list_console_messages', 'wait_for', 'receive_files']);
const BUSY_CODES = new Set([1001, 1012, 1013]);
/** Closed by tavya for good: signed out (4003), or a hello it refused. */
const ENDED_CODES = new Set([4001, 4003]);

// ── finding Chrome ──────────────────────────────────────────────────────────
/**
 * The browsers tried, in order, per platform: Chrome, then Chromium, then Edge (each a Chromium that
 * speaks CDP over a pipe). `TAVYA_BROWSER` (a path) comes first when set.
 */
export function browserCandidates(platform = process.platform, env = process.env, home = os.homedir()) {
  const own = env.TAVYA_BROWSER ? [env.TAVYA_BROWSER] : [];
  if (platform === 'darwin') {
    const apps = [['Google Chrome', 'Google Chrome'], ['Chromium', 'Chromium'], ['Microsoft Edge', 'Microsoft Edge']];
    return [...own, ...apps.flatMap(([app, bin]) => [`/Applications/${app}.app/Contents/MacOS/${bin}`, path.join(home, 'Applications', `${app}.app`, 'Contents', 'MacOS', bin)])];
  }
  if (platform === 'win32') {
    const bases = [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)']].filter(Boolean);
    const apps = [['Google', 'Chrome', 'chrome.exe'], ['Chromium', '', 'chrome.exe'], ['Microsoft', 'Edge', 'msedge.exe']];
    return [...own, ...apps.flatMap(([vendor, app, exe]) => bases.map((base) => path.win32.join(base, vendor, app, 'Application', exe)))];
  }
  const names = ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge-stable', 'microsoft-edge'];
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return [...own, ...names.flatMap((name) => dirs.map((dir) => path.join(dir, name))), '/snap/bin/chromium'];
}

/** The first browser there is, or undefined. */
export function findBrowser(platform = process.platform, env = process.env, exists = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } }) {
  return browserCandidates(platform, env).find((file) => exists(file));
}

/** Why tavya's browser cannot open on this computer now, or undefined: a Linux session with no screen to show it on. */
export function noDisplay(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return undefined;
  return env.DISPLAY || env.WAYLAND_DISPLAY ? undefined : 'no screen to show it on (no DISPLAY)';
}

/**
 * The tavya CLI's config directory (src/cli/config.ts configDir is this): `TAVYA_CONFIG_DIR`, else `tavya` under
 * %APPDATA% on Windows and `$XDG_CONFIG_HOME` (default ~/.config) elsewhere. The desktop app keeps tavya's browser
 * here too, so the CLI and the app open the same profile for an account.
 */
export function tavyaConfigDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.TAVYA_CONFIG_DIR) return env.TAVYA_CONFIG_DIR;
  const base = platform === 'win32' ? env.APPDATA ?? path.join(home, 'AppData', 'Roaming') : env.XDG_CONFIG_HOME ?? path.join(home, '.config');
  return path.join(base, 'tavya');
}

/** Its profile: one per tavya server and account, under the CLI's own config directory (never the person's own Chrome profile). */
export function profileDir(configDir, server, accountId) {
  const host = new URL(server).host.replace(/[^A-Za-z0-9.-]/g, '_');
  return path.join(configDir, 'browser', host, String(accountId).replace(/[^A-Za-z0-9_.-]/g, '_'));
}

/**
 * How it starts Chrome: its own profile, CDP on a pipe (fds 3 and 4) and nowhere else. Chrome 136+
 * refuses remote debugging on the default profile; a profile of its own is also what keeps the person's
 * everyday browser out of it.
 *
 * It must look to sites like the ordinary Chrome it is: Google's sign-in answers /v3/signin/rejected ("This browser
 * or app may not be secure") to a browser whose `navigator.webdriver` is true, whoever types, the agent or the
 * person in that window. So no `--enable-automation`, and `--disable-blink-features=AutomationControlled`, because
 * `--remote-debugging-pipe` on its own turns AutomationControlled on (`--remote-debugging-port=0` does too), and it
 * did: tavya-error 4bfde3fb1a535f1c. Nothing else turns it off: `Emulation.setAutomationOverride` can only turn
 * `navigator.webdriver` on (Blink's Navigator::webdriver), and `--disable-features=AutomationControlled` is not read.
 *
 * Chrome warns about that flag ("You are using an unsupported command-line flag … Stability and security will
 * suffer.") in a bar on the first tab of the window it opens at startup, never on a window opened later. So it
 * opens no window (`--no-startup-window`; the pipe keeps it running until `Browser.close`), and windowArgs() opens
 * it. Not `--test-type` here: it would hide the bar, but it also keeps Chrome's Google voices out of
 * `speechSynthesis.getVoices()` (none instead of 19), which any site can see.
 */
export function chromeArgs(profile) {
  return [`--user-data-dir=${profile}`, '--remote-debugging-pipe', '--disable-blink-features=AutomationControlled',
    '--no-startup-window', '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
    // A window behind others still paints, so Show tab's live view (on the person's phone) pictures it (Windows and macOS
    // stop painting covered windows otherwise). Pages see nothing of it but a page that stays "visible".
    '--disable-backgrounding-occluded-windows'];
}

/**
 * Its window, so the person sees which one is tavya's (its title, e.g. "tavya — Abhimanyu"): Chrome started again on
 * the same profile hands these arguments to the Chrome already running it and exits, as when another app opens a link
 * in it. That Chrome opens the window as a startup window, the only kind a title can be given (`--window-name`). Its
 * startup bars (the flag warning above among them) are skipped for a launch that says `--test-type`, read from this
 * launch's arguments only: the running Chrome itself never has the switch, so nothing else of it changes.
 * CDP opens a window instead (with no title) if this one does not come.
 */
/**
 * The title to raise and name tavya's window by (Show tab): its own (`tavya — <account>`) when windowArgs' launch gave
 * it one (`titled`); else Chrome's, which is the active tab's (`<page title> - Chromium`), and reveal has just made the
 * task's tab active, so its page title starts it. Undefined (only a raise by process, none by title) when it has none.
 */
export function windowTitle({ titled, title, pageTitle }) {
  if (titled) return title ?? 'tavya';
  const text = String(pageTitle ?? '').trim();
  return text && text !== 'about:blank' ? text.slice(0, 100) : undefined;
}

export function windowArgs(profile, title) {
  return [`--user-data-dir=${profile}`, `--window-name=${title}`, '--test-type', 'about:blank'];
}

// ── who holds it ────────────────────────────────────────────────────────────
// One program at a time runs an account's browser: `tavya relay` or the desktop app. The first writes
// `tavya-holder.json` into the profile ({app, pid, host, since}) and keeps it until it stops; another finds it
// held, says so ("open in the tavya app") and waits, taking over once the first is gone. Chrome's own lock is
// checked too (a CLI before 1.10 wrote no holder file): starting a second Chrome on a profile in use would only
// open a window in the first one.
const HOLDER = 'tavya-holder.json';
/** How often a browser held elsewhere looks again. */
export const HELD_RECHECK_MS = 5_000;

/** Whether a process is running here (a process of another user counts: EPERM). */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** Chrome's own singleton lock on the profile: held by a live Chrome (any program's). */
export function chromeHolds(profile, platform = process.platform) {
  if (platform === 'win32') {
    // Chrome keeps `lockfile` open with no sharing while it runs.
    const file = path.join(profile, 'lockfile');
    if (!fs.existsSync(file)) return false;
    try { fs.closeSync(fs.openSync(file, 'r+')); return false; } catch (error) { return ['EBUSY', 'EPERM', 'EACCES'].includes(error?.code); }
  }
  let target;
  try { target = fs.readlinkSync(path.join(profile, 'SingletonLock')); } catch { return false; }
  // `<host>-<pid>`: another host's (a shared home) is taken as held.
  const at = target.lastIndexOf('-');
  const host = target.slice(0, at);
  return host !== os.hostname() || alive(Number(target.slice(at + 1)));
}

/** Who holds the profile now, if another live program does ({app, pid, host, since}); undefined when it is free. */
export function profileHolder(profile, self = process.pid) {
  let holder;
  try { holder = JSON.parse(fs.readFileSync(path.join(profile, HOLDER), 'utf8')); } catch { holder = undefined; }
  if (holder && holder.pid !== self && (holder.host !== os.hostname() || alive(holder.pid))) return holder;
  if (chromeHolds(profile)) return { app: holder && holder.pid !== self ? holder.app : undefined };
  return undefined;
}

/**
 * Take the profile for this program (`app`: cli | desktop). Returns `{held: holder}` when another live program has
 * it, else `{release}` (called when it stops). Exclusive create, so two programs starting at once never both win.
 */
export function holdProfile(profile, app) {
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const file = path.join(profile, HOLDER);
  const read = () => { try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const seen = read();
    const held = profileHolder(profile);
    if (held) return { held };
    // Free: a stale file (its program gone) is removed first, only if it is still the one judged (never one another
    // program has just written: the exclusive create below then fails and it is read again).
    if (seen !== undefined && read() === seen) { try { fs.rmSync(file, { force: true }); } catch {} }
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); } catch (error) { if (error?.code === 'EEXIST') continue; throw error; }
    const mine = { app, pid: process.pid, host: os.hostname(), since: Date.now() };
    fs.writeSync(fd, JSON.stringify(mine));
    fs.closeSync(fd);
    const release = () => {
      try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.rmSync(file, { force: true }); } catch {}
      process.off('exit', release);
    };
    // A program that exits without stopping it (Ctrl-C twice, a crash) frees it too; one killed is judged by its pid.
    process.on('exit', release);
    return { release };
  }
  return { held: profileHolder(profile) ?? {} };
}

/** Which program holds it, in the person's words. */
export function holderName(holder) {
  return holder?.app === 'desktop' ? 'the tavya app' : holder?.app === 'cli' ? '`tavya relay`' : 'another program';
}

// ── CDP over the pipe ───────────────────────────────────────────────────────
/** One Chrome's DevTools connection: JSON messages separated by NUL, on the child's fds 3 (to it) and 4 (from it). */
class PipeConnection {
  constructor(write, read) {
    this.write = write;
    this.next = 1;
    this.waiting = new Map();
    this.listeners = new Set();
    this.closed = false;
    let buffer = '';
    read.setEncoding('utf8');
    read.on('data', (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(raw); } catch { continue; }
        if (message.id !== undefined && this.waiting.has(message.id)) {
          const { resolve, reject } = this.waiting.get(message.id);
          this.waiting.delete(message.id);
          if (message.error) reject(new Error(message.error.message ?? 'CDP error')); else resolve(message.result ?? {});
        } else if (message.method) for (const listener of this.listeners) listener(message);
      }
    });
    const end = () => this.close();
    read.on('end', end);
    read.on('error', end);
    write.on('error', end);
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('The browser closed'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.write.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.waiting.values()) reject(new Error('The browser closed'));
    this.waiting.clear();
    try { this.write.end(); } catch {}
  }
}

// One debugger for the driver (src: browser-extension/driver.js), for every tavya browser this process runs
// (one per account): tab ids are unique across them, and each knows its browser and its CDP session.
// Set on the driver when a browser launches, never at import: importing this module (the CLI's config does,
// for tavyaConfigDir) must leave the shared driver as it was.
const routes = new Map();
let nextTab = 1;
const relayDebugger = {
  async attach({ tabId }) {
    const tab = routes.get(tabId);
    if (!tab) throw new Error('No such tab');
    if (tab.sessionId) throw new Error('Already attached');
    const { sessionId } = await tab.browser.cdp.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    tab.sessionId = sessionId;
    tab.browser.sessions.set(sessionId, tabId);
  },
  async detach({ tabId }) {
    const tab = routes.get(tabId);
    if (!tab?.sessionId) return;
    const { sessionId } = tab;
    tab.sessionId = undefined;
    tab.browser.forgetSessions(tabId);
    await tab.browser.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  },
  /** To the tab, or (`sessionId`) to one of its other sites' frames: only a session of that very tab. */
  async sendCommand({ tabId, sessionId }, method, params) {
    const tab = routes.get(tabId);
    if (!tab?.sessionId) throw new Error('Not attached to the tab');
    if (sessionId && tab.browser.sessions.get(sessionId) !== tabId) throw new Error('No such frame in the tab');
    return tab.browser.cdp.send(method, params, sessionId ?? tab.sessionId);
  },
};

// ── the browser ─────────────────────────────────────────────────────────────
/**
 * tavya's browser for one account: started by start(), connected to tavya until stop() or the person
 * closes it. `token({renew})` gives the account's access token (the relay's own sign-in);
 * `onEvent` hears its status ({type: 'status', status: opening|online|offline|closed|unavailable|ended,
 * detail}) and what agents did ({type: 'action', task, site, action, outcome}).
 */
export class LocalBrowser {
  constructor(options) {
    this.options = options;
    this.server = options.server.replace(/\/+$/, '');
    this.sessions = new Map();
    /** Every page (tab) open in it, the person's too: none left means its windows were closed. */
    this.pageTargets = new Set();
    this.tasks = new Map();
    this.receipts = new Map();
    this.running = new Map();
    this.log = [];
    this.settings = { policy: { otherSites: 'allow' }, consoleHosts: [], server: this.server };
    this.stopped = false;
    this.ended = false;
    this.retryMs = 1000;
    this.lastHeard = 0;
    // Large uploads, received here before a page gets them (transfers.mjs): a folder beside the profile, this relay's alone.
    this.transfers = new Transfers({ dir: options.uploads ?? `${options.profile}-uploads`, server: this.server, token: (asked) => options.token(asked),
      onEvent: (event) => options.onEvent?.(event), onReceived: (file) => this.received(file) });
    /** Files that arrived while tavya was out of reach: said once it is back. */
    this.unsaid = [];
    this.commands = agentCommands({
      cdp,
      settings: async () => this.settings,
      stopped: async () => this.stopped,
      record: async (entry) => this.record(entry),
      pages: {
        open: (task) => this.openPage(task),
        get: (task, pageId) => this.page(task, pageId),
        list: async (task) => this.pagesOf(task.id).map(([tabId, tab]) => ({ tabId, pageId: tab.pageId, selected: this.tasks.get(task.id)?.selected === tab.pageId })),
        close: async (tabId) => {
          const tab = routes.get(tabId);
          await cdp.detach(tabId);
          // Its window's last tab: a blank one is left, so an agent never closes the window (which says the person closed it).
          if (tab && this.pageTargets.size <= 1) await this.cdp.send('Target.createTarget', { url: 'about:blank', background: true }).catch(() => {});
          if (tab) await this.cdp.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
          this.forget(tabId);
        },
      },
      taskOf: async (tabId) => routes.get(tabId)?.taskId,
      files: { receive: (files, asked) => this.transfers.receive(files, asked), path: (file, asked) => this.transfers.path(file, asked) },
    });
    // Show tab's live view, driven by its person (browser-extension/lib/live-view.js): frames to tavya, their input to the tab.
    this.views = liveViews({ cdp, pages: { get: (task, pageId) => this.page(task, pageId), show: (tabId) => cdp.send(tabId, 'Page.bringToFront').catch(() => {}),
      unhide: async (tabId) => { const tab = routes.get(tabId); if (tab) await this.restore(tab.targetId); } },
    post: (message) => { if (this.live()) this.send(this.socket, message); } });
  }

  /** Is a large upload arriving here, or one a page may still be sending (given to an open tab within the hour)? */
  busy() { return this.transfers.busy(); }

  /** A large file arrived whole: tavya hears it (a task waiting on it goes on, and its staged copy is deleted). */
  received(file) {
    const said = { type: 'received', file: { upload: file.upload, sha256: file.sha256 } };
    if (this.live()) this.send(this.socket, said); else this.unsaid.push(said);
  }

  status(status, detail) {
    this.state = status;
    this.options.onEvent?.({ type: 'status', status, ...(detail ? { detail } : {}) });
  }

  /**
   * Open Chrome and connect it to tavya. Resolves once Chrome answers (or throws why it cannot open). When another
   * program has this account's browser open (§ Who holds it), it resolves at once with status `elsewhere` and takes
   * over by itself once that program stops.
   */
  async start() {
    const { chrome = findBrowser(), profile } = this.options;
    if (!chrome) throw new Error('no Chrome, Chromium or Edge found (set TAVYA_BROWSER to one)');
    if (this.ended) return;
    const hold = holdProfile(profile, this.options.app ?? 'cli');
    if (hold.held) { this.heldElsewhere(hold.held); return; }
    this.releaseProfile = hold.release;
    // Received files a relay that crashed left behind: gone (the profile is this program's now).
    await this.transfers.clear();
    try { await this.launch(chrome); } catch (error) {
      try { this.child?.kill(); } catch {}
      this.cdp?.close();
      this.child = this.cdp = undefined;
      this.releaseProfile?.();
      this.releaseProfile = undefined;
      throw error;
    }
  }

  /** Another program has it: said once per change, and looked at again until it is free (then opened here). */
  heldElsewhere(holder) {
    const said = `${holder.app ?? ''}:${holder.closed ? 'closed' : 'open'}`;
    if (this.heldSaid !== said) {
      this.heldSaid = said;
      this.holder = holder;
      this.status('elsewhere', holder.closed ? `closed in ${holderName(holder)}` : `open in ${holderName(holder)}`);
    }
    clearTimeout(this.heldTimer);
    this.heldTimer = setTimeout(() => { this.heldTimer = undefined; void this.recheckHeld(); }, HELD_RECHECK_MS);
    this.heldTimer.unref?.();
  }

  async recheckHeld() {
    if (this.ended || this.child) return;
    try { await this.start(); } catch (error) {
      this.status('unavailable', String(error?.message ?? error));
    }
  }

  async launch(chrome) {
    cdp.useDebugger(relayDebugger);
    const { profile, title = 'tavya' } = this.options;
    this.heldSaid = undefined;
    this.holder = undefined;
    this.deviceId = deviceIdOf(profile);
    this.status('opening');
    const child = spawn(chrome, chromeArgs(profile), { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: false });
    this.child = child;
    child.stderr.on('data', () => {});
    child.on('error', () => {});
    this.cdp = new PipeConnection(child.stdio[3], child.stdio[4]);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    void exited.then(() => this.closedByChrome());
    const version = await Promise.race([this.cdp.send('Browser.getVersion'), exited.then(() => { throw new Error(this.alreadyOpenText()); }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Chrome did not answer within 30 s')), 30_000).unref())]);
    this.label = `${browserName(chrome)} ${String(version.product ?? '').split('/')[1]?.split('.')[0] ?? ''} on ${osName()}`.replace(/\s+/g, ' ');
    this.cdp.listeners.add((message) => this.onCdp(message));
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    await this.cdp.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true }).catch(() => {});
    await this.openWindow(chrome, profile, title);
    void this.connect();
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  /** Its window (windowArgs): Chrome's own, with its title; one CDP opens if that one has not come within 10 s. */
  async openWindow(chrome, profile, title) {
    const launcher = spawn(chrome, windowArgs(profile, title), { stdio: 'ignore', detached: false });
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => done(false), WINDOW_WITHIN_MS);
      const listener = (message) => { if (message.method === 'Target.targetCreated' && message.params.targetInfo?.type === 'page') done(true); };
      const done = (yes) => { clearTimeout(timer); this.cdp.listeners.delete(listener); resolve(yes); };
      this.cdp.listeners.add(listener);
      launcher.on('error', () => done(false));
      launcher.on('exit', (code) => { if (code) done(false); });
    });
    if (launcher.exitCode === null) { try { launcher.kill(); } catch {} }
    this.titled = opened;
    if (!opened && !this.pageTargets.size) await this.cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  }

  alreadyOpenText() {
    return 'Chrome closed at once: tavya’s browser for this account is probably open already (another `tavya relay`, or the tavya app). Close it, then try again.';
  }

  /** Stop: the socket closes, and Chrome with it. Resolves once Chrome has exited (at most 10 s), so its profile is
   *  written and no longer held: a relay started right after opens it again. */
  async stop() {
    this.ended = true;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.heldTimer);
    if (this.socket) { try { this.socket.close(1000, 'stopped'); } catch {} this.socket = undefined; }
    const child = this.child;
    const exited = child && child.exitCode === null && child.signalCode === null ? new Promise((resolve) => child.once('exit', resolve)) : undefined;
    if (this.cdp && !this.cdp.closed) await Promise.race([this.cdp.send('Browser.close').catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2000))]);
    this.cdp?.close();
    for (const [tabId, tab] of routes) if (tab.browser === this) { routes.delete(tabId); cdp.tabs.delete(tabId); }
    if (exited) {
      const waited = new Promise((resolve) => setTimeout(resolve, 10_000).unref?.());
      if (await Promise.race([exited.then(() => true), waited.then(() => false)]) === false) { try { child.kill('SIGKILL'); } catch {} }
    }
    // Its received files go with it, once Chrome no longer reads them (only the program holding the profile owns their folder).
    if (this.releaseProfile) await this.transfers.stop(); else this.transfers.stopped = true;
    this.releaseProfile?.();
    this.releaseProfile = undefined;
  }

  /**
   * The computer woke from sleep or its network came back: look at the connection now instead of at the next
   * check, and reconnect at once if it is gone (the backoff starts again from 1 s). A browser held elsewhere looks
   * whether it is free.
   */
  nudge() {
    if (this.ended) return;
    if (this.heldTimer) { clearTimeout(this.heldTimer); this.heldTimer = undefined; void this.recheckHeld(); return; }
    if (!this.cdp) return;
    this.transfers.nudge();
    this.retryMs = 1000;
    const ws = this.socket;
    if (!ws) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      void this.connect();
      return;
    }
    this.check();
    if (this.socket === ws && ws.readyState === 1) this.send(ws, { type: 'ping' });
  }

  /** Chrome went away: the person closed it (or it crashed). Agents can no longer use it until the relay starts it again. */
  closedByChrome() {
    for (const [tabId, tab] of routes) if (tab.browser === this) { routes.delete(tabId); cdp.tabs.delete(tabId); }
    // A Chrome that never answered: start() says why it could not open.
    if (this.ended || !this.label) return;
    this.ended = true;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
    void this.transfers.stop();
    if (this.socket) { try { this.socket.close(1000, 'closed by the person'); } catch {} this.socket = undefined; }
    this.cdp?.close();
    // Still this program's until it stops (another one would open it again at once): marked closed for it to say.
    markClosed(this.options.profile);
    this.status('closed', this.options.closedText ?? 'You closed tavya’s browser: agents can’t use it until `tavya relay` starts it again.');
  }

  // ── tabs ──
  pagesOf(taskId) { return [...routes].filter(([, tab]) => tab.browser === this && tab.taskId === taskId); }

  forget(tabId) {
    const tab = routes.get(tabId);
    this.views?.tabGone(tabId);
    routes.delete(tabId);
    cdp.tabs.delete(tabId);
    // A received file given to this tab only: the page that would read it is gone.
    this.transfers.released(tabId);
    // tavya stops offering to show it (Show tab).
    if (tab && this.live()) this.send(this.socket, { type: 'page-closed', taskId: tab.taskId, pageId: tab.pageId });
  }

  /**
   * Show tab (wiki features/browser-extension § Show tab): the person asked from tavya to see a task's page: its
   * window comes to the front (un-minimized) and the tab is made active. `pageId` absent: the page it used last.
   */
  async reveal(taskId, pageId) {
    const mine = this.pagesOf(taskId);
    const wanted = pageId ?? this.tasks.get(taskId)?.selected;
    const found = mine.find(([, tab]) => tab.pageId === Number(wanted)) ?? (pageId === undefined ? mine[0] : undefined);
    if (!found) throw refuse('That tab was closed.', { code: 'no_page' });
    const [, tab] = found;
    await this.restore(tab.targetId);
    await this.cdp.send('Target.activateTarget', { targetId: tab.targetId });
    // Chrome activates the tab, but on Linux (Wayland above all) no program may raise its own window: the window is
    // raised by what this desktop offers, when it offers anything (raise-window.mjs); else tavya names the window.
    const pageTitle = this.titled ? undefined
      : (await this.cdp.send('Target.getTargetInfo', { targetId: tab.targetId }).catch(() => undefined))?.targetInfo?.title;
    const window = windowTitle({ titled: this.titled, title: this.options.title, pageTitle });
    const { raised } = await (this.options.raise ?? raiseWindow)({ title: window, pid: this.child?.pid }).catch(() => ({ raised: false }));
    this.record({ taskId, num: this.tasks.get(taskId)?.num, action: 'show_tab', outcome: 'done' });
    return { page_id: tab.pageId, raised: !!raised, window };
  }

  /** A target's window un-minimised (Chrome paints nothing in a minimised one). */
  async restore(targetId) {
    const shown = await this.cdp.send('Browser.getWindowForTarget', { targetId }).catch(() => undefined);
    if (shown?.bounds?.windowState === 'minimized') await this.cdp.send('Browser.setWindowBounds', { windowId: shown.windowId, bounds: { windowState: 'normal' } }).catch(() => {});
  }

  /**
   * A new tab of the task's, behind the one its window shows: opening it never brings tavya's window in front of the
   * person's (a foreground tab would, and the mouse press of a click in the tab a window shows activates that window,
   * on Linux at least). Agents work there as in a focused window all the same (driver.js § A focused window), and the
   * person sees it with Show tab, or by picking its tab.
   */
  async openPage(task) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank', background: true });
    const tabId = this.adopt(targetId, task);
    await cdp.attach(tabId);
    return { tabId, pageId: routes.get(tabId).pageId };
  }

  /** A page target becomes the task's next page. */
  adopt(targetId, task) {
    const entry = this.tasks.get(task.id) ?? { next: 1 };
    entry.num = task.num ?? entry.num;
    entry.title = task.title ?? entry.title;
    this.tasks.set(task.id, entry);
    const pageId = entry.next++;
    entry.selected = pageId;
    const tabId = nextTab++;
    routes.set(tabId, { browser: this, targetId, taskId: task.id, pageId });
    return tabId;
  }

  async page(task, pageId) {
    const wanted = pageId ?? this.tasks.get(task.id)?.selected;
    const found = this.pagesOf(task.id).find(([, tab]) => tab.pageId === Number(wanted));
    if (!found) throw refuse(wanted === undefined ? 'This task has no page open in the browser: open one with new_page.' : `No page ${wanted} of this task (closed?). list_pages shows its pages.`, { code: 'no_page' });
    const [tabId] = found;
    this.tasks.get(task.id).selected = Number(wanted);
    const entry = await cdp.attach(tabId);
    entry.lastAt = Date.now();
    return { tabId, pageId: Number(wanted) };
  }

  /** A tab's sessions (its own and its other sites' frames') are gone. */
  forgetSessions(tabId) {
    for (const [sessionId, owner] of this.sessions) if (owner === tabId) this.sessions.delete(sessionId);
  }

  onCdp(message) {
    if (message.sessionId) {
      const tabId = this.sessions.get(message.sessionId);
      if (tabId === undefined) return;
      // Another site's frame in the tab (its own process: driver.js § Other sites' frames) attached under this session,
      // flat: its events come with its own session id, and are the tab's.
      if (message.method === 'Target.attachedToTarget' && message.params?.sessionId) this.sessions.set(message.params.sessionId, tabId);
      else if (message.method === 'Target.detachedFromTarget' && message.params?.sessionId) this.sessions.delete(message.params.sessionId);
      const own = routes.get(tabId)?.sessionId === message.sessionId;
      this.commands.onEvent(tabId, message.method, message.params ?? {}, own ? undefined : message.sessionId);
      this.views.onEvent(tabId, message.method, message.params ?? {}, own ? undefined : message.sessionId);
      return;
    }
    if (message.method === 'Target.targetCreated' && message.params.targetInfo?.type === 'page') this.pageTargets.add(message.params.targetInfo.targetId);
    if (message.method === 'Target.targetDestroyed') {
      for (const [tabId, tab] of routes) if (tab.browser === this && tab.targetId === message.params.targetId) this.forget(tabId);
      // The person closed its last window: it quits (Chrome started with no window of its own stays up for its pipe).
      if (this.pageTargets.delete(message.params.targetId) && !this.pageTargets.size && !this.ended) void this.cdp.send('Browser.close').catch(() => {});
    } else if (message.method === 'Target.detachedFromTarget') {
      const tabId = this.sessions.get(message.params.sessionId);
      this.sessions.delete(message.params.sessionId);
      if (tabId !== undefined) this.forgetSessions(tabId);
      const tab = routes.get(tabId);
      if (tab) tab.sessionId = undefined;
      const entry = cdp.tabs.get(tabId);
      if (entry) entry.attached = false;
    } else if (message.method === 'Target.targetCreated' && message.params.targetInfo?.type === 'page' && message.params.targetInfo.openerId) {
      void this.openedByPage(message.params.targetInfo).catch(() => {});
    }
  }

  /**
   * A tab or window an agent's page opened itself (a link to a new tab, window.open; from a frame of the page too, such
   * as a payment form's "Verify it's you" window) is that task's too, and the page's next answer says which page it is;
   * one the person opens stays theirs. Chrome names the page as the opener (`openerId`) whichever of its frames opened it.
   */
  async openedByPage(info) {
    const opener = [...routes].find(([, tab]) => tab.browser === this && tab.targetId === info.openerId);
    if (!opener) return;
    const [openerTab, { taskId }] = opener;
    const entry = cdp.state(openerTab);
    const fresh = () => entry.openedAt !== undefined && Date.now() - entry.openedAt < 5000;
    if (!fresh() && entry.attached) await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      entry.openWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
    if (!fresh()) return;
    entry.openedAt = undefined;
    const task = { id: taskId, ...this.tasks.get(taskId) };
    const selected = this.tasks.get(taskId)?.selected;
    const tabId = this.adopt(info.targetId, task);
    // Opening it does not make it the task's current page (as in the extension).
    if (selected !== undefined) this.tasks.get(taskId).selected = selected;
    entry.notes.push(openedNote(routes.get(tabId).pageId, info.url));
    await cdp.attach(tabId);
    cdp.state(tabId).lastAt = Date.now();
  }

  record(entry) {
    this.log.unshift({ ts: Date.now(), ...entry });
    this.log.length = Math.min(this.log.length, LOG_KEPT);
    if (entry.action) this.options.onEvent?.({ type: 'action', task: { id: entry.taskId, num: entry.num }, site: entry.site ?? '', action: entry.action,
      outcome: entry.outcome ?? '', ...(entry.kind ? { kind: entry.kind } : {}) });
  }

  // ── the connection to tavya (the extension's protocol) ──
  live() { return this.socket?.readyState === 1 && Date.now() - this.lastHeard <= HEARD_WITHIN_MS; }

  async connect(renew = false) {
    if (this.ended || this.connecting || (this.socket && this.socket.readyState <= 1)) return;
    this.connecting = true;
    try {
      let token;
      try { token = await this.options.token({ renew }); } catch (error) {
        if (error?.refused) { this.end(`Stopped: ${error.message ?? 'its sign-in ended'}`); return; }
        this.status('offline', 'tavya is out of reach');
        return this.retry();
      }
      if (this.ended) return;
      const url = `${this.server.replace(/^http/, 'ws')}/ws/browser`;
      const ws = new WebSocket(url, [BROWSER_PROTOCOL, token]);
      ws.startedAt = Date.now();
      this.socket = ws;
      ws.onopen = () => {
        this.lastHeard = Date.now();
        this.send(ws, { type: 'hello', device: { id: this.deviceId, browser: this.label, version: this.options.version ?? '' }, stopped: false,
          policy: { free: 1 }, capabilities: { credentials: 1, receipts: 1, reveal: 1, ordinary: 1, files: 1, transfers: 1, selects: 1, drive: 1, focused: 1, characters: 1 },
          pages: [...routes.values()].filter((tab) => tab.browser === this).map(({ taskId, pageId }) => ({ taskId, pageId })) });
      };
      ws.onmessage = (event) => {
        this.lastHeard = Date.now();
        if (this.retryMs !== 1000) this.retryMs = 1000;
        void this.onMessage(ws, event.data).catch(() => {});
      };
      ws.onclose = (event) => {
        if (this.socket !== ws) return;
        this.socket = undefined;
        // Its live views were tavya's to show: they end with the socket (tavya starts them again on the next).
        void this.views.stopAll();
        if (this.ended) return;
        // Signed out from tavya (Profile → app sign-ins), or its sign-in refused: said, and not tried again with the same sign-in.
        if (ENDED_CODES.has(event.code)) { this.end(`Stopped: ${event.reason || 'signed out of tavya'}.`); return; }
        if (BUSY_CODES.has(event.code)) this.retryMs = Math.max(this.retryMs, 8000);
        this.status('offline', event.code === 1000 ? 'closed' : `connection lost (${event.code})`);
        // A socket refused before it opened may be an expired token: renewed once on the next try.
        this.retry(!this.lastHeard || this.lastHeard < ws.startedAt);
      };
      ws.onerror = () => {};
    } finally { this.connecting = false; }
  }

  end(why) {
    if (this.ended) return;
    this.status('ended', why);
    void this.stop();
  }

  retry(renew = false) {
    clearTimeout(this.retryTimer);
    if (this.ended) return;
    const wait = 500 + Math.random() * (this.retryMs - 500);
    this.retryMs = Math.min(this.retryMs * 2, 60_000);
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.connect(renew); }, wait);
    this.retryTimer.unref?.();
  }

  /** The heartbeat: a socket silent past HEARD_WITHIN_MS, or still opening past OPEN_WITHIN_MS, is dead. */
  check() {
    const ws = this.socket;
    if (this.ended) return;
    if (!ws) { if (!this.retryTimer && !this.connecting) void this.connect(); return; }
    const dead = (ws.readyState === 0 && Date.now() - ws.startedAt > OPEN_WITHIN_MS) || (ws.readyState === 1 && Date.now() - this.lastHeard > HEARD_WITHIN_MS);
    if (!dead) return;
    this.socket = undefined;
    void this.views.stopAll();
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(4000, 'no heartbeat'); } catch {}
    this.status('offline', 'no answer from tavya');
    this.retry();
  }

  send(ws, message) { if (ws.readyState === 1) ws.send(JSON.stringify(message)); }

  async onMessage(ws, data) {
    let message;
    try { message = JSON.parse(String(data)); } catch { return; }
    if (message.type === 'ping') return this.send(ws, { type: 'pong' });
    if (message.type === 'pong' || message.type === 'response') return;
    if (message.type === 'result-of') return this.send(ws, { type: 'result', id: message.id, ok: true, data: await this.receiptOf(String(message.of ?? '')) });
    if (message.type === 'welcome' || message.type === 'policy') {
      if (message.type === 'welcome') {
        this.user = message.user ?? this.user;
        this.status('online');
        for (const said of this.unsaid.splice(0)) this.send(ws, said);
      }
      // Agents act freely here and nothing asks: only blocked sites (tavya itself, one the person blocked) stay out.
      const policy = { ...message.policy, identity: undefined, otherSites: 'allow' };
      this.settings = { policy, consoleHosts: message.consoleHosts ?? this.settings.consoleHosts, server: this.server };
      this.stopped = !!message.policy?.stopped;
      if (message.policy?.policyVersion !== undefined) this.send(ws, { type: 'policy-ack', version: message.policy.policyVersion });
      // A tab held on its way to a site open to agents now goes on (lib/commands.js resumeHeld).
      void this.commands?.resumeHeld().catch(() => {});
      return;
    }
    if (message.type === 'reveal') {
      // The person's own Show tab in tavya (never an agent's command).
      let answer;
      try { answer = { type: 'result', id: message.id, ok: true, data: await this.reveal(String(message.task?.id ?? ''), message.page_id ?? undefined) }; }
      catch (error) { answer = { type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), ...error?.extra }; }
      return this.send(ws, answer);
    }
    // Show tab's live view (its person's own look and input, never an agent's command: no receipt, nothing logged).
    if (message.type === 'view-start') {
      let answer;
      try { answer = { type: 'result', id: message.id, ok: true, data: await this.views.start(message) }; }
      catch (error) { answer = { type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), ...error?.extra }; }
      return this.send(ws, answer);
    }
    if (message.type === 'view-input') return this.views.input(String(message.view ?? ''), message.events);
    if (message.type === 'view-ack') return this.views.ack(String(message.view ?? ''), Number(message.seq));
    if (message.type === 'view-stop') return this.views.stop(String(message.view ?? ''));
    if (message.type === 'command') {
      const kept = typeof message.id === 'string' && !READS.has(message.name) && message.task?.id;
      if (kept) this.keepReceipt(message.id, { state: 'running' });
      let answer;
      try {
        answer = { type: 'result', id: message.id, ok: true, data: await this.commands.run(message) };
      } catch (error) {
        answer = { type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), ...error?.extra };
      }
      if (kept) this.keepReceipt(message.id, { state: 'done', answer });
      // On the socket it came on: if that one died meanwhile, tavya asks the one that is back (`result-of`).
      this.send(ws, answer);
    }
  }

  // Receipts (wiki features/person-devices § 3): what each command that acts did, so tavya never sends a click twice after a drop.
  keepReceipt(id, receipt) {
    if (receipt.state === 'running') { let done; this.running.set(id, { promise: new Promise((resolve) => { done = resolve; }), done }); }
    else { this.running.get(id)?.done(); this.running.delete(id); }
    this.receipts.set(id, { ...receipt, at: Date.now() });
    for (const old of [...this.receipts.keys()].slice(0, Math.max(0, this.receipts.size - RECEIPTS_KEPT))) this.receipts.delete(old);
  }

  async receiptOf(id) {
    if (this.running.has(id)) await this.running.get(id).promise;
    const receipt = this.receipts.get(id);
    if (receipt?.state === 'done') return { receipt: 'done', answer: receipt.answer };
    return { receipt: receipt ? 'interrupted' : 'unknown' };
  }
}

/** The person closed it: the holder file says so (another program waiting on it says "closed in …"). */
function markClosed(profile) {
  const file = path.join(profile, HOLDER);
  try {
    const holder = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (holder.pid === process.pid) fs.writeFileSync(file, JSON.stringify({ ...holder, closed: true }), { mode: 0o600 });
  } catch {}
}

/** A stable id for this profile (tavya knows a browser that comes back as the same one). */
function deviceIdOf(profile) {
  const file = path.join(profile, 'tavya-device.json');
  try { const id = JSON.parse(fs.readFileSync(file, 'utf8')).id; if (typeof id === 'string' && id) return id; } catch {}
  const id = crypto.randomUUID();
  try { fs.writeFileSync(file, JSON.stringify({ id }), { mode: 0o600 }); } catch {}
  return id;
}

/** Chrome, Chromium or Edge, by the program started. */
export function browserName(file) {
  const name = path.basename(String(file)).toLowerCase();
  return /edge/.test(name) ? 'Edge' : /chromium/.test(String(file).toLowerCase()) ? 'Chromium' : 'Chrome';
}

function osName() {
  return { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] ?? process.platform;
}
