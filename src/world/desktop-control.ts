/**
 * Seeing and controlling a Desktop computer's screen (wiki features/computer-use).
 *
 * Each provider's own controls, nothing installed per task:
 * - E2B Desktop: `xdotool` and `scrot` on DISPLAY :0, the tools E2B's own
 *   desktop SDK runs (its template ships them), one command per action.
 * - Daytona Computer Use: its toolbox API (`sandbox.computerUse`).
 *
 * Screenshots are shrunk by the provider before they leave the machine, to fit
 * `SHOT_BOX`; coordinates the agent gives are in that screenshot's pixels and
 * are mapped back to the screen here.
 */
import type { ExecOptions, ExecResult } from './types.js';

/** The largest screenshot an agent sees (WXGA). Claude itself shrinks images
 * past ~1.15 megapixels, which would silently break the coordinate mapping;
 * E2B's and Daytona's screens are 1024×768 by default, so those pass unscaled. */
export const SHOT_BOX = { width: 1280, height: 800 } as const;

export type MouseButton = 'left' | 'right' | 'middle';
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

export interface DesktopShot {
  data: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  /** The image's own size, in the pixels the agent's coordinates use. */
  width: number;
  height: number;
}

/** One screen's controls, in SCREEN pixels. */
export interface DesktopControl {
  screen(): Promise<{ width: number; height: number }>;
  /** A screenshot no larger than `box`, cursor included. */
  screenshot(box?: { width: number; height: number }): Promise<DesktopShot>;
  click(x: number, y: number, button: MouseButton, count: number): Promise<void>;
  move(x: number, y: number): Promise<void>;
  drag(from: [number, number], to: [number, number]): Promise<void>;
  scroll(x: number, y: number, direction: ScrollDirection, amount: number): Promise<void>;
  type(text: string): Promise<void>;
  /** A key or chord in canonical names (`ctrl+s`, `enter`, `alt+tab`, `F5`). */
  key(chord: string): Promise<void>;
  /** The focused window's title, if the screen has one. */
  activeWindow(): Promise<string | undefined>;
}

/** The scale that fits a screen into `box`, never above 1, in whole percent:
 * scrot resizes by whole percent, and every provider uses this same scale so
 * the agent's coordinates map back to within a pixel. */
export function fitScale(screen: { width: number; height: number }, box: { width: number; height: number } = SHOT_BOX): number {
  const exact = Math.min(1, box.width / screen.width, box.height / screen.height);
  return exact >= 1 ? 1 : Math.max(1, Math.floor(exact * 100)) / 100;
}

/** Width and height of a PNG or JPEG, read from its header. */
export function imageSize(data: Buffer): { width: number; height: number; mimeType: 'image/png' | 'image/jpeg' } {
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString('latin1', 12, 16) === 'IHDR')
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), mimeType: 'image/png' };
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let at = 2;
    while (at + 9 < data.length) {
      if (data[at] !== 0xff) { at += 1; continue; }
      const marker = data[at + 1]!;
      // SOF0..SOF15 carry the frame size; C4 (DHT), C8 (JPG) and CC (DAC) do not.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7), mimeType: 'image/jpeg' };
      at += 2 + data.readUInt16BE(at + 2);
    }
  }
  throw new Error('the screenshot is neither a PNG nor a JPEG');
}

// ── Keys ────────────────────────────────────────────────────────────────────

/** Canonical names agents use, and what X11 (xdotool) calls them. */
const X11_KEYS: Record<string, string> = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', super: 'super', win: 'super', windows: 'super',
  cmd: 'super', command: 'super', meta: 'super',
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'BackSpace',
  delete: 'Delete', del: 'Delete', insert: 'Insert', space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'Page_Up', page_up: 'Page_Up', pagedown: 'Page_Down', page_down: 'Page_Down',
  menu: 'Menu', capslock: 'Caps_Lock', printscreen: 'Print', print: 'Print',
  '+': 'plus', '-': 'minus', '=': 'equal', ',': 'comma', '.': 'period', '/': 'slash', '\\': 'backslash', ';': 'semicolon',
  "'": 'apostrophe', '`': 'grave', '[': 'bracketleft', ']': 'bracketright', ' ': 'space',
};
/** The same names as Daytona's toolbox (robotgo) spells them. */
const DAYTONA_KEYS: Record<string, string> = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', super: 'cmd', win: 'cmd', windows: 'cmd',
  cmd: 'cmd', command: 'cmd', meta: 'cmd',
  enter: 'enter', return: 'enter', esc: 'esc', escape: 'esc', tab: 'tab', backspace: 'backspace', delete: 'delete', del: 'delete',
  insert: 'insert', space: 'space', up: 'up', down: 'down', left: 'left', right: 'right', home: 'home', end: 'end',
  pageup: 'pageup', page_up: 'pageup', pagedown: 'pagedown', page_down: 'pagedown', menu: 'menu', capslock: 'capslock',
  printscreen: 'printscreen', print: 'printscreen',
};
const MODIFIERS = new Set(['ctrl', 'alt', 'shift', 'super', 'cmd']);

/**
 * Split a chord (`ctrl+shift+t`, `Return`, `ctrl++`) into its keys, each
 * mapped through `names`, else kept when it is a single character, an F-key
 * or an X keysym-like word. Anything else is refused, so nothing reaches a
 * command line that is not a key name.
 */
export function chordKeys(chord: string, names: Record<string, string>): string[] {
  const text = chord.trim();
  if (!text) throw new Error('key: give a key such as enter, ctrl+s or alt+tab');
  // `ctrl++` is ctrl and plus: a trailing + after a separator is a key.
  const parts = text.endsWith('++') ? [...text.slice(0, -2).split('+'), '+'] : text === '+' ? ['+'] : text.split('+');
  return parts.map((raw) => {
    const part = raw.trim();
    const lower = part.toLowerCase();
    if (names[lower] !== undefined) return names[lower]!;
    if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) return part.toUpperCase();
    if ([...part].length === 1) return part;
    if (/^[A-Za-z][A-Za-z0-9_]{1,31}$/.test(part)) return part;
    throw new Error(`key: unknown key "${part}"`);
  });
}

// ── E2B Desktop (X11 on :0) ─────────────────────────────────────────────────

type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

const CHUNK = 40;

/** A world whose screen is X11 on :0 with xdotool and scrot (E2B Desktop). */
export function x11Desktop(exec: Exec, display = ':0'): DesktopControl {
  const DISPLAY_ENV = { DISPLAY: display };
  const run = async (args: string[], timeoutMs = 30_000): Promise<string> => {
    const result = await exec('xdotool', args, { env: DISPLAY_ENV, timeoutMs });
    if (result.code !== 0) throw new Error(`the screen did not respond: ${(result.stderr || result.stdout).trim().slice(0, 300) || `xdotool exited ${result.code}`}`);
    return result.stdout;
  };
  let size: { width: number; height: number } | undefined;
  const screen = async () => {
    if (size) return size;
    const [width, height] = (await run(['getdisplaygeometry'])).trim().split(/\s+/).map(Number);
    if (!width || !height) throw new Error('the screen did not say its size');
    return (size = { width, height });
  };
  const button = (which: MouseButton) => (which === 'right' ? '3' : which === 'middle' ? '2' : '1');
  return {
    screen,
    async screenshot(box = SHOT_BOX) {
      const scale = fitScale(await screen(), box);
      // scrot's thumbnail is a smooth (anti-aliased) resize, in whole percent.
      const percent = Math.round(scale * 100);
      const name = `/tmp/kx-screen-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
      const file = scale < 1 ? `${name}-thumb.png` : `${name}.png`;
      const script = `scrot --pointer --overwrite ${scale < 1 ? `--thumb ${percent} ` : ''}${name}.png >/dev/null 2>&1 || exit 3; `
        + `base64 -w0 ${file}; status=$?; rm -f ${name}.png ${name}-thumb.png; exit $status`;
      const result = await exec('sh', ['-c', script], { env: DISPLAY_ENV, timeoutMs: 30_000 });
      if (result.code !== 0) throw new Error(`could not take a screenshot (${(result.stderr || '').trim().slice(0, 300) || `exit ${result.code}`})`);
      const data = Buffer.from(result.stdout.trim(), 'base64');
      const { width, height, mimeType } = imageSize(data);
      return { data, mimeType, width, height };
    },
    async click(x, y, which, count) {
      await run(['mousemove', '--sync', String(x), String(y), 'click', '--repeat', String(count), '--delay', '80', button(which)]);
    },
    async move(x, y) { await run(['mousemove', '--sync', String(x), String(y)]); },
    async drag([x1, y1], [x2, y2]) {
      await run(['mousemove', '--sync', String(x1), String(y1), 'mousedown', '1',
        'mousemove', '--sync', String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2)),
        'mousemove', '--sync', String(x2), String(y2), 'mouseup', '1']);
    },
    async scroll(x, y, direction, amount) {
      const wheel = { up: '4', down: '5', left: '6', right: '7' }[direction];
      await run(['mousemove', '--sync', String(x), String(y), 'click', '--repeat', String(amount), '--delay', '40', wheel]);
    },
    async type(text) {
      // xdotool types no newline (checked on E2B's template): each one is an Enter.
      // Chunks keep each command short; `--` ends options so text may start with -.
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      for (const [index, line] of lines.entries()) {
        const characters = [...line];
        for (let at = 0; at < characters.length; at += CHUNK)
          await run(['type', '--delay', '12', '--', characters.slice(at, at + CHUNK).join('')], 120_000);
        if (index < lines.length - 1) await run(['key', '--clearmodifiers', 'Return']);
      }
    },
    async key(chord) { await run(['key', '--clearmodifiers', '--', chordKeys(chord, X11_KEYS).join('+')]); },
    async activeWindow() {
      const result = await exec('xdotool', ['getactivewindow', 'getwindowname'], { env: DISPLAY_ENV, timeoutMs: 10_000 });
      return result.code === 0 ? result.stdout.trim() || undefined : undefined;
    },
  };
}

// ── Daytona Computer Use ────────────────────────────────────────────────────

/** The part of the Daytona SDK's `sandbox.computerUse` this uses. */
export interface DaytonaComputerUse {
  start(): Promise<unknown>;
  mouse: {
    click(x: number, y: number, button?: string, double?: boolean): Promise<unknown>;
    move(x: number, y: number): Promise<unknown>;
    drag(startX: number, startY: number, endX: number, endY: number, button?: string): Promise<unknown>;
    scroll(x: number, y: number, direction: 'up' | 'down', amount?: number): Promise<unknown>;
  };
  keyboard: {
    type(text: string, delay?: number): Promise<void>;
    press(key: string, modifiers?: string[]): Promise<void>;
  };
  screenshot: {
    takeCompressed(options?: { showCursor?: boolean; format?: string; quality?: number; scale?: number }): Promise<{ screenshot?: string }>;
  };
  display: {
    getInfo(): Promise<{ displays?: Array<{ width?: number; height?: number; isActive?: boolean }> }>;
    getWindows(): Promise<{ windows?: Array<{ id?: number; title?: string; isActive?: boolean }> }>;
  };
}

/** Daytona Computer Use through its toolbox API. Its window list marks no window
 * active (checked live 2026-12-21), so the focused one comes from the window
 * manager's `_NET_ACTIVE_WINDOW` and that window's name (xprop is in its image;
 * xdotool and scrot are not). */
export function daytonaDesktop(computer: DaytonaComputerUse, exec?: Exec): DesktopControl {
  let size: { width: number; height: number } | undefined;
  const screen = async () => {
    if (size) return size;
    const displays = (await computer.display.getInfo()).displays ?? [];
    const shown = displays.find((display) => display.isActive) ?? displays[0];
    if (!shown?.width || !shown.height) throw new Error('the screen did not say its size');
    return (size = { width: shown.width, height: shown.height });
  };
  return {
    screen,
    async screenshot(box = SHOT_BOX) {
      const scale = fitScale(await screen(), box);
      const shot = await computer.screenshot.takeCompressed({ format: 'png', showCursor: true, ...(scale < 1 ? { scale } : {}) });
      if (!shot.screenshot) throw new Error('could not take a screenshot');
      const data = Buffer.from(shot.screenshot.replace(/^data:[^,]*,/, ''), 'base64');
      const { width, height, mimeType } = imageSize(data);
      return { data, mimeType, width, height };
    },
    async click(x, y, button, count) {
      if (count === 2) { await computer.mouse.click(x, y, button, true); return; }
      for (let i = 0; i < count; i++) await computer.mouse.click(x, y, button);
    },
    async move(x, y) { await computer.mouse.move(x, y); },
    async drag([x1, y1], [x2, y2]) { await computer.mouse.drag(x1, y1, x2, y2, 'left'); },
    async scroll(x, y, direction, amount) {
      if (direction === 'left' || direction === 'right') {
        // Daytona's toolbox scrolls vertically only: shift turns the wheel sideways.
        throw new Error('this computer scrolls only up and down; use shift+scroll in apps that support it, or the scrollbar');
      }
      await computer.mouse.scroll(x, y, direction, amount);
    },
    async type(text) {
      // Enter between lines, as on E2B, rather than trusting how the toolbox types a newline.
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      for (const [index, line] of lines.entries()) {
        if (line) await computer.keyboard.type(line);
        if (index < lines.length - 1) await computer.keyboard.press('enter');
      }
    },
    async key(chord) {
      const keys = chordKeys(chord, DAYTONA_KEYS);
      const last = keys[keys.length - 1]!;
      const modifiers = keys.slice(0, -1);
      if (modifiers.some((modifier) => !MODIFIERS.has(modifier))) throw new Error(`key: only ctrl, alt, shift and super combine with a key ("${chord}")`);
      // robotgo names keys in lower case; a capital letter is shift and the letter.
      const capital = last.length === 1 && last !== last.toLowerCase();
      await computer.keyboard.press(last.toLowerCase(), capital && !modifiers.includes('shift') ? [...modifiers, 'shift'] : modifiers);
    },
    async activeWindow() {
      if (exec) {
        // Its ids are not the toolbox's, so the title comes from the window itself.
        const xprop = (args: string[]) => exec('xprop', args, { env: { DISPLAY: ':0' }, timeoutMs: 10_000 }).catch(() => undefined);
        const root = await xprop(['-root', '_NET_ACTIVE_WINDOW']);
        const id = root?.code === 0 ? root.stdout.match(/#\s*(0x[0-9a-f]+)/i)?.[1] : undefined;
        if (!id || Number.parseInt(id, 16) === 0) return undefined;
        const name = await xprop(['-id', id, '_NET_WM_NAME', 'WM_NAME']);
        const title = name?.code === 0 ? name.stdout.match(/=\s*"((?:[^"\\]|\\.)*)"/)?.[1] : undefined;
        return title ? title.replace(/\\(.)/g, '$1') : undefined;
      }
      const windows = (await computer.display.getWindows().catch(() => ({ windows: [] }))).windows ?? [];
      return windows.find((window) => window.isActive)?.title || undefined;
    },
  };
}
