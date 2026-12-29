// A Windows screen (wiki features/person-computer-use § Windows): its pixels, windows and input through tavya-screen.exe,
// a small Rust helper inside the app (desktop/sync/screen: the screen's DC, EnumWindows, SendInput, UI Automation,
// low-level hooks), spoken to in JSON lines as the Mac's is (helper.cjs). Windows asks no permission for any of it.
// Every event the helper sends is marked, so the person's own mouse and keys are told apart exactly (no timing).
// Coordinates are the primary display's pixels (the helper is per-monitor DPI aware).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn: spawnProcess } = require('node:child_process');
const { Helper } = require('./helper.cjs');

const NOT_BUILT = 'not in this build of the app';
/**
 * The Run box (shell32's: Win+R, the Start button's menu, Task Manager's "Run new task"): what is typed there runs as
 * the person, so it is the Terminal (apps.cjs). Known by its command field, a combo box with this control id.
 */
const RUN_BOX_FIELD = 12298;
const RUN_BOX = 'windows-run';
/** The desktop and the taskbar: no window to type into (as the bare desktop on Linux and the Mac). */
const SHELL_CLASSES = new Set(['progman', 'workerw', 'shell_traywnd', 'shell_secondarytraywnd']);
/** Windows' consoles: a terminal wherever it is hosted (the focused element's class). */
const CONSOLE_CLASSES = new Set(['consolewindowclass', 'termcontrol', 'pseudoconsolewindow']);
/** File Explorer's address bar runs what is typed in it (`cmd`, `powershell -c …`): the Terminal too. Its edit is
 * known by its own ids or by the bar that holds it (`around`: class and automation id of each ancestor, nearest first). */
const ADDRESS_IDS = new Set(['PART_AutoSuggestBox', '41477']); // Windows 11's XAML bar; Windows 10's ComboBoxEx32
const ADDRESS_CLASS = /^(autosuggestbox|address band root)$/i;
const addressPart = (cls, id) => ADDRESS_IDS.has(id ?? '') || ADDRESS_CLASS.test(cls ?? '');
const ADDRESS_BAR = (focus) => /^(explorer\.exe)$/i.test(focus.window?.exe ?? '')
  && (addressPart(focus.elementClass, focus.automationId) || (focus.around ?? []).some(([cls, id]) => addressPart(cls, id)));

/** Where the helper is: in the app's resources when packaged, the Rust build folder when run from source. */
function helperPath(env = process.env) {
  if (env.TAVYA_SCREEN_HELPER) return env.TAVYA_SCREEN_HELPER;
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, 'tavya-screen.exe') : undefined;
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, '..', '..', 'sync', 'target', 'release', 'tavya-screen.exe');
}

/** Why this computer's screen cannot be lent yet (before the helper is asked), or undefined. */
function windowsUnavailable({ helper = helperPath(), exists = fs.existsSync } = {}) {
  return exists(helper) ? undefined : NOT_BUILT;
}

const lower = (value) => String(value ?? '').trim().toLowerCase();

/** Is this dialog the Run box? */
const runBox = (w) => lower(w.class) === '#32770' && (w.controls ?? []).some(([cls, id]) => lower(cls) === 'combobox' && id === RUN_BOX_FIELD);

/** A window as the rules see it: its ids are its executable's name (with and without .exe) and its product's name. */
function toWindow(w) {
  const exe = lower(w.exe);
  const ids = [...new Set([...(runBox(w) ? [RUN_BOX] : []), exe, exe.replace(/\.exe$/, ''), lower(w.name)].filter(Boolean))];
  return {
    id: w.id, pid: w.pid, rect: w.rect, title: w.title ?? '', ids, name: w.name || exe.replace(/\.exe$/, '') || '',
    own: !!w.own, elevated: !!w.elevated, layer: w.topmost ? 1 : 0, class: w.class ?? '',
  };
}

class WindowsScreen {
  /** Start the helper. */
  static async open({ helper = helperPath(), self = process.pid, spawn = spawnProcess } = {}) {
    const child = spawn(helper, [String(self)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const screen = new WindowsScreen(new Helper(child), { self });
    try {
      await screen.helper.call('hello');
      return screen;
    } catch (error) { screen.close(); throw error; }
  }

  constructor(helper, options = {}) {
    this.helper = helper;
    this.kind = 'windows';
    this.self = options.self ?? process.pid;
    this.watching = undefined;
  }

  async size() { const { width, height } = await this.helper.call('size'); return { width, height }; }

  async frame() {
    const { width, height, data } = await this.helper.call('frame', {}, 20_000);
    return { width, height, bgrx: data };
  }

  // ── Windows ──────────────────────────────────────────────────────────────

  /** Every window shown, bottom to top. */
  async windows() {
    const { windows = [] } = await this.helper.call('windows');
    return windows.map(toWindow);
  }

  /**
   * The window a click at a screen point reaches: Windows' own hit test (it passes through windows that let clicks
   * through, tavya's frame among them), as the window listed; one not listed (the frame) gives way to the topmost
   * listed window there.
   */
  async windowAt(px, py, windows) {
    const list = windows ?? await this.windows();
    const hit = (await this.helper.call('at', { x: px, y: py }).catch(() => ({}))).window ?? {};
    const listed = hit.id != null && list.find((w) => w.id === hit.id);
    if (listed) return listed;
    const inside = (r) => px >= r.x && py >= r.y && px < r.x + r.width && py < r.y + r.height;
    const under = list.findLast((w) => inside(w.rect));
    if (under) return under;
    return hit.id != null ? toWindow(hit) : undefined;
  }

  /** The foreground window; none when it is the desktop or the taskbar. */
  async focused(windows) {
    const focus = await this.helper.call('focused');
    this.lastFocus = focus;
    if (!focus.window || SHELL_CLASSES.has(lower(focus.window.class))) return undefined;
    return windows?.find((w) => w.id === focus.window.id) ?? toWindow(focus.window);
  }

  /**
   * The focused element (UI Automation): 'password' for a password field; 'terminal' for a console hosted in another
   * app's window and File Explorer's address bar, which run what is typed.
   */
  async focusedRole() {
    const focus = await this.helper.call('focused', { element: true });
    this.lastFocus = focus;
    if (focus.password) return 'password';
    if (CONSOLE_CLASSES.has(lower(focus.elementClass)) || CONSOLE_CLASSES.has(lower(focus.focusClass))) return 'terminal';
    if (ADDRESS_BAR(focus)) return 'terminal';
    return undefined;
  }

  /**
   * The focused field, for a saved login typed into it (controller.cjs fill_credential): its role as focusedRole says
   * it, `secure` when UI Automation says IsPassword, and its bounding rectangle.
   */
  async focusedField() {
    const role = await this.focusedRole();
    const focus = this.lastFocus ?? {};
    const r = focus.elementRect;
    return { ...(role ? { role } : {}), secure: focus.password === true, ...(r && r.width > 0 && r.height > 0 ? { rect: r } : {}) };
  }

  // ── Input ────────────────────────────────────────────────────────────────

  async move(px, py) { await this.helper.call('move', { x: px, y: py }); }

  /** Windows counts a double click itself, from two clicks close in time and place. */
  async button(name, down) {
    if (!['left', 'right', 'middle'].includes(name)) throw new Error(`no button ${name}`);
    await this.helper.call('button', { button: name, down });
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

  /** `on('input')` for the person's mouse or keys, `on('escape')` for their Esc (the helper's low-level hooks). */
  watch(listener) {
    const heard = (event) => { if (event === 'input' || event === 'escape') listener(event); };
    this.helper.listeners.add(heard);
    this.watching ??= this.helper.call('watch').catch(() => { this.watching = undefined; });
    return () => this.helper.listeners.delete(heard);
  }

  /**
   * `listener(true)` while a window running as administrator has the keyboard: Windows keeps the person's keys from
   * the hooks then, so their Esc cannot stop agents (the pill's Stop still works; agents can't act in that window).
   */
  escapeHidden(listener) {
    const heard = (event) => { if (event === 'secure-on' || event === 'secure-off') listener(event === 'secure-on'); };
    this.helper.listeners.add(heard);
    return () => this.helper.listeners.delete(heard);
  }

  close() { this.helper.close(); }
}

module.exports = { WindowsScreen, helperPath, windowsUnavailable, toWindow, NOT_BUILT, RUN_BOX, RUN_BOX_FIELD };
