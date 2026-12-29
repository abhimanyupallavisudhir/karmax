// Agents on the person's own screen (src/plugins/screen.cjs, src/screen/, wiki features/person-computer-use): what the
// computer itself judges, against a stand-in screen, on every OS (`npm test`). The real X11 screen is
// test/screen-x11.test.cjs.
'use strict';
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { describe, test } = require('node:test');
const { ScreenController, hiddenAreas, subtract, PAUSE_MS, FILL_CHECK_MS, GUARD_MS } = require('../src/screen/controller.cjs');
const { judgeWindow, appSite } = require('../src/screen/apps.cjs');
const { parseChord, charKeysym } = require('../src/screen/keys.cjs');
const { fitScale, screenshot } = require('../src/screen/image.cjs');
const { encodeMessage, decodeMessage, splitSignature, Variant, socketPath } = require('../src/screen/dbus.cjs');
const { screenUnavailable } = require('../src/screen/open.cjs');
const { pillWords } = require('../src/screen/overlay.cjs');
const { createScreen, createSharedScreen, screenTrayItems, ITEM, SCREEN_PROTOCOL } = require('../src/plugins/screen.cjs');

const until = async (check, ms = 5000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`timed out waiting for ${what}`);
};

/** A screen of windows (bottom to top) that records what was done to it. */
function standInScreen({ width = 1280, height = 800, windows = [], focus, password = false, role } = {}) {
  const done = [];
  const watchers = new Set();
  const screen = {
    windowsList: windows, focusId: focus ?? windows.at(-1)?.id, password, role, done,
    async size() { return { width, height }; },
    async frame() { const bgrx = Buffer.alloc(width * height * 4, 0xff); return { width, height, bgrx }; },
    async windows() { return screen.windowsList; },
    async windowAt(x, y, list) {
      const all = list ?? screen.windowsList;
      for (let i = all.length - 1; i >= 0; i--) { const r = all[i].rect; if (x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height) return all[i]; }
      return undefined;
    },
    async focused(list) { return (list ?? screen.windowsList).find((w) => w.id === screen.focusId); },
    async focusedRole(window) { done.push(['role?', window?.id]); return screen.password ? 'password' : screen.role; },
    async move(x, y) { done.push(['move', x, y]); },
    async button(name, down) { done.push(['button', name, down]); },
    async wheel(direction, clicks) { done.push(['wheel', direction, clicks]); },
    async chord(syms) { done.push(['chord', syms]); },
    async type(text, between) { for (const ch of text) { await between(ch); done.push(['char', ch]); } },
    watch(listener) { watchers.add(listener); return () => watchers.delete(listener); },
    person(what = 'input') { for (const w of watchers) w(what); },
    close() { screen.closed = true; },
  };
  return screen;
}
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const win = (id, ids, rect, extra = {}) => ({ id, client: null, ids, name: ids[0], title: `${ids[0]} window`, rect, own: false, ...extra });
const FULL = { x: 0, y: 0, width: 1280, height: 800 };

function controllerOn(screen, options = {}) {
  let now = 1_000_000;
  const states = [];
  const acting = [];
  const controller = new ScreenController({ backend: screen, settleMs: 0, now: () => now, onState: (s) => states.push(s), onActing: (a) => acting.push(a), ...options });
  return { controller, states, acting, tick: (ms) => { now += ms; } };
}
const refusal = async (promise) => { try { await promise; } catch (error) { return { message: error.message, ...error.extra }; } assert.fail('expected a refusal'); };

describe('what agents may do where (apps.cjs)', () => {
  test('tavya’s own windows and the system’s password prompts are blocked; browsers refused; identity apps by one key per app; others ordinary', () => {
    assert.equal(judgeWindow({ ids: ['xterm'], own: true }).kind, 'blocked');
    for (const ids of [['polkit-gnome-authentication-agent-1'], ['pinentry-gnome3'], ['gcr-prompter'], ['x11-ssh-askpass'], ['org.freedesktop.impl.portal.desktop.gnome']])
      assert.equal(judgeWindow({ ids }).kind, 'blocked', ids[0]);
    for (const ids of [['google-chrome'], ['org.mozilla.firefox', 'firefox'], ['Navigator', 'firefox'], ['brave-browser']])
      assert.equal(judgeWindow({ ids }).kind, 'browser', ids.join());
    // A .deb's and a Flatpak's Thunderbird are one app to lend.
    const deb = judgeWindow({ ids: ['thunderbird', 'Mail'], name: 'Mail' });
    const flatpak = judgeWindow({ ids: ['org.mozilla.Thunderbird.desktop'] });
    assert.deepEqual([deb.kind, deb.key, deb.name], ['identity', 'thunderbird', 'Thunderbird']);
    assert.equal(flatpak.key, 'thunderbird');
    assert.equal(judgeWindow({ ids: ['keepassxc'] }).kind, 'identity');
    assert.equal(judgeWindow({ ids: ['my-bank-app'] }).kind, 'identity');
    for (const ids of [['org.gnome.Nautilus'], ['libreoffice-calc', 'soffice'], ['code', 'Code'], ['jetbrains-idea'], ['org.gnome.Settings'], ['gimp']])
      assert.equal(judgeWindow({ ids }).kind, 'ordinary', ids[0]);
    assert.equal(appSite('Thunderbird'), 'app:thunderbird');
  });

  test('tavya’s console in a window that is no browser (a web-app wrapper) is blocked and hidden; other titles are not', () => {
    for (const title of ['tavya', '(3) For me · tavya', 'Fix login #12 · Website · tavya', 'Settings · tavya - Nativefier', 'tavya.io — WebCatalog'])
      assert.deepEqual(pick(judgeWindow({ ids: ['some-wrapper'], title }), ['kind', 'hide']), { kind: 'blocked', hide: true }, title);
    for (const title of ['tavya-notes.md - gedit', 'Notes about tavya', 'karmax — ~/tavyafiles', 'Untitled · Document'])
      assert.equal(judgeWindow({ ids: ['gedit'], title }).kind, 'ordinary', title);
  });

  test('terminals and command launchers are one identity app, Terminal (CEO, 27 Dec: a shell reads the unlocked keyring)', () => {
    for (const ids of [['gnome-terminal-server', 'org.gnome.Terminal'], ['org.gnome.Ptyxis'], ['kgx'], ['org.gnome.Console'], ['org.kde.konsole'], ['xterm'],
      ['URxvt', 'urxvt'], ['kitty'], ['Alacritty', 'alacritty'], ['org.wezfurlong.wezterm'], ['foot'], ['com.gexperts.Tilix'], ['terminator'],
      ['xfce4-terminal'], ['mate-terminal'], ['lxterminal'], ['qterminal'], ['terminology'], ['com.raggesilver.BlackBox'], ['st-256color'],
      ['dev.warp.Warp'], ['tabby'], ['hyper'], ['org.kde.krunner'], ['xfce4-appfinder'], ['Rofi', 'rofi'], ['dmenu'], ['ulauncher']]) {
      const judged = judgeWindow({ ids });
      assert.deepEqual([judged.kind, judged.key, judged.name], ['identity', 'terminal', 'Terminal'], ids.join());
    }
    assert.equal(appSite('terminal'), 'app:terminal');
  });

  test('keys: chords to keysyms, modifiers first; unknown names refused', () => {
    assert.deepEqual(parseChord('ctrl+shift+t'), [0xffe3, 0xffe1, 0x74]);
    assert.deepEqual(parseChord('Enter'), [0xff0d]);
    assert.deepEqual(parseChord('F5'), [0xffc2]);
    assert.equal(charKeysym('é'), 0xe9);
    assert.equal(charKeysym('€'), 0x01000000 + 0x20ac);
    assert.throws(() => parseChord('hyper+x'), /unknown key/);
  });
});

describe('screenshots (image.cjs)', () => {
  test('shrunk at a whole-percent scale to fit 1280×800, as tavya’s cloud computers; hidden rectangles painted over; a PNG', () => {
    assert.equal(fitScale({ width: 1280, height: 800 }), 1);
    assert.equal(fitScale({ width: 2560, height: 1600 }), 0.5);
    assert.equal(fitScale({ width: 1920, height: 1080 }), 0.66);
    const width = 40, height = 20;
    const frame = { width, height, bgrx: Buffer.alloc(width * height * 4, 0xff) };
    const shot = screenshot(frame, [{ x: 0, y: 0, width: 10, height: 20 }]);
    assert.equal(shot.mimeType, 'image/png');
    assert.deepEqual([shot.width, shot.height, shot.scale], [40, 20, 1]);
    assert.equal(shot.data.subarray(1, 4).toString(), 'PNG');
    // Decode the rows: the hidden column is grey, the rest white.
    const idat = [];
    for (let at = 8; at < shot.data.length;) { const n = shot.data.readUInt32BE(at); const type = shot.data.toString('latin1', at + 4, at + 8); if (type === 'IDAT') idat.push(shot.data.subarray(at + 8, at + 8 + n)); at += 12 + n; }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const row = raw.subarray(1, 1 + width * 3); // the first row (filter "none" or "up" on row 0 is the same)
    assert.ok(row[0] < 0x50 && row[3 * 5] < 0x50, 'hidden pixels are grey');
    assert.equal(row[3 * 20], 0xff);
  });

  test('what is hidden: a hidden window’s visible part (windows above it cut out)', () => {
    assert.deepEqual(subtract({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 5, height: 5 }), [{ x: 0, y: 0, width: 10, height: 10 }]);
    const browser = win(1, ['firefox'], { x: 0, y: 0, width: 100, height: 100 });
    const editor = win(2, ['gedit'], { x: 50, y: 0, width: 100, height: 100 });
    const areas = hiddenAreas([browser, editor], (w) => w.ids[0] === 'firefox');
    assert.deepEqual(areas, [{ x: 0, y: 0, width: 50, height: 100 }]);
    // A browser above everything is hidden whole.
    assert.deepEqual(hiddenAreas([editor, browser], (w) => w.ids[0] === 'firefox'), [browser.rect]);
  });
});

describe('the controller: each action judged on the computer', () => {
  test('a click in an ordinary app: the point scaled back to the screen, said in the timeline, a screenshot after', async () => {
    const screen = standInScreen({ width: 2560, height: 1600, windows: [win(1, ['libreoffice-calc'], { x: 0, y: 0, width: 2560, height: 1600 })] });
    const { controller, acting } = controllerOn(screen);
    const result = await controller.run({ args: { action: 'click', x: 100, y: 50 }, task: { id: 't', num: 7 } });
    assert.deepEqual(screen.done.slice(0, 3), [['move', 200, 100], ['button', 'left', true], ['button', 'left', false]]);
    assert.equal(result.done, 'click at (100, 50)');
    assert.deepEqual(result.screenshot, { width: 1280, height: 800 });
    assert.deepEqual(result.screen, { width: 2560, height: 1600 });
    assert.equal(result.mimeType, 'image/png');
    assert.equal(acting[0].words, 'Clicking in libreoffice-calc');
    assert.equal(acting[0].task.num, 7);
    assert.match(await refusal(controller.run({ args: { action: 'click', x: 1280, y: 10 } })).then((r) => r.message), /off the screenshot/);
  });

  test('tavya’s own window and a password prompt: blocked; a browser: refused (agents use person_browser); nothing is done', async () => {
    const own = win(1, ['tavya'], FULL, { own: true });
    const screen = standInScreen({ windows: [own] });
    const { controller } = controllerOn(screen);
    assert.equal((await refusal(controller.run({ args: { action: 'click', x: 10, y: 10 } }))).code, 'blocked');
    screen.windowsList = [win(2, ['polkit-gnome-authentication-agent-1'], FULL)];
    assert.equal((await refusal(controller.run({ args: { action: 'double_click', x: 10, y: 10 } }))).code, 'blocked');
    screen.windowsList = [win(3, ['google-chrome'], FULL)];
    const browser = await refusal(controller.run({ args: { action: 'scroll', x: 10, y: 10 } }));
    assert.equal(browser.code, 'browser');
    // Keys go to the focused window: the browser's too.
    screen.focusId = 3;
    assert.equal((await refusal(controller.run({ args: { action: 'type', text: 'hi' } }))).code, 'browser');
    assert.deepEqual(screen.done.filter(([what]) => what !== 'role?'), []);
  });

  test('an app holding the person’s identity: needs_app naming it, until it is lent', async () => {
    const screen = standInScreen({ windows: [win(1, ['org.mozilla.Thunderbird'], FULL)] });
    const { controller } = controllerOn(screen);
    const asked = await refusal(controller.run({ args: { action: 'click', x: 10, y: 10 }, lent: [] }));
    assert.equal(asked.code, 'needs_app');
    assert.deepEqual(asked.app, { key: 'thunderbird', name: 'Thunderbird' });
    const result = await controller.run({ args: { action: 'click', x: 10, y: 10 }, lent: ['app:thunderbird'] });
    assert.equal(result.done, 'click at (10, 10)');
  });

  test('screenshots hide browsers, identity apps not lent and tavya’s windows, and name what was hidden without its title', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL), win(2, ['firefox'], { x: 0, y: 0, width: 300, height: 200 }, { title: 'My bank — Firefox' }),
      win(3, ['signal-desktop'], { x: 400, y: 0, width: 300, height: 200 })], focus: 2 });
    const { controller } = controllerOn(screen);
    const shot = await controller.run({ args: { action: 'screenshot' } });
    assert.equal(shot.hidden, 'Hidden from you: firefox, Signal');
    assert.deepEqual(shot.window, { app: 'firefox', title: '' });
    assert.doesNotMatch(JSON.stringify({ ...shot, image: '' }), /My bank/);
    const lent = await controller.run({ args: { action: 'screenshot' }, lent: ['app:signal'] });
    assert.equal(lent.hidden, 'Hidden from you: firefox');
  });

  test('tavya’s console in a web-app wrapper: no click, no keys, hidden from screenshots (decisions stay the person’s)', async () => {
    const console_ = win(2, ['webcatalog'], { x: 0, y: 0, width: 300, height: 200 }, { title: 'Approve payment #12 · tavya' });
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL), console_], focus: 2 });
    const { controller } = controllerOn(screen);
    assert.equal((await refusal(controller.run({ args: { action: 'click', x: 10, y: 10 } }))).code, 'blocked');
    assert.equal((await refusal(controller.run({ args: { action: 'key', key: 'Return' } }))).code, 'blocked');
    const shot = await controller.run({ args: { action: 'screenshot' } });
    assert.equal(shot.hidden, 'Hidden from you: tavya');
    assert.doesNotMatch(JSON.stringify({ ...shot, image: '' }), /Approve payment/);
    assert.deepEqual(screen.done.filter(([what]) => what !== 'password?'), []);
  });

  test('a terminal is refused until the Terminal is lent; one inside an editor (role TERMINAL) too; the editor itself is ordinary', async () => {
    const screen = standInScreen({ windows: [win(1, ['code'], FULL), win(2, ['org.gnome.Ptyxis'], { x: 0, y: 0, width: 400, height: 300 })] });
    const { controller } = controllerOn(screen);
    const asked = await refusal(controller.run({ args: { action: 'type', text: 'secret-tool lookup tavya\n' } }));
    assert.equal(asked.code, 'needs_app');
    assert.deepEqual(asked.app, { key: 'terminal', name: 'Terminal' });
    assert.equal((await refusal(controller.run({ args: { action: 'click', x: 10, y: 10 } }))).code, 'needs_app');
    assert.deepEqual(screen.done.filter(([w]) => w === 'char'), []);
    assert.equal((await controller.run({ args: { action: 'type', text: 'ls' }, lent: ['app:terminal'] })).done, 'typed 2 characters');
    // VS Code is ordinary; its terminal panel, when accessibility says it has the focus, is the Terminal.
    screen.focusId = 1;
    assert.equal((await controller.run({ args: { action: 'type', text: 'x' } })).done, 'typed 1 characters');
    screen.role = 'terminal';
    const panel = await refusal(controller.run({ args: { action: 'type', text: 'whoami' } }));
    assert.deepEqual([panel.code, panel.app?.key], ['needs_app', 'terminal']);
    assert.equal((await controller.run({ args: { action: 'type', text: 'ok' }, lent: ['app:terminal'] })).done, 'typed 2 characters');
  });

  test('keys with no focused window (the run dialog, a launcher, the desktop) are refused, but for chords that only move between windows', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)], focus: 'none' });
    const { controller } = controllerOn(screen);
    const typed = await refusal(controller.run({ args: { action: 'type', text: 'gnome-terminal' } }));
    assert.equal(typed.code, 'blocked');
    assert.match(typed.message, /No window has the keyboard focus/);
    for (const key of ['enter', 'ctrl+v', 'a', 'alt+f2']) assert.equal((await refusal(controller.run({ args: { action: 'key', key } }))).code, 'blocked', key);
    for (const key of ['alt+tab', 'shift+alt+tab', 'super', 'escape', 'super+tab'])
      assert.equal((await controller.run({ args: { action: 'key', key } })).done, `pressed ${key}`, key);
    assert.deepEqual(screen.done.filter(([w]) => w === 'char'), []);
    // A launcher drawn over everything (dmenu, rofi) takes the keys without the focus: it is the Terminal.
    screen.focusId = 1;
    screen.windowsList = [win(1, ['gedit'], FULL), win(9, ['dmenu'], { x: 0, y: 0, width: 1280, height: 20 }, { popup: true })];
    assert.equal((await refusal(controller.run({ args: { action: 'type', text: 'xterm' } }))).code, 'needs_app');
  });

  test('a password field is never typed into, nor reached by Tab or Enter mid-text', async () => {
    const screen = standInScreen({ windows: [win(1, ['zenity'], FULL)], password: true });
    const { controller } = controllerOn(screen);
    const refused = await refusal(controller.run({ args: { action: 'type', text: 'secret' } }));
    assert.equal(refused.code, 'blocked');
    assert.match(refused.message, /password field/);
    assert.deepEqual(screen.done.filter(([w]) => w === 'char'), []);
    assert.equal((await refusal(controller.run({ args: { action: 'key', key: 'ctrl+v' } }))).code, 'blocked');
    screen.password = false;
    let calls = 0;
    screen.focusedRole = async () => (++calls > 1 ? 'password' : undefined); // the field after the Tab is a password field
    const tabbed = await refusal(controller.run({ args: { action: 'type', text: 'ada\tsecret' } }));
    assert.equal(tabbed.code, 'blocked');
    assert.deepEqual(screen.done.filter(([w]) => w === 'char').map(([, c]) => c).join(''), 'ada\t');
  });

  test('typing stops the moment the focus leaves the window it began in', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL), win(2, ['slack'], FULL)], focus: 1 });
    const { controller } = controllerOn(screen);
    const type = screen.type;
    screen.type = async (text, between) => type(text, async (ch) => { if (ch === 'c') screen.focusId = 2; await between(ch); });
    const refused = await refusal(controller.run({ args: { action: 'type', text: 'abcdef' } }));
    assert.equal(refused.code, 'changed');
    assert.equal(screen.done.filter(([w]) => w === 'char').map(([, c]) => c).join(''), 'ab');
  });

  test('the person’s own mouse or keys pause agents for 5 s; Esc stops them until Resume', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)] });
    const { controller, states, tick } = controllerOn(screen);
    screen.person('input');
    const paused = await refusal(controller.run({ args: { action: 'click', x: 1, y: 1 } }));
    assert.equal(paused.code, 'paused');
    assert.equal(paused.resume_in, PAUSE_MS / 1000);
    tick(PAUSE_MS);
    await controller.run({ args: { action: 'click', x: 1, y: 1 } });
    screen.person('escape');
    tick(PAUSE_MS);
    assert.equal((await refusal(controller.run({ args: { action: 'screenshot' } }))).code, 'stopped');
    assert.deepEqual(states, [{ stopped: true, by: 'escape' }]);
    assert.equal(controller.resume(), true);
    await controller.run({ args: { action: 'screenshot' } });
    screen.locked = () => true;
    assert.equal((await refusal(controller.run({ args: { action: 'screenshot' } }))).code, 'locked');
  });

  test('one action at a time; unknown actions and keys are bad requests', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)] });
    const { controller } = controllerOn(screen);
    assert.equal((await refusal(controller.run({ args: { action: 'format_disk' } }))).code, 'bad_request');
    assert.equal((await refusal(controller.run({ args: { action: 'key', key: 'hyper+q' } }))).code, 'bad_request');
    const order = [];
    const move = screen.move;
    screen.move = async (x, y) => { order.push(`start ${x}`); await new Promise((r) => setTimeout(r, 20)); order.push(`end ${x}`); return move(x, y); };
    await Promise.all([controller.run({ args: { action: 'move', x: 1, y: 1, screenshot: false } }), controller.run({ args: { action: 'move', x: 2, y: 2, screenshot: false } })]);
    assert.deepEqual(order, ['start 1', 'end 1', 'start 2', 'end 2']);
  });

  test('the frame around the screen is no window to agents', async () => {
    const edge = win(9, ['tavya'], { x: 0, y: 0, width: 1280, height: 4 }, { own: true });
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL), edge], focus: 1 });
    const { controller } = controllerOn(screen, { passThrough: (w) => w.id === 9 });
    assert.equal((await controller.run({ args: { action: 'click', x: 5, y: 2 } })).done, 'click at (5, 2)');
  });
});

describe('a saved login typed by tavya (fill_credential): the agent never holds it', () => {
  /** A screen with a sign-in window whose focused field is `field` ({secure, role, rect}). */
  const signIn = (field = { secure: true, rect: { x: 300, y: 300, width: 200, height: 30 } }, more = []) => {
    const zoom = win(7, ['us.zoom.xos', 'zoom'], { x: 200, y: 200, width: 500, height: 300 }, { name: 'Zoom', title: 'Sign in' });
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL), zoom, ...more], focus: 7 });
    screen.field = field;
    screen.focusedField = async (window) => { screen.done.push(['field?', window?.id]); return screen.field; };
    return screen;
  };
  const ZOOM = ['app:zoom'];
  const check = (controller, secret = true, args = {}, lent = ZOOM) => controller.run({ args: { action: 'fill_credential', ...args }, lent, fill: { phase: 'check', secret, what: 'password' } });
  const write = (controller, nonce, value = 'hunter2!', secret = true, lent = ZOOM) =>
    controller.run({ args: { action: 'fill_credential' }, lent, fill: { phase: 'write', nonce, secret, what: 'password', value } });
  const typed = (screen) => screen.done.filter(([what]) => what === 'char').map(([, ch]) => ch).join('');

  test('only tavya sends it: an agent’s own fill_credential (no login with it) is a bad request', async () => {
    const { controller } = controllerOn(signIn());
    assert.equal((await refusal(controller.run({ args: { action: 'fill_credential' } }))).code, 'bad_request');
  });

  test('the check types nothing and names the app and field; the write types the value over what the field held, into that field only', async () => {
    const screen = signIn();
    const { controller, acting } = controllerOn(screen);
    const checked = await check(controller);
    assert.deepEqual(pick(checked, ['checked', 'field']), { checked: true, field: 'password' });
    // Zoom holds the person's identity: lent to agents (as for any action in it), it is one key whatever its packaging.
    assert.deepEqual(pick(checked.app, ['key', 'name']), { key: 'zoom', name: 'Zoom' });
    assert.deepEqual(checked.app.ids, ['us.zoom.xos', 'zoom']);
    assert.equal(typeof checked.nonce, 'string');
    assert.equal(typed(screen), '', 'nothing typed by the check');
    const done = await write(controller, checked.nonce);
    assert.equal(typed(screen), 'hunter2!');
    // Select all first (a retry replaces, never appends), Ctrl+A off the Mac.
    const first = screen.done.findIndex(([what]) => what === 'chord' || what === 'char');
    assert.deepEqual(screen.done[first], ['chord', parseChord('ctrl+a')]);
    assert.equal(done.done, 'filled');
    assert.match(done.masked, /painted over/);
    assert.ok(!JSON.stringify(done).includes('hunter2'), 'the value is in no answer');
    assert.equal(acting.at(-1).words, 'Typing a saved password in Zoom');
    // A check is spent by its write: the same nonce again types nothing.
    assert.equal((await refusal(write(controller, checked.nonce))).code, 'changed');
    assert.equal(typed(screen), 'hunter2!');
  });

  test('on the Mac it selects with Cmd+A', async () => {
    const screen = signIn();
    screen.kind = 'mac';
    const { controller } = controllerOn(screen);
    await write(controller, (await check(controller)).nonce);
    assert.ok(screen.done.some(([what, syms]) => what === 'chord' && JSON.stringify(syms) === JSON.stringify(parseChord('cmd+a'))));
  });

  test('a secret goes only into a field accessibility calls a password field; a username into any field', async () => {
    const screen = signIn({ rect: { x: 300, y: 300, width: 200, height: 30 } });
    const { controller } = controllerOn(screen);
    const refused = await refusal(check(controller));
    assert.equal(refused.code, 'not_password');
    assert.match(refused.message, /not a password field/);
    // Secure keyboard entry alone (no field said) is no password field for a fill.
    screen.field = { role: 'password' };
    assert.equal((await refusal(check(controller))).code, 'not_password');
    screen.field = {};
    const checked = await check(controller, false);
    assert.equal(checked.field, 'text');
    await write(controller, checked.nonce, 'ada@example.com', false);
    assert.equal(typed(screen), 'ada@example.com');
  });

  test('never a browser, a terminal (lent or not, or one inside an app), tavya’s windows, a system prompt, an identity app not lent, or no window', async () => {
    const cases = [
      [win(9, ['firefox'], FULL), 'browser'],
      [win(9, ['gnome-terminal-server'], FULL), 'blocked', ['app:terminal']],
      [win(9, ['xterm'], FULL, { own: true }), 'blocked'],
      [win(9, ['pinentry-gnome3'], FULL), 'blocked'],
      [win(9, ['slack'], FULL), 'needs_app'],
      [win(9, ['us.zoom.xos'], FULL), 'needs_app', []],
    ];
    for (const [window, code, lent = ZOOM] of cases) {
      const screen = signIn(undefined, [window]);
      screen.focusId = 9;
      const { controller } = controllerOn(screen);
      assert.equal((await refusal(check(controller, true, {}, lent))).code, code, window.ids[0]);
    }
    const screen = signIn({ secure: false, role: 'terminal' });
    assert.equal((await refusal(check(controllerOn(screen).controller, false))).code, 'blocked');
    screen.focusId = undefined;
    assert.match((await refusal(check(controllerOn(screen).controller))).message, /No window has the keyboard focus/);
  });

  test('x and y click the field first (judged as any click)', async () => {
    const screen = signIn();
    const { controller } = controllerOn(screen);
    await check(controller, true, { x: 350, y: 310 });
    assert.deepEqual(screen.done.slice(0, 3), [['move', 350, 310], ['button', 'left', true], ['button', 'left', false]]);
    const browser = signIn(undefined, [win(9, ['firefox'], { x: 900, y: 0, width: 300, height: 300 })]);
    assert.equal((await refusal(check(controllerOn(browser).controller, true, { x: 950, y: 50 }))).code, 'browser');
    assert.ok(!browser.done.some(([what]) => what === 'button'));
  });

  test('typed only if the very field checked still has the focus, within the check’s time', async () => {
    const screen = signIn();
    const { controller, tick } = controllerOn(screen);
    let checked = await check(controller);
    screen.focusId = 1;
    assert.equal((await refusal(write(controller, checked.nonce))).code, 'changed');
    screen.focusId = 7;
    checked = await check(controller);
    screen.field = { ...screen.field, rect: { x: 300, y: 400, width: 200, height: 30 } };
    assert.equal((await refusal(write(controller, checked.nonce))).code, 'changed', 'another field of the window');
    checked = await check(controller);
    tick(FILL_CHECK_MS + 1);
    assert.equal((await refusal(write(controller, checked.nonce))).code, 'changed', 'too late');
    assert.equal((await refusal(write(controller, 'made-up'))).code, 'changed');
    assert.equal(typed(screen), '');
  });

  test('the person’s touch stops it mid-value; a backend’s own words never reach tavya (they could hold a character)', async () => {
    const screen = signIn();
    const { controller } = controllerOn(screen);
    const checked = await check(controller);
    let n = 0;
    screen.type = async (text, between) => { for (const ch of text) { await between(ch); screen.done.push(['char', ch]); if (++n === 3) screen.person(); } };
    const stopped = await refusal(write(controller, checked.nonce));
    assert.equal(stopped.code, 'paused');
    assert.match(stopped.message, /part of the saved login was typed/);
    const again = signIn();
    const c2 = controllerOn(again).controller;
    const nonce = (await check(c2)).nonce;
    again.type = async () => { throw new Error('could not type “hunter2!”'); };
    const failed = await refusal(write(c2, nonce));
    assert.equal(failed.code, 'failed');
    assert.ok(!JSON.stringify(failed).includes('hunter2'));
  });

  test('after a secret is typed its field stays painted over and nothing copies it out, for GUARD_MS or until its window closes', async () => {
    const screen = signIn();
    const { controller, tick } = controllerOn(screen);
    await write(controller, (await check(controller)).nonce);
    const painted = (shot, x, y) => { const [r, g, b] = pixelAt(Buffer.from(shot.image, 'base64'), x, y); return r < 0x50 && g < 0x50 && b < 0x50; };
    let shot = await controller.run({ lent: ZOOM, args: { action: 'screenshot' } });
    assert.match(shot.hidden, /the password field tavya filled/);
    assert.ok(painted(shot, 400, 315), 'the field (and the eye at its edge) painted over');
    assert.ok(painted(shot, 505, 315), 'its padding');
    assert.ok(!painted(shot, 250, 250), 'the rest of the window shows');
    // The window moves: the field painted where it went.
    const zoom = screen.windowsList[1];
    screen.windowsList[1] = { ...zoom, rect: { ...zoom.rect, x: zoom.rect.x + 100 } };
    assert.deepEqual(controller.guarded(screen.windowsList)[0].field, { x: 392, y: 292, width: 216, height: 46 });
    // Copy, cut and the context menu in that window; the middle button and Shift+Insert anywhere; a drag out of the field.
    for (const key of ['ctrl+c', 'ctrl+x', 'cmd+c', 'ctrl+insert', 'shift+delete', 'shift+f10', 'menu', 'shift+insert'])
      assert.equal((await refusal(controller.run({ lent: ZOOM, args: { action: 'key', key } }))).code, 'blocked', key);
    assert.equal((await refusal(controller.run({ lent: ZOOM, args: { action: 'right_click', x: 600, y: 250 } }))).code, 'blocked');
    assert.equal((await refusal(controller.run({ lent: ZOOM, args: { action: 'middle_click', x: 50, y: 50 } }))).code, 'blocked');
    assert.equal((await refusal(controller.run({ lent: ZOOM, args: { action: 'drag', x: 420, y: 310, to_x: 50, to_y: 50 } }))).code, 'blocked');
    // Everything else as ever: Enter signs in, a click elsewhere, ctrl+c in another window.
    assert.equal((await controller.run({ lent: ZOOM, args: { action: 'key', key: 'enter', screenshot: false } })).done, 'pressed enter');
    screen.focusId = 1;
    assert.equal((await controller.run({ lent: ZOOM, args: { action: 'key', key: 'ctrl+c' } })).done, 'pressed ctrl+c');
    screen.focusId = 7;
    tick(GUARD_MS);
    assert.equal((await controller.run({ lent: ZOOM, args: { action: 'key', key: 'ctrl+c' } })).done, 'pressed ctrl+c', 'the guard ends');
    shot = await controller.run({ lent: ZOOM, args: { action: 'screenshot' } });
    assert.equal(shot.hidden, undefined);
    assert.ok(!painted(shot, 500, 315));
    // A window that closes takes its guard with it.
    const other = signIn();
    const c2 = controllerOn(other).controller;
    await write(c2, (await check(c2)).nonce);
    other.windowsList = other.windowsList.filter((w) => w.id !== 7);
    assert.deepEqual(c2.guarded(other.windowsList), []);
  });

  test('the field painted is where the typing showed (accessibility’s place is trusted only around it: GTK 4’s is off)', async () => {
    const shows = (at) => {
      const screen = signIn();
      let bgrx = Buffer.alloc(1280 * 800 * 4, 0xff);
      screen.frame = async () => ({ width: 1280, height: 800, bgrx: Buffer.from(bgrx) });
      const type = screen.type;
      screen.type = async (text, between) => {
        await type(text, between);
        bgrx = Buffer.from(bgrx);
        for (let y = at.y; y < at.y + at.height; y++) for (let x = at.x; x < at.x + at.width; x++) bgrx.fill(0, (y * 1280 + x) * 4, (y * 1280 + x) * 4 + 3);
      };
      return screen;
    };
    // Inside accessibility's field (300, 300, 200×30): that field, stretched to the window's right edge (700).
    let screen = shows({ x: 310, y: 308, width: 60, height: 12 });
    let { controller } = controllerOn(screen);
    await write(controller, (await check(controller)).nonce);
    assert.deepEqual(controller.guarded(screen.windowsList)[0].field, { x: 292, y: 292, width: 416, height: 46 });
    // Elsewhere (accessibility was wrong): where it showed, to the window's right edge.
    screen = shows({ x: 400, y: 420, width: 50, height: 10 });
    ({ controller } = controllerOn(screen));
    await write(controller, (await check(controller)).nonce);
    assert.deepEqual(controller.guarded(screen.windowsList)[0].field, { x: 392, y: 412, width: 316, height: 26 });
  });

  test('a username or a one-time code leaves no guard', async () => {
    const screen = signIn({});
    const { controller } = controllerOn(screen);
    await write(controller, (await check(controller, false)).nonce, '123456', false);
    assert.deepEqual(controller.guarded(screen.windowsList), []);
  });
});

describe('the D-Bus client’s wire format (dbus.cjs)', () => {
  test('messages round-trip with structs, arrays, dicts and variants', () => {
    assert.deepEqual(splitSignature('sa{sv}(aiia{ss}iaiiasib)u'), ['s', 'a{sv}', '(aiia{ss}iaiiasib)', 'u']);
    const body = ['hello', { a: new Variant('u', 7), b: new Variant('s', 'x') }, [[4096, 0], 1, {}, 0, [], 0, [], 0, false], 3];
    const buf = encodeMessage(1, 5, { path: '/a/b', interface: 'i.f', member: 'M', destination: 'd.e' }, 'sa{sv}(aiia{ss}iaiiasib)u', body);
    const { message, length } = decodeMessage(buf);
    assert.equal(length, buf.length);
    assert.deepEqual([message.type, message.serial, message.path, message.member, message.destination], [1, 5, '/a/b', 'M', 'd.e']);
    assert.deepEqual(message.body, ['hello', { a: 7, b: 'x' }, [[4096, 0], 1, {}, 0, [], 0, [], 0, false], 3]);
    assert.equal(decodeMessage(buf.subarray(0, buf.length - 1)), undefined);
    assert.equal(socketPath('unix:path=/run/user/1000/bus'), '/run/user/1000/bus');
    assert.equal(socketPath('unix:abstract=/tmp/dbus-x,guid=1'), '\0/tmp/dbus-x');
  });
});

describe('the switch and its socket (plugins/screen.cjs)', () => {
  function settingsStore(saved = {}) {
    const values = { ...saved };
    return { values, get: (key, fallback) => (key in values ? values[key] : fallback), set: (key, value) => { values[key] = value; } };
  }
  /** A WebSocket class whose instances tavya's side drives. */
  function sockets() {
    const made = [];
    class FakeSocket {
      constructor(url, protocols) { Object.assign(this, { url, protocols, readyState: 0, sent: [] }); made.push(this); }
      send(data) { this.sent.push(JSON.parse(data)); }
      close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code, reason }); }
      open() { this.readyState = 1; this.onopen?.(); }
      tell(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
    }
    return { made, FakeSocket };
  }
  const token = (value = 'tva_access') => ({ has: () => true, secure: () => true, async accessToken() { return value; } });

  test('on: a socket to /ws/screen with the app’s sign-in; hello names the computer and the app’s version; actions run and answer; off closes it', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)] });
    const shared = createSharedScreen({ open: async () => screen, settleMs: 0 });
    const { made, FakeSocket } = sockets();
    const settings = settingsStore();
    const views = [];
    const one = createScreen({ origin: 'https://tavya.io', settings, version: '1.4.0', account: () => ({ id: 'u_ada' }), deviceToken: token(), shared,
      unavailable: () => undefined, onChange: (view) => views.push(view), label: 'thinkpad', WebSocket: FakeSocket });
    assert.deepEqual(one.view(), { enabled: false, status: 'off', detail: '', checked: false, label: ITEM });
    await one.set({ enabled: true });
    assert.equal(made.length, 1);
    assert.equal(made[0].url, 'wss://tavya.io/ws/screen');
    assert.deepEqual(made[0].protocols, [SCREEN_PROTOCOL, 'tva_access']);
    made[0].open();
    assert.equal(made[0].sent[0].type, 'hello');
    assert.deepEqual({ ...made[0].sent[0].device, id: 'x' }, { id: 'x', browser: 'thinkpad', version: 'desktop 1.4.0' });
    assert.equal(one.view().status, 'online');
    assert.equal(one.view().checked, true);
    assert.deepEqual(settings.values.screen.accounts, { u_ada: true });
    made[0].tell({ type: 'ping' });
    assert.deepEqual(made[0].sent.at(-1), { type: 'pong' });
    made[0].tell({ type: 'command', id: 'c1', name: 'desktop', args: { action: 'click', x: 3, y: 4, screenshot: false }, lent: [], task: { id: 't', num: 1 } });
    await until(() => made[0].sent.some((m) => m.id === 'c1'));
    assert.deepEqual(made[0].sent.find((m) => m.id === 'c1'), { type: 'result', id: 'c1', ok: true, data: { done: 'click at (3, 4)', window: { app: 'gedit', title: 'gedit window' } } });
    screen.windowsList = [win(2, ['firefox'], FULL)];
    made[0].tell({ type: 'command', id: 'c2', name: 'desktop', args: { action: 'click', x: 3, y: 4 } });
    await until(() => made[0].sent.some((m) => m.id === 'c2'));
    const refused = made[0].sent.find((m) => m.id === 'c2');
    assert.deepEqual([refused.ok, refused.code], [false, 'browser']);
    await one.set({ enabled: false });
    assert.equal(made[0].readyState, 3);
    assert.equal(one.view().status, 'off');
    assert.equal(screen.closed, true, 'the screen is let go once no account uses it');
  });

  test('a dropped socket reconnects; signed out (4003) ends it; where it cannot run it says why', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)] });
    const shared = createSharedScreen({ open: async () => screen });
    const { made, FakeSocket } = sockets();
    const one = createScreen({ origin: 'http://localhost:4500', settings: settingsStore({ screen: { accounts: { u_ada: true } } }), version: '1.4.0',
      account: () => ({ id: 'u_ada' }), deviceToken: token(), shared, unavailable: () => undefined, onChange: () => {}, WebSocket: FakeSocket });
    one.resume();
    await until(() => made.length === 1);
    assert.equal(made[0].url, 'ws://localhost:4500/ws/screen');
    made[0].open();
    made[0].close(1006);
    assert.equal(one.view().status, 'offline');
    assert.equal(one.view().label, `${ITEM} (reconnecting)`);
    one.nudge();
    await until(() => made.length === 2);
    made[1].open();
    made[1].close(4003, 'signed out');
    assert.equal(one.view().status, 'ended');
    const wayland = createScreen({ origin: 'https://tavya.io', settings: settingsStore(), version: '1.4.0', account: () => ({ id: 'u_bo' }), deviceToken: token(),
      shared: createSharedScreen({ open: async () => screen }), unavailable: () => 'not on Wayland yet', onChange: () => {}, WebSocket: FakeSocket });
    await wayland.set({ enabled: true });
    assert.equal(wayland.view().label, `${ITEM} (not on Wayland yet)`);
    assert.equal(made.length, 2);
  });

  test('the Mac’s secure keyboard entry (Esc hidden from tavya) reaches the pill', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)] });
    let hide;
    screen.escapeHidden = (listener) => { hide = listener; return () => { hide = undefined; }; };
    const told = [];
    const shared = createSharedScreen({ open: async () => screen, overlay: () => ({ escapeHidden: (on) => told.push(on), passThrough: () => false, acting() {}, paused() {}, stopped() {}, close() {} }) });
    const controller = await shared.controller();
    hide(true); hide(false);
    assert.deepEqual(told, [true, false]);
    controller.close();
    assert.equal(hide, undefined, 'let go with the screen');
  });

  test('Esc stops agents: tasks held by it hear `available` once when the person resumes', async () => {
    const screen = standInScreen({ windows: [win(1, ['gedit'], FULL)] });
    const shared = createSharedScreen({ open: async () => screen });
    const { made, FakeSocket } = sockets();
    const one = createScreen({ origin: 'https://tavya.io', settings: settingsStore(), version: '1.4.0', account: () => ({ id: 'u_ada' }), deviceToken: token(), shared,
      unavailable: () => undefined, onChange: () => {}, WebSocket: FakeSocket });
    await one.set({ enabled: true });
    made[0].open();
    screen.person('escape');
    assert.equal(one.view().status, 'stopped');
    assert.equal(shared.stopped, true);
    made[0].tell({ type: 'command', id: 'c1', name: 'desktop', args: { action: 'screenshot' } });
    await until(() => made[0].sent.some((m) => m.id === 'c1'));
    assert.equal(made[0].sent.find((m) => m.id === 'c1').code, 'stopped');
    const items = screenTrayItems([['s1', one.view(), 'Ada']], () => {}, { stopped: shared.stopped, resume: () => shared.resume() });
    assert.equal(items[1].label, 'Resume agents on this screen');
    // The person's own input also paused the controller: resuming waits that out.
    await new Promise((r) => setTimeout(r, 10));
    items[1].click();
    assert.equal(one.view().status, 'online');
    assert.deepEqual(made[0].sent.filter((m) => m.type === 'available'), [{ type: 'available' }]);
    shared.resume();
    assert.equal(made[0].sent.filter((m) => m.type === 'available').length, 1, 'once');
    await one.set({ enabled: false });
  });
});

describe('where it runs, and the pill', () => {
  test('Linux on X11 and on GNOME’s Wayland, the Mac from macOS 14, Windows with its helper; other Wayland desktops say why not', () => {
    assert.equal(screenUnavailable({ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, 'linux'), undefined);
    assert.equal(screenUnavailable({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, 'linux'), undefined);
    assert.equal(screenUnavailable({ WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }, 'linux'), 'on Wayland, GNOME only for now');
    assert.equal(screenUnavailable({}, 'linux'), 'no screen here');
    assert.equal(screenUnavailable({}, 'win32', {}, { helper: 'C:\\tavya\\resources\\tavya-screen.exe', exists: () => true }), undefined);
    assert.equal(screenUnavailable({}, 'win32', {}, { helper: 'C:\\tavya\\resources\\tavya-screen.exe', exists: () => false }), 'not in this build of the app');
    assert.equal(screenUnavailable({}, 'freebsd'), 'not on this system yet');
    assert.equal(screenUnavailable({}, 'darwin', { release: '23.6.0', helper: '/app/tavya-screen', exists: () => true }), undefined);
    assert.equal(screenUnavailable({}, 'darwin', { release: '22.6.0', helper: '/app/tavya-screen', exists: () => true }), 'needs macOS 14 or later');
    assert.equal(screenUnavailable({}, 'darwin', { release: '24.1.0', helper: '/app/tavya-screen', exists: () => false }), 'not in this build of the app');
  });
  test('the pill names the task and what it does', () => {
    assert.equal(pillWords({ task: { num: 12 }, words: 'Typing in gedit' }), '#12 · Typing in gedit');
    assert.equal(pillWords({ task: { num: 12 }, paused: true }), '#12 · paused while you use the computer');
    assert.equal(pillWords({ stopped: true }), 'Agents stopped on this screen');
  });
});

describe('the GNOME extension', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { installExtension, extensionDir, UUID } = require('../src/screen/linux-gnome.cjs');

  test('is installed for this app only, switched on once, and left alone when nothing changed', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-gnome-'));
    let listed = "['ding@rastersoft.com']";
    const calls = [];
    const run = async (bin, args) => { calls.push(args.join(' ')); if (args[0] === 'get') return listed; if (args[2] === 'enabled-extensions') listed = args[3]; return ''; };
    const first = await installExtension({ home, exe: '/opt/tavya/tavya', run });
    assert.deepEqual(first, { installed: true, changed: true });
    const dir = extensionDir(home);
    assert.ok(fs.existsSync(path.join(dir, 'extension.js')) && fs.existsSync(path.join(dir, 'metadata.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'allowed.json'), 'utf8')), { exe: ['/opt/tavya/tavya'] });
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'allowed.json')).mode & 0o077, 0, 'only the person reads who is allowed');
    assert.equal(listed, `['ding@rastersoft.com', '${UUID}']`, 'their other extensions stay on');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8')).uuid, UUID);
    const again = await installExtension({ home, exe: '/opt/tavya/tavya', run });
    assert.equal(again.changed, false);
    // An AppImage runs from a new place each start: the new one is the one allowed.
    await installExtension({ home, exe: '/tmp/.mount_tavyaX/tavya', run });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'allowed.json'), 'utf8')), { exe: ['/tmp/.mount_tavyaX/tavya'] });
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('text: keys while every character is on the layout; else one piece of input-method text, never mixed with keys', async () => {
    const { LinuxGnomeScreen } = require('../src/screen/linux-gnome.cjs');
    const sent = [];
    let taken = true;
    const bus = { call: async ({ member, body }) => { sent.push([member, ...(body ?? [])]); return member === 'Commit' ? [taken] : []; } };
    const screen = new LinuxGnomeScreen(bus, { a11y: null });
    await screen.type('Hi');
    assert.deepEqual(sent.map(([m, sym, down]) => `${m}:${sym.toString(16)}:${down}`), ['Key:48:true', 'Key:48:false', 'Key:69:true', 'Key:69:false']);
    sent.length = 0;
    const checked = [];
    await screen.type('Héllo, GNOME! é', async (ch) => { checked.push(ch); });
    assert.deepEqual(sent, [['Commit', 'Héllo, GNOME! é']], 'the H is not a key before the é (a busy app took "éHllo")');
    assert.deepEqual(checked, ['H'], 'the focus is checked before it');
    sent.length = 0;
    await assert.rejects(screen.type('é\nnext'), (e) => e.extra.code === 'bad_request' && /one line at a time/.test(e.message));
    taken = false;
    await assert.rejects(screen.type('café'), (e) => e.extra.code === 'bad_request' && /takes no input-method text/.test(e.message));
    assert.deepEqual(sent, [['Commit', 'café']], 'nothing is typed before a refusal');
  });
});

/** One pixel of a screenshot (8-bit RGB PNG, filters 0–4), as [r, g, b]. */
function pixelAt(png, x, y) {
  let width;
  const idat = [];
  for (let at = 8; at < png.length;) {
    const n = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    if (type === 'IHDR') width = png.readUInt32BE(at + 8);
    if (type === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + n));
    at += 12 + n;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  let prev = Buffer.alloc(stride);
  for (let row = 0; row <= y; row++) {
    const filter = raw[row * (stride + 1)];
    const line = Buffer.from(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= 3 ? line[i - 3] : 0, b = prev[i], c = i >= 3 ? prev[i - 3] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      line[i] = (line[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]) & 0xff;
    }
    prev = line;
  }
  return [...prev.subarray(x * 3, x * 3 + 3)];
}
