// A Mac screen (wiki features/person-computer-use § Mac): its pixels, windows and input through tavya-screen, a small
// Swift helper inside the app (desktop/macos/Screen/main.swift: ScreenCaptureKit, CGWindowList, CGEvent,
// Accessibility), spoken to in JSON lines over its stdin/stdout. macOS asks the person once for Screen Recording and
// Accessibility, for tavya (the helper's "responsible" app); until both are allowed the switch says so.
// Every event the helper posts is marked, so the person's own mouse and keys are told apart exactly (no timing).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: spawnProcess } = require('node:child_process');

/** macOS 14 (Darwin 23): ScreenCaptureKit's screenshots; the older capture calls are gone from macOS 15's SDK. */
const MIN_DARWIN = 23;
const NEEDS_MACOS = 'needs macOS 14 or later';
const ALLOW = 'allow tavya in System Settings → Privacy & Security: Screen Recording and Accessibility';
const NOT_BUILT = 'not in this build of the app';
/** How often a switch waiting for the person's allow looks again. */
const RETRY_MS = 5000;
/** Clicks of one button within this long and this close count up (a double click is one click with count 2). */
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 4;

/** Where the helper is: next to the app's executable when packaged, the build folder when run from source. */
function helperPath(env = process.env) {
  if (env.TAVYA_SCREEN_HELPER) return env.TAVYA_SCREEN_HELPER;
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, '..', 'MacOS', 'tavya-screen') : undefined;
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, '..', '..', 'macos', 'build', 'tavya-screen');
}

/** Why this Mac's screen cannot be lent yet (before the helper is asked), or undefined. */
function macUnavailable({ release = os.release(), helper = helperPath(), exists = fs.existsSync } = {}) {
  if (Number(String(release).split('.')[0]) < MIN_DARWIN) return NEEDS_MACOS;
  if (!exists(helper)) return NOT_BUILT;
  return undefined;
}

/** The helper's side of the pipe: requests answered in order, a frame's pixels after its line, events between. */
class Helper {
  constructor(child) {
    this.child = child;
    this.next = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.buffer = Buffer.alloc(0);
    this.waiting = undefined; // a line whose `bytes` have not all come yet
    this.closed = false;
    child.stdout.on('data', (chunk) => this.read(chunk));
    const gone = (why) => {
      if (this.closed) return;
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error(why));
      this.pending.clear();
    };
    child.on('exit', (code, signal) => gone(`the screen helper stopped (${signal ?? code})`));
    child.on('error', (error) => gone(`the screen helper did not start: ${error.message}`));
    child.stdin.on('error', () => {});
  }

  read(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.waiting) {
        if (this.buffer.length < this.waiting.bytes) return;
        const data = this.buffer.subarray(0, this.waiting.bytes);
        this.buffer = this.buffer.subarray(this.waiting.bytes);
        const message = { ...this.waiting, data: Buffer.from(data) };
        this.waiting = undefined;
        this.deliver(message);
        continue;
      }
      const end = this.buffer.indexOf(0x0a);
      if (end < 0) return;
      const line = this.buffer.subarray(0, end).toString('utf8');
      this.buffer = this.buffer.subarray(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.bytes > 0) { this.waiting = message; continue; }
      this.deliver(message);
    }
  }

  deliver(message) {
    if (message.event) { for (const listener of this.listeners) listener(message.event); return; }
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.ok) call.resolve(message); else call.reject(new Error(message.error || 'the screen helper refused'));
  }

  call(op, args = {}, timeoutMs = 15_000) {
    if (this.closed) return Promise.reject(new Error('the screen helper stopped'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`the screen helper did not answer ${op}`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  }

  close() { this.closed = true; try { this.child.stdin.end(); } catch {} try { this.child.kill(); } catch {} }
}

const lower = (value) => String(value ?? '').trim().toLowerCase();
const appIds = (app) => [app.bundle, app.exe, app.name, app.owner].map(lower).filter(Boolean);

class MacScreen {
  /**
   * Start the helper and make sure macOS lets it see and act; else throw `unavailable` (the switch shows why and looks
   * again every few seconds). macOS's own prompts are shown once per run of the app, when the person first turns it on.
   */
  static async open({ helper = helperPath(), self = process.pid, spawn = spawnProcess, ask = true } = {}) {
    const child = spawn(helper, [String(self)], { stdio: ['pipe', 'pipe', 'ignore'] });
    const screen = new MacScreen(new Helper(child), { self });
    try {
      let allowed = await screen.helper.call('hello');
      if ((!allowed.screen || !allowed.accessibility) && ask && !MacScreen.asked) {
        MacScreen.asked = true;
        allowed = await screen.helper.call('request');
      }
      if (!allowed.screen || !allowed.accessibility) throw Object.assign(new Error(ALLOW), { unavailable: true, retryMs: RETRY_MS });
      return screen;
    } catch (error) { screen.close(); throw error; }
  }

  constructor(helper, options = {}) {
    this.helper = helper;
    this.kind = 'mac';
    this.self = options.self ?? process.pid;
    this.lastClick = undefined;
    this.pointer = undefined;
    this.watching = undefined;
  }

  async size() { const { width, height } = await this.helper.call('size'); return { width, height }; }

  async frame() {
    const { width, height, data } = await this.helper.call('frame', {}, 20_000);
    return { width, height, bgrx: data };
  }

  // ── Windows ──────────────────────────────────────────────────────────────

  /**
   * Every window shown, bottom to top. The menu bar is drawn by the window server but belongs to the frontmost app
   * (a click in it is a click in that app: a browser's menu is the browser's); the window server's other windows (the
   * cursor, its own overlays) are no app's. No window is a `popup` taking keys without the focus (X11's dmenu): on
   * a Mac the keys go to the focused app, Spotlight's panel included, so its menu bar icon is no launcher.
   */
  async windows() {
    const [{ windows = [], front = {} }, size] = await Promise.all([this.helper.call('windows'), this.size()]);
    const out = [];
    for (const w of windows) {
      const server = lower(w.owner) === 'window server';
      if (server && lower(w.title) !== 'menubar') continue;
      // The Dock keeps a window over the whole screen that clicks pass through: it neither takes a click nor hides
      // what is under it (its bar is found by the hit test, windowAt).
      if (lower(w.bundle) === 'com.apple.dock' && w.rect.width >= size.width && w.rect.height >= size.height) continue;
      const app = server ? front : w;
      out.push({
        id: w.id, pid: server ? front.pid : w.pid, rect: w.rect, title: server ? '' : w.title ?? '',
        ids: appIds(app), name: app.name || app.owner || app.exe || '', own: !!app.own, layer: w.layer,
      });
    }
    return out;
  }

  /**
   * The window a click at a screen point reaches. macOS says which app's element is there (Accessibility's hit test,
   * which knows the windows clicks pass through); its topmost window there is the one, else the app itself (the
   * Dock's bar). Where nothing answers (an app without accessibility), the topmost window shown there.
   */
  async windowAt(px, py, windows) {
    const list = windows ?? await this.windows();
    const app = await this.helper.call('at', { x: px, y: py }).catch(() => ({}));
    const inside = (r) => px >= r.x && py >= r.y && px < r.x + r.width && py < r.y + r.height;
    if (app.pid) {
      const hit = list.findLast((w) => w.pid === app.pid && inside(w.rect));
      if (hit) return hit;
      // An app none of whose shown windows is there (the Dock's bar; tavya's own frame and pill are left out of the
      // list, and are tavya): judged as the app.
      return { id: -app.pid, pid: app.pid, rect: { x: px, y: py, width: 1, height: 1 }, title: '', ids: appIds(app), name: app.name || app.exe || '', own: !!app.own, layer: 0 };
    }
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i].rect;
      if (px >= r.x && py >= r.y && px < r.x + r.width && py < r.y + r.height) return list[i];
    }
    return undefined;
  }

  /**
   * The window with the keyboard focus: the focused app's focused window (Accessibility), matched to the window list
   * by its frame; else that app's topmost window (Spotlight's panel, a menu). An app with no window (Finder over the
   * bare desktop) focuses none.
   */
  async focused(windows) {
    const [focus, list] = await Promise.all([this.helper.call('focused'), windows ? windows : this.windows()]);
    this.lastFocus = focus;
    if (!focus.pid) return undefined;
    const mine = list.filter((w) => w.pid === focus.pid && w.layer >= 0);
    if (!mine.length) return undefined;
    const r = focus.rect;
    const near = (a, b) => Math.abs(a - b) <= 2;
    const exact = r && [...mine].reverse().find((w) => near(w.rect.x, r.x) && near(w.rect.y, r.y) && near(w.rect.width, r.width) && near(w.rect.height, r.height));
    return exact ?? [...mine].reverse().find((w) => w.layer === 0) ?? mine[mine.length - 1];
  }

  /**
   * The focused element: 'password' for a secure text field; also when the app tells Accessibility nothing while
   * macOS's secure keyboard entry is on (which a password field turns on).
   */
  async focusedRole() {
    const focus = await this.helper.call('focused');
    if (focus.subrole === 'AXSecureTextField' || focus.role === 'AXSecureTextField') return 'password';
    if (!focus.role && focus.secure) return 'password';
    return undefined;
  }

  // ── Input ────────────────────────────────────────────────────────────────

  async move(px, py) { this.pointer = { x: px, y: py }; await this.helper.call('move', { x: px, y: py }); }

  async button(name, down) {
    if (!['left', 'right', 'middle'].includes(name)) throw new Error(`no button ${name}`);
    const now = Date.now();
    const at = this.pointer ?? { x: 0, y: 0 };
    let clicks = 1;
    const last = this.lastClick;
    if (last && last.button === name && now - last.at < MULTI_CLICK_MS && Math.abs(last.x - at.x) <= MULTI_CLICK_PX && Math.abs(last.y - at.y) <= MULTI_CLICK_PX)
      clicks = down ? last.clicks + 1 : last.clicks;
    if (down) this.lastClick = { button: name, at: now, x: at.x, y: at.y, clicks };
    else if (last) this.lastClick = { ...last, at: now };
    await this.helper.call('button', { button: name, down, clicks });
  }

  async wheel(direction, clicks) { await this.helper.call('wheel', { direction, clicks }); }

  async chord(syms) { await this.helper.call('chord', { keysyms: syms }); }

  /** Text, one character at a time; `between` runs before each (it throws to stop). */
  async type(text, between = async () => {}) {
    for (const ch of text) {
      await between(ch);
      await this.helper.call('type', { text: ch });
    }
  }

  // ── The person's own input ───────────────────────────────────────────────

  /** `on('input')` for the person's mouse or keys, `on('escape')` for their Esc (the helper's event tap). */
  watch(listener) {
    const heard = (event) => { if (event === 'input' || event === 'escape') listener(event); };
    this.helper.listeners.add(heard);
    this.watching ??= this.helper.call('watch').catch(() => { this.watching = undefined; });
    return () => this.helper.listeners.delete(heard);
  }

  /**
   * `listener(true)` while an app holds secure keyboard entry: macOS then hides every key from the tap, so the
   * person's Esc cannot stop agents (their mouse still pauses them; the pill's Stop still works). Told once watching.
   */
  escapeHidden(listener) {
    const heard = (event) => { if (event === 'secure-on' || event === 'secure-off') listener(event === 'secure-on'); };
    this.helper.listeners.add(heard);
    return () => this.helper.listeners.delete(heard);
  }

  close() { this.helper.close(); }
}
MacScreen.asked = false;

module.exports = { MacScreen, Helper, helperPath, macUnavailable, MIN_DARWIN, NEEDS_MACOS, ALLOW, NOT_BUILT, RETRY_MS };
