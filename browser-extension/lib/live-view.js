// Show tab's live view, driven (wiki features/browser-extension § Show tab): its person looks at a task's page from
// tavya — on their phone, or on a computer where that window stays behind others — and uses it there: what the tab
// paints streams to tavya (CDP's screencast, JPEG), and their clicks, scrolling and typing come back as CDP Input
// events on that very tab. One implementation for every browser tavya drives for a person: the extension
// (background.js, chrome.debugger) and tavya's browser on their computer (src/relay/local-browser.mjs, its pipe).
//
// It is the person's own input, from their own tavya session (the gateway admits only them: src/gateway/
// person-browser-routes.ts tabView), so nothing an agent's command is judged by applies here: no receipt, no log line
// of an agent's action, no site policy beyond the tab's own (a navigation it starts still goes through the tab's
// Fetch check, as any). Plain JavaScript, no dependencies: bundled into the CLI and the desktop app with commands.js.
//
// The protocol on tavya's socket (the extension's):
//   tavya → browser: {type: 'view-start', id, view, task, page_id, max_width?, max_height?, quality?} (answered with a
//     `result`: {page_id, width, height}); {type: 'view-input', view, events: [...]}; {type: 'view-ack', view, seq};
//     {type: 'view-stop', view}.
//   browser → tavya: {type: 'frame', view, seq, data (base64 JPEG), w, h} (w, h: the page's viewport in CSS pixels);
//     {type: 'view-ended', view, code, reason}.

/** The live view's input, one event each (src/domain/tab-input.ts checks them in tavya first; this checks again). */
const MOUSE = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' };
const BUTTONS = { none: 0, left: 1, right: 2, middle: 4 };
const MAX_TEXT = 10_000;
/** Frames on their way to tavya and not yet painted there: Chrome sends the next only once one is acknowledged. */
const ACK_WITHIN_MS = 2_000;
/** After input, a picture this soon unless the screencast sent one (a window Chrome stops painting sends none). */
const AFTER_INPUT_MS = 150;
/** With no frame for this long (a page that does not change, or is not painted), one picture anyway. */
const IDLE_PICTURE_MS = 2_500;
/** A first picture or one after input that takes longer is not waited for (a locked screen paints nothing). */
const PICTURE_MS = 3_000;
const DEFAULT_QUALITY = 60;

const number = (value, min, max) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : undefined);
const modifiers = (value) => (Number.isInteger(value) ? value & 15 : 0);

/**
 * One event of the person's (as the console sends it) as the CDP commands that do it in the tab; [] for anything it
 * does not know. Coordinates are the page's viewport, in CSS pixels.
 *   {t: 'mouse', type: down|up|move, x, y, button?: left|middle|right|none, buttons?, clicks?, mods?}
 *   {t: 'wheel', x, y, dx, dy, mods?}
 *   {t: 'key', type: down|up, key, code?, keyCode?, text?, mods?}
 *   {t: 'text', text}                  (typed or pasted text, an IME's committed text)
 *   {t: 'compose', text}               (an IME's text being composed: shown underlined in the page, not yet typed)
 */
export function inputCommands(event) {
  if (!event || typeof event !== 'object') return [];
  const mods = modifiers(event.mods);
  if (event.t === 'mouse') {
    const type = MOUSE[event.type];
    const x = number(event.x, 0, 100_000), y = number(event.y, 0, 100_000);
    if (!type || x === undefined || y === undefined) return [];
    const button = event.type === 'move' && !event.buttons ? 'none' : (Object.hasOwn(BUTTONS, event.button) ? event.button : 'left');
    const held = Number.isInteger(event.buttons) ? event.buttons & 7 : (event.type === 'down' ? BUTTONS[button] : 0);
    return [['Input.dispatchMouseEvent', { type, x, y, button, buttons: held, modifiers: mods,
      ...(event.type === 'move' ? {} : { clickCount: number(event.clicks, 1, 3) ?? 1 }), pointerType: 'mouse' }]];
  }
  if (event.t === 'wheel') {
    const x = number(event.x, 0, 100_000), y = number(event.y, 0, 100_000);
    const dx = number(event.dx, -10_000, 10_000) ?? 0, dy = number(event.dy, -10_000, 10_000) ?? 0;
    if (x === undefined || y === undefined || (!dx && !dy)) return [];
    return [['Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, modifiers: mods, pointerType: 'mouse' }]];
  }
  if (event.t === 'key') {
    if ((event.type !== 'down' && event.type !== 'up') || typeof event.key !== 'string' || !event.key || event.key.length > 32) return [];
    const keyCode = number(event.keyCode, 0, 255);
    const code = typeof event.code === 'string' ? event.code.slice(0, 32) : '';
    const base = { key: event.key, code, modifiers: mods, ...(keyCode !== undefined ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode } : {}) };
    if (event.type === 'up') return [['Input.dispatchKeyEvent', { type: 'keyUp', ...base }]];
    // A key that types (a letter, Enter) types; with Control, Alt or Meta it is a shortcut, which types nothing.
    const chord = mods & 7;
    const text = chord ? '' : typeof event.text === 'string' ? event.text.slice(0, 4) : event.key === 'Enter' ? '\r' : [...event.key].length === 1 ? event.key : '';
    return [['Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) }]];
  }
  if (event.t === 'text') {
    if (typeof event.text !== 'string' || !event.text) return [];
    return [['Input.insertText', { text: event.text.slice(0, MAX_TEXT) }]];
  }
  if (event.t === 'compose') {
    if (typeof event.text !== 'string') return [];
    const text = event.text.slice(0, 200);
    return [['Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }]];
  }
  return [];
}

/**
 * The live views of one browser. `host`:
 * - `cdp`: driver.js (`send(tabId, method, params)`);
 * - `pages`: the host's pages (`get(task, pageId)` → {tabId, pageId}, refusing with code `no_page`; `show(tabId)` makes it
 *   its window's active tab, so Chrome paints it; `unhide(tabId)` restores a minimised window);
 * - `post(message)`: to tavya, on the socket the view started on (dropped when it is gone).
 * Returns `start(message)`, `input(view, events)`, `ack(view, seq)`, `stop(view)`, `stopAll()`, `tabGone(tabId)` and
 * `onEvent(tabId, method, params, session)` (every CDP event of the tabs it drives).
 */
export function liveViews({ cdp, pages, post, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const views = new Map();
  // The driver's screenshots leave a viewed tab's screencast and its pacing to this (#1839's driver.viewing: an agent's
  // take_screenshot meanwhile uses Page.captureScreenshot, the tab being shown). Optional: older drivers have none.
  const viewing = (tabId, on) => { try { cdp.viewing?.(tabId, on); } catch {} };
  const viewed = (tabId) => { for (const other of views.values()) if (other.tabId === tabId) return true; return false; };

  const ended = (entry, code, reason, stillViewed = false) => {
    if (views.get(entry.view) !== entry) return;
    views.delete(entry.view);
    clearTimer(entry.timer);
    for (const timer of entry.acks.values()) clearTimer(timer.timer);
    if (!stillViewed && !viewed(entry.tabId)) viewing(entry.tabId, false);
    post({ type: 'view-ended', view: entry.view, code, reason });
  };

  /** A picture of the tab now (no screencast frame came): sent as the next frame. */
  async function picture(entry) {
    if (views.get(entry.view) !== entry || entry.picturing) return;
    entry.picturing = true;
    try {
      const scale = entry.maxWidth && entry.w ? Math.min(1, entry.maxWidth / entry.w) : 1;
      const shot = await within(cdp.send(entry.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: entry.quality,
        ...(entry.w && entry.h && scale < 1 ? { clip: { x: 0, y: 0, width: entry.w, height: entry.h, scale } } : {}) }), PICTURE_MS);
      if (shot?.data) frame(entry, shot.data, entry.w, entry.h);
    } catch { /* not painted now: the next input or idle tick tries again */ } finally { entry.picturing = false; }
  }

  function frame(entry, data, w, h) {
    if (views.get(entry.view) !== entry) return;
    entry.seq += 1;
    if (w && h) { entry.w = w; entry.h = h; }
    post({ type: 'frame', view: entry.view, seq: entry.seq, data, w: entry.w, h: entry.h });
    idle(entry);
  }

  /** A page that changes nothing still shows: a picture after a while without one. */
  function idle(entry) {
    clearTimer(entry.timer);
    entry.timer = setTimer(() => { void picture(entry).finally(() => { if (views.get(entry.view) === entry) idle(entry); }); }, IDLE_PICTURE_MS);
  }

  /** The page's viewport again, at most once a second (its window was resized): what the console maps a point to. */
  async function measure(entry) {
    if (Date.now() - (entry.measured ?? 0) < 1000) return;
    entry.measured = Date.now();
    const { w, h } = await viewport(entry.tabId);
    if (w && h) { entry.w = w; entry.h = h; }
  }

  async function viewport(tabId) {
    const metrics = await cdp.send(tabId, 'Page.getLayoutMetrics').catch(() => undefined);
    const port = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
    return { w: Math.round(port?.clientWidth ?? 0), h: Math.round(port?.clientHeight ?? 0) };
  }

  async function start({ view, task, page_id: pageId, max_width: maxWidth, max_height: maxHeight, quality }) {
    if (typeof view !== 'string' || !view) throw Object.assign(new Error('no view'), { extra: { code: 'bad_request' } });
    const { tabId, pageId: page } = await pages.get(task, pageId);
    // One view per tab: a newer one (the person's other device) takes it over.
    for (const other of views.values()) if (other.tabId === tabId) ended(other, 'replaced', 'Opened on another device.', true);
    await pages.unhide?.(tabId);
    await pages.show(tabId);
    const { w, h } = await viewport(tabId);
    const entry = { view, tabId, page, seq: 0, w, h, measured: Date.now(), acks: new Map(), timer: undefined, picturing: false,
      quality: number(quality, 20, 90) ?? DEFAULT_QUALITY, maxWidth: number(maxWidth, 200, 4000), maxHeight: number(maxHeight, 200, 4000) };
    views.set(view, entry);
    viewing(tabId, true);
    await cdp.send(tabId, 'Page.startScreencast', { format: 'jpeg', quality: entry.quality, everyNthFrame: 1,
      ...(entry.maxWidth ? { maxWidth: Math.round(entry.maxWidth) } : {}), ...(entry.maxHeight ? { maxHeight: Math.round(entry.maxHeight) } : {}) }).catch(() => {});
    // The screencast sends a frame only once something paints: the page as it is now, first.
    void picture(entry);
    idle(entry);
    return { page_id: page, width: w, height: h };
  }

  async function input(view, events) {
    const entry = views.get(view);
    if (!entry || !Array.isArray(events)) return;
    for (const event of events.slice(0, 100)) {
      for (const [method, params] of inputCommands(event)) {
        try { await cdp.send(entry.tabId, method, params); } catch (error) {
          if (/not attached|no tab|no such|closed|detached/i.test(String(error?.message ?? error))) { ended(entry, 'closed', 'That tab was closed.'); return; }
        }
      }
    }
    // What it did shows within AFTER_INPUT_MS: the screencast's frame, else a picture.
    const before = entry.seq;
    setTimer(() => { if (entry.seq === before) void picture(entry); }, AFTER_INPUT_MS);
  }

  /** tavya painted frame `seq` (and every one before it): Chrome may send the next. */
  function ack(view, seq) {
    const entry = views.get(view);
    if (!entry) return;
    for (const [n, pending] of entry.acks) if (n <= seq) { entry.acks.delete(n); clearTimer(pending.timer); void cdp.send(entry.tabId, 'Page.screencastFrameAck', { sessionId: pending.session }).catch(() => {}); }
  }

  async function stop(view) {
    const entry = views.get(view);
    if (!entry) return;
    views.delete(view);
    clearTimer(entry.timer);
    for (const pending of entry.acks.values()) clearTimer(pending.timer);
    if (!viewed(entry.tabId)) {
      viewing(entry.tabId, false);
      await cdp.send(entry.tabId, 'Page.stopScreencast').catch(() => {});
    }
  }

  return {
    start, input, ack, stop,
    /** tavya's socket is gone: every view ends (tavya starts them again when its person looks again). */
    async stopAll() { for (const view of views.keys()) await stop(view); },
    /** A tab closed (or was given back to its person): its view says so. */
    tabGone(tabId) { for (const entry of views.values()) if (entry.tabId === tabId) ended(entry, 'closed', 'That tab was closed.'); },
    /** How many views are open (tests; the popup). */
    get size() { return views.size; },
    onEvent(tabId, method, params, session) {
      if (session || method !== 'Page.screencastFrame') return;
      const entry = [...views.values()].find((candidate) => candidate.tabId === tabId);
      // A tab nobody views: not this one's frame (the driver's screenshot acks its own; a stray one after stop needs none).
      if (!entry) return;
      const seq = entry.seq + 1;
      // Acknowledged once tavya painted it (back-pressure end to end: a slow phone gets fewer frames, never a queue),
      // or after ACK_WITHIN_MS whatever happened to tavya's answer.
      const pending = { session: params.sessionId, timer: setTimer(() => ack(entry.view, seq), ACK_WITHIN_MS) };
      entry.acks.set(seq, pending);
      // Its metadata's sizes are the frame's, not the page's (Chrome 153 scales them with maxWidth): the viewport is measured.
      frame(entry, params.data, entry.w, entry.h);
      void measure(entry);
    },
  };
}

/** `promise`, or a rejection after `ms` (its own late answer is dropped). */
function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })])
    .finally(() => { clearTimeout(timer); promise.catch?.(() => {}); });
}
