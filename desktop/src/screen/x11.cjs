// The X11 side of lending a Linux screen to agents (wiki features/person-computer-use): a small client of the X
// protocol itself, over the display's socket, so the app needs nothing installed and nothing compiled (no xdotool,
// no native module). Only what the screen needs: the screen's size and pixels (GetImage), the window under a point
// (the root's children in stacking order, then WM_STATE's client), which window has the focus, the person's own
// mouse and keys (QueryPointer and QueryKeymap, polled), and input through the XTEST extension.
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ── Connecting ───────────────────────────────────────────────────────────────

/** `:0`, `:1.0`, `localhost:10` → where to connect. */
function parseDisplay(display) {
  const m = /^([^:]*):(\d+)(?:\.(\d+))?$/.exec(display || '');
  if (!m) throw new Error(`not an X display: ${display || '(none)'}`);
  return { host: m[1], number: m[2], screen: Number(m[3] || 0) };
}

/** The display's MIT-MAGIC-COOKIE-1 from XAUTHORITY (or ~/.Xauthority), if any. */
function cookieFor(number, file = process.env.XAUTHORITY || path.join(os.homedir(), '.Xauthority')) {
  let data;
  try { data = fs.readFileSync(file); } catch { return undefined; }
  const host = os.hostname();
  let at = 0;
  const str = () => { const n = data.readUInt16BE(at); at += 2; const s = data.subarray(at, at + n); at += n; return s; };
  let fallback;
  while (at + 2 <= data.length) {
    try {
      const family = data.readUInt16BE(at); at += 2;
      const address = str().toString('latin1'), num = str().toString('latin1'), name = str().toString('latin1'), cookie = str();
      if (name !== 'MIT-MAGIC-COOKIE-1' || (num && num !== number)) continue;
      // 256: local (the host's name), 65535: any.
      if (family === 65535 || (family === 256 && address === host)) return cookie;
      fallback ??= cookie;
    } catch { break; }
  }
  return fallback;
}

const pad4 = (n) => (4 - (n % 4)) % 4;

class X11 {
  /** @param {{display?: string}} [options] */
  static async connect(options = {}) {
    const display = options.display ?? process.env.DISPLAY;
    const { host, number, screen } = parseDisplay(display);
    const socket = host && host !== 'unix'
      ? net.connect(6000 + Number(number), host)
      : net.connect(fs.existsSync(`/tmp/.X11-unix/X${number}`) ? `/tmp/.X11-unix/X${number}` : `\0/tmp/.X11-unix/X${number}`);
    const x = new X11(socket, screen);
    await x.handshake(cookieFor(number));
    return x;
  }

  constructor(socket, screenIndex) {
    this.socket = socket;
    this.screenIndex = screenIndex;
    this.buffer = Buffer.alloc(0);
    this.seq = 0;
    this.waiting = new Map();
    this.atoms = new Map();
    this.closed = false;
    socket.on('data', (chunk) => { this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk; this.drain(); });
    socket.on('close', () => {
      this.closed = true;
      for (const [, w] of this.waiting) w.reject(new Error('the X display closed'));
      this.waiting.clear();
    });
    socket.on('error', () => {});
  }

  handshake(cookie) {
    return new Promise((resolve, reject) => {
      const name = cookie ? Buffer.from('MIT-MAGIC-COOKIE-1') : Buffer.alloc(0);
      const data = cookie ?? Buffer.alloc(0);
      const head = Buffer.alloc(12);
      head.write('l', 0); head.writeUInt16LE(11, 2); head.writeUInt16LE(0, 4);
      head.writeUInt16LE(name.length, 6); head.writeUInt16LE(data.length, 8);
      this.onSetup = (ok, body) => ok ? resolve(this.parseSetup(body)) : reject(new Error(`the X display refused this app: ${body.toString('latin1').trim()}`));
      this.socket.once('error', reject);
      this.socket.write(Buffer.concat([head, name, Buffer.alloc(pad4(name.length)), data, Buffer.alloc(pad4(data.length))]));
    });
  }

  parseSetup(b) {
    // b: the setup reply after its 8-byte header.
    this.idBase = b.readUInt32LE(4);
    this.idMask = b.readUInt32LE(8);
    this.nextId = 0;
    const vendorLength = b.readUInt16LE(16);
    const screens = b[20], formats = b[21];
    this.minKeycode = b[26]; this.maxKeycode = b[27];
    let at = 32 + vendorLength + pad4(vendorLength) + formats * 8;
    const list = [];
    for (let i = 0; i < screens; i++) {
      const root = b.readUInt32LE(at), width = b.readUInt16LE(at + 20), height = b.readUInt16LE(at + 22), rootDepth = b[at + 38], depths = b[at + 39];
      list.push({ root, width, height, rootDepth });
      at += 40;
      for (let d = 0; d < depths; d++) { const visuals = b.readUInt16LE(at + 2); at += 8 + visuals * 24; }
    }
    const s = list[this.screenIndex] ?? list[0];
    this.root = s.root; this.width = s.width; this.height = s.height; this.depth = s.rootDepth;
    return this;
  }

  drain() {
    for (;;) {
      if (this.onSetup) {
        if (this.buffer.length < 8) return;
        const total = 8 + this.buffer.readUInt16LE(6) * 4;
        if (this.buffer.length < total) return;
        const packet = this.buffer.subarray(0, total);
        const ok = packet[0] === 1;
        const done = this.onSetup; this.onSetup = undefined;
        this.buffer = this.buffer.subarray(total);
        done(ok, ok ? packet.subarray(8) : packet.subarray(8, 8 + packet[1]));
        continue;
      }
      if (this.buffer.length < 32) return;
      const kind = this.buffer[0];
      const total = kind === 1 || kind === 35 ? 32 + this.buffer.readUInt32LE(4) * 4 : 32;
      if (this.buffer.length < total) return;
      const packet = this.buffer.subarray(0, total);
      this.buffer = this.buffer.subarray(total);
      const seq = packet.readUInt16LE(2);
      if (kind === 0 || kind === 1) {
        // Replies and errors answer one request (matched by its sequence number, 16 bits on the wire).
        const w = this.waiting.get(seq);
        if (w) {
          this.waiting.delete(seq);
          if (kind === 1) w.resolve(Buffer.from(packet));
          else w.reject(Object.assign(new Error(`X error ${packet[1]} on request ${w.op}`), { code: packet[1] }));
        }
        // A request without a reply that failed: nothing waits on it.
      }
      // Events (2..34) are not asked for.
    }
  }

  /** Send one request; `reply`: wait for its answer. */
  request(op, data = 1, body = Buffer.alloc(0), reply = true) {
    if (this.closed) return Promise.reject(new Error('the X display closed'));
    const padded = Buffer.concat([body, Buffer.alloc(pad4(body.length))]);
    const head = Buffer.alloc(4);
    head[0] = op; head[1] = data; head.writeUInt16LE((4 + padded.length) / 4, 2);
    this.seq = (this.seq + 1) & 0xffff;
    const seq = this.seq;
    this.socket.write(Buffer.concat([head, padded]));
    if (!reply) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => this.waiting.set(seq, { resolve, reject, op }));
  }

  close() { try { this.socket.end(); } catch {} }

  // ── Requests ───────────────────────────────────────────────────────────────

  async atom(name) {
    if (this.atoms.has(name)) return this.atoms.get(name);
    const n = Buffer.from(name, 'latin1');
    const body = Buffer.alloc(4 + n.length);
    body.writeUInt16LE(n.length, 0); n.copy(body, 4);
    const r = await this.request(16, 0, body);
    const atom = r.readUInt32LE(8);
    this.atoms.set(name, atom);
    return atom;
  }

  /** A property's value: {type, format, data} or undefined. */
  async property(window, name, long = 4096) {
    const body = Buffer.alloc(20);
    body.writeUInt32LE(window, 0); body.writeUInt32LE(await this.atom(name), 4); body.writeUInt32LE(0, 8);
    body.writeUInt32LE(0, 12); body.writeUInt32LE(long, 16);
    let r;
    try { r = await this.request(20, 0, body); } catch { return undefined; }
    const format = r[1], type = r.readUInt32LE(8), items = r.readUInt32LE(16);
    if (!type) return undefined;
    return { type, format, data: r.subarray(32, 32 + items * (format / 8)) };
  }

  async cardinals(window, name) {
    const p = await this.property(window, name);
    if (!p || p.format !== 32) return [];
    const out = [];
    for (let i = 0; i + 4 <= p.data.length; i += 4) out.push(p.data.readUInt32LE(i));
    return out;
  }

  async text(window, name) {
    const p = await this.property(window, name);
    return p && p.format === 8 ? p.data.toString(name === 'WM_NAME' || name === 'WM_CLASS' ? 'latin1' : 'utf8') : undefined;
  }

  /** Children of a window, bottom to top (the stacking order). */
  async children(window) {
    const body = Buffer.alloc(4); body.writeUInt32LE(window, 0);
    const r = await this.request(15, 0, body).catch(() => undefined);
    if (!r) return [];
    const n = r.readUInt16LE(16), out = [];
    for (let i = 0; i < n; i++) out.push(r.readUInt32LE(32 + i * 4));
    return out;
  }

  async attributes(window) {
    const body = Buffer.alloc(4); body.writeUInt32LE(window, 0);
    const r = await this.request(3, 0, body).catch(() => undefined);
    // map-state: 0 unmapped, 1 unviewable, 2 viewable; override-redirect.
    return r ? { viewable: r[26] === 2, overrideRedirect: r[27] === 1, inputOnly: r.readUInt16LE(12) === 2 } : undefined;
  }

  /** A window's rectangle in root coordinates. */
  async rect(window) {
    const g = Buffer.alloc(4); g.writeUInt32LE(window, 0);
    const geometry = await this.request(14, 0, g).catch(() => undefined);
    if (!geometry) return undefined;
    const t = Buffer.alloc(12); t.writeUInt32LE(window, 0); t.writeUInt32LE(this.root, 4);
    const at = await this.request(40, 0, t).catch(() => undefined);
    if (!at) return undefined;
    const border = geometry.readUInt16LE(20);
    return { x: at.readInt16LE(12) - border, y: at.readInt16LE(14) - border, width: geometry.readUInt16LE(16) + 2 * border, height: geometry.readUInt16LE(18) + 2 * border };
  }

  async pointer() {
    const body = Buffer.alloc(4); body.writeUInt32LE(this.root, 0);
    const r = await this.request(38, 0, body);
    return { x: r.readInt16LE(16), y: r.readInt16LE(18), mask: r.readUInt16LE(24) };
  }

  /** Which keys are down now (32 bytes, one bit per keycode). */
  async keymap() {
    const r = await this.request(44, 0);
    return Buffer.from(r.subarray(8, 40));
  }

  async focus() {
    const r = await this.request(43, 0);
    return r.readUInt32LE(8);
  }

  /** The screen's pixels in a rectangle, 32-bit BGRX rows (ZPixmap). */
  async image(rect = { x: 0, y: 0, width: this.width, height: this.height }) {
    const body = Buffer.alloc(16);
    body.writeUInt32LE(this.root, 0); body.writeInt16LE(rect.x, 4); body.writeInt16LE(rect.y, 6);
    body.writeUInt16LE(rect.width, 8); body.writeUInt16LE(rect.height, 10); body.writeUInt32LE(0xffffffff, 12);
    const r = await this.request(73, 2, body);
    if (r[1] !== 24 && r[1] !== 32) throw new Error(`a screen of depth ${r[1]} is not supported`);
    return { width: rect.width, height: rect.height, bgrx: r.subarray(32, 32 + rect.width * rect.height * 4) };
  }

  async keyboardMapping() {
    if (this.mapping) return this.mapping;
    const body = Buffer.alloc(4); body[0] = this.minKeycode; body[1] = this.maxKeycode - this.minKeycode + 1;
    const r = await this.request(101, 0, body);
    const per = r[1], count = this.maxKeycode - this.minKeycode + 1, map = new Map(), free = [];
    for (let k = 0; k < count; k++) {
      const syms = [];
      for (let j = 0; j < per; j++) syms.push(r.readUInt32LE(32 + (k * per + j) * 4));
      if (syms.every((s) => !s)) free.push(this.minKeycode + k);
      syms.forEach((sym, j) => { if (sym && j < 2 && !map.has(sym)) map.set(sym, { keycode: this.minKeycode + k, shift: j === 1 }); });
    }
    this.mapping = { map, free, per };
    return this.mapping;
  }

  /** Map `keysym` onto a spare keycode for a moment (a character no key has: xdotool's way). */
  async remap(keycode, keysym) {
    const { per } = await this.keyboardMapping();
    const body = Buffer.alloc(4 + per * 4);
    body[0] = keycode; body[1] = per;
    for (let j = 0; j < per; j++) body.writeUInt32LE(j < 2 ? keysym : 0, 4 + j * 4);
    await this.request(100, 1, body, false);
    this.mapping = undefined;
  }

  async xtest() {
    if (this.xtestOpcode !== undefined) return this.xtestOpcode;
    const name = Buffer.from('XTEST');
    const body = Buffer.alloc(4 + name.length); body.writeUInt16LE(name.length, 0); name.copy(body, 4);
    const r = await this.request(98, 0, body);
    if (!r[8]) throw new Error('this X display has no XTEST extension, so input cannot be sent');
    this.xtestOpcode = r[9];
    return this.xtestOpcode;
  }

  /** One XTEST FakeInput: 2 KeyPress, 3 KeyRelease, 4 ButtonPress, 5 ButtonRelease, 6 MotionNotify. */
  async fake(type, detail, x = 0, y = 0) {
    const opcode = await this.xtest();
    const body = Buffer.alloc(32);
    body[0] = type; body[1] = detail; body.writeUInt32LE(0, 4); body.writeUInt32LE(type === 6 ? this.root : 0, 8);
    body.writeInt16LE(x, 20); body.writeInt16LE(y, 22);
    await this.request(opcode, 2, body, false);
  }

  /** A round trip: everything sent before it has been handled. */
  async sync() { await this.focus(); }
}

module.exports = { X11, parseDisplay, cookieFor };
