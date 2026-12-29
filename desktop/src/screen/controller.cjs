// One action of an agent on the person's screen (wiki features/person-computer-use), whatever the OS: the backend
// (linux-x11.cjs, linux-gnome.cjs, mac.cjs, windows.cjs) gives pixels, windows and input; this decides, on the
// computer, what is never done, and keeps the person in charge:
//   - before each action, the window it lands on (the one under the pointer, or the focused one for keys) is judged
//     (apps.cjs): tavya's own windows and system prompts are blocked, browsers refused, identity apps need lending;
//     typing into a password field is refused (the focused element, when the backend can tell), and a terminal
//     inside another app (role TERMINAL) is the Terminal app; keys with no focused window (the desktop shell's run
//     dialog or search, a launcher) are refused but for the chords that only move between windows (FOCUS_CHORDS);
//   - the person's own mouse or keys pause agents at once, for PAUSE_MS after their last input; Esc stops them until
//     the person resumes;
//   - screenshots leave out what agents may not see (browsers, identity apps not lent, tavya's windows);
//   - a saved login (fill_credential, tavya's own command: the agent never holds the value) is typed only into the
//     focused field of a window agents may use, never a terminal, and a password, key or other secret only into a
//     field the system's accessibility says is a password field. tavya checks first (no value: which app and field
//     it is), decides whether the login is that app's, then sends the value, typed only if the very field checked
//     still has the focus. After a secret is typed its field stays painted over in screenshots and copying it out of
//     that window is refused, for GUARD_MS or until the window closes.
// Refusals throw an Error with `.extra = {code, …}`, which the socket sends as the result's fields.
'use strict';
const crypto = require('node:crypto');
const { judgeWindow, appSite, norm } = require('./apps.cjs');
const { fitScale, screenshot } = require('./image.cjs');
const { parseChord } = require('./keys.cjs');

const ACTIONS = ['screenshot', 'click', 'double_click', 'triple_click', 'right_click', 'middle_click', 'move', 'drag', 'scroll', 'type', 'key', 'wait'];
const CLICKS = { click: ['left', 1], double_click: ['left', 2], triple_click: ['left', 3], right_click: ['right', 1], middle_click: ['middle', 1] };
/** The person's input pauses agents this long after it stops. */
const PAUSE_MS = 5000;
/** How long a screen is given to react before the screenshot after an action (the cloud computers' SETTLE_MS). */
const SETTLE_MS = 500;
const MAX_TEXT = 4000;
/** Chords that only move the focus between windows (or close a menu): allowed with no focused window. */
const FOCUS_CHORDS = ['alt+tab', 'alt+shift+tab', 'super+tab', 'super+shift+tab', 'alt+`', 'super+`', 'super+shift+`', 'alt+escape', 'super', 'escape']
  .map((chord) => parseChord(chord).sort((a, b) => a - b).join(','));
/** Keys that put nothing into a field: allowed in a password field (submit a filled sign-in, move on, cancel). */
const FIELD_KEYS = ['enter', 'tab', 'shift+tab', 'escape'].map((chord) => parseChord(chord).sort((a, b) => a - b).join(','));
const NO_FOCUS = 'No window has the keyboard focus (the desktop’s run dialog or search, a launcher, or the desktop itself): '
  + 'agents type only into a window. Click the window to type into first';
const MAX_WAIT_S = 30;
/** tavya's command that types a saved login: never an action an agent sends with a value of its own. */
const FILL = 'fill_credential';
/** A fill's check holds this long: the value is typed only into the field just checked. */
const FILL_CHECK_MS = 15_000;
/** After a secret is typed: its field painted over, and copying out of its window refused, this long (or until it closes). */
const GUARD_MS = 10 * 60_000;
/** Around the filled field (a show-password eye sits at its edge; a Wayland app's field is placed approximately). */
const GUARD_PAD = 8;
const KEY = { ctrl: 0xffe3, shift: 0xffe1, super: 0xffeb, c: 0x63, x: 0x78, insert: 0xff63, delete: 0xffff, menu: 0xff67, f10: 0xffc7 };
/** Chords that take text out of the focused window (copy, cut, its context menu). */
const takesOut = (syms) => {
  const has = (sym) => syms.includes(sym);
  const mod = has(KEY.ctrl) || has(KEY.super);
  return (mod && (has(KEY.c) || has(KEY.x) || has(KEY.insert))) || (has(KEY.shift) && (has(KEY.delete) || has(KEY.f10))) || has(KEY.menu);
};
/** Chords that paste whatever is selected anywhere (X11's primary selection: a selection is copied by itself). */
const pastesSelection = (syms) => syms.includes(KEY.shift) && syms.includes(KEY.insert) && syms.length === 2;
/** The smallest rectangle holding both. */
const union = (a, b) => {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};
const contains = (outer, r) => r.x >= outer.x - 2 && r.y >= outer.y - 2 && r.x + r.width <= outer.x + outer.width + 2 && r.y + r.height <= outer.y + outer.height + 2;
/** Where two frames of the screen differ inside `rect` (screen pixels), or undefined. */
function changedBox(before, after, rect) {
  if (!before?.bgrx || !after?.bgrx || before.width !== after.width || before.height !== after.height) return undefined;
  const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y);
  const x1 = Math.min(after.width, rect.x + rect.width), y1 = Math.min(after.height, rect.y + rect.height);
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * after.width + x) * 4;
      if (before.bgrx[i] === after.bgrx[i] && before.bgrx[i + 1] === after.bgrx[i + 1] && before.bgrx[i + 2] === after.bgrx[i + 2]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return maxX < 0 ? undefined : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}
const inside = (r, x, y) => !!r && x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
const near = (a, b) => (!a && !b) || (!!a && !!b && ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) <= 2));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const refuse = (code, error, extra = {}) => Object.assign(new Error(error), { extra: { code, ...extra } });

/** Rectangles of `a` not covered by `b`. */
function subtract(a, b) {
  const ix0 = Math.max(a.x, b.x), iy0 = Math.max(a.y, b.y), ix1 = Math.min(a.x + a.width, b.x + b.width), iy1 = Math.min(a.y + a.height, b.y + b.height);
  if (ix0 >= ix1 || iy0 >= iy1) return [a];
  const out = [];
  if (a.y < iy0) out.push({ x: a.x, y: a.y, width: a.width, height: iy0 - a.y });
  if (iy1 < a.y + a.height) out.push({ x: a.x, y: iy1, width: a.width, height: a.y + a.height - iy1 });
  if (a.x < ix0) out.push({ x: a.x, y: iy0, width: ix0 - a.x, height: iy1 - iy0 });
  if (ix1 < a.x + a.width) out.push({ x: ix1, y: iy0, width: a.x + a.width - ix1, height: iy1 - iy0 });
  return out;
}

/** What agents may not see of the windows (bottom to top): each hidden window's visible part. */
function hiddenAreas(windows, hide) {
  let areas = [];
  for (const window of windows) {
    if (hide(window)) areas.push({ ...window.rect });
    else areas = areas.flatMap((area) => subtract(area, window.rect));
  }
  return areas;
}

class ScreenController {
  /** @param {{backend: object, now?: () => number, settleMs?: number, onActing?: (what: object) => void, onState?: (state: object) => void}} options */
  constructor(options) {
    this.backend = options.backend;
    this.now = options.now ?? Date.now;
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.onActing = options.onActing ?? (() => {});
    this.onState = options.onState ?? (() => {});
    /** Windows that are tavya's frame around the screen (input passes through them): not windows to agents. */
    this.passThrough = options.passThrough ?? (() => false);
    /** Before the agent's pointer goes somewhere (screen pixels): tavya's pill steps aside. */
    this.beforePointer = options.beforePointer ?? (() => {});
    this.stopped = false;
    this.lastInput = 0;
    /** The field a fill_credential check found (its value may be typed there only), and secrets typed lately (guards). */
    this.pendingFill = undefined;
    this.guards = [];
    this.queue = Promise.resolve();
    this.unwatch = this.backend.watch?.((what) => this.person(what));
  }

  /** The person's own input: a pause, and Esc a stop. */
  person(what) {
    this.lastInput = this.now();
    if (what === 'escape' && !this.stopped) this.stop('escape');
  }

  stop(by = 'stop') { this.stopped = true; this.onState({ stopped: true, by }); }
  /** The person resumed (the pill, the tray): agents may act again. */
  resume() { if (!this.stopped) return false; this.stopped = false; this.onState({ stopped: false }); return true; }

  /** Refused while the person holds the screen. */
  held() {
    if (this.stopped) throw refuse('stopped', 'The person stopped agents on this screen');
    if (this.backend.locked?.()) throw refuse('locked', 'The screen is locked');
    const since = this.now() - this.lastInput;
    if (since < PAUSE_MS) throw refuse('paused', 'The person is using the computer', { resume_in: Math.ceil((PAUSE_MS - since) / 1000) });
  }

  /**
   * The windows where a secret was typed lately, with where its field is now (screen pixels, padded), the window
   * following it as it moves. Expired guards and those of closed windows go.
   */
  guarded(windows) {
    this.guards = this.guards.filter((g) => this.now() < g.until && windows.some((w) => w.id === g.windowId));
    return this.guards.map((g) => {
      const window = windows.find((w) => w.id === g.windowId);
      const field = g.rel && { x: window.rect.x + g.rel.x, y: window.rect.y + g.rel.y, width: g.rel.width, height: g.rel.height };
      return { ...g, window, ...(field ? { field } : {}) };
    });
  }

  /**
   * Where a saved login goes: the focused field of the focused window, which agents may use (blocked, browser and
   * identity apps not lent refuse as for typing), never a terminal or a launcher; a secret only into a field the
   * system's accessibility says is a password field.
   */
  async fillTarget(windows, lent, secret) {
    const launcher = windows.findLast((w) => w.popup && judgeWindow(w).key === 'terminal');
    if (launcher) throw refuse('blocked', 'A command launcher has the keys: a saved login is never typed into one');
    const window = await this.backend.focused(windows);
    if (!window) throw refuse('blocked', NO_FOCUS);
    const judged = this.allow(window, lent);
    const field = (await this.backend.focusedField?.(window)) ?? {};
    if (judged.key === 'terminal' || field.role === 'terminal') throw refuse('blocked', 'That is a terminal: a saved login is never typed into one');
    if (secret && field.secure !== true)
      throw refuse('not_password', `The focused field of ${judged.name} is not a password field, as the system’s accessibility tells it: a saved password, key or code `
        + 'is typed only into one. Click the password field first (or pass its x and y)');
    return { window, judged, field };
  }

  /** One command from tavya: `{args: {action, …}, lent: ['app:…'], task: {id, num}, fill?}`. One at a time. */
  run(command) {
    const next = this.queue.catch(() => {}).then(() => this.act(command));
    this.queue = next.catch(() => {});
    return next;
  }

  judge(window, lent) {
    if (!window) return { kind: 'ordinary', name: 'the desktop' };
    const judged = judgeWindow({ ids: window.ids, name: window.name, title: window.title, own: window.own, prompt: window.prompt, elevated: window.elevated });
    if (judged.kind === 'identity' && lent.has(appSite(judged.key))) return { ...judged, kind: 'ordinary', lent: true };
    return judged;
  }

  /** Throw the refusal a window calls for. */
  allow(window, lent) {
    const judged = this.judge(window, lent);
    if (judged.kind === 'blocked') throw refuse('blocked', judged.why);
    if (judged.kind === 'browser') throw refuse('browser', `${judged.name} is a web browser`);
    if (judged.kind === 'identity') throw refuse('needs_app', `${judged.name} holds the person’s signed-in identity`, { app: { key: judged.key, name: judged.name } });
    return judged;
  }

  async act({ args = {}, lent = [], task = {}, fill }) {
    const action = String(args.action ?? '');
    if (!ACTIONS.includes(action) && !(action === FILL && fill)) throw refuse('bad_request', `action must be one of ${ACTIONS.join(', ')}`);
    const lentSet = new Set(lent);
    this.held();
    const size = await this.backend.size();
    const scale = fitScale(size);
    const shown = { width: Math.floor(size.width * scale), height: Math.floor(size.height * scale) };
    const point = (xName, yName) => {
      const x = Number(args[xName]), y = Number(args[yName]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw refuse('bad_request', `${action} needs ${xName} and ${yName}`);
      if (x < 0 || y < 0 || x >= shown.width || y >= shown.height) throw refuse('bad_request', `(${x}, ${y}) is off the screenshot, which is ${shown.width}×${shown.height}`);
      return [Math.min(size.width - 1, Math.round(x / scale)), Math.min(size.height - 1, Math.round(y / scale))];
    };
    const windows = action === 'wait' || action === 'screenshot' ? undefined : await this.windows();
    const at = async (p) => { await this.beforePointer(p[0], p[1]); return this.allow(await this.backend.windowAt(p[0], p[1], windows), lentSet); };
    let done, target;
    const tell = (words) => this.onActing({ task, words, at: this.now() });
    // A secret typed lately: nothing takes it out of its window (a show-password toggle shows it painted over).
    const guards = windows ? this.guarded(windows) : [];
    const guardedHere = (p) => guards.find((g) => inside(g.window.rect, p[0], p[1]));
    const GUARDED = 'A saved password was just typed in that window: copying out of it is refused for a few minutes';
    if (action === FILL) return this.fill({ args, fill, lent: lentSet, windows, point, at, tell });
    if (CLICKS[action]) {
      const p = point('x', 'y');
      // The middle button pastes X11's selection anywhere; the right one opens a menu with Copy (or Show password).
      if (guards.length && action === 'middle_click') throw refuse('blocked', 'A saved password was just typed: the middle button (which pastes the selection) is refused for a few minutes');
      if (action === 'right_click' && guardedHere(p)) throw refuse('blocked', GUARDED);
      target = await at(p);
      const [button, count] = CLICKS[action];
      tell(`${action === 'click' ? 'Clicking' : action.replace('_click', '-clicking').replace(/^./, (c) => c.toUpperCase())} in ${target.name}`);
      await this.backend.move(p[0], p[1]);
      for (let i = 0; i < count; i++) { await this.backend.button(button, true); await this.backend.button(button, false); }
      done = `${action} at (${args.x}, ${args.y})`;
    } else if (action === 'move') {
      const p = point('x', 'y');
      await this.beforePointer(p[0], p[1]);
      await this.backend.move(p[0], p[1]);
      done = `moved to (${args.x}, ${args.y})`;
    } else if (action === 'drag') {
      const from = point('x', 'y'), to = point('to_x', 'to_y');
      if (guards.some((g) => inside(g.field ?? g.window.rect, from[0], from[1]))) throw refuse('blocked', GUARDED);
      target = await at(from);
      await at(to);
      tell(`Dragging in ${target.name}`);
      await this.backend.move(from[0], from[1]);
      await this.backend.button('left', true);
      for (let i = 1; i <= 8; i++) await this.backend.move(Math.round(from[0] + ((to[0] - from[0]) * i) / 8), Math.round(from[1] + ((to[1] - from[1]) * i) / 8));
      await this.backend.button('left', false);
      done = `dragged (${args.x}, ${args.y}) → (${args.to_x}, ${args.to_y})`;
    } else if (action === 'scroll') {
      const p = point('x', 'y');
      target = await at(p);
      const direction = String(args.direction ?? 'down');
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw refuse('bad_request', 'direction must be up, down, left or right');
      const amount = Math.max(1, Math.min(30, Math.round(Number(args.amount ?? 3)) || 3));
      tell(`Scrolling in ${target.name}`);
      await this.backend.move(p[0], p[1]);
      await this.backend.wheel(direction, amount);
      done = `scrolled ${direction} ${amount} at (${args.x}, ${args.y})`;
    } else if (action === 'type' || action === 'key') {
      // Keys go to the focused window, and in it to the focused element: a password field is never typed into, a
      // terminal inside an app is the Terminal. A launcher shown over everything (dmenu, rofi on X11) takes the keys
      // without taking the focus: it is their target then.
      const launcher = windows.findLast((w) => w.popup && judgeWindow(w).key === 'terminal');
      const focusedWindow = launcher ?? await this.backend.focused(windows);
      let syms;
      if (action === 'key') try { syms = parseChord(args.key); } catch (error) { throw refuse('bad_request', error.message); }
      if (!focusedWindow && (action === 'type' || !FOCUS_CHORDS.includes([...syms].sort((a, b) => a - b).join(','))))
        throw refuse('blocked', NO_FOCUS);
      target = focusedWindow ? this.allow(focusedWindow, lentSet) : { kind: 'ordinary', name: 'the desktop' };
      const putsNothing = action === 'key' && FIELD_KEYS.includes([...syms].sort((a, b) => a - b).join(','));
      const password = async () => {
        const role = focusedWindow && await this.backend.focusedRole?.(focusedWindow);
        if (role === 'password' && !putsNothing) throw refuse('blocked', 'The focused field is a password field: agents never type into one (a saved login goes in with fill_credential {screen: "person"})');
        if (role === 'terminal' && !lentSet.has(appSite('terminal'))) throw refuse('needs_app', `The focused element of ${target.name} is a terminal, which holds the person’s signed-in identity`, { app: { key: 'terminal', name: 'Terminal' } });
      };
      await password();
      if (action === 'type') {
        const text = String(args.text ?? '');
        if (!text) throw refuse('bad_request', 'type needs text');
        if (text.length > MAX_TEXT) throw refuse('bad_request', `type at most ${MAX_TEXT} characters at once`);
        tell(`Typing in ${target.name}`);
        const startedIn = focusedWindow?.id;
        // Stopped mid-text the moment the person touches anything, or the focus leaves the window it began in
        // (no keystrokes leak into another app, a chat or tavya).
        let previous = '';
        await this.backend.type(text, async (ch) => {
          this.held();
          const now = await this.backend.focused();
          if (now?.id !== startedIn) throw refuse('changed', 'The focus moved to another window while typing');
          // Tab and Enter move the focus within the window: onto a password field, the rest is not typed.
          if (previous === '\t' || previous === '\n') await password();
          previous = ch;
        });
        done = `typed ${text.length} characters`;
      } else {
        if (guards.length && (pastesSelection(syms) || (takesOut(syms) && guards.some((g) => g.windowId === focusedWindow?.id))))
          throw refuse('blocked', GUARDED);
        tell(`Pressing ${String(args.key)} in ${target.name}`);
        await this.backend.chord(syms);
        done = `pressed ${String(args.key)}`;
      }
    } else if (action === 'wait') {
      const seconds = Math.max(0, Math.min(MAX_WAIT_S, Number(args.seconds ?? 1) || 0));
      await sleep(seconds * 1000);
      done = `waited ${seconds}s`;
    } else done = 'screenshot';

    const look = action === 'screenshot' || args.screenshot !== false;
    if (look && action !== 'screenshot' && action !== 'wait') await sleep(this.settleMs);
    const after = await this.windows();
    const focused = await this.backend.focused(after).catch(() => undefined);
    const shownWindow = focused ? { app: this.judge(focused, lentSet).name, title: this.visibleTitle(focused, lentSet) } : undefined;
    if (!look) return { done, ...(shownWindow ? { window: shownWindow } : {}) };
    const frame = await this.backend.frame();
    // A filled secret's field is painted over just above its window (what is above that still shows).
    const filled = this.guarded(after).filter((g) => g.field);
    const stack = after.flatMap((w) => [w, ...filled.filter((g) => g.windowId === w.id).map((g) => ({ id: `filled:${w.id}`, rect: g.field, filled: true }))]);
    const hide = (w) => w.filled || this.hidden(this.judge(w, lentSet));
    const shot = screenshot(frame, hiddenAreas(stack, hide));
    const hidden = [...new Set(after.filter(hide).map((w) => this.judge(w, lentSet).name)), ...(filled.length ? ['the password field tavya filled'] : [])];
    return {
      done, ...(shownWindow ? { window: shownWindow } : {}),
      screenshot: { width: shot.width, height: shot.height },
      ...(shot.width !== size.width ? { screen: size, note: 'x and y are pixels of this screenshot, not of the screen' } : {}),
      ...(hidden.length ? { hidden: `Hidden from you: ${hidden.join(', ')}` } : {}),
      image: shot.data.toString('base64'), mimeType: shot.mimeType,
    };
  }

  /**
   * fill_credential, in two steps from tavya. `check` (no value): click the field when x and y are given, then say
   * which app and field have the focus. `write` (the value): typed, over what the field held, only if the very field
   * checked has the focus still; the typing stops the moment the person touches anything or the focus leaves.
   */
  async fill({ args, fill, lent, windows, point, at, tell }) {
    const secret = fill.secret === true;
    if (fill.phase === 'check') {
      this.pendingFill = undefined;
      if (args.x !== undefined || args.y !== undefined) {
        const p = point('x', 'y');
        const target = await at(p);
        tell(`Clicking in ${target.name}`);
        await this.backend.move(p[0], p[1]);
        await this.backend.button('left', true);
        await this.backend.button('left', false);
        await sleep(Math.min(this.settleMs, 300));
        windows = await this.windows();
      }
      const { window, judged, field } = await this.fillTarget(windows, lent, secret);
      this.pendingFill = { nonce: crypto.randomUUID(), windowId: window.id, rect: field.rect, secret, at: this.now() };
      return { checked: true, nonce: this.pendingFill.nonce, field: field.secure ? 'password' : 'text',
        app: { key: judged.key, name: judged.name, ids: [...new Set((window.ids ?? []).map(norm).filter(Boolean))].slice(0, 12) },
        window: { app: judged.name, title: this.visibleTitle(window, lent) } };
    }
    if (fill.phase !== 'write') throw refuse('bad_request', 'fill_credential: check, then write');
    const pending = this.pendingFill;
    this.pendingFill = undefined;
    const value = typeof fill.value === 'string' ? fill.value : '';
    if (!pending || pending.nonce !== fill.nonce || pending.secret !== secret || this.now() - pending.at > FILL_CHECK_MS)
      throw refuse('changed', 'The field checked for the saved login is not the one to type into any more: nothing was typed. Try again');
    if (!value || value.length > MAX_TEXT) throw refuse('bad_request', 'Nothing to type');
    const { window, judged, field } = await this.fillTarget(windows, lent, secret);
    if (window.id !== pending.windowId || !near(field.rect, pending.rect))
      throw refuse('changed', 'The focus moved after the field was checked: nothing was typed. Try again');
    const what = typeof fill.what === 'string' ? fill.what.slice(0, 40) : 'login';
    tell(`Typing a saved ${what} in ${judged.name}`);
    let begun = false;
    // The screen before, to see where the typing shows (accessibility's place for a field is not always right: GTK 4's is not).
    const before = secret ? await this.backend.frame().catch(() => undefined) : undefined;
    try {
      // Over what the field held (a retry types the whole value again, never after the last one).
      await this.backend.chord(parseChord(this.backend.kind === 'mac' ? 'cmd+a' : 'ctrl+a'));
      await this.backend.type(value, async () => {
        this.held();
        const now = await this.backend.focused();
        if (now?.id !== pending.windowId) throw refuse('changed', 'The focus moved to another window while typing');
        begun = true;
      });
    } catch (error) {
      // Its own refusals as they are; never a backend's words, which could hold a character of the value.
      const partly = begun ? ' (part of the saved login was typed, masked as the field is)' : '';
      if (error?.extra) throw refuse(error.extra.code, `${error.message}${partly}`, error.extra.resume_in !== undefined ? { resume_in: error.extra.resume_in } : {});
      throw refuse('failed', `Typing the saved login failed${partly}`);
    } finally {
      // A secret's field is guarded however far the typing got.
      if (secret && begun) await this.guard(window, field.rect, before);
    }
    return { done: 'filled', window: { app: judged.name, title: this.visibleTitle(window, lent) }, field: field.secure ? 'password' : 'text',
      ...(secret ? { masked: field.rect ? 'The field stays painted over in your screenshots, and copying out of this window is refused, for 10 minutes or until it closes.'
        : 'Copying out of this window is refused for 10 minutes or until it closes.' } : {}) };
  }

  /**
   * After a secret is typed into `window`: where its field is, kept painted over. Where the typing showed (the frames
   * before and after differ), from where its text begins to the window's right edge (a revealed password may be wider
   * than its dots, and a show-password eye sits at the field's end), with accessibility's place for the field when the
   * typing showed inside it; else accessibility's place alone. Relative to the window, so it follows the window.
   */
  async guard(window, rect, before) {
    await sleep(Math.min(this.settleMs, 300));
    const after = before && await this.backend.frame().catch(() => undefined);
    const shown = after && changedBox(before, after, window.rect);
    const strip = shown && { x: shown.x, y: shown.y, width: window.rect.x + window.rect.width - shown.x, height: shown.height };
    const box = strip ? (rect && contains(rect, shown) ? union(rect, strip) : strip) : rect;
    const rel = box && { x: box.x - window.rect.x - GUARD_PAD, y: box.y - window.rect.y - GUARD_PAD, width: box.width + 2 * GUARD_PAD, height: box.height + 2 * GUARD_PAD };
    this.guards = [...this.guards.filter((g) => g.windowId !== window.id), { windowId: window.id, ...(rel ? { rel } : {}), until: this.now() + GUARD_MS }];
  }

  async windows() { return (await this.backend.windows()).filter((window) => !this.passThrough(window)); }

  /** What agents may not see: browsers, identity apps not lent, tavya's windows and console (a system prompt stays visible). */
  hidden(judged) { return judged.kind === 'browser' || judged.kind === 'identity' || !!judged.hide; }

  /** A hidden window's title is not said either. */
  visibleTitle(window, lent) { return this.hidden(this.judge(window, lent)) ? '' : window.title; }

  close() { this.unwatch?.(); this.backend.close?.(); }
}

module.exports = { ScreenController, hiddenAreas, subtract, changedBox, PAUSE_MS, ACTIONS, FILL, FILL_CHECK_MS, GUARD_MS };
