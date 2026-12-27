// Password fields on Linux, through the accessibility bus (AT-SPI): before an agent types, the focused element of the
// focused window's app is looked up, and a password field (role PASSWORD_TEXT) refuses the keys — an agent never
// types into one, whatever the app (CEO, 2026-12-27: password fields stay blocked; no self-approval, blind-use guard).
// A terminal widget (role TERMINAL: VTE in a dropdown terminal or an IDE) counts as the Terminal app (apps.cjs).
// What it cannot see it cannot refuse: an app that exposes no accessibility (Electron and Qt apps unless the desktop's
// accessibility is on) — a stated trade-off; the system's own password prompts are blocked by window (apps.cjs).
'use strict';
const { DBus } = require('./dbus.cjs');

const ROOT = '/org/a11y/atspi/accessible/root';
const ROLE_PASSWORD_TEXT = 40;
const ROLE_TERMINAL = 60;
const STATE_FOCUSED = 12;
const STATE_SHOWING = 25;
const ROLE_FRAME = 23;
/** At most this many elements are looked at to find the focus (a big document shows thousands). */
const WALK_LIMIT = 600;

class Accessibility {
  /** The accessibility bus (its address from the session bus's org.a11y.Bus), or undefined where there is none. */
  static async open({ session } = {}) {
    let own;
    try {
      own = session ? undefined : await DBus.connect();
      const bus = session ?? own;
      const [address] = await bus.call({ destination: 'org.a11y.Bus', path: '/org/a11y/bus', interface: 'org.a11y.Bus', member: 'GetAddress' });
      const a11y = new Accessibility(await DBus.connect(address));
      await a11y.listen().catch(() => {});
      return a11y;
    } catch { return undefined; } finally { own?.close(); }
  }

  constructor(bus) {
    this.bus = bus;
    /** The element each app last said took the focus: bus name → path. */
    this.lastFocus = new Map();
  }

  /** Hear focus changes (apps send them once someone listens): the element with the focus is then known at once. */
  async listen() {
    await this.bus.call({ destination: 'org.a11y.atspi.Registry', path: '/org/a11y/atspi/registry', interface: 'org.a11y.atspi.Registry',
      member: 'RegisterEvent', signature: 's', body: ['object:state-changed:focused'] });
    await this.bus.on({ type: 'signal', interface: 'org.a11y.atspi.Event.Object', member: 'StateChanged' }, (m) => {
      if (m.body[0] !== 'focused' || !m.sender) return;
      if (m.body[1] === 1) this.lastFocus.set(m.sender, m.path);
      else if (this.lastFocus.get(m.sender) === m.path) this.lastFocus.delete(m.sender);
    });
  }

  ask(name, path, member) {
    return this.bus.call({ destination: name, path, interface: 'org.a11y.atspi.Accessible', member, timeoutMs: 1500 });
  }

  /** The bus names of the apps with this process id. */
  async appsOf(pid) {
    const [apps] = await this.ask('org.a11y.atspi.Registry', ROOT, 'GetChildren');
    const out = [];
    for (const [name] of apps) {
      const owner = await this.bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus',
        member: 'GetConnectionUnixProcessID', signature: 's', body: [name] }).catch(() => [undefined]);
      if (owner[0] === pid) out.push(name);
    }
    return out;
  }

  async element(name, path) {
    const [[role], [states]] = await Promise.all([this.ask(name, path, 'GetRole'), this.ask(name, path, 'GetState')]);
    const has = (state) => !!(states[state >> 5] & (1 << (state & 31)));
    return { name, path, role, focused: has(STATE_FOCUSED), showing: has(STATE_SHOWING) };
  }

  /** The focused element of an app: the one it last said took the focus, else found by walking what it shows. */
  async focusedOf(app) {
    const heard = this.lastFocus.get(app);
    if (heard) {
      const element = await this.element(app, heard).catch(() => undefined);
      if (element?.focused) return element;
    }
    let budget = WALK_LIMIT;
    const walk = async (path, depth) => {
      if (budget-- <= 0 || depth > 40) return undefined;
      const element = await this.element(app, path);
      if (path !== ROOT && !element.showing) return undefined;
      if (element.focused && element.role !== ROLE_FRAME) return element;
      const [children] = await this.ask(app, path, 'GetChildren');
      for (const [, child] of children) { const found = await walk(child, depth + 1); if (found) return found; }
      return undefined;
    };
    return walk(ROOT, 0).catch(() => undefined);
  }

  /** The focused element of the app(s) of process `pid`: {name, path, role} or undefined. */
  async focusedIn(pid) {
    for (const app of await this.appsOf(pid)) {
      const element = await this.focusedOf(app);
      if (element) return element;
    }
    return undefined;
  }

  /**
   * What the element with the keyboard focus in process `pid` is, where it matters to agents: 'password' (a password
   * field, never typed into), 'terminal' (a terminal inside another app, an editor's panel: the Terminal app), else
   * undefined.
   */
  async focusedRole(pid) {
    if (!pid) return undefined;
    const focused = await this.focusedIn(pid).catch(() => undefined);
    return focused?.role === ROLE_PASSWORD_TEXT ? 'password' : focused?.role === ROLE_TERMINAL ? 'terminal' : undefined;
  }

  close() { this.bus.close(); }
}

module.exports = { Accessibility, ROLE_PASSWORD_TEXT, ROLE_TERMINAL };
