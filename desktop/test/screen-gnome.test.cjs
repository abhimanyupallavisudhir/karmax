// Agents on GNOME under Wayland (src/screen/linux-gnome.cjs and its GNOME Shell extension, wiki
// features/person-computer-use § GNOME on Wayland), against a real GNOME Shell: run where one is up with the extension
// loaded (TAVYA_GNOME_TEST=1, as scripts/test-gnome-screen.sh does in an Ubuntu 24.04 chroot with a headless Shell).
// Skipped otherwise: GNOME Shell does not run on CI runners.
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const until = async (check, ms = 15_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { try { if (await check()) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};
const refusal = async (promise) => { try { await promise; } catch (error) { return { message: error.message, ...error.extra }; } assert.fail('expected a refusal'); };

describe('GNOME on Wayland', { skip: process.env.TAVYA_GNOME_TEST !== '1' && 'needs a GNOME Shell with the extension (TAVYA_GNOME_TEST=1)' }, () => {
  const { LinuxGnomeScreen } = require('../src/screen/linux-gnome.cjs');
  const { ScreenController, PAUSE_MS } = require('../src/screen/controller.cjs');
  const children = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-gnome-'));
  let screen, controller, now = 1e9;
  const run = (bin, args, backend = 'wayland') => { const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GDK_BACKEND: backend } }); children.push(child); return child; };

  before(async () => {
    screen = await LinuxGnomeScreen.open({ self: 0 });
    controller = new ScreenController({ backend: screen, settleMs: 300, now: () => now });
    // GNOME starts in the overview: an agent's first Esc leaves it, as a person's does.
    await screen.chord([0xff1b]);
  });
  after(() => { controller?.close(); for (const child of children) { try { child.kill('SIGKILL'); } catch {} } fs.rmSync(dir, { recursive: true, force: true }); });

  let entry;
  let printed = '';
  test('the extension answers this app: windows with their app ids and process, a screenshot of the whole screen', async () => {
    entry = run('zenity', ['--entry', '--title', 'Notes', '--text', 'Write here']);
    entry.stdout.on('data', (d) => { printed += d; });
    await until(async () => (await screen.windows()).some((w) => w.title === 'Notes' && w.focus), 20_000, 'the Notes window, focused');
    const notes = (await screen.windows()).find((w) => w.title === 'Notes');
    assert.ok(notes.ids.some((id) => /zenity/i.test(id)), JSON.stringify(notes.ids));
    assert.ok(notes.pid > 0 && notes.rect.width > 50 && !notes.own);
    const frame = await screen.frame();
    assert.deepEqual([frame.width, frame.height], [1280, 800]);
    // Not a blank picture: the dialog is drawn there.
    const at = (x, y) => frame.bgrx.readUInt32LE((y * frame.width + x) * 4) & 0xffffff;
    const cx = notes.rect.x + Math.round(notes.rect.width / 2), cy = notes.rect.y + Math.round(notes.rect.height / 2);
    assert.notEqual(at(cx, cy), at(5, frame.height - 5));
    const shot = await controller.run({ args: { action: 'screenshot' } });
    assert.equal(shot.mimeType, 'image/png');
    assert.equal(shot.window.title, 'Notes');
  });

  test('typing reaches the focused Wayland app (a character outside the layout too), and Enter submits it', async () => {
    const typed = await controller.run({ args: { action: 'type', text: 'Héllo, GNOME! é' } });
    assert.equal(typed.done, 'typed 15 characters');
    // TAVYA_GNOME_SHOTS=<dir> keeps what the agent saw (the review's picture of GNOME on Wayland).
    if (process.env.TAVYA_GNOME_SHOTS) fs.writeFileSync(path.join(process.env.TAVYA_GNOME_SHOTS, 'agent-view-typed.png'), Buffer.from(typed.image, 'base64'));
    await controller.run({ args: { action: 'key', key: 'enter', screenshot: false } });
    await until(() => printed.length > 0, 10_000, 'zenity to print the entry');
    assert.equal(printed.trim(), 'Héllo, GNOME! é');
  });

  test('a busy app still gets the text in order: keys and characters outside the layout reach it together', async () => {
    // An app reads its Wayland connection only between its own work (a frame, its start-up): it then handles the queued
    // keys after the input method's text, which GTK applies the moment it reads it (CI: "Héllo" arrived as "éHllo").
    let out = '';
    const busy = run('zenity', ['--entry', '--title', 'Busy', '--text', 'Write here']);
    busy.stdout.on('data', (d) => { out += d; });
    await until(async () => (await screen.windows()).some((w) => w.title === 'Busy' && w.focus), 20_000, 'the Busy window, focused');
    await new Promise((r) => setTimeout(r, 500));
    busy.kill('SIGSTOP');
    try {
      const typed = await controller.run({ args: { action: 'type', text: 'Héllo é', screenshot: false } });
      assert.equal(typed.done, 'typed 7 characters');
    } finally { busy.kill('SIGCONT'); }
    await new Promise((r) => setTimeout(r, 500));
    await controller.run({ args: { action: 'key', key: 'enter', screenshot: false } });
    await until(() => out.length > 0, 10_000, 'zenity to print the entry');
    assert.equal(out.trim(), 'Héllo é');
  });

  test('an X11 app (no input-method text) refuses text outside the layout before typing any of it; keys still type there', async () => {
    let out = '';
    const x11 = run('zenity', ['--entry', '--title', 'Old', '--text', 'Write here'], 'x11');
    x11.stdout.on('data', (d) => { out += d; });
    await until(async () => (await screen.windows()).some((w) => w.title === 'Old' && w.focus), 20_000, 'the Old window (Xwayland), focused');
    await new Promise((r) => setTimeout(r, 500));
    const refused = await refusal(controller.run({ args: { action: 'type', text: 'café', screenshot: false } }));
    assert.equal(refused.code, 'bad_request');
    assert.match(refused.message, /takes no input-method text/);
    await controller.run({ args: { action: 'type', text: 'Hello', screenshot: false } });
    await controller.run({ args: { action: 'key', key: 'enter', screenshot: false } });
    await until(() => out.length > 0, 10_000, 'zenity to print the entry');
    assert.equal(out.trim(), 'Hello');
  });

  test('an agent’s click lands: a window behind is clicked to the front', async () => {
    run('zenity', ['--info', '--title', 'Left', '--text', 'left window', '--width', '700', '--height', '400']);
    await until(async () => (await screen.windows()).some((w) => w.title === 'Left' && w.focus), 20_000, 'the Left window');
    run('zenity', ['--info', '--title', 'Right', '--text', 'right window']);
    await until(async () => (await screen.windows()).some((w) => w.title === 'Right' && w.focus), 20_000, 'the Right window');
    const windows = await screen.windows();
    const left = windows.find((w) => w.title === 'Left');
    const right = windows.find((w) => w.title === 'Right');
    // A point of Left that Right does not cover (GNOME centres both: try its corners).
    const corners = [[left.rect.x + 8, left.rect.y + 8], [left.rect.x + left.rect.width - 8, left.rect.y + left.rect.height - 8], [left.rect.x + 8, left.rect.y + left.rect.height - 8], [left.rect.x + left.rect.width - 8, left.rect.y + 8]];
    const free = corners.find(([x, y]) => !(x >= right.rect.x && x < right.rect.x + right.rect.width && y >= right.rect.y && y < right.rect.y + right.rect.height));
    assert.ok(free, 'a corner of Left is not under Right');
    await controller.run({ args: { action: 'click', x: free[0], y: free[1], screenshot: false } });
    await until(async () => (await screen.windows()).find((w) => w.title === 'Left')?.focus, 5000, 'Left focused by the click');
  });

  test('Alt+F2’s run dialog has the keys and no window the focus: typing is refused, Esc still leaves it', async () => {
    await controller.run({ args: { action: 'key', key: 'alt+f2', screenshot: false } });
    await until(async () => !(await screen.windows()).some((w) => w.focus), 5000, 'the run dialog (no window focused)');
    const refused = await refusal(controller.run({ args: { action: 'type', text: 'gnome-terminal' } }));
    assert.equal(refused.code, 'blocked');
    assert.match(refused.message, /No window has the keyboard focus/);
    assert.equal((await refusal(controller.run({ args: { action: 'key', key: 'enter' } }))).code, 'blocked');
    await controller.run({ args: { action: 'key', key: 'escape', screenshot: false } });
    await until(async () => (await screen.windows()).some((w) => w.focus), 5000, 'a window focused again');
  });

  test('the person’s own pointer and keys (another input than this app’s) pause agents; their Esc stops them', async () => {
    // Mutter's own remote desktop stands for the person's hand: input that is not the extension's.
    const { DBus } = require('../src/screen/dbus.cjs');
    const bus = await DBus.connect();
    const mutter = { destination: 'org.gnome.Mutter.RemoteDesktop' };
    const [session] = await bus.call({ ...mutter, path: '/org/gnome/Mutter/RemoteDesktop', interface: 'org.gnome.Mutter.RemoteDesktop', member: 'CreateSession' });
    const call = (member, signature = '', body = []) => bus.call({ ...mutter, path: session, interface: 'org.gnome.Mutter.RemoteDesktop.Session', member, signature, body });
    await call('Start');
    const paused = [];
    screen.watch((what) => paused.push(what));
    now += PAUSE_MS;
    // A hand moves in small steps.
    for (let i = 0; i < 5; i++) { await call('NotifyPointerMotionRelative', 'dd', [12, 5]); await new Promise((r) => setTimeout(r, 60)); }
    await until(() => paused.includes('input'), 5000, 'the person’s input seen');
    assert.equal((await refusal(controller.run({ args: { action: 'screenshot' } }))).code, 'paused');
    now += PAUSE_MS;
    // While an agent is at work (the frame shown), Esc is the person's stop.
    const overlay = screen.overlay({ onStop: () => {}, onResume: () => {} });
    overlay.acting({ task: { num: 7 }, words: 'Typing in Notes' });
    await new Promise((r) => setTimeout(r, 300));
    await call('NotifyKeyboardKeysym', 'ub', [0xff1b, true]);
    await call('NotifyKeyboardKeysym', 'ub', [0xff1b, false]);
    await until(() => paused.includes('escape'), 5000, 'the person’s Esc');
    now += PAUSE_MS;
    assert.equal((await refusal(controller.run({ args: { action: 'screenshot' } }))).code, 'stopped');
    controller.resume();
    overlay.close();
    await call('Stop').catch(() => {});
    bus.close();
  });

  test('a caller that is not the tavya app is refused', async () => {
    const { DBus } = require('../src/screen/dbus.cjs');
    const bus = await DBus.connect();
    // gdbus is another executable than the one allowed.json names.
    const result = await new Promise((resolve) => {
      const child = spawn('gdbus', ['call', '--session', '--dest', 'io.tavya.Screen', '--object-path', '/io/tavya/Screen', '--method', 'io.tavya.Screen.Windows']);
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      child.on('exit', (code) => resolve({ code, err }));
    });
    bus.close();
    assert.notEqual(result.code, 0);
    assert.match(result.err, /NotAllowed/);
  });
});
