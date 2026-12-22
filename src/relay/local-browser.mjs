// tavya's browser on a person's computer (wiki features/computer-browser): `tavya relay`
// starts a Chrome of its own here — a dedicated profile per tavya account, the person's to see, sign in
// to and close — and connects it to tavya as one more of that person's browsers (`/ws/browser`, the
// socket the tavya extension uses). Agents drive it with `person_browser {browser: "computer"}`.
//
// What crosses the network is the extension's own protocol (high-level commands, each judged by tavya's
// decide() against the person's Autonomy table before and after it runs), never the DevTools protocol:
// CDP stays on this computer, on the pipe this process holds to its Chrome (`--remote-debugging-pipe`),
// so no port is open, not even on loopback, and no other program here can drive it. The commands are
// the extension's (browser-extension/lib/commands.js and driver.js), so classification, site checks,
// vault fills and receipts are the same code. Unlike the extension it can work on pages Chrome forbids
// every extension to script (the Chrome Web Store and its developer console).
//
// Plain JavaScript, Node built-ins only: bundled into the tavya CLI (scripts/build-cli.mjs).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cdp from '../../browser-extension/driver.js';
import { agentCommands, refuse } from '../../browser-extension/lib/commands.js';
import sites from '../../browser-extension/lib/sites.json' with { type: 'json' };

export const BROWSER_PROTOCOL = 'tavya-browser.v1';
/** tavya pings every 20 s: nothing heard for this long and the socket is dead (as the extension). */
const HEARD_WITHIN_MS = 50_000;
const OPEN_WITHIN_MS = 15_000;
const CHECK_MS = 10_000;
const RECEIPTS_KEPT = 50;
const LOG_KEPT = 300;
/** Commands that only read: tavya sends them again after a drop, so they need no receipt. */
const READS = new Set(['list_pages', 'take_snapshot', 'take_screenshot', 'list_console_messages', 'wait_for']);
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

/** Its profile: one per tavya server and account, under the CLI's own config directory (never the person's own Chrome profile). */
export function profileDir(configDir, server, accountId) {
  const host = new URL(server).host.replace(/[^A-Za-z0-9.-]/g, '_');
  return path.join(configDir, 'browser', host, String(accountId).replace(/[^A-Za-z0-9_.-]/g, '_'));
}

/**
 * How it starts Chrome: its own profile, CDP on a pipe (fds 3 and 4) and nowhere else. Chrome 136+
 * refuses remote debugging on the default profile; a profile of its own is also what keeps the person's
 * everyday browser out of it. No `--enable-automation`: sites (Google's sign-in) refuse a browser that says so.
 */
export function chromeArgs(profile, title) {
  return [`--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--disable-search-engine-choice-screen', `--window-name=${title}`, 'about:blank'];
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
const routes = new Map();
let nextTab = 1;
cdp.useDebugger({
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
    tab.browser.sessions.delete(sessionId);
    await tab.browser.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  },
  async sendCommand({ tabId }, method, params) {
    const tab = routes.get(tabId);
    if (!tab?.sessionId) throw new Error('Not attached to the tab');
    return tab.browser.cdp.send(method, params, tab.sessionId);
  },
});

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
    this.settings = { policy: undefined, consoleHosts: [], server: this.server };
    this.stopped = false;
    this.ended = false;
    this.retryMs = 1000;
    this.lastHeard = 0;
    this.commands = agentCommands({
      cdp,
      settings: async () => this.settings,
      sensitiveSites: async () => sites,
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
          if (tab && this.pageTargets.size <= 1) await this.cdp.send('Target.createTarget', { url: 'about:blank' }).catch(() => {});
          if (tab) await this.cdp.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
          this.forget(tabId);
        },
        show: async (tabId) => { await cdp.send(tabId, 'Page.bringToFront').catch(() => {}); },
      },
      blockDownload: (url, guid) => { if (guid) void this.cdp?.send('Browser.cancelDownload', { guid }).catch(() => {}); },
      taskOf: async (tabId) => routes.get(tabId)?.taskId,
    });
  }

  status(status, detail) {
    this.state = status;
    this.options.onEvent?.({ type: 'status', status, ...(detail ? { detail } : {}) });
  }

  /** Open Chrome and connect it to tavya. Resolves once Chrome answers (or throws why it cannot open). */
  async start() {
    const { chrome = findBrowser(), profile, title = 'tavya' } = this.options;
    if (!chrome) throw new Error('no Chrome, Chromium or Edge found (set TAVYA_BROWSER to one)');
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    this.deviceId = deviceIdOf(profile);
    this.status('opening');
    const child = spawn(chrome, chromeArgs(profile, title), { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: false });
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
    void this.connect();
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  alreadyOpenText() {
    return 'Chrome closed at once: tavya’s browser for this account is probably open already (another `tavya relay`?). Close it, then try again.';
  }

  /** Stop: the socket closes, and Chrome with it. Resolves once Chrome has exited (at most 10 s), so its profile is
   *  written and no longer held: a relay started right after opens it again. */
  async stop() {
    this.ended = true;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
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
  }

  /** Chrome went away: the person closed it (or it crashed). Agents can no longer use it until the relay starts it again. */
  closedByChrome() {
    for (const [tabId, tab] of routes) if (tab.browser === this) { routes.delete(tabId); cdp.tabs.delete(tabId); }
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
    if (this.socket) { try { this.socket.close(1000, 'closed by the person'); } catch {} this.socket = undefined; }
    this.cdp?.close();
    this.status('closed', 'You closed tavya’s browser: agents can’t use it until `tavya relay` starts it again.');
  }

  // ── tabs ──
  pagesOf(taskId) { return [...routes].filter(([, tab]) => tab.browser === this && tab.taskId === taskId); }

  forget(tabId) { routes.delete(tabId); cdp.tabs.delete(tabId); }

  async openPage(task) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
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

  onCdp(message) {
    if (message.sessionId) {
      const tabId = this.sessions.get(message.sessionId);
      if (tabId !== undefined) this.commands.onEvent(tabId, message.method, message.params ?? {});
      return;
    }
    if (message.method === 'Target.targetCreated' && message.params.targetInfo?.type === 'page') this.pageTargets.add(message.params.targetInfo.targetId);
    if (message.method === 'Target.targetDestroyed') {
      for (const [tabId, tab] of routes) if (tab.browser === this && tab.targetId === message.params.targetId) this.forget(tabId);
      // The person closed its last window. Chrome quits then on Windows and Linux, not on macOS: it quits there too.
      if (this.pageTargets.delete(message.params.targetId) && !this.pageTargets.size && !this.ended) void this.cdp.send('Browser.close').catch(() => {});
    } else if (message.method === 'Target.detachedFromTarget') {
      const tabId = this.sessions.get(message.params.sessionId);
      this.sessions.delete(message.params.sessionId);
      const tab = routes.get(tabId);
      if (tab) tab.sessionId = undefined;
      const entry = cdp.tabs.get(tabId);
      if (entry) entry.attached = false;
    } else if (message.method === 'Target.targetCreated' && message.params.targetInfo?.type === 'page' && message.params.targetInfo.openerId) {
      void this.openedByPage(message.params.targetInfo).catch(() => {});
    }
  }

  /** A tab an agent's page opened itself (a link to a new tab, window.open) is that task's too; one the person opens stays theirs. */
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
          policy: { decide: 1 }, capabilities: { credentials: 1, receipts: 1 },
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
      }
      this.settings = { policy: message.policy, consoleHosts: message.consoleHosts ?? this.settings.consoleHosts, server: this.server };
      this.stopped = !!message.policy?.stopped;
      if (message.policy?.policyVersion !== undefined) this.send(ws, { type: 'policy-ack', version: message.policy.policyVersion });
      return;
    }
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
