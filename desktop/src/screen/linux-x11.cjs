// A Linux screen on X11 (wiki features/person-computer-use § Linux): its pixels, its windows and input, through the
// app's own X client (x11.cjs). Nothing is installed and nothing asks: on X11 any program of the person may do this,
// which is why the app's switch, its frame and pill, and pausing on the person's own input are the safeguards.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { X11 } = require('./x11.cjs');
const { Accessibility, placeField } = require('./atspi.cjs');
const { ESCAPE, MODIFIERS, charKeysym } = require('./keys.cjs');

const BUTTONS = { left: 1, middle: 2, right: 3 };
const WHEEL = { up: 4, down: 5, left: 6, right: 7 };
const SHIFT_L = 0xffe1;
/** The state the watcher reads may be from just before tavya's own input landed: that long, it is tavya's. */
const OWN_INPUT_MS = 300;

/** What /proc says of a process: its executable's name, its app ids (Flatpak, Snap, launcher), its parent. */
function processInfo(pid) {
  if (!pid) return { ids: [] }; // a window that names no process (dmenu, an override-redirect popup)
  const read = (file) => { try { return fs.readFileSync(`/proc/${pid}/${file}`); } catch { return undefined; } };
  const environ = (read('environ')?.toString('utf8') ?? '').split('\0');
  const env = (name) => environ.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
  let exe;
  try { exe = path.basename(fs.readlinkSync(`/proc/${pid}/exe`)); } catch { exe = read('comm')?.toString('utf8').trim(); }
  const stat = read('stat')?.toString('latin1') ?? '';
  const ppid = Number(/\) \S (\d+)/.exec(stat)?.[1]) || undefined;
  const desktop = env('GIO_LAUNCHED_DESKTOP_FILE') || env('BAMF_DESKTOP_FILE_HINT');
  return { exe, ppid, ids: [env('FLATPAK_ID'), env('SNAP_INSTANCE_NAME') || env('SNAP_NAME'), desktop ? path.basename(desktop) : undefined].filter(Boolean) };
}

/** Whether `pid` is this app's process or one it started (its renderers, its tavya's browser). */
function ownProcess(pid, self = process.pid) {
  for (let at = pid, hops = 0; at && hops < 32; hops++) {
    if (at === self) return true;
    at = processInfo(at).ppid;
    if (at === 1) return false;
  }
  return false;
}

class LinuxX11Screen {
  static async open(options = {}) {
    const x = await X11.connect(options);
    const a11y = options.a11y === undefined ? await Accessibility.open() : options.a11y || undefined;
    return new LinuxX11Screen(x, { ...options, a11y });
  }

  constructor(x, options = {}) {
    this.x = x;
    this.kind = 'x11';
    this.self = options.self ?? process.pid;
    /** What tavya's input put on the screen (the person's is anything else). */
    this.expected = { x: undefined, y: undefined, keys: new Set(), buttons: 0 };
    /** When tavya's own input last changed each thing: a state read just before it lands is still its own. */
    this.recent = { keys: new Map(), buttons: 0, move: 0 };
    this.listeners = new Set();
    /** The accessibility bus, for password fields (atspi.cjs), when the desktop has one. */
    this.a11y = options.a11y;
  }

  /** What the focused element in `window` is: 'password', 'terminal' or undefined (also where accessibility cannot tell). */
  async focusedRole(window) { return window?.pid ? this.a11y?.focusedRole(window.pid) : undefined; }

  /** The focused field in `window` (atspi.cjs focusedField): role, whether accessibility says it is a password field, where. */
  async focusedField(window) { return placeField((window?.pid && await this.a11y?.focusedField(window.pid)) || {}, window); }

  async size() { return { width: this.x.width, height: this.x.height }; }

  async frame() { return this.x.image(); }

  // ── Windows ──────────────────────────────────────────────────────────────

  /** The toplevel's client (the window carrying WM_STATE, under a window manager's frame). */
  async client(window, depth = 0) {
    if (await this.x.property(window, 'WM_STATE', 2)) return window;
    if (depth >= 3) return undefined;
    for (const child of (await this.x.children(window)).reverse()) {
      const found = await this.client(child, depth + 1);
      if (found) return found;
    }
    return undefined;
  }

  async describe(top, client) {
    const id = client ?? top;
    const [pid] = await this.x.cardinals(id, '_NET_WM_PID');
    const wmClass = (await this.x.text(id, 'WM_CLASS'))?.split('\0').filter(Boolean) ?? [];
    const gtk = await this.x.text(id, '_GTK_APPLICATION_ID');
    const title = (await this.x.text(id, '_NET_WM_NAME')) ?? (await this.x.text(id, 'WM_NAME')) ?? '';
    const proc = processInfo(pid);
    const types = await this.x.cardinals(id, '_NET_WM_WINDOW_TYPE');
    const desktopType = await this.x.atom('_NET_WM_WINDOW_TYPE_DESKTOP');
    return {
      id: top, client: client ?? null, pid: pid || undefined, title,
      // Most specific first: the Flatpak/Snap/launcher id, GTK's application id, WM_CLASS's class then instance, the executable.
      ids: [...proc.ids, gtk, wmClass[1], wmClass[0], proc.exe].filter(Boolean),
      name: wmClass[1] || proc.exe || '',
      own: !!pid && ownProcess(pid, this.self),
      desktop: types.includes(desktopType),
    };
  }

  /** Every window shown, bottom to top, with its rectangle on the screen. */
  async windows() {
    const out = [];
    const tops = await this.x.children(this.x.root);
    const seen = await Promise.all(tops.map(async (top) => {
      const attributes = await this.x.attributes(top);
      if (!attributes?.viewable || attributes.inputOnly) return undefined;
      const rect = await this.x.rect(top);
      if (!rect || rect.width <= 1 || rect.height <= 1) return undefined;
      const client = attributes.overrideRedirect ? undefined : await this.client(top);
      // A frame with no client yet, or a window manager's own (a panel without WM_STATE): described by itself.
      return { ...(await this.describe(top, client)), rect, popup: attributes.overrideRedirect };
    }));
    for (const window of seen) if (window) out.push(window);
    return out;
  }

  /** The window under a screen point (the topmost shown there). */
  async windowAt(px, py, windows) {
    const list = windows ?? await this.windows();
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i].rect;
      if (px >= r.x && py >= r.y && px < r.x + r.width && py < r.y + r.height) return list[i];
    }
    return undefined;
  }

  /** The window with the keyboard focus. */
  async focused(windows) {
    const focus = await this.x.focus();
    const list = windows ?? await this.windows();
    // The focus is the client or something inside it: the toplevel whose client (or itself) contains it.
    const direct = list.find((w) => w.id === focus || w.client === focus);
    if (direct) return direct;
    for (let i = list.length - 1; i >= 0; i--) {
      const w = list[i];
      if (await this.contains(w.client ?? w.id, focus)) return w;
    }
    return undefined;
  }

  async contains(window, target, depth = 0) {
    if (window === target) return true;
    if (depth >= 6) return false;
    for (const child of await this.x.children(window)) if (await this.contains(child, target, depth + 1)) return true;
    return false;
  }

  // ── Input ────────────────────────────────────────────────────────────────

  async move(px, py) {
    this.expected.x = px; this.expected.y = py;
    this.recent.move = Date.now();
    await this.x.fake(6, 0, px, py);
    await this.x.sync();
  }

  async button(name, down) {
    const b = BUTTONS[name] ?? WHEEL[name];
    if (!b) throw new Error(`no button ${name}`);
    if (down) this.expected.buttons |= 1 << (b + 7); else this.expected.buttons &= ~(1 << (b + 7));
    this.recent.buttons = Date.now();
    await this.x.fake(down ? 4 : 5, b);
  }

  async wheel(direction, clicks) {
    for (let i = 0; i < clicks; i++) { await this.button(direction, true); await this.button(direction, false); }
    await this.x.sync();
  }

  /**
   * The key for a keysym: the keyboard's own, else a spare keycode mapped to it for this action. Spares are taken in
   * turn and given back only after the action (an app reads the mapping when it handles the key, maybe after the
   * next one was sent: remapping one spare per character would type the wrong character, or none).
   */
  async keyFor(sym) {
    const { map, free } = await this.x.keyboardMapping();
    const hit = map.get(sym);
    if (hit) return hit;
    this.spares ??= new Map();
    if (this.spares.has(sym)) return { keycode: this.spares.get(sym), shift: false };
    const used = new Set(this.spares.values());
    let spare = [...free].reverse().find((code) => !used.has(code));
    if (spare === undefined) {
      // Every spare holds a character of this action: the oldest is reused once its key has surely been read.
      const [oldSym, oldCode] = this.spares.entries().next().value ?? [];
      if (oldCode === undefined) throw new Error('no spare key to type that character with');
      await new Promise((resolve) => setTimeout(resolve, 100));
      this.spares.delete(oldSym);
      spare = oldCode;
    }
    await this.x.remap(spare, sym);
    await this.x.sync();
    this.spares.set(sym, spare);
    return { keycode: spare, shift: false };
  }

  async key(keycode, down) {
    if (down) this.expected.keys.add(keycode); else this.expected.keys.delete(keycode);
    this.recent.keys.set(keycode, Date.now());
    await this.x.fake(down ? 2 : 3, keycode);
  }

  /** A chord: modifiers held, the key tapped, released in reverse. */
  async chord(syms) {
    this.x.mapping = undefined; // the person may have changed their keyboard layout since
    try {
      const keys = [];
      for (const sym of syms) keys.push(await this.keyFor(sym));
      for (const k of keys) await this.key(k.keycode, true);
      for (const k of [...keys].reverse()) await this.key(k.keycode, false);
      await this.x.sync();
    } finally { await this.unmap(); }
  }

  /** Text as keystrokes, one character at a time; `between` runs before each (it throws to stop). */
  async type(text, between = async () => {}) {
    this.x.mapping = undefined;
    try {
      const shift = (await this.x.keyboardMapping()).map.get(SHIFT_L);
      for (const ch of text) {
        await between(ch);
        const sym = charKeysym(ch);
        const hit = await this.keyFor(sym);
        const needShift = hit.shift && shift && !MODIFIERS.has(sym);
        if (needShift) await this.key(shift.keycode, true);
        await this.key(hit.keycode, true);
        await this.key(hit.keycode, false);
        if (needShift) await this.key(shift.keycode, false);
        await this.x.sync();
      }
    } finally { await this.unmap(); }
  }

  /** The spares go back to no key, a moment after the last was used (that app has read it by then). */
  async unmap() {
    if (!this.spares?.size) return;
    const codes = [...this.spares.values()];
    this.spares.clear();
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const code of codes) await this.x.remap(code, 0);
    await this.x.sync();
  }

  // ── The person's own input ───────────────────────────────────────────────

  /**
   * Watch for the person's own mouse and keys (anything tavya's input did not put there): `on('input')` for any,
   * `on('escape')` for their Esc. Polled (20 times a second) from the pointer and the keyboard's state, so it needs
   * no extension and sees every device.
   */
  watch(listener, everyMs = 50) {
    this.listeners.add(listener);
    if (this.poller) return () => this.listeners.delete(listener);
    let last;
    const escape = this.x.keyboardMapping().then((m) => m.map.get(ESCAPE)?.keycode);
    const tick = async () => {
      if (this.x.closed) return;
      try {
        const [p, keys, esc] = await Promise.all([this.x.pointer(), this.x.keymap(), escape]);
        const tell = (what) => { for (const l of this.listeners) l(what); };
        const now = Date.now();
        const ours = (at) => now - at < OWN_INPUT_MS;
        let theirs = false;
        if (last && (p.x !== last.x || p.y !== last.y) && (p.x !== this.expected.x || p.y !== this.expected.y) && !ours(this.recent.move)) theirs = true;
        if ((p.mask & 0x1f00) & ~this.expected.buttons && !ours(this.recent.buttons)) theirs = true;
        for (let byte = 0; byte < 32; byte++) {
          if (!keys[byte]) continue;
          for (let bit = 0; bit < 8; bit++) {
            if (!(keys[byte] & (1 << bit))) continue;
            const code = byte * 8 + bit;
            if (this.expected.keys.has(code) || ours(this.recent.keys.get(code) ?? 0)) continue;
            theirs = true;
            if (code === esc) tell('escape');
          }
        }
        if (theirs) tell('input');
        last = p;
        if (!theirs && this.expected.x !== undefined) { this.expected.x = p.x; this.expected.y = p.y; }
      } catch { /* the display went away: the plugin sees it */ }
    };
    this.poller = setInterval(() => { void tick(); }, everyMs);
    this.poller.unref?.();
    return () => this.listeners.delete(listener);
  }

  close() { clearInterval(this.poller); this.x.close(); this.a11y?.close(); }
}

module.exports = { LinuxX11Screen, processInfo, ownProcess };
