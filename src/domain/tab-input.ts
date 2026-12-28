/**
 * The person's input to Show tab's live view (wiki features/browser-extension § Show tab), as the console sends it
 * and the browser does it (browser-extension/lib/live-view.js inputCommands): checked here before it is sent on, so
 * only these shapes, with finite numbers and bounded text, ever reach the person's browser. Anything else is dropped.
 * Pure: no I/O.
 *   {t: 'mouse', type: down|up|move, x, y, button?, buttons?, clicks?, mods?}
 *   {t: 'wheel', x, y, dx, dy, mods?}
 *   {t: 'key', type: down|up, key, code?, keyCode?, text?, mods?}
 *   {t: 'text', text}      typed, pasted or an IME's committed text
 *   {t: 'compose', text}   an IME's text still being composed
 */
export type TabInputEvent =
  | { t: 'mouse'; type: 'down' | 'up' | 'move'; x: number; y: number; button?: 'left' | 'middle' | 'right' | 'none'; buttons?: number; clicks?: number; mods?: number }
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number; mods?: number }
  | { t: 'key'; type: 'down' | 'up'; key: string; code?: string; keyCode?: number; text?: string; mods?: number }
  | { t: 'text'; text: string }
  | { t: 'compose'; text: string };

/** At most this many events in one message (a fast typist's burst, a paste is one). */
export const TAB_INPUT_BATCH = 100;
/** A paste of more than this is cut (a page's field takes no more). */
export const TAB_INPUT_TEXT = 10_000;
/** Per live view, per second: more is dropped (a runaway page script in the console, not a person). */
export const TAB_INPUT_PER_SECOND = 400;

const BUTTONS = new Set(['left', 'middle', 'right', 'none']);
const coordinate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100_000 ? Math.round(value * 10) / 10 : undefined;
const delta = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(-10_000, Math.min(10_000, Math.round(value))) : 0;
const mods = (value: unknown) => Number.isInteger(value) ? { mods: (value as number) & 15 } : {};
const short = (value: unknown, max: number) => typeof value === 'string' && value.length <= max ? value : undefined;

/** One event as it may go on, or undefined. */
export function tabInputEvent(raw: unknown): TabInputEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const e = raw as Record<string, unknown>;
  if (e.t === 'mouse') {
    const x = coordinate(e.x), y = coordinate(e.y);
    if ((e.type !== 'down' && e.type !== 'up' && e.type !== 'move') || x === undefined || y === undefined) return undefined;
    return { t: 'mouse', type: e.type, x, y, ...(typeof e.button === 'string' && BUTTONS.has(e.button) ? { button: e.button as 'left' } : {}),
      ...(Number.isInteger(e.buttons) ? { buttons: (e.buttons as number) & 7 } : {}),
      ...(Number.isInteger(e.clicks) ? { clicks: Math.max(1, Math.min(3, e.clicks as number)) } : {}), ...mods(e.mods) };
  }
  if (e.t === 'wheel') {
    const x = coordinate(e.x), y = coordinate(e.y), dx = delta(e.dx), dy = delta(e.dy);
    if (x === undefined || y === undefined || (!dx && !dy)) return undefined;
    return { t: 'wheel', x, y, dx, dy, ...mods(e.mods) };
  }
  if (e.t === 'key') {
    const key = short(e.key, 32);
    if ((e.type !== 'down' && e.type !== 'up') || !key) return undefined;
    const code = short(e.code, 32), text = short(e.text, 4);
    const keyCode = Number.isInteger(e.keyCode) && (e.keyCode as number) >= 0 && (e.keyCode as number) <= 255 ? e.keyCode as number : undefined;
    return { t: 'key', type: e.type, key, ...(code ? { code } : {}), ...(keyCode !== undefined ? { keyCode } : {}), ...(text !== undefined ? { text } : {}), ...mods(e.mods) };
  }
  if (e.t === 'text') return typeof e.text === 'string' && e.text ? { t: 'text', text: e.text.slice(0, TAB_INPUT_TEXT) } : undefined;
  if (e.t === 'compose') return typeof e.text === 'string' ? { t: 'compose', text: e.text.slice(0, 200) } : undefined;
  return undefined;
}

/** A message's events as they may go on (unknown ones dropped, at most TAB_INPUT_BATCH). */
export function tabInputEvents(raw: unknown): TabInputEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: TabInputEvent[] = [];
  for (const item of raw.slice(0, TAB_INPUT_BATCH)) {
    const event = tabInputEvent(item);
    if (event) out.push(event);
  }
  return out;
}

/** Counts a live view's events per second: `take(n)` says how many of the next `n` may go. */
export function inputBudget(perSecond = TAB_INPUT_PER_SECOND, now: () => number = Date.now) {
  let windowStart = now(), used = 0;
  return {
    take(n: number): number {
      const at = now();
      if (at - windowStart >= 1000) { windowStart = at; used = 0; }
      const allowed = Math.max(0, Math.min(n, perSecond - used));
      used += allowed;
      return allowed;
    },
  };
}
