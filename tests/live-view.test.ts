import { describe, expect, it, vi } from 'vitest';
import { inputCommands, liveViews } from '../browser-extension/lib/live-view.js';
import { inputBudget, tabInputEvents } from '../src/domain/tab-input.js';
import { raiseCommands, raiseWindow } from '../src/relay/raise-window.mjs';
import { windowTitle } from '../src/relay/local-browser.mjs';

/**
 * Show tab's live view, driven (#1840; wiki features/browser-extension § Show tab): the browser's side
 * (browser-extension/lib/live-view.js, run by the extension and by tavya's browser on a computer), what tavya lets
 * through to it (src/domain/tab-input.ts), and raising the real window on the computer it runs on
 * (src/relay/raise-window.mjs). The real Chromium end to end: tests/computer-browser.browser.test.ts; the console:
 * web/show-tab.browser.test.cjs.
 */
describe('the person’s input, as CDP commands in the tab', () => {
  it('a click, a double click, the right button, hovering and a drag', () => {
    expect(inputCommands({ t: 'mouse', type: 'down', x: 10, y: 20, button: 'left', clicks: 1 })).toEqual([['Input.dispatchMouseEvent',
      { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, modifiers: 0, clickCount: 1, pointerType: 'mouse' }]]);
    expect(inputCommands({ t: 'mouse', type: 'up', x: 10, y: 20, button: 'left', clicks: 2 })[0]![1]).toMatchObject({ type: 'mouseReleased', clickCount: 2, buttons: 0 });
    expect(inputCommands({ t: 'mouse', type: 'down', x: 1, y: 1, button: 'right' })[0]![1]).toMatchObject({ button: 'right', buttons: 2 });
    expect(inputCommands({ t: 'mouse', type: 'move', x: 5, y: 6 })[0]![1]).toEqual({ type: 'mouseMoved', x: 5, y: 6, button: 'none', buttons: 0, modifiers: 0, pointerType: 'mouse' });
    expect(inputCommands({ t: 'mouse', type: 'move', x: 5, y: 6, buttons: 1 })[0]![1]).toMatchObject({ button: 'left', buttons: 1 });
    expect(inputCommands({ t: 'mouse', type: 'down', x: 'a', y: 1 })).toEqual([]);
  });

  it('the wheel scrolls; keys type, press or make a shortcut; text and an IME’s composition', () => {
    expect(inputCommands({ t: 'wheel', x: 1, y: 2, dx: 0, dy: 120 })).toEqual([['Input.dispatchMouseEvent',
      { type: 'mouseWheel', x: 1, y: 2, deltaX: 0, deltaY: 120, modifiers: 0, pointerType: 'mouse' }]]);
    expect(inputCommands({ t: 'key', type: 'down', key: 'a', code: 'KeyA', keyCode: 65 })).toEqual([['Input.dispatchKeyEvent',
      { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 0, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, text: 'a', unmodifiedText: 'a' }]]);
    expect(inputCommands({ t: 'key', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13 })[0]![1]).toMatchObject({ type: 'keyDown', text: '\r' });
    expect(inputCommands({ t: 'key', type: 'down', key: 'Backspace', code: 'Backspace', keyCode: 8 })[0]![1]).toMatchObject({ type: 'rawKeyDown', windowsVirtualKeyCode: 8 });
    expect(inputCommands({ t: 'key', type: 'down', key: 'Backspace', keyCode: 8 })[0]![1]).not.toHaveProperty('text');
    // Control+A selects all: a shortcut types nothing.
    expect(inputCommands({ t: 'key', type: 'down', key: 'a', code: 'KeyA', keyCode: 65, mods: 2 })[0]![1]).toMatchObject({ type: 'rawKeyDown', modifiers: 2 });
    expect(inputCommands({ t: 'key', type: 'down', key: 'A', code: 'KeyA', keyCode: 65, mods: 8 })[0]![1]).toMatchObject({ type: 'keyDown', text: 'A', modifiers: 8 });
    expect(inputCommands({ t: 'key', type: 'up', key: 'a', code: 'KeyA', keyCode: 65 })[0]![1]).toMatchObject({ type: 'keyUp' });
    expect(inputCommands({ t: 'text', text: '123456' })).toEqual([['Input.insertText', { text: '123456' }]]);
    expect(inputCommands({ t: 'compose', text: 'にほ' })).toEqual([['Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 }]]);
    expect(inputCommands({ t: 'eval', code: 'x' })).toEqual([]);
  });
});

describe('what tavya lets through to the browser', () => {
  it('known shapes with finite numbers and bounded text; anything else is dropped', () => {
    expect(tabInputEvents([{ t: 'mouse', type: 'down', x: 1.234, y: 2, button: 'left', clicks: 9, extra: 'x' }, { t: 'mouse', type: 'down', x: -1, y: 2 },
      { t: 'mouse', type: 'down', x: Infinity, y: 2 }, { t: 'wheel', x: 1, y: 1, dx: 0, dy: 0 }, { t: 'key', type: 'down', key: 'x'.repeat(40) },
      { t: 'text', text: 'y'.repeat(20_000) }, { t: 'eval' }, null, 'click'])).toEqual([
      { t: 'mouse', type: 'down', x: 1.2, y: 2, button: 'left', clicks: 3 }, { t: 'text', text: 'y'.repeat(10_000) }]);
    expect(tabInputEvents(Array.from({ length: 300 }, () => ({ t: 'text', text: 'a' })))).toHaveLength(100);
    expect(tabInputEvents('nope')).toEqual([]);
  });

  it('at most 400 events a second per view', () => {
    let now = 0;
    const budget = inputBudget(400, () => now);
    expect(budget.take(300)).toBe(300);
    expect(budget.take(300)).toBe(100);
    expect(budget.take(1)).toBe(0);
    now = 1000;
    expect(budget.take(5)).toBe(5);
  });
});

/** A tab's CDP as live-view.js uses it: what it was sent, and how it answers. */
function fakeTab() {
  const sent: Array<[string, Record<string, unknown> | undefined]> = [];
  const posted: Record<string, any>[] = [];
  const cdp = { send: vi.fn(async (_tabId: number, method: string, params?: Record<string, unknown>) => {
    sent.push([method, params]);
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1200, clientHeight: 800 } };
    if (method === 'Page.captureScreenshot') return { data: 'JPEG' };
    return {};
  }), viewing: vi.fn() };
  const pages = { get: vi.fn(async (_task: unknown, pageId: number) => { if (pageId !== 2) throw Object.assign(new Error('That tab was closed.'), { extra: { code: 'no_page' } }); return { tabId: 7, pageId: 2 }; }),
    show: vi.fn(async () => undefined), unhide: vi.fn(async () => undefined) };
  const views = liveViews({ cdp, pages, post: (message: Record<string, any>) => posted.push(message) });
  return { cdp, pages, views, sent, posted, methods: () => sent.map(([method]) => method) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the browser’s side of the live view', () => {
  it('starts: the tab made active (Chrome paints only that), the page as it is now, then the screencast', async () => {
    const t = fakeTab();
    expect(await t.views.start({ view: 'v1', task: { id: 't' }, page_id: 2, max_width: 600, quality: 50 })).toEqual({ page_id: 2, width: 1200, height: 800 });
    await settle();
    expect(t.pages.unhide).toHaveBeenCalledWith(7);
    expect(t.pages.show).toHaveBeenCalledWith(7);
    expect(t.sent.find(([m]) => m === 'Page.startScreencast')![1]).toEqual({ format: 'jpeg', quality: 50, everyNthFrame: 1, maxWidth: 600 });
    // Its first picture is scaled to what the console shows.
    expect(t.sent.find(([m]) => m === 'Page.captureScreenshot')![1]).toEqual({ format: 'jpeg', quality: 50, clip: { x: 0, y: 0, width: 1200, height: 800, scale: 0.5 } });
    expect(t.posted).toEqual([{ type: 'frame', view: 'v1', seq: 1, data: 'JPEG', w: 1200, h: 800 }]);
    await expect(t.views.start({ view: 'v2', task: { id: 't' }, page_id: 3 })).rejects.toMatchObject({ extra: { code: 'no_page' } });
    await t.views.stopAll();
  });

  it('frames: each sent on, acknowledged to Chrome only once tavya painted it (or after 2 s); other tabs’ frames are left alone', async () => {
    vi.useFakeTimers();
    try {
      const t = fakeTab();
      await t.views.start({ view: 'v1', task: { id: 't' }, page_id: 2 });
      await vi.advanceTimersByTimeAsync(0);
      // Its sizes are the page's viewport (measured), not the frame's metadata (scaled with maxWidth).
      t.views.onEvent(7, 'Page.screencastFrame', { data: 'F2', sessionId: 41, metadata: { deviceWidth: 600, deviceHeight: 400 } });
      expect(t.posted.at(-1)).toEqual({ type: 'frame', view: 'v1', seq: 2, data: 'F2', w: 1200, h: 800 });
      expect(t.methods()).not.toContain('Page.screencastFrameAck');
      t.views.ack('v1', 2);
      expect(t.sent.filter(([m]) => m === 'Page.screencastFrameAck')).toEqual([['Page.screencastFrameAck', { sessionId: 41 }]]);
      t.views.onEvent(7, 'Page.screencastFrame', { data: 'F3', sessionId: 42, metadata: {} });
      await vi.advanceTimersByTimeAsync(2_001);
      expect(t.sent.filter(([m]) => m === 'Page.screencastFrameAck').at(-1)).toEqual(['Page.screencastFrameAck', { sessionId: 42 }]);
      // A frame of another site's frame session, or of a tab nobody looks at, is no frame of this view.
      const before = t.posted.length;
      t.views.onEvent(7, 'Page.screencastFrame', { data: 'X', sessionId: 43 }, 'frame-session');
      t.views.onEvent(9, 'Page.screencastFrame', { data: 'X', sessionId: 44 });
      expect(t.posted).toHaveLength(before);
      // …and is never acked here: an unviewed tab's frames are the driver's screenshot, which acks its own (#1839).
      expect(t.sent.filter(([m]) => m === 'Page.screencastFrameAck').at(-1)).toEqual(['Page.screencastFrameAck', { sessionId: 42 }]);
      await t.views.stopAll();
    } finally { vi.useRealTimers(); }
  });

  it('input: done in the tab in order; what it changed shows within 150 ms even when Chrome sends no frame', async () => {
    vi.useFakeTimers();
    try {
      const t = fakeTab();
      await t.views.start({ view: 'v1', task: { id: 't' }, page_id: 2 });
      await vi.advanceTimersByTimeAsync(0);
      const shots = () => t.sent.filter(([m]) => m === 'Page.captureScreenshot').length;
      const before = shots();
      await t.views.input('v1', [{ t: 'mouse', type: 'down', x: 3, y: 4, button: 'left', clicks: 1 }, { t: 'mouse', type: 'up', x: 3, y: 4, button: 'left', clicks: 1 },
        { t: 'text', text: '4821' }, { t: 'unknown' }]);
      expect(t.sent.filter(([m]) => m.startsWith('Input.')).map(([m, p]) => `${m}:${(p as any).type ?? (p as any).text}`))
        .toEqual(['Input.dispatchMouseEvent:mousePressed', 'Input.dispatchMouseEvent:mouseReleased', 'Input.insertText:4821']);
      await vi.advanceTimersByTimeAsync(150);
      expect(shots()).toBe(before + 1);
      // With a frame from the screencast meanwhile, no extra picture.
      await t.views.input('v1', [{ t: 'key', type: 'down', key: 'Enter', keyCode: 13 }]);
      t.views.onEvent(7, 'Page.screencastFrame', { data: 'F', sessionId: 1, metadata: {} });
      await vi.advanceTimersByTimeAsync(150);
      expect(shots()).toBe(before + 1);
      // A page that changes nothing still shows: a picture every 2.5 s without frames.
      await vi.advanceTimersByTimeAsync(2_500);
      expect(shots()).toBe(before + 2);
      await t.views.stopAll();
    } finally { vi.useRealTimers(); }
  });

  it('tells the driver its tab is viewed while a view lasts, so an agent’s screenshot leaves the screencast alone (#1839)', async () => {
    const t = fakeTab();
    await t.views.start({ view: 'v1', task: { id: 't' }, page_id: 2 });
    expect(t.cdp.viewing.mock.calls).toEqual([[7, true]]);
    // Taken over by another device: still viewed, never a gap the driver could start its own screencast in.
    await t.views.start({ view: 'v2', task: { id: 't' }, page_id: 2 });
    expect(t.cdp.viewing.mock.calls).toEqual([[7, true], [7, true]]);
    await t.views.stop('v2');
    expect(t.cdp.viewing.mock.calls.at(-1)).toEqual([7, false]);
    await t.views.start({ view: 'v3', task: { id: 't' }, page_id: 2 });
    t.views.tabGone(7);
    expect(t.cdp.viewing.mock.calls.at(-1)).toEqual([7, false]);
    // A driver without it (before #1839): nothing breaks.
    const bare = liveViews({ cdp: { send: async () => ({}) }, pages: { get: async () => ({ tabId: 1, pageId: 1 }), show: async () => undefined }, post: () => {} });
    await expect(bare.start({ view: 'b', task: 't', page_id: 1 })).resolves.toMatchObject({ page_id: 1 });
    await bare.stopAll();
  });

  it('ends: stopped (the screencast with it), the tab closed, or taken over by the person’s other device', async () => {
    const t = fakeTab();
    await t.views.start({ view: 'v1', task: { id: 't' }, page_id: 2 });
    await t.views.start({ view: 'v2', task: { id: 't' }, page_id: 2 });
    expect(t.posted).toContainEqual({ type: 'view-ended', view: 'v1', code: 'replaced', reason: 'Opened on another device.' });
    t.views.tabGone(7);
    expect(t.posted).toContainEqual({ type: 'view-ended', view: 'v2', code: 'closed', reason: 'That tab was closed.' });
    expect(t.views.size).toBe(0);
    await t.views.start({ view: 'v3', task: { id: 't' }, page_id: 2 });
    await t.views.stop('v3');
    expect(t.methods().at(-1)).toBe('Page.stopScreencast');
    // Input for a view that ended goes nowhere.
    const count = t.sent.length;
    await t.views.input('v3', [{ t: 'text', text: 'x' }]);
    expect(t.sent).toHaveLength(count);
  });
});

describe('raising the real window on its computer (what each desktop allows)', () => {
  const has = (...names: string[]) => (name: string) => names.includes(name);
  it('X11 and XWayland: EWMH through wmctrl or xdotool; nothing installed, nothing to run', () => {
    expect(raiseCommands({ title: 'tavya — Ada', pid: 42, platform: 'linux', env: { DISPLAY: ':0' }, has: has('wmctrl', 'xdotool') })).toEqual([
      { program: 'wmctrl', args: ['-a', 'tavya — Ada'] }, { program: 'xdotool', args: ['search', '--name', '^tavya — Ada', 'windowactivate'] }]);
    expect(raiseCommands({ title: 'tavya — Ada', pid: 42, platform: 'linux', env: { DISPLAY: ':0' }, has: has() })).toEqual([]);
  });

  it('Wayland: sway, Hyprland and KDE by their own tools; GNOME offers nothing', () => {
    const programs = (env: Record<string, string>, ...tools: string[]) => raiseCommands({ title: 'tavya — Ada', pid: 42, platform: 'linux', env, has: has(...tools) }).map((c) => c.program);
    expect(programs({ WAYLAND_DISPLAY: 'wayland-0', SWAYSOCK: '/run/sway' }, 'swaymsg')).toEqual(['swaymsg']);
    expect(raiseCommands({ title: 't', pid: 42, platform: 'linux', env: { WAYLAND_DISPLAY: 'w', SWAYSOCK: 's' }, has: has('swaymsg') })[0]!.args).toEqual(['[pid=42] focus']);
    expect(programs({ WAYLAND_DISPLAY: 'wayland-1', HYPRLAND_INSTANCE_SIGNATURE: 'x' }, 'hyprctl')).toEqual(['hyprctl']);
    expect(programs({ WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'KDE' }, 'kdotool')).toEqual(['kdotool']);
    // GNOME on Wayland (the owner's ThinkPad): nothing, so tavya names the window instead.
    expect(programs({ WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', XDG_SESSION_TYPE: 'wayland' }, 'wmctrl', 'xdotool')).toEqual([]);
    // …unless Chrome runs under XWayland there (its DISPLAY too).
    expect(programs({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'GNOME' }, 'wmctrl')).toEqual(['wmctrl']);
  });

  it('the window’s title: its own when Chrome’s launch titled it (#1837), else the shown tab’s, else by process only', () => {
    expect(windowTitle({ titled: true, title: 'tavya — Ada' })).toBe('tavya — Ada');
    // CDP opened the window (the titled launch never came): Chrome titles it by its active tab, which reveal just chose.
    expect(windowTitle({ titled: false, title: 'tavya — Ada', pageTitle: ' Choose a Profile ' })).toBe('Choose a Profile');
    expect(windowTitle({ titled: false, title: 'tavya — Ada', pageTitle: 'about:blank' })).toBeUndefined();
    expect(windowTitle({ titled: false, title: 'tavya — Ada', pageTitle: 'x'.repeat(300) })).toHaveLength(100);
    // No title: only what raises by process (sway, Hyprland), never a title search that might pick another window.
    const programs = (env: Record<string, string>) => raiseCommands({ title: undefined, pid: 42, platform: 'linux', env, has: has('wmctrl', 'xdotool', 'kdotool', 'swaymsg') }).map((c) => c.program);
    expect(programs({ DISPLAY: ':0' })).toEqual([]);
    expect(programs({ WAYLAND_DISPLAY: 'w', SWAYSOCK: 's', XDG_CURRENT_DESKTOP: 'KDE' })).toEqual(['swaymsg']);
    // An untitled window is matched by its start: Chrome's own title is "<page title> - Chromium".
    expect(raiseCommands({ title: 'Choose a Profile', pid: 42, platform: 'linux', env: { DISPLAY: ':0' }, has: has('xdotool') })[0]!.args).toEqual(['search', '--name', '^Choose a Profile', 'windowactivate']);
  });

  it('macOS and Windows: that Chrome’s own process, activated', () => {
    expect(raiseCommands({ title: 't', pid: 42, platform: 'darwin', env: {} })[0]).toMatchObject({ program: 'osascript', args: ['-l', 'JavaScript', '-e', expect.stringContaining('ProcessIdentifier(42)')] });
    expect(raiseCommands({ title: 't', pid: 42, platform: 'win32', env: {} })[0]).toMatchObject({ program: 'powershell.exe', args: expect.arrayContaining([expect.stringContaining('AppActivate(42)')]) });
    expect(raiseCommands({ title: 't', pid: undefined, platform: 'darwin', env: {} })).toEqual([]);
  });

  it('raised only when the desktop said yes; the first that does wins; never throws', async () => {
    const tried: string[] = [];
    const run = async (program: string) => { tried.push(program); return program === 'wmctrl' ? { code: 1, stdout: '' } : { code: 0, stdout: '' }; };
    expect(await raiseWindow({ title: 't', pid: 1, platform: 'linux', env: { DISPLAY: ':0' }, has: () => true, run })).toEqual({ raised: true, how: 'xdotool' });
    expect(tried).toEqual(['wmctrl', 'xdotool']);
    expect(await raiseWindow({ title: 't', pid: 1, platform: 'darwin', env: {}, run: async () => ({ code: 0, stdout: 'false\n' }) })).toEqual({ raised: false });
    expect(await raiseWindow({ title: 't', pid: 1, platform: 'win32', env: {}, run: async () => { throw new Error('no powershell'); } })).toEqual({ raised: false });
    expect(await raiseWindow({ title: 't', pid: 1, platform: 'linux', env: { WAYLAND_DISPLAY: 'w' }, has: () => true })).toEqual({ raised: false });
  });
});
