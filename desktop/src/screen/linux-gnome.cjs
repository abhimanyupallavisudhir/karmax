// A Linux screen on GNOME under Wayland (wiki features/person-computer-use § GNOME on Wayland): Wayland lets no app
// see other windows, read the screen or send input, so GNOME Shell does it for tavya through its extension
// (gnome/tavya-screen@tavya.io, which answers only the tavya app), over the session bus. The same rules as on X11
// (controller.cjs) are judged here on what it reports. Coordinates: the extension speaks GNOME's logical pixels; this
// speaks the screenshot's (physical) pixels, as the X11 backend does, so a HiDPI screen maps through `scale`.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DBus } = require('./dbus.cjs');
const { Accessibility, placeField } = require('./atspi.cjs');
const { decodePng } = require('./image.cjs');
const { charKeysym } = require('./keys.cjs');
const { processInfo, ownProcess } = require('./linux-x11.cjs');

const BUS_NAME = 'io.tavya.Screen';
const PATH = '/io/tavya/Screen';
const IFACE = 'io.tavya.Screen';
const UUID = 'tavya-screen@tavya.io';
const BUTTONS = { left: 1, middle: 2, right: 3 };
/** Characters typed as keys. Text with any other is given whole to the focused field, through its input method. */
const KEYED = /^[\x20-\x7e\n\t]$/;
const refuse = (code, message) => Object.assign(new Error(message), { extra: { code } });

class LinuxGnomeScreen {
  /** Connect to GNOME Shell's tavya extension (it throws `extension: 'missing' | 'refused'` when it cannot). */
  static async open(options = {}) {
    const bus = options.bus ?? await DBus.connect();
    let hello;
    try { hello = JSON.parse((await bus.call({ destination: BUS_NAME, path: PATH, interface: IFACE, member: 'Hello', timeoutMs: 3000 }))[0]); } catch (error) {
      if (!options.bus) bus.close();
      const refused = /NotAllowed/.test(error.dbusName ?? '');
      throw Object.assign(new Error(refused ? 'GNOME refused this app' : 'needs its GNOME extension'), { extension: refused ? 'refused' : 'missing' });
    }
    const a11y = options.a11y === undefined ? await Accessibility.open({ session: bus }) : options.a11y || undefined;
    const screen = new LinuxGnomeScreen(bus, { ...options, a11y, hello });
    await screen.frame();
    return screen;
  }

  constructor(bus, options = {}) {
    this.bus = bus;
    this.kind = 'gnome';
    this.self = options.self ?? process.pid;
    this.a11y = options.a11y;
    this.scale = 1;
    this.shot = { width: 0, height: 0 };
    this.hello = options.hello ?? {};
    this.listeners = new Set();
    this.unsubscribe = [];
  }

  call(member, signature = '', body = []) {
    return this.bus.call({ destination: BUS_NAME, path: PATH, interface: IFACE, member, signature, body, timeoutMs: 10_000 }).catch((error) => {
      if ((error.dbusName ?? '').endsWith('.Locked')) throw Object.assign(new Error('The screen is locked'), { extra: { code: 'locked' } });
      throw error;
    });
  }

  async size() { return { width: this.shot.width, height: this.shot.height }; }

  async frame() {
    const [png] = await this.call('Screenshot');
    const frame = decodePng(png);
    this.shot = { width: frame.width, height: frame.height };
    if (this.stage?.width) this.scale = frame.width / this.stage.width;
    return frame;
  }

  // ── Windows ──────────────────────────────────────────────────────────────

  async windows() {
    const { windows, stage } = JSON.parse((await this.call('Windows'))[0]);
    this.stage = stage;
    if (this.shot.width && stage.width) this.scale = this.shot.width / stage.width;
    const k = this.scale;
    return windows.map((w) => {
      const ids = [...(w.pid ? processInfo(w.pid).ids : []), ...w.ids, ...(w.pid ? [processInfo(w.pid).exe] : [])].filter(Boolean);
      return { id: w.id, client: null, pid: w.pid, title: w.title ?? '', ids: [...new Set(ids)], name: w.name || ids[0] || '', focus: !!w.focus,
        own: !!w.own || (!!w.pid && ownProcess(w.pid, this.self)),
        rect: { x: Math.round(w.rect.x * k), y: Math.round(w.rect.y * k), width: Math.round(w.rect.width * k), height: Math.round(w.rect.height * k) } };
    });
  }

  async windowAt(px, py, windows) {
    const list = windows ?? await this.windows();
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i].rect;
      if (px >= r.x && py >= r.y && px < r.x + r.width && py < r.y + r.height) return list[i];
    }
    return undefined;
  }

  async focused(windows) { return (windows ?? await this.windows()).find((w) => w.focus); }

  async focusedRole(window) { return window?.pid ? this.a11y?.focusedRole(window.pid) : undefined; }

  /** The focused field in `window` (atspi.cjs focusedField), placed on the window's frame (a client-drawn shadow may shift it a little). */
  async focusedField(window) { return placeField((window?.pid && await this.a11y?.focusedField(window.pid)) || {}, window); }

  // ── Input ────────────────────────────────────────────────────────────────

  async move(px, py) { await this.call('Pointer', 'dd', [px / this.scale, py / this.scale]); }
  async button(name, down) { await this.call('Button', 'ub', [BUTTONS[name], down]); }
  async wheel(direction, clicks) { await this.call('Scroll', 'su', [direction, clicks]); }
  async key(sym, down) { await this.call('Key', 'ub', [sym, down]); }

  async chord(syms) {
    for (const sym of syms) await this.key(sym, true);
    for (const sym of [...syms].reverse()) await this.key(sym, false);
  }

  async type(text, between = async () => {}) {
    const chars = [...text];
    if (chars.every((ch) => KEYED.test(ch))) {
      for (const ch of chars) { await between(ch); const sym = charKeysym(ch); await this.key(sym, true); await this.key(sym, false); }
      return;
    }
    // A character outside the keyboard layout: the whole text goes as one piece of input-method text (the extension's
    // Commit), never mixed with keys, which an app may handle after it (see the extension). Enter and Tab are keys.
    if (/[\n\t]/.test(text)) throw refuse('bad_request', 'Text with characters outside the keyboard layout is typed one line at a time on GNOME: type each line, then press Enter or Tab with key');
    await between(chars[0]);
    const [taken] = await this.call('Commit', 's', [text]);
    if (!taken) throw refuse('bad_request', 'This window takes no input-method text, so only characters of the keyboard layout can be typed in it');
  }

  // ── The person's own input, and the pill ─────────────────────────────────

  watch(listener) {
    this.listeners.add(listener);
    if (!this.watching) {
      this.watching = this.bus.on({ type: 'signal', interface: IFACE, member: 'Person', path: PATH }, (m) => { for (const l of this.listeners) l(m.body[0]); })
        .then((stop) => this.unsubscribe.push(stop)).catch(() => {});
    }
    return () => this.listeners.delete(listener);
  }

  /** The frame and pill are GNOME Shell's to draw on Wayland: the overlay the plugin drives, through the extension. */
  overlay({ onStop, onResume, lingerMs = 8000 }) {
    let state = { shown: false, words: '', task: undefined, paused: false, stopped: false };
    const { pillWords } = require('./overlay.cjs');
    const show = () => { void this.call('Show', 's', [JSON.stringify({ ...state, words: pillWords(state), lingerMs })]).catch(() => {}); };
    void this.bus.on({ type: 'signal', interface: IFACE, member: 'Pill', path: PATH }, (m) => { if (m.body[0] === 'resume') onResume(); else onStop(); })
      .then((stop) => this.unsubscribe.push(stop)).catch(() => {});
    return {
      acting({ task, words }) { state = { ...state, shown: true, task, words, paused: false }; show(); },
      paused(on) { if (state.paused === on || !state.shown) return; state = { ...state, paused: on }; show(); },
      stopped(on) { state = { ...state, stopped: on, paused: false, shown: on || state.shown }; show(); },
      passThrough: () => false,
      dodge: (x, y) => this.call('Dodge', 'dd', [x / this.scale, y / this.scale]).catch(() => {}),
      close: () => { state = { ...state, shown: false, stopped: false }; show(); },
    };
  }

  close() { for (const stop of this.unsubscribe) stop(); this.a11y?.close(); this.bus.close(); }
}

// ── Installing the extension ──────────────────────────────────────────────

const EXTENSION_SOURCE = path.join(__dirname, 'gnome', UUID);
const extensionDir = (home) => path.join(home, '.local', 'share', 'gnome-shell', 'extensions', UUID);

/**
 * Put the extension where GNOME Shell finds it, naming this app's executable as the one it answers (again at every
 * start: an AppImage runs from a new place each time), and switch it on in GNOME's settings. A Shell already running
 * loads a newly installed extension only at the next sign-in (GNOME's rule on Wayland): `relogin` says so.
 * @returns {Promise<{installed: boolean, changed: boolean}>}
 */
async function installExtension({ home = require('node:os').homedir(), exe = process.execPath, run = runCommand } = {}) {
  const dir = extensionDir(home);
  let changed = false;
  fs.mkdirSync(dir, { recursive: true });
  for (const file of fs.readdirSync(EXTENSION_SOURCE)) {
    const next = fs.readFileSync(path.join(EXTENSION_SOURCE, file));
    const target = path.join(dir, file);
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(next)) { fs.writeFileSync(target, next); changed = true; }
  }
  const allowed = JSON.stringify({ exe: [exe] });
  const allowedFile = path.join(dir, 'allowed.json');
  if (!fs.existsSync(allowedFile) || fs.readFileSync(allowedFile, 'utf8') !== allowed) fs.writeFileSync(allowedFile, allowed, { mode: 0o600 });
  // On in GNOME's settings (what `gnome-extensions enable` does, which a Shell that has not loaded it yet refuses).
  const listed = await run('gsettings', ['get', 'org.gnome.shell', 'enabled-extensions']).catch(() => '');
  const enabled = [...String(listed).matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (!enabled.includes(UUID)) {
    await run('gsettings', ['set', 'org.gnome.shell', 'enabled-extensions', `[${[...enabled, UUID].map((u) => `'${u}'`).join(', ')}]`]).catch(() => {});
    changed = true;
  }
  await run('gsettings', ['set', 'org.gnome.shell', 'disable-user-extensions', 'false']).catch(() => {});
  return { installed: true, changed };
}

function runCommand(bin, args) {
  return new Promise((resolve, reject) => {
    require('node:child_process').execFile(bin, args, { timeout: 10_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

module.exports = { LinuxGnomeScreen, installExtension, extensionDir, UUID, BUS_NAME };
