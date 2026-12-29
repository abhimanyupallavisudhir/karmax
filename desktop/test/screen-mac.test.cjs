// The Mac's screen for agents (src/screen/mac.cjs + desktop/macos/Screen/main.swift, wiki features/person-computer-use
// § Mac). On every OS: the app's side against a stand-in helper (the pipe's protocol, windows, focus, clicks, the
// person's input, macOS's permissions). On a Mac with the helper built (desktop.yml's mac-screen job): the real helper
// under the real rules (controller.cjs) in TextEdit, Safari refused and hidden, and the person's Esc stopping agents.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { describe, test } = require('node:test');
const { MacScreen, Helper, helperPath, ALLOW } = require('../src/screen/mac.cjs');
const { ScreenController } = require('../src/screen/controller.cjs');
const { judgeWindow } = require('../src/screen/apps.cjs');
const { fakeHelper } = require('./fixtures/fake-helper.cjs');

const until = async (check, ms = 10_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}`);
};

const WINDOWS = {
  front: { pid: 20, bundle: 'com.apple.TextEdit', exe: 'TextEdit', name: 'TextEdit', own: false },
  windows: [
    { id: 1, pid: 10, layer: 0, rect: { x: 0, y: 25, width: 800, height: 600 }, title: 'Inbox', owner: 'Mail', bundle: 'com.apple.mail', exe: 'Mail', name: 'Mail', own: false },
    { id: 2, pid: 20, layer: 0, rect: { x: 100, y: 100, width: 600, height: 400 }, title: 'notes.txt', owner: 'TextEdit', bundle: 'com.apple.TextEdit', exe: 'TextEdit', name: 'TextEdit', own: false },
    { id: 3, pid: 1, layer: 25, rect: { x: 0, y: 0, width: 1440, height: 25 }, title: 'Menubar', owner: 'Window Server', bundle: '', exe: '', name: '', own: false },
    { id: 4, pid: 1, layer: 1000, rect: { x: 10, y: 10, width: 20, height: 20 }, title: 'Cursor', owner: 'Window Server', bundle: '', exe: '', name: '', own: false },
    { id: 5, pid: 30, layer: 25, rect: { x: 1300, y: 0, width: 30, height: 25 }, title: '', owner: 'tavya', bundle: 'io.tavya.app', exe: 'tavya', name: 'tavya', own: true },
  ],
};

describe('the app’s side of tavya-screen (a stand-in helper)', () => {
  test('lines, a frame’s pixels after its line, and events, however the pipe cuts them', async () => {
    const pixels = Buffer.from(Array.from({ length: 2 * 3 * 4 }, (_, i) => i));
    const child = fakeHelper((m) => (m.op === 'frame' ? { width: 2, height: 3, bytes: pixels } : m.op === 'size' ? { width: 1440, height: 900 } : {}));
    const helper = new Helper(child);
    const events = [];
    helper.listeners.add((e) => events.push(e));
    const screen = new MacScreen(helper);
    const [frame, size] = await Promise.all([screen.frame(), screen.size()]);
    assert.deepEqual(size, { width: 1440, height: 900 });
    assert.deepEqual([frame.width, frame.height], [2, 3]);
    assert.deepEqual(frame.bgrx, pixels);
    child.event('input'); child.event('escape');
    await until(() => events.length === 2, 2000, 'events');
    assert.deepEqual(events, ['input', 'escape']);
  });

  test('windows: bottom to top, ids from the bundle, the menu bar is the frontmost app’s, the window server’s own left out', async () => {
    const screen = new MacScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? WINDOWS : {}))));
    const windows = await screen.windows();
    assert.deepEqual(windows.map((w) => w.id), [1, 2, 3, 5]);
    assert.ok(windows.every((w) => !w.popup), 'a menu bar icon (Spotlight’s) is no launcher taking keys');
    const menubar = windows.find((w) => w.id === 3);
    assert.deepEqual([menubar.pid, menubar.name, menubar.ids[0]], [20, 'TextEdit', 'com.apple.textedit']);
    assert.equal(judgeWindow(windows[0]).kind, 'identity', 'Mail holds the person’s identity');
    assert.equal(judgeWindow(windows[1]).kind, 'ordinary');
    assert.equal(judgeWindow(windows.find((w) => w.id === 5)).kind, 'blocked', 'tavya’s own menu bar item');
    // A browser frontmost: its menus are the browser's.
    const safari = new MacScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? { ...WINDOWS, front: { pid: 40, bundle: 'com.apple.Safari', name: 'Safari' } } : {}))));
    assert.equal(judgeWindow((await safari.windows()).find((w) => w.id === 3)).kind, 'browser');
  });

  test('the window a click reaches is macOS’s hit test (the Dock’s full-screen backdrop lets clicks through); else the topmost', async () => {
    const dock = { id: 6, pid: 50, layer: 20, rect: { x: 0, y: 0, width: 1440, height: 900 }, title: 'Dock', owner: 'Dock', bundle: 'com.apple.dock', exe: 'Dock', name: 'Dock', own: false };
    let at = {};
    const screen = new MacScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? { ...WINDOWS, windows: [...WINDOWS.windows.slice(0, 2), dock, ...WINDOWS.windows.slice(2)] }
      : m.op === 'size' ? { width: 1440, height: 900 } : m.op === 'at' ? at : {}))));
    const windows = await screen.windows();
    assert.ok(!windows.some((w) => w.id === 6), 'the Dock’s backdrop is no window to agents (it would hide nothing and take every click)');
    at = { pid: 10, bundle: 'com.apple.mail', name: 'Mail' };
    assert.equal((await screen.windowAt(50, 300, windows)).id, 1, 'where macOS says Mail, Mail’s window');
    at = { pid: 20, bundle: 'com.apple.TextEdit', name: 'TextEdit' };
    assert.equal((await screen.windowAt(200, 200, windows)).id, 2);
    at = { pid: 50, bundle: 'com.apple.dock', exe: 'Dock', name: 'Dock' };
    const bar = await screen.windowAt(700, 880, windows);
    assert.deepEqual([bar.name, bar.ids[0], judgeWindow(bar).kind], ['Dock', 'com.apple.dock', 'ordinary'], 'the Dock’s bar is the Dock');
    at = {};
    assert.equal((await screen.windowAt(200, 200, windows)).id, 2, 'no answer: the topmost window there');
  });

  test('focus: the focused app’s window by its frame, else its topmost; none for an app without windows', async () => {
    let focus = { pid: 20, rect: { x: 100, y: 100, width: 600, height: 400 } };
    const screen = new MacScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? WINDOWS : m.op === 'focused' ? focus : {}))));
    assert.equal((await screen.focused()).id, 2);
    focus = { pid: 20 };
    assert.equal((await screen.focused()).id, 2);
    focus = { pid: 99 };
    assert.equal(await screen.focused(), undefined);
    focus = { pid: 20, role: 'AXTextField', subrole: 'AXSecureTextField' };
    assert.equal(await screen.focusedRole(), 'password');
    focus = { pid: 20, role: 'AXTextArea', secure: false };
    assert.equal(await screen.focusedRole(), undefined);
    focus = { pid: 20, secure: true };
    assert.equal(await screen.focusedRole(), 'password', 'secure keyboard entry on, and the app tells nothing');
  });

  test('a field for a saved login: secure only when Accessibility says AXSecureTextField (never secure keyboard entry alone), with its frame', async () => {
    let focus = {};
    const screen = new MacScreen(new Helper(fakeHelper((m) => (m.op === 'focused' ? focus : {}))));
    focus = { pid: 20, role: 'AXTextField', subrole: 'AXSecureTextField', elementRect: { x: 10, y: 20, width: 300, height: 24 } };
    assert.deepEqual(await screen.focusedField(), { role: 'password', secure: true, rect: { x: 10, y: 20, width: 300, height: 24 } });
    focus = { pid: 20, secure: true };
    assert.deepEqual(await screen.focusedField(), { secure: false }, 'another app may hold secure keyboard entry');
    focus = { pid: 20, role: 'AXTextField', subrole: '', elementRect: { x: 1, y: 2, width: 3, height: 4 } };
    assert.deepEqual(await screen.focusedField(), { secure: false, rect: { x: 1, y: 2, width: 3, height: 4 } });
  });

  test('a double click is one click counted twice (macOS’s click state), and keys and text go as asked', async () => {
    const child = fakeHelper(() => ({}));
    const screen = new MacScreen(new Helper(child));
    await screen.move(50, 60);
    for (let i = 0; i < 2; i++) { await screen.button('left', true); await screen.button('left', false); }
    await screen.chord([0xffeb, 0x73]);
    const between = [];
    await screen.type('é\n', async (ch) => { between.push(ch); });
    const sent = child.requests.map(({ id, ...rest }) => rest);
    assert.deepEqual(sent, [
      { op: 'move', x: 50, y: 60 },
      { op: 'button', button: 'left', down: true, clicks: 1 }, { op: 'button', button: 'left', down: false, clicks: 1 },
      { op: 'button', button: 'left', down: true, clicks: 2 }, { op: 'button', button: 'left', down: false, clicks: 2 },
      { op: 'chord', keysyms: [0xffeb, 0x73] },
      { op: 'type', text: 'é' }, { op: 'type', text: '\n' },
    ]);
    assert.deepEqual(between, ['é', '\n']);
  });

  test('macOS’s prompts once per run when the person turns it on; until both are allowed, unavailable and looked at again', async () => {
    MacScreen.asked = false;
    let granted = { screen: false, accessibility: true };
    const children = [];
    const spawnFake = () => { const c = fakeHelper((m) => (m.op === 'hello' || m.op === 'request' ? granted : {})); children.push(c); return c; };
    const first = await MacScreen.open({ helper: '/x', spawn: spawnFake }).catch((e) => e);
    assert.equal(first.message, ALLOW);
    assert.equal(first.unavailable, true);
    assert.ok(first.retryMs > 0);
    assert.deepEqual(children[0].requests.map((r) => r.op), ['hello', 'request']);
    assert.ok(children[0].killed, 'the helper is stopped');
    await MacScreen.open({ helper: '/x', spawn: spawnFake }).catch((e) => e);
    assert.deepEqual(children[1].requests.map((r) => r.op), ['hello'], 'no second prompt');
    granted = { screen: true, accessibility: true };
    const screen = await MacScreen.open({ helper: '/x', spawn: spawnFake });
    assert.equal(screen.kind, 'mac');
    screen.close();
  });

  test('secure keyboard entry: told apart from the person’s input (it is no pause), and the pill says Esc is off', async () => {
    const child = fakeHelper(() => ({}));
    const screen = new MacScreen(new Helper(child));
    const person = [];
    const hidden = [];
    screen.watch((e) => person.push(e));
    screen.escapeHidden((on) => hidden.push(on));
    child.event('secure-on'); child.event('input'); child.event('secure-off');
    await until(() => hidden.length === 2, 2000, 'secure input told');
    assert.deepEqual(hidden, [true, false]);
    assert.deepEqual(person, ['input'], 'secure entry is not the person moving');
  });

  test('a helper that dies fails what waits on it, at once', async () => {
    const child = fakeHelper(() => undefined);
    child.stdin.removeAllListeners('data');
    const helper = new Helper(child);
    const waiting = helper.call('size');
    child.emit('exit', null, 'SIGKILL');
    await assert.rejects(waiting, /stopped \(SIGKILL\)/);
    await assert.rejects(helper.call('size'), /stopped/);
  });
});

// ── The real helper, on a Mac ──────────────────────────────────────────────

const HELPER = helperPath();
const onMac = process.platform === 'darwin' && fs.existsSync(HELPER);
const SHOTS = process.env.SCREEN_SHOTS_DIR;

describe('tavya-screen on this Mac', { skip: !onMac && 'needs a Mac with desktop/macos/build/tavya-screen (macos/Screen/build.sh)' }, () => {
  test('TextEdit through the real rules: windows, focus, typing with é, a chord; Safari refused and hidden; the person’s Esc stops agents', { timeout: 180_000 }, async () => {
    const screen = await MacScreen.open({ ask: false });
    const states = [];
    const controller = new ScreenController({ backend: screen, onState: (s) => states.push(s) });
    let shot = 0;
    const keep = (result, name) => { if (SHOTS && result.image) { fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${String(++shot).padStart(2, '0')}-${name}.png`), Buffer.from(result.image, 'base64')); } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-screen-'));
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, '');
    try {
      const size = await screen.size();
      assert.ok(size.width > 0 && size.height > 0);
      const frame = await screen.frame();
      assert.deepEqual([frame.width, frame.height], [size.width, size.height], 'pixels in points');

      execFileSync('open', ['-a', 'TextEdit', file]);
      const textedit = await until(async () => (await screen.windows()).find((w) => w.ids.includes('com.apple.textedit') && w.layer === 0 && /notes/.test(w.title)), 30_000, 'TextEdit’s window');
      assert.equal(judgeWindow(textedit).kind, 'ordinary');
      const first = await controller.run({ args: { action: 'screenshot' } });
      keep(first, 'textedit');
      const scale = first.screenshot.width / size.width;
      const r = textedit.rect;
      const clicked = await controller.run({ args: { action: 'click', x: Math.floor((r.x + r.width / 2) * scale), y: Math.floor((r.y + r.height / 2) * scale) } });
      keep(clicked, 'clicked');
      assert.match(clicked.window?.app ?? '', /TextEdit/);
      const typed = await controller.run({ args: { action: 'type', text: 'Héllo from tavya\nline 2' } });
      keep(typed, 'typed');
      assert.equal(typed.done, 'typed 23 characters');
      await controller.run({ args: { action: 'key', key: 'cmd+s', screenshot: false } });
      await until(() => fs.readFileSync(file, 'utf8') === 'Héllo from tavya\nline 2', 15_000, `the file saved (it holds ${JSON.stringify(fs.readFileSync(file, 'utf8'))})`);

      // Safari: a browser, refused and painted over.
      execFileSync('open', ['-a', 'Safari', 'about:blank']);
      const safari = await until(async () => (await screen.windows()).find((w) => w.ids.includes('com.apple.safari') && w.layer === 0 && w.rect.width > 200), 30_000, 'Safari’s window');
      const s = safari.rect;
      const refused = await controller.run({ args: { action: 'click', x: Math.floor((s.x + s.width / 2) * scale), y: Math.floor((s.y + s.height / 2) * scale) } }).catch((e) => e.extra);
      assert.equal(refused.code, 'browser');
      const hidden = await controller.run({ args: { action: 'screenshot' } });
      keep(hidden, 'safari-hidden');
      assert.match(hidden.hidden ?? '', /Safari/);

      // The person presses Esc (an event no helper posted): agents stop until they resume.
      await until(() => controller.backend.watching, 2000, 'the event tap');
      await controller.backend.watching;
      execFileSync('swift', [path.join(__dirname, 'fixtures', 'press-escape.swift')], { timeout: 120_000 });
      await until(() => controller.stopped, 10_000, 'agents stopped by the person’s Esc');
      assert.deepEqual(states.at(-1), { stopped: true, by: 'escape' });
      const stopped = await controller.run({ args: { action: 'screenshot' } }).catch((e) => e.extra);
      assert.equal(stopped.code, 'stopped');
    } catch (error) {
      const windows = await screen.windows().catch(() => []);
      console.log('windows:', JSON.stringify(windows.map((w) => [w.name, w.ids[0], w.layer, w.title, w.rect])));
      console.log('focused:', JSON.stringify(screen.lastFocus));
      throw error;
    } finally {
      controller.close();
      for (const app of ['TextEdit', 'Safari']) try { execFileSync('osascript', ['-e', `quit app "${app}"`], { timeout: 10_000 }); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a saved login on this Mac', { skip: !onMac && 'needs a Mac with desktop/macos/build/tavya-screen' }, () => {
  test('typed into a real secure text field (a dialog’s hidden answer), into it only, painted over after, copying refused', { timeout: 120_000 }, async () => {
    const screen = await MacScreen.open({ ask: false });
    const controller = new ScreenController({ backend: screen });
    const fill = (phase, extra = {}) => controller.run({ args: { action: 'fill_credential' }, fill: { phase, what: 'password', ...extra } });
    // The dialog must be the person's, not tavya's: anything this process starts is tavya's own (the helper's
    // isOwn), so a shell starts it and exits, and launchd adopts it. Its answer comes back through a file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-fill-'));
    const answer = path.join(dir, 'answer.txt');
    const pid = Number(execFileSync('/bin/sh', ['-c', 'nohup osascript -e "$2" -e "$3" > "$1" 2>/dev/null < /dev/null & echo $!', 'sh', answer,
      'tell me to activate', 'text returned of (display dialog "Sign in to Example" default answer "" with hidden answer)'], { encoding: 'utf8', timeout: 10_000 }).trim());
    const out = () => { try { return fs.readFileSync(answer, 'utf8'); } catch { return ''; } };
    try {
      await until(async () => (await screen.focusedField()).secure, 30_000, 'the secure field focused');
      const checked = await fill('check', { secret: true });
      assert.equal(checked.field, 'password');
      const done = await fill('write', { secret: true, nonce: checked.nonce, value: 'S3cret pass!' });
      assert.match(done.masked, /painted over/);
      const shot = await controller.run({ args: { action: 'screenshot' } });
      assert.match(shot.hidden ?? '', /the password field tavya filled/);
      assert.equal((await controller.run({ args: { action: 'key', key: 'cmd+c' } }).catch((e) => e.extra)).code, 'blocked');
      await controller.run({ args: { action: 'key', key: 'enter', screenshot: false } });
      await until(() => out().trim() === 'S3cret pass!', 15_000, 'the dialog answered').catch((error) => { throw new Error(`${error.message} (it said ${JSON.stringify(out())})`); });
    } catch (error) {
      console.log('windows:', JSON.stringify((await screen.windows().catch(() => [])).map((w) => [w.name, w.ids[0], w.layer, w.title, w.rect])));
      console.log('focused:', JSON.stringify(screen.lastFocus), JSON.stringify(await screen.helper.call('focused').catch(() => ({}))));
      throw error;
    } finally {
      controller.close();
      try { process.kill(pid); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the person’s own input on this Mac', { skip: !onMac && 'needs a Mac with desktop/macos/build/tavya-screen' }, () => {
  test('the event tap never waits on the pipe: with the app not reading and frames stuck in it, the person’s mouse is not held up', { timeout: 180_000 }, async () => {
    const screen = await MacScreen.open({ ask: false });
    const heard = [];
    screen.watch((e) => heard.push(e));
    try {
      await screen.watching;
      // The app stops reading while frames (megabytes each) are being written: the helper's writer is stuck mid-frame.
      screen.helper.child.stdout.pause();
      const frames = [1, 2, 3].map(() => screen.helper.call('frame', {}, 170_000));
      await new Promise((r) => setTimeout(r, 1000));
      const out = JSON.parse(execFileSync('swift', [path.join(__dirname, 'fixtures', 'mouse-latency.swift')], { encoding: 'utf8', timeout: 150_000 }).trim().split('\n').at(-1));
      console.log('mouse moves while the pipe is stuck:', JSON.stringify(out));
      assert.equal(out.error, undefined, out.error);
      assert.equal(out.seen, out.posted, 'every move reached the end of the taps');
      // A tap waiting on the pipe holds each move until macOS times it out (about a second), then drops out of the chain.
      assert.ok(out.maxMs < 50, `no move held up (slowest ${out.maxMs} ms)`);
      screen.helper.child.stdout.resume();
      await Promise.all(frames);
      await until(() => heard.includes('input'), 10_000, 'the moves told to the app once it reads again');
    } finally {
      screen.close();
    }
  });
});

describe('the amber frame and pill on this Mac', { skip: !onMac && 'needs a Mac with desktop/macos/build/tavya-screen' }, () => {
  test('the window server lists them as tavya’s, the overlay claims every one (no window to agents), and agents see them', { timeout: 120_000 }, () => {
    const electron = require('electron');
    const out = JSON.parse(execFileSync(electron, [path.join(__dirname, 'fixtures', 'overlay-screen.cjs')], { encoding: 'utf8', timeout: 90_000 }).trim().split('\n').at(-1));
    assert.equal(out.error, undefined, out.error);
    assert.ok(out.claimed >= 5, `four edges and the pill (claimed ${out.claimed} of ${out.own})`);
    assert.deepEqual(out.missed, [], 'every window of tavya’s on screen is the overlay’s');
    assert.doesNotMatch(out.hidden, /tavya/, 'the frame and pill are no window to hide: agents see them');
    const d = out.display;
    assert.ok(out.edges.some((e) => e.y === d.y), `the top edge on the screen’s top, over the menu bar (${JSON.stringify(out.edges)})`);
    assert.ok(out.edges.some((e) => e.y + e.height === d.y + d.height), 'the bottom edge on the screen’s bottom, over the Dock');
  });
});
