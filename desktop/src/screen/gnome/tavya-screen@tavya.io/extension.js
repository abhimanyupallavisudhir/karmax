// tavya screen (wiki features/person-computer-use § GNOME on Wayland): on Wayland no app sees other apps' windows,
// reads the screen or sends input — which is the point of Wayland. The tavya app installs this extension so that
// agents can use the screen while the person lends it ("Let agents use this screen"), and only the tavya app may ask:
// every call's sender is checked against the app's executable (allowed.json, written by the app when it installs it).
// It answers what the app's rules need (desktop/src/screen/controller.cjs judges them, as on X11): the windows, bottom
// to top, with their app ids and process; a screenshot; pointer and keys through virtual devices of its own; the
// person's own input (a pause) and Esc (a stop); and draws the amber frame and the pill with Stop.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

const BUS_NAME = 'io.tavya.Screen';
const PATH = '/io/tavya/Screen';
const VERSION = '1';
const IFACE = `<node><interface name="io.tavya.Screen">
  <method name="Hello"><arg type="s" direction="out" name="json"/></method>
  <method name="Windows"><arg type="s" direction="out" name="json"/></method>
  <method name="Screenshot"><arg type="ay" direction="out" name="png"/></method>
  <method name="Pointer"><arg type="d" direction="in" name="x"/><arg type="d" direction="in" name="y"/></method>
  <method name="Button"><arg type="u" direction="in" name="button"/><arg type="b" direction="in" name="pressed"/></method>
  <method name="Scroll"><arg type="s" direction="in" name="direction"/><arg type="u" direction="in" name="clicks"/></method>
  <method name="Key"><arg type="u" direction="in" name="keyval"/><arg type="b" direction="in" name="pressed"/></method>
  <method name="Commit"><arg type="s" direction="in" name="text"/><arg type="b" direction="out" name="taken"/></method>
  <method name="Show"><arg type="s" direction="in" name="json"/></method>
  <method name="Dodge"><arg type="d" direction="in" name="x"/><arg type="d" direction="in" name="y"/></method>
  <signal name="Person"><arg type="s" name="what"/></signal>
  <signal name="Pill"><arg type="s" name="action"/></signal>
</interface></node>`;
const AMBER = '#f5a524';
const EDGE = 4;
/** How long after the Shell handled the agent's own input the person's is told apart from it (the idle clock resets for both). */
const OWN_INPUT_MS = 150;
/** The agent's input still on its way after this long is taken as handled (a Shell that draws no frames). */
const OWN_IN_FLIGHT_MAX_MS = 5000;
const BUTTONS = { 1: Clutter.BUTTON_PRIMARY, 2: Clutter.BUTTON_MIDDLE, 3: Clutter.BUTTON_SECONDARY };
const SCROLL = { up: Clutter.ScrollDirection.UP, down: Clutter.ScrollDirection.DOWN, left: Clutter.ScrollDirection.LEFT, right: Clutter.ScrollDirection.RIGHT };

const refuse = (invocation, name, message) => invocation.return_dbus_error(`io.tavya.Screen.Error.${name}`, message);

export default class TavyaScreen extends Extension {
  enable() {
    this._senders = new Map();
    const seat = Clutter.get_default_backend().get_default_seat();
    this._pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    this._keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    this._lastOwn = 0;
    this._queued = false;
    this._flushes = new Set();
    this._expected = null;
    this._exported = Gio.DBusExportedObject.wrapJSObject(IFACE, this._methods());
    this._exported.export(Gio.DBus.session, PATH);
    this._nameId = Gio.bus_own_name_on_connection(Gio.DBus.session, BUS_NAME, Gio.BusNameOwnerFlags.NONE, null, null);
    this._escape = { action: 0 };
    this._watchPerson();
    this._acceleratorId = global.display.connect('accelerator-activated', (_display, action) => {
      if (action === this._escape.action) this._emit('Person', 'escape');
    });
  }

  disable() {
    for (const flush of this._flushes) flush.done(); // each deletes itself: safe while iterating a Set
    this._hideOverlay(true);
    if (this._pollId) GLib.source_remove(this._pollId);
    this._pollId = 0;
    if (this._ownUpdateId) global.stage.disconnect(this._ownUpdateId);
    this._ownUpdateId = 0;
    if (this._hideId) GLib.source_remove(this._hideId);
    this._hideId = 0;
    this._grabEscape(false);
    if (this._acceleratorId) global.display.disconnect(this._acceleratorId);
    this._acceleratorId = 0;
    this._exported?.unexport();
    this._exported = null;
    if (this._nameId) Gio.bus_unown_name(this._nameId);
    this._nameId = 0;
    this._pointer = this._keyboard = null;
    this._senders = null;
  }

  // ── who may ask ───────────────────────────────────────────────────────────

  _readAllowed() {
    try {
      const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([this.path, 'allowed.json']));
      const { exe } = JSON.parse(new TextDecoder().decode(bytes));
      return Array.isArray(exe) ? exe : [exe];
    } catch { return []; }
  }

  /**
   * Whether the caller is the tavya app: its process's executable is the one the app wrote when it installed this
   * (read again for each new caller: an AppImage runs from a new place each time, and says so when it starts).
   */
  _allowedSender(sender) {
    return new Promise((resolve) => {
      if (this._senders.has(sender)) { resolve(this._senders.get(sender)); return; }
      Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
        new GLib.Variant('(s)', [sender]), new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (connection, result) => {
          let ok = false;
          try {
            const [pid] = connection.call_finish(result).deepUnpack();
            const exe = GLib.file_read_link(`/proc/${pid}/exe`);
            ok = this._readAllowed().includes(exe);
          } catch { ok = false; }
          this._senders.set(sender, ok);
          resolve(ok);
        });
    });
  }

  _methods() {
    const guarded = (name, fn) => async (params, invocation) => {
      try {
        if (!(await this._allowedSender(invocation.get_sender()))) { refuse(invocation, 'NotAllowed', 'Only the tavya app may use this screen'); return; }
        if (Main.sessionMode.isLocked && name !== 'Hello' && name !== 'Show') { refuse(invocation, 'Locked', 'The screen is locked'); return; }
        const out = await fn(...params);
        invocation.return_value(out ?? null);
      } catch (error) { refuse(invocation, 'Failed', String(error?.message ?? error)); }
    };
    const methods = {
      Hello: () => new GLib.Variant('(s)', [JSON.stringify({ version: VERSION, shell: Config.PACKAGE_VERSION, locked: !!Main.sessionMode.isLocked })]),
      Windows: () => new GLib.Variant('(s)', [JSON.stringify(this._windows())]),
      Screenshot: () => this._screenshot().then((png) => new GLib.Variant('(ay)', [png])),
      Pointer: (x, y) => { this._own(); this._expected = [Math.round(x), Math.round(y)]; this._pointer.notify_absolute_motion(this._now(), x, y); },
      Button: (button, pressed) => {
        this._own();
        this._pointer.notify_button(this._now(), BUTTONS[button] ?? button, pressed ? Clutter.ButtonState.PRESSED : Clutter.ButtonState.RELEASED);
      },
      Scroll: (direction, clicks) => {
        if (!(direction in SCROLL)) throw new Error(`no direction ${direction}`);
        for (let i = 0; i < clicks; i++) { this._own(); this._pointer.notify_discrete_scroll(this._now(), SCROLL[direction], Clutter.ScrollSource.WHEEL); }
      },
      Key: (keyval, pressed) => {
        this._own();
        // The agent's own Esc reaches the app: the person's Esc grab is let go for it.
        const escape = keyval === Clutter.KEY_Escape && this._escape.action;
        if (escape) this._grabEscape(false);
        this._keyboard.notify_keyval(this._now(), keyval, pressed ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
        if (escape && !pressed) GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => { if (this._overlayShown) this._grabEscape(true); return GLib.SOURCE_REMOVE; });
      },
      // Text with a character no key of the person's layout types (Mutter's virtual keyboard drops such a keysym), given
      // whole to the focused text field through its input method; false when no field takes input-method text (an X11
      // app). Never mixed with keys in one piece of text: an app handles its queued keys after the input method's text,
      // which GTK applies the moment it reads it, so a busy app got "Héllo" as "éHllo" however long this waited.
      // It still waits for the agent's earlier keys and clicks to leave the Shell (they go out at its next frame).
      Commit: async (text) => {
        await this._delivered();
        if (!Main.inputMethod.currentFocus) return new GLib.Variant('(b)', [false]);
        this._lastOwn = GLib.get_monotonic_time() / 1000;
        Main.inputMethod.commit(text);
        return new GLib.Variant('(b)', [true]);
      },
      Show: (json) => { this._show(JSON.parse(json)); },
      // The agent's pointer goes to (x, y): the pill steps to the other edge first if it is there (it never hides an
      // app's menu from agents nor takes their click).
      Dodge: (x, y) => { this._dodge(x, y); },
    };
    return Object.fromEntries(Object.entries(methods).map(([name, fn]) => [`${name}Async`, guarded(name, fn)]));
  }

  _emit(signal, value) { this._exported?.emit_signal(signal, new GLib.Variant('(s)', [value])); }
  _now() { return GLib.get_monotonic_time(); }
  _own() {
    this._lastOwn = this._ownSent = GLib.get_monotonic_time() / 1000;
    this._queued = true;
    this._watchOwnInput();
  }

  /**
   * The agent's input is in flight from the moment it is sent until two whole frames after the last of it, when the
   * Shell has handled it (it handles queued events at the start of a frame): the person's input is told apart from
   * there. Timed from the send instead, a loaded Shell that handled it 200 ms later took it for the person's.
   */
  _watchOwnInput() {
    this._ownFrames = 0;
    if (!this._ownUpdateId) {
      this._ownUpdateId = global.stage.connect('after-update', () => {
        if (++this._ownFrames < 2) { global.stage.queue_redraw(); return; }
        this._ownLanded();
      });
    }
    global.stage.queue_redraw();
  }

  _ownLanded() {
    if (this._ownUpdateId) global.stage.disconnect(this._ownUpdateId);
    this._ownUpdateId = 0;
    this._lastOwn = GLib.get_monotonic_time() / 1000;
  }

  /**
   * Resolves once the input this extension queued has been handled: the Shell handles queued events at the start of a
   * frame, and its virtual devices queue them from their own thread, so two whole frames after the last of them (half
   * a second at most: a frame that never comes, as while the screen is locked, must not hold the agent).
   */
  _delivered() {
    if (!this._queued) return Promise.resolve();
    this._queued = false;
    return new Promise((resolve) => {
      let frames = 0;
      const flush = { done: () => {
        if (flush.updateId) global.stage.disconnect(flush.updateId);
        if (flush.timerId) GLib.source_remove(flush.timerId);
        flush.updateId = flush.timerId = 0;
        this._flushes.delete(flush);
        resolve();
      } };
      flush.updateId = global.stage.connect('after-update', () => { if (++frames >= 2) flush.done(); else global.stage.queue_redraw(); });
      flush.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => { flush.timerId = 0; flush.done(); return GLib.SOURCE_REMOVE; });
      this._flushes.add(flush);
      global.stage.queue_redraw();
    });
  }

  // ── what the app's rules need ─────────────────────────────────────────────

  _windows() {
    const tracker = Shell.WindowTracker.get_default();
    const out = [];
    for (const actor of global.get_window_actors()) {
      const w = actor.meta_window;
      if (!w || w.minimized || !actor.visible || w.is_hidden?.()) continue;
      const r = w.get_frame_rect();
      if (r.width <= 1 || r.height <= 1) continue;
      const tracked = tracker.get_window_app(w);
      // A window no .desktop file names gets a made-up app ("window:3"): no id of its own.
      const app = tracked && !tracked.get_id()?.startsWith('window:') ? tracked : null;
      // While the Shell itself has the keys (the Alt+F2 run dialog, the overview's search) no window has the focus.
      out.push({
        id: w.get_id(), title: w.get_title() ?? '', pid: w.get_pid() > 0 ? w.get_pid() : undefined, focus: w.has_focus() && Main.modalCount === 0,
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
        ids: [w.get_sandboxed_app_id?.(), app?.get_id(), w.get_gtk_application_id(), w.get_wm_class(), w.get_wm_class_instance()].filter(Boolean),
        name: app?.get_name() ?? w.get_wm_class() ?? '',
        type: w.get_window_type(),
      });
    }
    return { windows: out, stage: { width: global.stage.width, height: global.stage.height } };
  }

  _screenshot() {
    return new Promise((resolve, reject) => {
      const stream = Gio.MemoryOutputStream.new_resizable();
      const shooter = new Shell.Screenshot();
      shooter.screenshot(false, stream, (source, result) => {
        try {
          source.screenshot_finish(result);
          stream.close(null);
          resolve(stream.steal_as_bytes().toArray());
        } catch (error) { reject(error); }
      });
    });
  }

  /** The person's own mouse or keys: any input the idle clock saw while none of the agent's was in flight or just handled, and the pointer moved by hand. */
  _watchPerson() {
    const idle = global.backend.get_core_idle_monitor?.() ?? Meta.IdleMonitor.get_core();
    let last = null;
    this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
      const now = GLib.get_monotonic_time() / 1000;
      const [x, y, mods] = global.get_pointer();
      let theirs = false;
      if (this._ownUpdateId && now - this._ownSent > OWN_IN_FLIGHT_MAX_MS) this._ownLanded();
      const quiet = !this._ownUpdateId && now - this._lastOwn > OWN_INPUT_MS;
      if (quiet && idle.get_idletime() < 60) theirs = true;
      if (last && (x !== last[0] || y !== last[1]) && !(this._expected && this._expected[0] === x && this._expected[1] === y) && quiet) theirs = true;
      if (quiet && (mods & (Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK))) theirs = true;
      last = [x, y];
      if (theirs) this._emit('Person', 'input');
      return GLib.SOURCE_CONTINUE;
    });
  }

  // ── the frame and the pill ────────────────────────────────────────────────

  /** `{shown, words, paused, stopped, lingerMs}` from the app. */
  _show(state) {
    if (!state.shown && !state.stopped) { this._hideOverlay(); return; }
    this._buildOverlay();
    this._words.text = state.words ?? '';
    this._dot.style = `width:9px;height:9px;border-radius:5px;background-color:${state.paused || state.stopped ? '#8e8e93' : AMBER};`;
    this._action.label = state.stopped ? 'Resume' : 'Stop  Esc';
    this._actionIs = state.stopped ? 'resume' : 'stop';
    for (const actor of [...this._frame, this._pill]) actor.show();
    this._overlayShown = true;
    this._grabEscape(!state.stopped);
    if (this._hideId) GLib.source_remove(this._hideId);
    this._hideId = 0;
    if (!state.stopped && state.lingerMs) this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, state.lingerMs, () => { this._hideId = 0; this._hideOverlay(); return GLib.SOURCE_REMOVE; });
  }

  _buildOverlay() {
    if (this._pill) return;
    this._frame = [];
    for (const m of Main.layoutManager.monitors) {
      for (const r of [[m.x, m.y, m.width, EDGE], [m.x, m.y + m.height - EDGE, m.width, EDGE], [m.x, m.y, EDGE, m.height], [m.x + m.width - EDGE, m.y, EDGE, m.height]]) {
        const edge = new St.Widget({ reactive: false, x: r[0], y: r[1], width: r[2], height: r[3], style: `background-color:${AMBER};` });
        Main.layoutManager.uiGroup.add_child(edge);
        this._frame.push(edge);
      }
    }
    this._dot = new St.Widget({ y_align: Clutter.ActorAlign.CENTER });
    this._words = new St.Label({ y_align: Clutter.ActorAlign.CENTER, style: 'color:#f5f5f7;font-size:10pt;' });
    this._action = new St.Button({ label: 'Stop', style: `background-color:${AMBER};color:#1d1d1f;border-radius:14px;padding:4px 12px;font-weight:bold;`, can_focus: false });
    this._action.connect('clicked', () => this._emit('Pill', this._actionIs ?? 'stop'));
    this._pill = new St.BoxLayout({ reactive: true, style: `background-color:#1d1d1f;border:2px solid ${AMBER};border-radius:20px;padding:4px 6px 4px 14px;spacing:10px;` });
    this._pill.add_child(this._dot);
    this._pill.add_child(this._words);
    this._pill.add_child(this._action);
    Main.layoutManager.addTopChrome(this._pill);
    this._edge = 'top';
    this._pill.connect('notify::width', () => this._placePill());
    this._placePill();
  }

  _placePill() {
    const m = Main.layoutManager.primaryMonitor;
    if (!m || !this._pill) return;
    const y = this._edge === 'top' ? m.y + Main.panel.height + 8 : m.y + m.height - this._pill.height - 12;
    this._pill.set_position(Math.round(m.x + (m.width - this._pill.width) / 2), y);
  }

  _dodge(x, y) {
    if (!this._pill?.visible) return;
    const [px, py] = this._pill.get_transformed_position();
    const [w, h] = this._pill.get_transformed_size();
    const m = 24;
    if (x < px - m || x > px + w + m || y < py - m || y > py + h + m) return;
    this._edge = this._edge === 'top' ? 'bottom' : 'top';
    this._placePill();
  }

  _hideOverlay(destroy = false) {
    this._overlayShown = false;
    this._grabEscape(false);
    for (const actor of [...(this._frame ?? []), ...(this._pill ? [this._pill] : [])]) {
      if (destroy) { if (actor === this._pill) Main.layoutManager.removeChrome(actor); actor.destroy(); } else actor.hide();
    }
    if (destroy) { this._frame = []; this._pill = null; }
  }

  /** Esc is the person's stop while an agent is at work (the frame shown): taken from apps for that while, given back after. */
  _grabEscape(on) {
    if (on && !this._escape.action) {
      const action = global.display.grab_accelerator('Escape', Meta.KeyBindingFlags.NONE);
      if (action !== Meta.KeyBindingAction.NONE) {
        this._escape.action = action;
        Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.ALL);
      }
    } else if (!on && this._escape.action) {
      global.display.ungrab_accelerator(this._escape.action);
      Main.wm.allowKeybinding(Meta.external_binding_name_for_action(this._escape.action), Shell.ActionMode.NONE);
      this._escape.action = 0;
    }
  }
}
