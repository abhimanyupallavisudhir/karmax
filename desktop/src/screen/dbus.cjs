// A small D-Bus client (the wire protocol, over a Unix socket): method calls, their replies and signals, with the
// basic and container types. Enough for what the screen needs of the desktop — the accessibility bus (password
// fields) and, on Wayland, the desktop portals — without a native module or a dependency tree.
'use strict';
const net = require('node:net');
const os = require('node:os');

class Variant {
  constructor(signature, value) { this.signature = signature; this.value = value; }
}

const ALIGN = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, s: 4, o: 4, g: 1, a: 4, '(': 8, '{': 8, v: 1, h: 4 };

/** The complete types of a signature: 'sa{sv}i' → ['s', 'a{sv}', 'i']. */
function splitSignature(signature) {
  const out = [];
  let at = 0;
  const one = () => {
    const start = at;
    const c = signature[at++];
    if (c === 'a') { one(); return signature.slice(start, at); }
    if (c === '(' || c === '{') {
      const close = c === '(' ? ')' : '}';
      while (signature[at] !== close) { if (at >= signature.length) throw new Error(`bad signature ${signature}`); one(); }
      at++;
      return signature.slice(start, at);
    }
    if (!(c in ALIGN)) throw new Error(`bad signature ${signature}`);
    return c;
  };
  while (at < signature.length) out.push(one());
  return out;
}

class Writer {
  constructor() { this.parts = []; this.length = 0; }
  bytes(buf) { this.parts.push(buf); this.length += buf.length; }
  pad(n) { const extra = (n - (this.length % n)) % n; if (extra) this.bytes(Buffer.alloc(extra)); }
  value(type, v) {
    this.pad(ALIGN[type[0]]);
    const num = (size, write) => { const b = Buffer.alloc(size); write(b); this.bytes(b); };
    switch (type[0]) {
      case 'y': return num(1, (b) => b.writeUInt8(v));
      case 'b': return num(4, (b) => b.writeUInt32LE(v ? 1 : 0));
      case 'n': return num(2, (b) => b.writeInt16LE(v));
      case 'q': return num(2, (b) => b.writeUInt16LE(v));
      case 'i': return num(4, (b) => b.writeInt32LE(v));
      case 'u': case 'h': return num(4, (b) => b.writeUInt32LE(v));
      case 'x': return num(8, (b) => b.writeBigInt64LE(BigInt(v)));
      case 't': return num(8, (b) => b.writeBigUInt64LE(BigInt(v)));
      case 'd': return num(8, (b) => b.writeDoubleLE(v));
      case 's': case 'o': { const s = Buffer.from(String(v)); num(4, (b) => b.writeUInt32LE(s.length)); this.bytes(Buffer.concat([s, Buffer.alloc(1)])); return; }
      case 'g': { const s = Buffer.from(String(v)); this.bytes(Buffer.from([s.length])); this.bytes(Buffer.concat([s, Buffer.alloc(1)])); return; }
      case 'v': { this.value('g', v.signature); this.value(v.signature, v.value); return; }
      case '(': { const inner = splitSignature(type.slice(1, -1)); inner.forEach((t, i) => this.value(t, v[i])); return; }
      case 'a': {
        const element = type.slice(1);
        const lengthAt = this.parts.length;
        num(4, () => {});
        this.pad(ALIGN[element[0]]);
        const start = this.length;
        if (element[0] === '{') {
          const [k, val] = splitSignature(element.slice(1, -1));
          const entries = v instanceof Map ? [...v] : Array.isArray(v) ? v : Object.entries(v ?? {});
          for (const [key, value] of entries) { this.pad(8); this.value(k, key); this.value(val, value); }
        } else if (element === 'y' && Buffer.isBuffer(v)) this.bytes(v);
        else for (const item of v) this.value(element, item);
        this.parts[lengthAt].writeUInt32LE(this.length - start);
        return;
      }
      default: throw new Error(`cannot write ${type}`);
    }
  }
  buffer() { return Buffer.concat(this.parts, this.length); }
}

class Reader {
  constructor(buf, at = 0) { this.buf = buf; this.at = at; }
  pad(n) { this.at += (n - (this.at % n)) % n; }
  value(type) {
    this.pad(ALIGN[type[0]]);
    const b = this.buf;
    const take = (n, read) => { const v = read(this.at); this.at += n; return v; };
    switch (type[0]) {
      case 'y': return take(1, (p) => b.readUInt8(p));
      case 'b': return take(4, (p) => b.readUInt32LE(p) !== 0);
      case 'n': return take(2, (p) => b.readInt16LE(p));
      case 'q': return take(2, (p) => b.readUInt16LE(p));
      case 'i': return take(4, (p) => b.readInt32LE(p));
      case 'u': case 'h': return take(4, (p) => b.readUInt32LE(p));
      case 'x': return Number(take(8, (p) => b.readBigInt64LE(p)));
      case 't': return Number(take(8, (p) => b.readBigUInt64LE(p)));
      case 'd': return take(8, (p) => b.readDoubleLE(p));
      case 's': case 'o': { const n = take(4, (p) => b.readUInt32LE(p)); const s = b.toString('utf8', this.at, this.at + n); this.at += n + 1; return s; }
      case 'g': { const n = take(1, (p) => b.readUInt8(p)); const s = b.toString('latin1', this.at, this.at + n); this.at += n + 1; return s; }
      case 'v': { const sig = this.value('g'); return this.value(sig); }
      case '(': return splitSignature(type.slice(1, -1)).map((t) => this.value(t));
      case 'a': {
        const n = this.value('u');
        const element = type.slice(1);
        this.pad(ALIGN[element[0]]);
        const end = this.at + n;
        if (element === 'y') { const out = b.subarray(this.at, end); this.at = end; return Buffer.from(out); }
        if (element[0] === '{') {
          const [k, val] = splitSignature(element.slice(1, -1));
          const out = {};
          while (this.at < end) { this.pad(8); const key = this.value(k); out[key] = this.value(val); }
          return out;
        }
        const out = [];
        while (this.at < end) out.push(this.value(element));
        return out;
      }
      default: throw new Error(`cannot read ${type}`);
    }
  }
}

const FIELDS = { path: [1, 'o'], interface: [2, 's'], member: [3, 's'], errorName: [4, 's'], replySerial: [5, 'u'], destination: [6, 's'], sender: [7, 's'], signature: [8, 'g'] };
const FIELD_NAMES = Object.fromEntries(Object.entries(FIELDS).map(([name, [code]]) => [code, name]));

function encodeMessage(type, serial, fields, signature = '', body = []) {
  const bodyWriter = new Writer();
  splitSignature(signature).forEach((t, i) => bodyWriter.value(t, body[i]));
  const bodyBuf = bodyWriter.buffer();
  const header = new Writer();
  header.bytes(Buffer.from(['l'.charCodeAt(0), type, 0, 1]));
  header.value('u', bodyBuf.length);
  header.value('u', serial);
  const list = Object.entries({ ...fields, ...(signature ? { signature } : {}) }).filter(([, v]) => v !== undefined)
    .map(([name, v]) => [FIELDS[name][0], new Variant(FIELDS[name][1], v)]);
  header.value('a(yv)', list);
  header.pad(8);
  return Buffer.concat([header.buffer(), bodyBuf]);
}

/** One whole message at the start of `buf`, or undefined while it is incomplete. */
function decodeMessage(buf) {
  if (buf.length < 16) return undefined;
  if (buf[0] !== 'l'.charCodeAt(0)) throw new Error('big-endian D-Bus messages are not supported');
  const bodyLength = buf.readUInt32LE(4);
  const fieldsLength = buf.readUInt32LE(12);
  const headerEnd = 16 + fieldsLength + ((8 - ((16 + fieldsLength) % 8)) % 8);
  if (buf.length < headerEnd + bodyLength) return undefined;
  const r = new Reader(buf.subarray(0, headerEnd), 12);
  const fields = {};
  for (const [code, value] of r.value('a(yv)')) if (FIELD_NAMES[code]) fields[FIELD_NAMES[code]] = value;
  const body = new Reader(buf.subarray(headerEnd, headerEnd + bodyLength));
  const values = fields.signature ? splitSignature(fields.signature).map((t) => body.value(t)) : [];
  return { message: { type: buf[1], serial: buf.readUInt32LE(8), ...fields, body: values }, length: headerEnd + bodyLength };
}

/** The socket a bus address names (unix:path=… or unix:abstract=…). */
function socketPath(address) {
  for (const one of String(address ?? '').split(';')) {
    if (!one.startsWith('unix:')) continue;
    const params = Object.fromEntries(one.slice(5).split(',').map((kv) => { const at = kv.indexOf('='); return [kv.slice(0, at), decodeURIComponent(kv.slice(at + 1))]; }));
    if (params.path) return params.path;
    if (params.abstract) return `\0${params.abstract}`;
  }
  throw new Error(`no Unix socket in the bus address ${address}`);
}

class DBus {
  /** Connect and authenticate (EXTERNAL, as this user), then Hello. */
  static async connect(address = process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${os.userInfo().uid}/bus`, { timeoutMs = 5000 } = {}) {
    const socket = net.createConnection(socketPath(address));
    const bus = new DBus(socket, timeoutMs);
    await bus.authenticate();
    bus.name = (await bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus', member: 'Hello' }))[0];
    return bus;
  }

  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.serial = 0;
    this.pending = new Map();
    this.handlers = new Set();
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    socket.on('close', () => { this.closed = true; for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error('D-Bus connection closed')); } this.pending.clear(); });
    socket.on('error', () => {});
  }

  authenticate() {
    return new Promise((resolve, reject) => {
      const uid = Buffer.from(String(os.userInfo().uid)).toString('hex');
      let text = '';
      const timer = setTimeout(() => { reject(new Error('D-Bus authentication timed out')); this.socket.destroy(); }, this.timeoutMs);
      const onData = (chunk) => {
        text += chunk.toString('latin1');
        if (!text.includes('\r\n')) return;
        this.socket.off('data', onData);
        clearTimeout(timer);
        if (!text.startsWith('OK ')) { reject(new Error(`D-Bus refused the sign-in: ${text.trim()}`)); this.socket.destroy(); return; }
        this.socket.write('BEGIN\r\n');
        this.socket.on('data', (data) => this.receive(data));
        const rest = text.slice(text.indexOf('\r\n') + 2);
        if (rest) this.receive(Buffer.from(rest, 'latin1'));
        resolve();
      };
      this.socket.once('error', (error) => { clearTimeout(timer); reject(error); });
      const start = () => { this.socket.write(Buffer.from([0])); this.socket.write(`AUTH EXTERNAL ${uid}\r\n`); this.socket.on('data', onData); };
      if (this.socket.connecting) this.socket.once('connect', start); else start();
    });
  }

  receive(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      let decoded;
      try { decoded = decodeMessage(this.buffer); } catch { this.socket.destroy(); return; }
      if (!decoded) return;
      this.buffer = this.buffer.subarray(decoded.length);
      const m = decoded.message;
      if ((m.type === 2 || m.type === 3) && this.pending.has(m.replySerial)) {
        const { resolve, reject, timer } = this.pending.get(m.replySerial);
        this.pending.delete(m.replySerial);
        clearTimeout(timer);
        if (m.type === 2) resolve(m.body); else reject(Object.assign(new Error(`${m.errorName}: ${m.body[0] ?? ''}`), { dbusName: m.errorName }));
      } else if (m.type === 4) for (const handler of this.handlers) handler(m);
    }
  }

  /** Call a method: `{destination, path, interface, member, signature?, body?}` → the reply's values. */
  call({ destination, path, interface: iface, member, signature = '', body = [], timeoutMs = this.timeoutMs }) {
    if (this.closed) return Promise.reject(new Error('D-Bus connection closed'));
    const serial = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(serial); reject(new Error(`D-Bus ${member} timed out`)); }, timeoutMs);
      this.pending.set(serial, { resolve, reject, timer });
      this.socket.write(encodeMessage(1, serial, { path, interface: iface, member, destination }, signature, body));
    });
  }

  /** Hear signals matching `rule` (an AddMatch rule) → the function that stops. */
  async on(rule, handler) {
    const match = Object.entries(rule).map(([k, v]) => `${k}='${v}'`).join(',');
    await this.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus', member: 'AddMatch', signature: 's', body: [match] });
    const wrapped = (m) => {
      if (rule.interface && m.interface !== rule.interface) return;
      if (rule.member && m.member !== rule.member) return;
      if (rule.path && m.path !== rule.path) return;
      handler(m);
    };
    this.handlers.add(wrapped);
    return () => { this.handlers.delete(wrapped); void this.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus', member: 'RemoveMatch', signature: 's', body: [match] }).catch(() => {}); };
  }

  /** A property's value (org.freedesktop.DBus.Properties.Get). */
  async property(destination, path, iface, name) {
    return (await this.call({ destination, path, interface: 'org.freedesktop.DBus.Properties', member: 'Get', signature: 'ss', body: [iface, name] }))[0];
  }

  close() { this.closed = true; this.socket.destroy(); }
}

module.exports = { DBus, Variant, splitSignature, encodeMessage, decodeMessage, socketPath, Writer, Reader };
