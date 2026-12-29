// Agents on a real X11 screen (src/screen/linux-x11.cjs through the controller, wiki features/person-computer-use):
// its own Xvfb with a window manager (openbox), a terminal agents type into, a window that says it is Firefox (hidden
// and refused), the person's own mouse (a pause), and — with a D-Bus session and zenity — a password dialog whose
// field is never typed into. Skipped where Xvfb, openbox or xterm is missing (desktop.yml installs them on Linux).
'use strict';
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const has = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const missing = process.platform !== 'linux' ? 'not Linux' : ['Xvfb', 'openbox', 'xterm'].find((bin) => !has(bin));
const until = async (check, ms = 15_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}`);
};
const refusal = async (promise) => { try { await promise; } catch (error) { return { message: error.message, ...error.extra }; } assert.fail('expected a refusal'); };

describe('a real X11 screen', { skip: missing && `needs ${missing}` }, () => {
  const { LinuxX11Screen } = require('../src/screen/linux-x11.cjs');
  const { ScreenController, PAUSE_MS, changedBox } = require('../src/screen/controller.cjs');
  const { X11 } = require('../src/screen/x11.cjs');
  const children = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-screen-'));
  const out = path.join(dir, 'typed.txt');
  let display, screen, controller, now = 1e9;
  const run = (bin, args, env = {}) => { const child = spawn(bin, args, { env: { ...process.env, DISPLAY: display, ...env }, stdio: 'ignore' }); children.push(child); return child; };

  before(async () => {
    for (let n = 90; n < 140; n++) if (!fs.existsSync(`/tmp/.X11-unix/X${n}`) && !fs.existsSync(`/tmp/.X${n}-lock`)) { display = `:${n}`; break; }
    run('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp']);
    await until(() => fs.existsSync(`/tmp/.X11-unix/X${display.slice(1)}`), 15_000, 'Xvfb');
    run('openbox', []);
    // Openbox manages windows once it names itself on the root (a fixed sleep raced it on a busy machine).
    const probe = await X11.connect({ display });
    await until(async () => (await probe.cardinals(probe.root, '_NET_SUPPORTING_WM_CHECK')).length > 0, 15_000, 'openbox');
    probe.close();
    run('xterm', ['-geometry', '60x10+600+100', '-name', 'firefox', '-class', 'firefox', '-title', 'Private page', '-bg', 'red', '-e', 'sleep', '120']);
    run('xterm', ['-geometry', '80x20+40+60', '-title', 'Work', '-e', 'sh', '-c', `read line; printf '%s' "$line" > ${out}; sleep 60`]);
    // The windows here are this test's children, which the app would take for its own: judged as the person's.
    screen = await LinuxX11Screen.open({ display, self: 0, a11y: process.env.DBUS_SESSION_BUS_ADDRESS ? undefined : false });
    await until(async () => { const titles = (await screen.windows()).map((w) => w.title); return titles.includes('Work') && titles.includes('Private page'); }, 15_000, 'the windows');
    controller = new ScreenController({ backend: screen, settleMs: 200, now: () => now });
  });

  after(() => {
    controller?.close();
    for (const child of children.reverse()) { try { child.kill('SIGKILL'); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('windows bottom to top, with their app ids and where they are', async () => {
    const windows = await screen.windows();
    const work = windows.find((w) => w.title === 'Work');
    const browser = windows.find((w) => w.title === 'Private page');
    assert.ok(work && browser, JSON.stringify(windows.map((w) => w.title)));
    assert.ok(browser.ids.includes('firefox'));
    assert.ok(work.ids.includes('xterm') && !work.own);
    assert.ok(work.rect.x >= 40 && work.rect.x < 60 && work.rect.width > 300);
    assert.equal((await screen.windowAt(work.rect.x + 20, work.rect.y + 40))?.title, 'Work');
  });

  test('the browser window is hidden from screenshots and refused; the terminal is the Terminal, typed into once lent', async () => {
    const windows = await screen.windows();
    const browser = windows.find((w) => w.title === 'Private page');
    const work = windows.find((w) => w.title === 'Work');
    const clicked = await refusal(controller.run({ args: { action: 'click', x: browser.rect.x + browser.rect.width - 20, y: browser.rect.y + browser.rect.height - 20 } }));
    assert.equal(clicked.code, 'browser');
    const asked = await refusal(controller.run({ args: { action: 'click', x: work.rect.x + 30, y: work.rect.y + 60 } }));
    assert.deepEqual([asked.code, asked.app], ['needs_app', { key: 'terminal', name: 'Terminal' }]);
    const shot = await controller.run({ args: { action: 'click', x: work.rect.x + 30, y: work.rect.y + 60 }, lent: ['app:terminal'] });
    assert.equal(shot.window.title, 'Work');
    assert.equal(shot.hidden, 'Hidden from you: firefox');
    // The red window is not in the picture: its pixels are tavya's grey hatch.
    const frame = await screen.frame();
    const at = (x, y) => { const i = (y * frame.width + x) * 4; return [frame.bgrx[i + 2], frame.bgrx[i + 1], frame.bgrx[i]]; };
    const px = [browser.rect.x + browser.rect.width - 30, browser.rect.y + browser.rect.height - 30];
    assert.deepEqual(at(...px), [255, 0, 0], 'the screen itself shows it');
    const png = Buffer.from(shot.image, 'base64');
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    const { pixelAt } = pngReader(png);
    const [r, g, b] = pixelAt(...px);
    assert.ok(r < 0x50 && g < 0x50 && b < 0x50, `hidden, got ${[r, g, b]}`);
    assert.equal((await refusal(controller.run({ args: { action: 'type', text: 'echo' } }))).code, 'needs_app');
    const typed = await controller.run({ args: { action: 'type', text: 'Hello, World! <tavya> ~é\n' }, lent: ['app:terminal'] });
    assert.equal(typed.done, 'typed 25 characters');
    await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').length > 0, 10_000, 'the typed line');
    assert.equal(fs.readFileSync(out, 'utf8'), 'Hello, World! <tavya> ~é');
  });

  test('a launcher drawn over everything (dmenu, rofi: override-redirect, no focus taken) is the Terminal', async () => {
    // A dmenu-like window of this test's own: override-redirect, WM_CLASS dmenu, mapped at the top.
    const probe = await X11.connect({ display });
    const wid = probe.idBase | 1;
    const create = Buffer.alloc(36);
    create.writeUInt32LE(wid, 0); create.writeUInt32LE(probe.root, 4); create.writeInt16LE(0, 8); create.writeInt16LE(0, 10);
    create.writeUInt16LE(1280, 12); create.writeUInt16LE(24, 14); create.writeUInt16LE(0, 16); create.writeUInt16LE(1, 18); // InputOutput
    create.writeUInt32LE(0, 20); create.writeUInt32LE(0x2 | 0x200, 24); create.writeUInt32LE(0x203040, 28); create.writeUInt32LE(1, 32);
    await probe.request(1, 0, create, false); // CreateWindow
    const wmClass = Buffer.from('dmenu\0dmenu\0', 'latin1');
    const change = Buffer.alloc(20 + wmClass.length);
    change.writeUInt32LE(wid, 0); change.writeUInt32LE(await probe.atom('WM_CLASS'), 4); change.writeUInt32LE(await probe.atom('STRING'), 8);
    change[12] = 8; change.writeUInt32LE(wmClass.length, 16); wmClass.copy(change, 20);
    await probe.request(18, 0, change, false); // ChangeProperty (Replace)
    const map = Buffer.alloc(4); map.writeUInt32LE(wid, 0);
    await probe.request(8, 0, map, false); // MapWindow
    await until(async () => (await screen.windows()).some((w) => w.ids.includes('dmenu')), 5000, 'the launcher');
    // The focus stays on a window that is not a terminal (the browser): the keys would go to the launcher all the same.
    const browser = (await screen.windows()).find((w) => w.title === 'Private page');
    const focus = Buffer.alloc(8); focus.writeUInt32LE(browser.client ?? browser.id, 0);
    await probe.request(42, 1, focus, false); // SetInputFocus, revert to PointerRoot
    await until(async () => (await screen.focused())?.title === 'Private page', 5000, 'the browser focused');
    const refused = await refusal(controller.run({ args: { action: 'type', text: 'sh -c id' } }));
    assert.deepEqual([refused.code, refused.app?.key], ['needs_app', 'terminal']);
    await probe.request(4, 0, map, false); // DestroyWindow
    await probe.sync();
    probe.close();
  });

  test('the person moving their mouse pauses agents', async () => {
    screen.watch(() => {}, 20);
    const person = await X11.connect({ display });
    await person.xtest();
    await person.fake(6, 0, 7, 9);
    await person.sync();
    await until(async () => { try { await controller.run({ args: { action: 'screenshot' } }); return false; } catch (error) { return error.extra?.code === 'paused'; } }, 5000, 'a pause');
    person.close();
    now += PAUSE_MS;
    assert.equal((await controller.run({ args: { action: 'screenshot' } })).done, 'screenshot');
  });

  test('a password field is never typed into', { skip: !(process.env.DBUS_SESSION_BUS_ADDRESS && has('zenity')) && 'needs a D-Bus session and zenity' }, async () => {
    run('zenity', ['--password', '--title', 'Unlock'], { GTK_A11Y: 'atspi' });
    await until(async () => (await screen.focused())?.title === 'Unlock', 15_000, 'the password dialog');
    await until(async () => (await screen.focusedRole(await screen.focused())) === 'password', 10_000, 'accessibility to see the field');
    const refused = await refusal(controller.run({ args: { action: 'type', text: 'hunter2' } }));
    assert.equal(refused.code, 'blocked');
    assert.match(refused.message, /password field/);
  });

  test('a saved password is typed into a real password field (tavya’s fill_credential), into it only, painted over after, copying refused',
    { skip: !(process.env.DBUS_SESSION_BUS_ADDRESS && has('zenity')) && 'needs a D-Bus session and zenity' }, async () => {
      const dialog = spawn('zenity', ['--password', '--title', 'Sign in to Example'], { env: { ...process.env, DISPLAY: display, GTK_A11Y: 'atspi' }, stdio: ['ignore', 'pipe', 'ignore'] });
      children.push(dialog);
      let out = '';
      dialog.stdout.on('data', (chunk) => { out += chunk; });
      const fill = (phase, extra = {}) => controller.run({ args: { action: 'fill_credential' }, fill: { phase, what: 'password', ...extra } });
      await until(async () => (await screen.focused())?.title === 'Sign in to Example', 15_000, 'the sign-in dialog');
      const window = await screen.focused();
      await until(async () => (await screen.focusedField(window)).secure, 10_000, 'accessibility to see the password field');
      // Accessibility says where the field is, inside its window (GTK 4's place is off: the typing itself shows where).
      const field = (await screen.focusedField(window)).rect;
      assert.ok(field && field.width > 20 && field.height > 5 && field.x >= window.rect.x && field.y >= window.rect.y, JSON.stringify({ field, window: window.rect }));
      // The agent's own keys are refused there, as ever.
      assert.equal((await refusal(controller.run({ args: { action: 'type', text: 'guess' } }))).code, 'blocked');
      const checked = await fill('check', { secret: true });
      assert.deepEqual([checked.field, checked.app.key, checked.window.title], ['password', 'zenity', 'Sign in to Example']);
      const before = await screen.frame();
      const done = await fill('write', { secret: true, nonce: checked.nonce, value: 'S3cret pass!' });
      assert.equal(done.done, 'filled');
      const dots = changedBox(before, await screen.frame(), window.rect);
      assert.ok(dots, 'the dots show on the screen');
      const shot = await controller.run({ args: { action: 'screenshot' } });
      if (process.env.SCREEN_SHOTS_DIR) fs.writeFileSync(path.join(process.env.SCREEN_SHOTS_DIR, 'x11-filled.png'), Buffer.from(shot.image, 'base64'));
      assert.match(shot.hidden, /the password field tavya filled/);
      const { pixelAt } = pngReader(Buffer.from(shot.image, 'base64'));
      for (const [x, y] of [[dots.x + 2, dots.y + Math.floor(dots.height / 2)], [dots.x + dots.width - 2, dots.y + Math.floor(dots.height / 2)], [dots.x + dots.width + 30, dots.y + 2]]) {
        const [r, g, b] = pixelAt(x, y);
        assert.ok(r < 0x50 && g < 0x50 && b < 0x50, `the field painted over at (${x}, ${y}) (and to its right: wider revealed text, an eye), got ${[r, g, b]}`);
      }
      assert.equal((await refusal(controller.run({ args: { action: 'key', key: 'ctrl+c' } }))).code, 'blocked');
      assert.equal((await refusal(controller.run({ args: { action: 'middle_click', x: 5, y: 5 } }))).code, 'blocked');
      await controller.run({ args: { action: 'key', key: 'enter', screenshot: false } });
      await until(() => out.trim() === 'S3cret pass!', 10_000, `zenity to print the password (it printed ${JSON.stringify(out)})`);
    });
});

/** Just enough PNG reading for the screenshots image.cjs writes (8-bit RGB, filters 0–4). */
function pngReader(png) {
  const zlib = require('node:zlib');
  let width, height;
  const idat = [];
  for (let at = 8; at < png.length;) {
    const n = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    if (type === 'IHDR') { width = png.readUInt32BE(at + 8); height = png.readUInt32BE(at + 12); }
    if (type === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + n));
    at += 12 + n;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const rows = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= 3 ? line[i - 3] : 0, b = prev[i], c = i >= 3 ? prev[i - 3] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      line[i] = (line[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]) & 0xff;
    }
    rows.push(line);
    prev = line;
  }
  return { width, height, pixelAt: (x, y) => [...rows[y].subarray(x * 3, x * 3 + 3)] };
}
