// tavya's browser in the desktop app (src/plugins/tavya-browser.cjs, wiki features/computer-browser): the tray's
// "Open tavya's browser". Run by `npm test` on Linux, macOS and Windows (desktop.yml).
// - The switch, against a stand-in launcher: per account, kept for the next start, the CLI's profile, the app's
//   device token, and what the tray says.
// - The real thing, where a Chrome is installed and there is a screen (the macOS and Windows runners; Linux under a
//   display): the bundle the package ships (scripts/bundle-browser.cjs, built by `npm test`) opens Chrome on its own
//   profile and connects to a stand-in tavya; the "agent" opens a page, reads it and clicks in it; a `tavya relay` started
//   meanwhile says the app has it and leaves it, then takes over the moment the app lets it go.
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { after, before, describe, test } = require('node:test');
const { createBrowser, createBrowsers, browserTrayItem, itemLabel, ITEM } = require('../src/plugins/tavya-browser.cjs');

const BUNDLE = path.join(__dirname, '..', 'src', 'relay', 'local-browser.bundle.mjs');
const until = async (check, ms = 30_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}`);
};

function settingsStore(saved = {}) {
  const values = { ...saved };
  return { values, get: (key, fallback) => (key in values ? values[key] : fallback), set: (key, value) => { values[key] = value; } };
}

/** A launcher like the bundle's, recording what the plugin asks of it. */
function standIn(options = {}) {
  const { display } = options;
  const chrome = 'chrome' in options ? options.chrome : '/usr/bin/chrome';
  const made = [];
  class LocalBrowser {
    constructor(options) { this.options = options; this.ended = false; this.nudged = 0; made.push(this); }
    async start() { this.options.onEvent({ type: 'status', status: 'opening' }); this.options.onEvent({ type: 'status', status: 'online' }); }
    async stop() { this.ended = true; this.stopped = true; }
    nudge() { this.nudged++; }
  }
  return { made, load: async () => ({ LocalBrowser, findBrowser: () => chrome, noDisplay: () => display, tavyaConfigDir: () => '/config/tavya',
    profileDir: (dir, server, id) => `${dir}/browser/${new URL(server).host}/${id}` }) };
}

describe('the switch', () => {
  const token = (value = 'tva_access') => ({ has: () => value !== undefined, secure: () => true, calls: [], async accessToken(options) { this.calls.push(options); return value ?? null; } });

  test('opens the account’s browser on the CLI’s profile with the app’s own sign-in; the choice is kept per account for the next start', async () => {
    const settings = settingsStore();
    const launcher = standIn();
    const views = [];
    const deviceToken = token();
    const browser = createBrowser({ origin: 'https://tavya.io', settings, version: '1.2.0', deviceToken, load: launcher.load,
      account: () => ({ id: 'u_ada', name: 'Ada', email: 'ada@example.com' }), onChange: (view) => views.push(view) });
    assert.deepEqual(browser.view(), { enabled: false, status: 'off', detail: '', checked: false, label: ITEM });
    const on = await browser.set({ enabled: true });
    assert.equal(on.checked, true);
    assert.equal(on.status, 'online');
    const [made] = launcher.made;
    assert.equal(made.options.profile, '/config/tavya/browser/tavya.io/u_ada');
    assert.equal(made.options.app, 'desktop');
    assert.equal(made.options.version, '1.2.0');
    assert.equal(made.options.title, 'tavya — Ada');
    assert.equal(made.options.server, 'https://tavya.io');
    assert.equal(await made.options.token({ renew: true }), 'tva_access');
    assert.deepEqual(deviceToken.calls, [{ renew: true }]);
    assert.deepEqual(settings.values.tavyaBrowser, { accounts: { u_ada: true } });
    assert.deepEqual(views.map((view) => view.status), ['opening', 'online']);
    // Off: closed, and remembered so.
    const off = await browser.set({ enabled: false });
    assert.equal(made.stopped, true);
    assert.equal(off.checked, false);
    assert.deepEqual(settings.values.tavyaBrowser, { accounts: {} });
  });

  test('at start it opens again only if it was on for that account', async () => {
    for (const [saved, opened] of [[{}, 0], [{ tavyaBrowser: { accounts: { u_bo: true } } }, 0], [{ tavyaBrowser: { accounts: { u_ada: true } } }, 1]]) {
      const launcher = standIn();
      const browser = createBrowser({ origin: 'https://tavya.io', settings: settingsStore(saved), version: '1.2.0', deviceToken: token(), load: launcher.load,
        account: () => ({ id: 'u_ada', name: 'Ada' }), onChange: () => {} });
      browser.resume();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(launcher.made.length, opened);
    }
  });

  test('says why it cannot open: no sign-in kept (no keychain), no Chrome, no screen; a refused sign-in stops it', async () => {
    const make = (options = {}, deviceToken = token()) => {
      const launcher = standIn(options);
      return { launcher, browser: createBrowser({ origin: 'https://tavya.io', settings: settingsStore(), version: '1.2.0', deviceToken, load: launcher.load,
        account: () => ({ id: 'u_ada', name: 'Ada' }), onChange: () => {} }) };
    };
    const noKeychain = make({}, { has: () => false, secure: () => false, accessToken: async () => null });
    assert.equal((await noKeychain.browser.set({ enabled: true })).label, `${ITEM} (needs your system keychain)`);
    assert.equal(noKeychain.launcher.made.length, 0);
    assert.equal((await make({ chrome: undefined }).browser.set({ enabled: true })).label, `${ITEM} (needs Chrome)`);
    assert.equal((await make({ display: 'no screen to show it on (no DISPLAY)' }).browser.set({ enabled: true })).label, `${ITEM} (no screen to show it on (no DISPLAY))`);
    const signedOut = make({}, token(null));
    await signedOut.browser.set({ enabled: true });
    await assert.rejects(signedOut.launcher.made[0].options.token({}), (error) => error.refused === true);
  });

  test('closed by the person: unticked, but still on for the next start; ticking it opens a new one', async () => {
    const settings = settingsStore();
    const launcher = standIn();
    const browser = createBrowser({ origin: 'https://tavya.io', settings, version: '1.2.0', deviceToken: token(), load: launcher.load,
      account: () => ({ id: 'u_ada', name: 'Ada' }), onChange: () => {} });
    await browser.set({ enabled: true });
    const first = launcher.made[0];
    first.ended = true;
    first.options.onEvent({ type: 'status', status: 'closed', detail: 'You closed it' });
    assert.equal(browser.view().checked, false);
    assert.deepEqual(settings.values.tavyaBrowser, { accounts: { u_ada: true } });
    await browser.set({ enabled: true });
    assert.equal(launcher.made.length, 2);
    assert.equal(browser.view().checked, true);
  });

  test('a wake reconnects the open ones now; the tray item is one checkbox, or one submenu for several accounts', async () => {
    const launcher = standIn();
    const settings = settingsStore({ tavyaBrowser: { accounts: { u_ada: true } } });
    const browsers = createBrowsers({ origin: 'https://tavya.io', settings, version: '1.2.0', load: launcher.load, onChange: () => {} });
    const ada = browsers.ensure('default', { deviceToken: token(), account: () => ({ id: 'u_ada', name: 'Ada' }) });
    const bo = browsers.ensure('a2', { deviceToken: token(), account: () => ({ id: 'u_bo', name: 'Bo' }) });
    ada.resume();
    await until(() => launcher.made.length === 1);
    browsers.nudgeAll();
    assert.equal(launcher.made[0].nudged, 1);
    const one = browserTrayItem([['default', ada.view(), 'Ada']], () => {});
    assert.equal(one.label, ITEM);
    assert.equal(one.type, 'checkbox');
    assert.equal(one.checked, true);
    const toggled = [];
    const several = browserTrayItem([['default', ada.view(), 'Ada'], ['a2', bo.view(), 'Bo']], (slot, on) => toggled.push([slot, on]));
    assert.equal(several.label, ITEM);
    assert.deepEqual(several.submenu.map((item) => [item.label, item.checked]), [['Ada', true], ['Bo', false]]);
    several.submenu[1].click({ checked: true });
    assert.deepEqual(toggled, [['a2', true]]);
    // Signed out of one here: closed and forgotten; the other stays.
    await browsers.drop('default');
    assert.equal(launcher.made[0].stopped, true);
    assert.deepEqual(settings.values.tavyaBrowser, { accounts: {} });
  });

  test('the item’s words', () => {
    assert.equal(itemLabel('online'), ITEM);
    assert.equal(itemLabel('offline', 'connection lost (1006)'), `${ITEM} (reconnecting)`);
    assert.equal(itemLabel('elsewhere', 'open in `tavya relay`'), `${ITEM} (open in tavya relay)`);
    assert.equal(itemLabel('ended', 'Stopped: signed out of tavya.'), `${ITEM} (signed out of tavya)`);
  });
});

// ── the real thing ───────────────────────────────────────────────────────────
/** A stand-in tavya: just enough of /ws/browser (RFC 6455 text frames) to say hello and send commands. */
function standInTavya() {
  const sockets = [];
  const server = http.createServer((req, res) => {
    const pages = {
      '/shop': '<!doctype html><title>Shop</title><h1>Shop</h1><button onclick="document.title=\'Added\'">Add to cart</button>',
    };
    res.writeHead(pages[req.url] ? 200 : 404, { 'content-type': 'text/html' });
    res.end(pages[req.url] ?? 'not found');
  });
  server.on('upgrade', (req, socket) => {
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim());
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: tavya-browser.v1\r\n\r\n`);
    const peer = { token: offered.find((part) => part.startsWith('tva_')), messages: [], socket, waiting: new Map(), closed: false };
    sockets.push(peer);
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let at = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); at = 4; } else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); at = 10; }
        const masked = buffer[1] & 0x80;
        const end = at + (masked ? 4 : 0) + length;
        if (buffer.length < end) return;
        const mask = masked ? buffer.subarray(at, at + 4) : null;
        const payload = Buffer.from(buffer.subarray(end - length, end));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        buffer = buffer.subarray(end);
        if (opcode === 8) { peer.closed = true; socket.end(); return; }
        if (opcode !== 1) continue;
        const message = JSON.parse(payload.toString('utf8'));
        peer.messages.push(message);
        if (message.type === 'result' && peer.waiting.has(message.id)) { peer.waiting.get(message.id)(message); peer.waiting.delete(message.id); }
      }
    });
    socket.on('close', () => { peer.closed = true; });
    socket.on('error', () => {});
  });
  const send = (peer, message) => {
    const data = Buffer.from(JSON.stringify(message));
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff])
      : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(data.length)); return b; })()]);
    peer.socket.write(Buffer.concat([head, data]));
  };
  let next = 1;
  const command = (peer, name, args = {}) => new Promise((resolve) => {
    const id = `c${next++}`;
    peer.waiting.set(id, resolve);
    send(peer, { type: 'command', id, name, args, task: { id: 'task_1', num: 12, title: 'Prices' } });
  });
  /** The person's Show tab: tavya asks the browser to bring a task's page to the front. */
  const reveal = (peer, pageId) => new Promise((resolve) => {
    const id = `r${next++}`;
    peer.waiting.set(id, resolve);
    send(peer, { type: 'reveal', id, task: { id: 'task_1' }, page_id: pageId });
  });
  return { server, sockets, send, command, reveal };
}

const findChrome = async () => (await import(pathToFileURL(BUNDLE).href)).findBrowser();
const screen = process.platform !== 'linux' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;

describe('the real thing: the shipped bundle opens Chrome, an agent drives it, and `tavya relay` leaves it to the app', () => {
  let dir;
  let chrome;
  let tavya;
  let origin;
  let relay;
  let relayOutput = '';
  const saved = {};
  before(async () => {
    chrome = fs.existsSync(BUNDLE) && screen ? await findChrome() : undefined;
    if (!chrome) return;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-browser-'));
    for (const key of ['TAVYA_CONFIG_DIR', 'TAVYA_BROWSER']) saved[key] = process.env[key];
    process.env.TAVYA_CONFIG_DIR = path.join(dir, 'config');
    // macOS: Chrome's own keychain item would ask the runner's keychain; a test profile needs none.
    if (process.platform === 'darwin') {
      const wrapper = path.join(dir, 'chrome.sh');
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(chrome)} --use-mock-keychain "$@"\n`, { mode: 0o755 });
      process.env.TAVYA_BROWSER = wrapper;
    } else if (process.platform === 'linux' && process.getuid?.() === 0) {
      const wrapper = path.join(dir, 'chrome.sh');
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(chrome)} --no-sandbox "$@"\n`, { mode: 0o755 });
      process.env.TAVYA_BROWSER = wrapper;
    }
    tavya = standInTavya();
    await new Promise((resolve) => tavya.server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${tavya.server.address().port}`;
  });
  after(async () => {
    if (relay && relay.exitCode === null) relay.kill();
    tavya?.server.close();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });

  test('opens, connects as the account’s browser, and is driven', { timeout: 120_000 }, async (t) => {
    if (!chrome) return t.skip('no Chrome here, or no screen');
    const settings = settingsStore();
    const views = [];
    const browsers = createBrowsers({ origin, settings, version: '1.2.0', packaged: true, onChange: (_slot, view) => views.push(view) });
    const ada = browsers.ensure('default', { deviceToken: { has: () => true, secure: () => true, accessToken: async () => 'tva_ada' },
      account: () => ({ id: 'u_ada', name: 'Ada' }) });
    try {
      await ada.set({ enabled: true });
      await until(() => tavya.sockets.some((peer) => peer.messages.some((m) => m.type === 'hello')), 60_000, 'its hello');
      const peer = tavya.sockets.find((p) => p.messages.some((m) => m.type === 'hello'));
      assert.equal(peer.token, 'tva_ada');
      const hello = peer.messages.find((m) => m.type === 'hello');
      assert.equal(hello.device.version, '1.2.0');
      assert.match(hello.device.browser, new RegExp(`^(Chrome|Chromium|Edge) \\d+ on ${{ darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform]}$`));
      assert.deepEqual(hello.capabilities, { credentials: 1, receipts: 1, reveal: 1, ordinary: 1, files: 1, transfers: 1, selects: 1, drive: 1, focused: 1, characters: 1 });
      // Its profile is the CLI's, for this account (so `tavya relay` opens the same one).
      const profile = path.join(process.env.TAVYA_CONFIG_DIR, 'browser', new URL(origin).host.replace(/[^A-Za-z0-9.-]/g, '_'), 'u_ada');
      assert.ok(fs.existsSync(path.join(profile, 'tavya-holder.json')));
      assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'tavya-holder.json'), 'utf8')).app, 'desktop');
      tavya.send(peer, { type: 'welcome', user: { id: 'u_ada', name: 'Ada' }, policy: { otherSites: 'allow', sites: {}, policyVersion: 1 }, consoleHosts: [] });
      await until(() => ada.view().status === 'online', 10_000, 'online');
      const page = `http://localhost:${new URL(origin).port}/shop`;
      const opened = await tavya.command(peer, 'new_page', { url: page });
      assert.equal(opened.ok, true, opened.error);
      const snapshot = await tavya.command(peer, 'take_snapshot');
      assert.equal(snapshot.ok, true, snapshot.error);
      const text = snapshot.data.snapshot;
      assert.match(text, /Shop/);
      const uid = text.split('\n').find((line) => /button "Add to cart"/.test(line))?.match(/uid=(\S+)/)?.[1];
      assert.ok(uid, text);
      const clicked = await tavya.command(peer, 'click', { uid });
      assert.equal(clicked.ok, true, clicked.error);
      assert.equal(clicked.data.title, 'Added');
      // Show tab: the page comes to the front; a page it doesn't hold is "closed".
      const shown = await tavya.reveal(peer, opened.data.page_id);
      assert.equal(shown.ok, true, shown.error);
      assert.equal(shown.data.page_id, opened.data.page_id);
      const gone = await tavya.reveal(peer, 99);
      assert.equal(gone.ok, false);
      assert.equal(gone.code, 'no_page');
      assert.equal(gone.error, 'That tab was closed.');

      // `tavya relay` (the CLI's launcher) starts meanwhile for the same account: it says the app has it and opens nothing.
      relay = spawn(process.execPath, ['--input-type=module', '-e', `
        const { LocalBrowser } = await import(${JSON.stringify(pathToFileURL(BUNDLE).href)});
        const b = new LocalBrowser({ server: ${JSON.stringify(origin)}, profile: ${JSON.stringify(profile)}, version: '1.10.0', app: 'cli',
          token: async () => 'tva_cli', onEvent: (e) => { if (e.type === 'status') console.log(JSON.stringify(e)); } });
        await b.start();
        process.on('SIGTERM', async () => { await b.stop(); process.exit(0); });
        // Whether its window came from Chrome's own launch (titled, no warning bar) or CDP's fallback.
        let said = false;
        setInterval(() => { if (b.titled !== undefined && !said) { said = true; console.log(JSON.stringify({ titled: b.titled })); } }, 200);`],
      { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      relay.stdout.on('data', (chunk) => { relayOutput += chunk; });
      relay.stderr.on('data', (chunk) => { relayOutput += chunk; });
      await until(() => /"status":"elsewhere"/.test(relayOutput), 20_000, `the relay to say the app has it\n${relayOutput}`);
      assert.match(relayOutput, /"detail":"open in the tavya app"/);
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(tavya.sockets.filter((p) => p.token === 'tva_cli').length, 0);

      // The app lets it go (unticked): the relay takes over within a few seconds, on the same profile.
      await ada.set({ enabled: false });
      assert.equal(peer.closed || tavya.sockets.find((p) => p === peer).closed, true);
      await until(() => tavya.sockets.some((p) => p.token === 'tva_cli' && p.messages.some((m) => m.type === 'hello')), 60_000, `the relay to take over\n${relayOutput}`);
      assert.match(relayOutput, /"status":"opening"/);
      // Its window is Chrome's own (windowArgs: the title, no "unsupported command-line flag" bar), on this platform too.
      await until(() => /"titled":/.test(relayOutput), 15_000, `its window\n${relayOutput}`);
      assert.match(relayOutput, /"titled":true/);
      // And now the app is the second one: it says the relay has it.
      await ada.set({ enabled: true });
      await until(() => ada.view().status === 'elsewhere', 20_000, 'the app to say the relay has it');
      assert.equal(ada.view().label, `${ITEM} (open in tavya relay)`);
      assert.equal(ada.view().checked, true);
    } finally {
      await browsers.stopAll();
      if (relay && relay.exitCode === null) {
        const exited = new Promise((resolve) => relay.once('exit', resolve));
        relay.kill('SIGTERM');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
      }
    }
  });
});

test('every build bundles the launcher first (the package carries it; desktop.yml checks it loads on its own)', () => {
  const { scripts } = require('../package.json');
  for (const name of ['dist:linux', 'dist:mac', 'dist:win', 'test']) assert.match(scripts[name], /node scripts\/bundle-browser\.cjs && /, name);
  for (const name of ['dist:linux', 'dist:mac', 'dist:win']) assert.ok(scripts[name].indexOf('bundle-browser') < scripts[name].indexOf('electron-builder'), name);
  const ignored = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  assert.match(ignored, /^src\/relay\/local-browser\.bundle\.mjs$/m);
});
