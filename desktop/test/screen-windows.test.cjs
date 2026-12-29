// Windows' screen for agents (src/screen/windows.cjs + desktop/sync/screen, wiki features/person-computer-use
// § Windows). On every OS: the app's side against a stand-in helper (windows and their ids, the Run box, the hit test,
// focus, password fields and consoles, input). On Windows with the helper built (desktop.yml's windows job): the real
// helper under the real rules in Notepad, Edge refused and hidden, the Run box and File Explorer's address bar as the
// Terminal, the pointer on the very pixel asked, the person's Esc stopping agents, and the frame and pill.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { describe, test } = require('node:test');
const { WindowsScreen, helperPath, RUN_BOX } = require('../src/screen/windows.cjs');
const { Helper } = require('../src/screen/helper.cjs');
const { ScreenController } = require('../src/screen/controller.cjs');
const { judgeWindow } = require('../src/screen/apps.cjs');
const { fakeHelper } = require('./fixtures/fake-helper.cjs');

const until = async (check, ms = 10_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};

const W = (id, exe, name, rect, more = {}) => ({ id, pid: id * 10, rect, title: '', class: 'Window', exe, name, own: false, elevated: false, topmost: false, ...more });
const LIST = [
  W(1, 'explorer.exe', 'Windows Explorer', { x: 0, y: 0, width: 1920, height: 1080 }, { class: 'Progman', title: 'Program Manager' }),
  W(2, 'Notepad.exe', 'Notepad', { x: 100, y: 100, width: 800, height: 600 }, { title: 'notes.txt - Notepad' }),
  W(3, 'msedge.exe', 'Microsoft Edge', { x: 1000, y: 100, width: 800, height: 600 }, { title: 'New tab - Microsoft Edge' }),
  W(4, 'explorer.exe', 'Windows Explorer', { x: 300, y: 300, width: 400, height: 200 }, { class: '#32770', title: 'Run', controls: [['Button', 1], ['ComboBox', 12298], ['Edit', 1001]] }),
  W(5, 'regedit.exe', 'Registry Editor', { x: 0, y: 700, width: 500, height: 300 }, { elevated: true }),
  W(6, 'tavya.exe', 'tavya', { x: 1500, y: 0, width: 400, height: 300 }, { own: true }),
  W(7, 'explorer.exe', 'Windows Explorer', { x: 0, y: 1040, width: 1920, height: 40 }, { class: 'Shell_TrayWnd', topmost: true }),
];

describe('the app’s side of tavya-screen.exe (a stand-in helper)', () => {
  test('windows: ids from the executable and the product name; the Run box is the Terminal; run as administrator is blocked', async () => {
    const screen = new WindowsScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? { windows: LIST } : {}))));
    const windows = await screen.windows();
    assert.deepEqual(windows.map((w) => w.id), [1, 2, 3, 4, 5, 6, 7], 'bottom to top, as the helper sends them');
    const by = (id) => windows.find((w) => w.id === id);
    assert.deepEqual(by(2).ids, ['notepad.exe', 'notepad']);
    assert.equal(judgeWindow(by(2)).kind, 'ordinary');
    assert.equal(judgeWindow(by(3)).kind, 'browser');
    assert.equal(by(4).ids[0], RUN_BOX);
    assert.deepEqual([judgeWindow(by(4)).kind, judgeWindow(by(4)).key], ['identity', 'terminal'], 'what is typed in the Run box runs as the person');
    assert.equal(judgeWindow({ ...by(4), ids: by(1).ids }).kind, 'ordinary', 'File Explorer itself is ordinary');
    const raised = judgeWindow(by(5));
    assert.equal(raised.kind, 'blocked');
    assert.match(raised.why, /administrator/);
    assert.equal(judgeWindow(by(6)).kind, 'blocked', 'tavya’s own window');
    assert.equal(by(7).layer, 1, 'the taskbar stays on top');
  });

  test('the window a click reaches is Windows’ hit test, as listed; a window not listed (tavya’s frame) gives way to the one under it', async () => {
    let hit = {};
    const screen = new WindowsScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? { windows: LIST } : m.op === 'at' ? hit : {}))));
    const windows = await screen.windows();
    hit = { window: LIST[2] };
    assert.equal((await screen.windowAt(1200, 300, windows)).id, 3);
    hit = { window: W(99, 'tavya.exe', 'tavya', { x: 0, y: 0, width: 4, height: 1080 }, { own: true }) };
    assert.equal((await screen.windowAt(2, 500, windows)).id, 1, 'the frame’s edge lets the click through to the desktop');
    hit = {};
    assert.equal((await screen.windowAt(200, 200, windows)).id, 2, 'no answer: the topmost window there');
  });

  test('focus: the foreground window, none on the desktop or taskbar; password fields, consoles and Explorer’s address bar', async () => {
    let focus = {};
    const screen = new WindowsScreen(new Helper(fakeHelper((m) => (m.op === 'focused' ? focus : {}))));
    focus = { window: LIST[1] };
    assert.equal((await screen.focused()).id, 2);
    focus = { window: LIST[0] };
    assert.equal(await screen.focused(), undefined, 'the desktop is no window to type into');
    focus = { window: LIST[6] };
    assert.equal(await screen.focused(), undefined, 'nor is the taskbar');
    focus = {};
    assert.equal(await screen.focused(), undefined);
    focus = { window: LIST[1], password: true };
    assert.equal(await screen.focusedRole(), 'password');
    focus = { window: W(8, 'Code.exe', 'Visual Studio Code', {}), elementClass: 'TermControl' };
    assert.equal(await screen.focusedRole(), 'terminal', 'a console inside another app is the Terminal');
    focus = { window: LIST[0], automationId: 'PART_AutoSuggestBox' };
    assert.equal(await screen.focusedRole(), 'terminal', 'File Explorer’s address bar runs commands');
    // As Windows 11 (Server 2025) reports it after ctrl+l: a XAML TextBox inside the AutoSuggestBox.
    focus = { window: LIST[0], elementClass: 'TextBox', automationId: 'TextBox', around: [['AutoSuggestBox', 'PART_AutoSuggestBox'], ['InputSiteWindowClass', ''], ['Microsoft.UI.Content.DesktopChildSiteBridge', ''], ['CabinetWClass', '']] };
    assert.equal(await screen.focusedRole(), 'terminal', 'the edit inside the address bar');
    focus = { window: LIST[0], elementClass: 'UIItem', automationId: '0', around: [['UIItemsView', ''], ['DUIViewWndClassName', '']] };
    assert.equal(await screen.focusedRole(), undefined, 'the file list is ordinary');
    focus = { window: LIST[1], elementClass: 'RichEditD2DPT', automationId: '15' };
    assert.equal(await screen.focusedRole(), undefined);
  });

  test('a field for a saved login: secure only when UI Automation says IsPassword, with its bounding rectangle', async () => {
    let focus = {};
    const screen = new WindowsScreen(new Helper(fakeHelper((m) => (m.op === 'focused' ? focus : {}))));
    focus = { window: LIST[1], password: true, elementRect: { x: 10, y: 20, width: 300, height: 24 } };
    assert.deepEqual(await screen.focusedField(), { role: 'password', secure: true, rect: { x: 10, y: 20, width: 300, height: 24 } });
    focus = { window: LIST[1], password: false, elementRect: { x: 0, y: 0, width: 0, height: 0 } };
    assert.deepEqual(await screen.focusedField(), { secure: false });
    focus = { window: W(8, 'Code.exe', 'Visual Studio Code', {}), elementClass: 'TermControl' };
    assert.equal((await screen.focusedField()).role, 'terminal');
  });

  test('input: Windows counts double clicks itself; keys and text go as asked', async () => {
    const child = fakeHelper(() => ({}));
    const screen = new WindowsScreen(new Helper(child));
    await screen.move(50, 60);
    for (let i = 0; i < 2; i++) { await screen.button('left', true); await screen.button('left', false); }
    await screen.chord([0xffe3, 0x73]);
    await screen.wheel('down', 3);
    const between = [];
    await screen.type('é\n', async (ch) => { between.push(ch); });
    await assert.rejects(screen.button('side', true), /no button/);
    assert.deepEqual(child.requests.map(({ id, ...rest }) => rest), [
      { op: 'move', x: 50, y: 60 },
      { op: 'button', button: 'left', down: true }, { op: 'button', button: 'left', down: false },
      { op: 'button', button: 'left', down: true }, { op: 'button', button: 'left', down: false },
      { op: 'chord', keysyms: [0xffe3, 0x73] }, { op: 'wheel', direction: 'down', clicks: 3 },
      { op: 'type', text: 'é' }, { op: 'type', text: '\n' },
    ]);
    assert.deepEqual(between, ['é', '\n']);
  });

  test('the person’s input and Esc; a window run as administrator hides Esc (no pause)', async () => {
    const child = fakeHelper(() => ({}));
    const screen = new WindowsScreen(new Helper(child));
    const person = [];
    const hidden = [];
    screen.watch((e) => person.push(e));
    screen.escapeHidden((on) => hidden.push(on));
    child.event('input'); child.event('secure-on'); child.event('escape'); child.event('secure-off');
    await until(() => hidden.length === 2 && person.length === 2, 2000, 'events');
    assert.deepEqual(person, ['input', 'escape']);
    assert.deepEqual(hidden, [true, false]);
    assert.deepEqual(child.requests.map((r) => r.op), ['watch']);
  });

  test('the controller passes `elevated` to the rules: no click in a window run as administrator', async () => {
    const screen = new WindowsScreen(new Helper(fakeHelper((m) => (m.op === 'windows' ? { windows: LIST } : m.op === 'size' ? { width: 1920, height: 1080 }
      : m.op === 'at' ? { window: LIST[4] } : {}))));
    const controller = new ScreenController({ backend: screen, settleMs: 0 });
    const refused = await controller.run({ args: { action: 'click', x: 100, y: 600 } }).catch((e) => e.extra);
    assert.equal(refused.code, 'blocked');
    controller.close();
  });
});

// ── The real helper, on Windows ────────────────────────────────────────────

const HELPER = helperPath();
// It takes over this screen's mouse and keyboard, so only when asked (desktop.yml runs it in a step of its own: a test
// file running beside it, such as the app's Chrome, would put its windows over the ones it drives).
const onWindows = process.platform === 'win32' && fs.existsSync(HELPER) && process.env.TAVYA_SCREEN_REAL === '1';
const SHOTS = process.env.SCREEN_SHOTS_DIR;
const powershell = (file) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { timeout: 60_000 });
const startApp = (command, args) => spawn(command, args, { detached: true, stdio: 'ignore' }).unref();
const center = (r, scale) => ({ x: Math.floor((r.x + r.width / 2) * scale), y: Math.floor((r.y + r.height / 2) * scale) });
const inside = (r, x, y) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
// A point of the window no window above it covers (windows() lists them bottom to top): Windows 10's foreground lock
// can open a window behind the one in front.
const visible = (win, windows, scale) => {
  const above = windows.slice(windows.findIndex((w) => w.id === win.id) + 1);
  const r = win.rect;
  const points = [[0.5, 0.5], [0.1, 0.9], [0.9, 0.9], [0.1, 0.5], [0.9, 0.5], [0.5, 0.9], [0.1, 0.15], [0.9, 0.15]].map(([fx, fy]) => [Math.floor(r.x + r.width * fx), Math.floor(r.y + r.height * fy)]);
  const [x, y] = points.find(([px, py]) => !above.some((w) => inside(w.rect, px, py))) ?? points[0];
  return { x: Math.floor(x * scale), y: Math.floor(y * scale) };
};

describe('tavya-screen.exe on this Windows', { skip: !onWindows && 'needs Windows, desktop/sync/target/release/tavya-screen.exe (cargo build --release -p tavya-screen) and TAVYA_SCREEN_REAL=1' }, () => {
  test('the frame is the screen’s size in pixels, and the pointer lands on the very pixel asked', { timeout: 60_000 }, async () => {
    const screen = await WindowsScreen.open();
    try {
      const size = await screen.size();
      const frame = await screen.frame();
      assert.deepEqual([frame.width, frame.height], [size.width, size.height]);
      assert.equal(frame.bgrx.length, size.width * size.height * 4);
      for (const [x, y] of [[0, 0], [1, 1], [size.width - 1, size.height - 1], [Math.floor(size.width / 2), Math.floor(size.height / 2)], [123, 457]]) {
        await screen.move(x, y);
        const at = await screen.helper.call('pointer');
        assert.deepEqual([at.x, at.y], [x, y], `the pointer at (${x}, ${y})`);
      }
    } finally { screen.close(); }
  });

  test('Notepad through the real rules: typing with é and a new line, ctrl+s; Edge refused and hidden; the Run box and Explorer’s address bar are the Terminal; the person’s Esc stops agents', { timeout: 240_000 }, async () => {
    const screen = await WindowsScreen.open();
    const heard = [];
    const started = Date.now();
    screen.helper.listeners.add((event, message) => heard.push({ ...message, ms: Date.now() - started }));
    const states = [];
    const controller = new ScreenController({ backend: screen, onState: (s) => states.push(s) });
    let shot = 0;
    const keep = (result, name) => { if (SHOTS && result?.image) { fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${String(++shot).padStart(2, '0')}-${name}.png`), Buffer.from(result.image, 'base64')); } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-screen-'));
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, '');
    const find = (test, what) => until(async () => (await screen.windows()).findLast(test), 60_000, what);
    try {
      const size = await screen.size();
      startApp('notepad.exe', [file]);
      const notepad = await find((w) => w.ids.includes('notepad.exe') && /notes/i.test(w.title), 'Notepad’s window');
      assert.equal(notepad.own, false, 'a program the app started (this test runs Notepad) is the person’s, not tavya’s');
      assert.equal(judgeWindow(notepad).kind, 'ordinary');
      const first = await controller.run({ args: { action: 'screenshot' } });
      keep(first, 'notepad');
      const scale = first.screenshot.width / size.width;
      const clicked = await controller.run({ args: { action: 'click', ...center(notepad.rect, scale) } });
      keep(clicked, 'clicked');
      assert.match(clicked.window?.app ?? '', /Notepad/i);
      const typed = await controller.run({ args: { action: 'type', text: 'Héllo from tavya\nline 2' } });
      keep(typed, 'typed');
      assert.equal(typed.done, 'typed 23 characters');
      await controller.run({ args: { action: 'key', key: 'ctrl+s', screenshot: false } });
      const saved = () => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      await until(() => saved() === 'Héllo from tavya\nline 2', 15_000, `the file saved (it holds ${JSON.stringify(saved())})`);

      // Edge: a browser, refused and painted over.
      startApp('cmd.exe', ['/c', 'start', '', 'msedge', '--no-first-run', '--no-default-browser-check', '--new-window', 'about:blank']);
      const edge = await find((w) => w.ids.includes('msedge.exe') && w.rect.width > 300 && w.rect.height > 200, 'Edge’s window');
      await new Promise((r) => setTimeout(r, 2000));
      const refused = await controller.run({ args: { action: 'click', ...visible(edge, await screen.windows(), scale) } }).catch((e) => e.extra);
      assert.equal(refused?.code, 'browser', JSON.stringify(refused));
      const hidden = await controller.run({ args: { action: 'screenshot' } });
      keep(hidden, 'edge-hidden');
      assert.match(hidden.hidden ?? '', /Edge/);
      await screen.chord([0xffe3, 0x77]).catch(() => {}); // ctrl+w: Edge closes (the helper's own, not an agent's)

      // The Run box (shell32's, as Win+R opens it): typing there is refused until the person lends the Terminal.
      startApp('explorer.exe', ['Shell:::{2559a1f3-21d7-11d4-bdaf-00c04f60b9f0}']);
      const run = await find((w) => w.class === '#32770' && w.ids.includes('explorer.exe'), 'the Run box').catch(async (error) => {
        console.log('dialogs:', JSON.stringify((await screen.helper.call('windows')).windows.filter((w) => w.class === '#32770')));
        throw error;
      });
      const raw = (await screen.helper.call('windows')).windows.find((w) => w.id === run.id);
      console.log('the Run box:', JSON.stringify(raw));
      assert.equal(run.ids[0], RUN_BOX, `the Run box is known by its command field (${JSON.stringify(raw.controls)})`);
      // Windows 10's foreground lock keeps a window a background process opened behind (Server 2022): click its title
      // bar, as the person would (the helper's own click, not an agent's).
      const front = async () => (await screen.focused())?.id === run.id;
      await until(front, 3000, 'the Run box in front').catch(async () => {
        await screen.move(run.rect.x + 60, run.rect.y + 12);
        await screen.button('left', true);
        await screen.button('left', false);
        await until(front, 10_000, 'the Run box focused after a click on its title');
      });
      const ran = await controller.run({ args: { action: 'type', text: 'cmd' } }).catch((e) => e.extra);
      keep(await controller.run({ args: { action: 'screenshot' } }), 'run-box');
      assert.deepEqual([ran?.code, ran?.app?.key], ['needs_app', 'terminal'], JSON.stringify(ran));
      await screen.chord([0xff1b]);

      // File Explorer: ordinary; its address bar (ctrl+l) runs what is typed, so it is the Terminal.
      startApp('explorer.exe', ['C:\\Windows']);
      const explorer = await find((w) => w.class === 'CabinetWClass', 'File Explorer’s window');
      await controller.run({ args: { action: 'click', ...visible(explorer, await screen.windows(), scale), screenshot: false } });
      // ctrl+l, then alt+d (both move the focus to the address bar), until it is there: Explorer may still be loading.
      const foci = [];
      let role;
      for (const chord of [[0xffe3, 0x6c], [0xffe9, 0x64], [0xffe3, 0x6c]]) {
        await screen.chord(chord);
        for (let i = 0; i < 10 && role !== 'terminal'; i++) {
          await new Promise((r) => setTimeout(r, 300));
          role = await screen.focusedRole();
          foci.push(screen.lastFocus);
        }
        if (role === 'terminal') break;
      }
      if (role !== 'terminal') console.log('Explorer’s focus after ctrl+l and alt+d:', JSON.stringify([...new Set(foci.map((f) => JSON.stringify([f.focusClass, f.elementClass, f.automationId, f.controlType, f.around])))]));
      console.log('Explorer’s address bar:', JSON.stringify(screen.lastFocus));
      const address = await controller.run({ args: { action: 'type', text: 'cmd' } }).catch((e) => e.extra);
      keep(await controller.run({ args: { action: 'screenshot' } }), 'explorer-address-bar');
      assert.equal(role, 'terminal', JSON.stringify(screen.lastFocus));
      assert.deepEqual([address?.code, address?.app?.key], ['needs_app', 'terminal'], JSON.stringify(address));
      await screen.chord([0xff1b]);

      // The person presses Esc (an event no helper sent): agents stop until they resume.
      await until(() => controller.backend.watching, 2000, 'the hooks');
      await controller.backend.watching;
      powershell(path.join(__dirname, 'fixtures', 'press-escape.ps1'));
      await until(() => controller.stopped, 10_000, 'agents stopped by the person’s Esc');
      assert.deepEqual(states.at(-1), { stopped: true, by: 'escape' });
      const stopped = await controller.run({ args: { action: 'screenshot' } }).catch((e) => e.extra);
      assert.equal(stopped.code, 'stopped');
    } catch (error) {
      const windows = await screen.windows().catch(() => []);
      console.log('windows:', JSON.stringify(windows.map((w) => [w.name, w.ids[0], w.class, w.title, w.rect, w.elevated])));
      console.log('focused:', JSON.stringify(screen.lastFocus));
      console.log('events:', JSON.stringify(heard));
      if (SHOTS) keep(await controller.run({ args: { action: 'screenshot' } }).catch(() => undefined), 'failed');
      throw error;
    } finally {
      controller.close();
      for (const exe of ['notepad.exe', 'msedge.exe']) try { execFileSync('taskkill', ['/IM', exe, '/F'], { stdio: 'ignore' }); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  test('a saved login typed into a real sign-in window: the user name, then the password into its password field only; painted over after, copying refused',
    { timeout: 120_000, skip: !fs.existsSync(CSC) && 'needs the .NET Framework’s csc.exe' }, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-fill-'));
      const exe = path.join(dir, 'sign-in.exe');
      const output = path.join(dir, 'signed-in.txt');
      execFileSync(CSC, ['/nologo', '/target:winexe', `/out:${exe}`, path.join(__dirname, 'fixtures', 'sign-in-form.cs')], { timeout: 60_000 });
      const screen = await WindowsScreen.open();
      const controller = new ScreenController({ backend: screen });
      const fill = (phase, extra = {}) => controller.run({ args: { action: 'fill_credential' }, fill: { phase, what: 'password', ...extra } });
      try {
        startApp(exe, [output]);
        const form = await until(async () => (await screen.windows()).findLast((w) => w.ids.includes('sign-in.exe') && /Sign in to Example/.test(w.title)), 60_000, 'the sign-in window');
        const front = async () => (await screen.focused())?.id === form.id;
        await until(front, 3000, 'the sign-in window in front').catch(async () => {
          await screen.move(form.rect.x + 80, form.rect.y + 12);
          await screen.button('left', true);
          await screen.button('left', false);
          await until(front, 10_000, 'the sign-in window focused after a click on its title');
          await screen.chord([0xffe1, 0xff09]); // shift+tab, tab: back to the password field
          await screen.chord([0xff09]);
        });
        await until(async () => (await screen.focusedField()).secure, 10_000, 'the password field focused');
        const checked = await fill('check', { secret: true });
        assert.deepEqual([checked.field, checked.app.key, checked.window.title], ['password', 'sign-in.exe', 'Sign in to Example']);
        const done = await fill('write', { secret: true, nonce: checked.nonce, value: 'S3cret pass!' });
        assert.match(done.masked, /painted over/);
        const shot = await controller.run({ args: { action: 'screenshot' } });
        assert.match(shot.hidden ?? '', /the password field tavya filled/);
        assert.equal((await controller.run({ args: { action: 'key', key: 'ctrl+c' } }).catch((e) => e.extra)).code, 'blocked');
        // The user name field is no password field: a password is refused there, a user name typed.
        await controller.run({ args: { action: 'key', key: 'shift+tab', screenshot: false } });
        assert.equal((await fill('check', { secret: true }).catch((e) => e.extra)).code, 'not_password');
        const user = await fill('check', { secret: false });
        assert.equal(user.field, 'text');
        await fill('write', { secret: false, nonce: user.nonce, value: 'ada@example.com', what: 'username' });
        await controller.run({ args: { action: 'key', key: 'enter', screenshot: false } });
        await until(() => fs.existsSync(output), 15_000, 'the sign-in submitted');
        assert.equal(fs.readFileSync(output, 'utf8'), 'ada@example.com\nS3cret pass!');
      } catch (error) {
        console.log('windows:', JSON.stringify((await screen.windows().catch(() => [])).map((w) => [w.name, w.ids[0], w.title, w.rect])));
        console.log('focused:', JSON.stringify(screen.lastFocus));
        throw error;
      } finally {
        controller.close();
        try { execFileSync('taskkill', ['/IM', 'sign-in.exe', '/F'], { stdio: 'ignore' }); } catch {}
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

  test('the frame and pill: the system lists them as tavya’s, the overlay claims every one, and agents see them', { timeout: 120_000 }, () => {
    const electron = require('electron');
    const out = JSON.parse(execFileSync(electron, [path.join(__dirname, 'fixtures', 'overlay-screen.cjs')], { encoding: 'utf8', timeout: 90_000 }).trim().split('\n').at(-1));
    assert.equal(out.error, undefined, out.error);
    assert.ok(out.claimed >= 5, `four edges and the pill (claimed ${out.claimed} of ${out.own})`);
    assert.deepEqual(out.missed, [], 'every window of tavya’s on screen is the overlay’s');
    assert.doesNotMatch(out.hidden, /tavya/, 'the frame and pill are no window to hide: agents see them');
  });
});
