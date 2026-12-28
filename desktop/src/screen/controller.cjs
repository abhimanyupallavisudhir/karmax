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
//   - screenshots leave out what agents may not see (browsers, identity apps not lent, tavya's windows).
// Refusals throw an Error with `.extra = {code, …}`, which the socket sends as the result's fields.
'use strict';
const { judgeWindow, appSite } = require('./apps.cjs');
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
const NO_FOCUS = 'No window has the keyboard focus (the desktop’s run dialog or search, a launcher, or the desktop itself): '
  + 'agents type only into a window. Click the window to type into first';
const MAX_WAIT_S = 30;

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

  /** One command from tavya: `{args: {action, …}, lent: ['app:…'], task: {id, num}}`. One at a time. */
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

  async act({ args = {}, lent = [], task = {} }) {
    const action = String(args.action ?? '');
    if (!ACTIONS.includes(action)) throw refuse('bad_request', `action must be one of ${ACTIONS.join(', ')}`);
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
    if (CLICKS[action]) {
      const p = point('x', 'y');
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
      const password = async () => {
        const role = focusedWindow && await this.backend.focusedRole?.(focusedWindow);
        if (role === 'password') throw refuse('blocked', 'The focused field is a password field: agents never type into one');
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
    const hide = (w) => this.hidden(this.judge(w, lentSet));
    const shot = screenshot(frame, hiddenAreas(after, hide));
    const hidden = [...new Set(after.filter(hide).map((w) => this.judge(w, lentSet).name))];
    return {
      done, ...(shownWindow ? { window: shownWindow } : {}),
      screenshot: { width: shot.width, height: shot.height },
      ...(shot.width !== size.width ? { screen: size, note: 'x and y are pixels of this screenshot, not of the screen' } : {}),
      ...(hidden.length ? { hidden: `Hidden from you: ${hidden.join(', ')}` } : {}),
      image: shot.data.toString('base64'), mimeType: shot.mimeType,
    };
  }

  async windows() { return (await this.backend.windows()).filter((window) => !this.passThrough(window)); }

  /** What agents may not see: browsers, identity apps not lent, tavya's windows and console (a system prompt stays visible). */
  hidden(judged) { return judged.kind === 'browser' || judged.kind === 'identity' || !!judged.hide; }

  /** A hidden window's title is not said either. */
  visibleTitle(window, lent) { return this.hidden(this.judge(window, lent)) ? '' : window.title; }

  close() { this.unwatch?.(); this.backend.close?.(); }
}

module.exports = { ScreenController, hiddenAreas, subtract, PAUSE_MS, ACTIONS };
