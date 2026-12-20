/**
 * Route browsing through a person's computer (wiki features/browsing-relay).
 *
 * One dependency-free module, shared by every side of the tunnel:
 *   - the relay on the person's computer: `tavya relay` (bundled into the CLI)
 *     and the desktop app (a byte-identical copy in desktop/src/relay/, checked
 *     by tests/relay-desktop-copy.test.ts);
 *   - the proxy on the task's computer (src/relay/world-proxy.mjs, shipped into
 *     the world beside this file);
 *   - tavya's gateway, which pairs the two (src/gateway/relay-hub.ts).
 *
 * Transport: each side holds ONE outbound WebSocket to tavya (works behind
 * NAT and firewalls, nothing to install, no port forwarding), carrying many TCP
 * streams. A frame is one binary WebSocket message:
 *
 *   byte 0     type (FRAME)
 *   bytes 1-4  stream id (uint32, big-endian; 0 = control)
 *   rest       payload
 *
 * The relay only ever forwards bytes of a TCP connection it opened itself: the
 * browser's TLS runs end to end with the site, so neither tavya nor the relay
 * sees inside an https page. Flow control is end to end too: a sender may have
 * WINDOW bytes in flight per stream until the receiver's ACKs return credit,
 * so no hop buffers more than that per stream, whatever the slowest side is.
 */
import { Duplex, Transform } from 'node:stream';
import { BlockList, isIP } from 'node:net';
import net from 'node:net';
import dnsPromises from 'node:dns/promises';
import { randomUUID } from 'node:crypto';

export const PROTOCOL_VERSION = 1;

export const FRAME = Object.freeze({ OPEN: 1, OPENED: 2, DATA: 3, ACK: 4, END: 5, CLOSE: 6, CONTROL: 7 });

/** Bytes a sender may have unacknowledged on one stream. */
export const WINDOW = 256 * 1024;
/** Largest DATA payload in one frame. */
export const MAX_DATA = 32 * 1024;

/** Ports a browser uses for the web. Mail, SSH and the rest are never relayed
 * from a person's home connection (spam and brute force would wear their IP). */
export const WEB_PORTS = Object.freeze([80, 443, 8080, 8443]);

/** What a relay allows unless its person says otherwise. */
export const DEFAULT_CAPS = Object.freeze({
  /** Open connections at once, across every task. */
  maxConnections: 48,
  /** Sustained rate, both directions together, in megabits per second. */
  mbps: 20,
  /** Data per day (UTC), both directions, in gigabytes; then new connections are refused. */
  dailyGb: 2,
});

export class RelayError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) { super(message); this.code = code; }
}

// ── frames ──

/** @param {number} type @param {number} id @param {Buffer | Uint8Array | string | object} [payload] */
export function encodeFrame(type, id, payload) {
  const body = payload === undefined ? Buffer.alloc(0)
    : Buffer.isBuffer(payload) ? payload
    : payload instanceof Uint8Array ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
    : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  const frame = Buffer.allocUnsafe(5 + body.length);
  frame[0] = type;
  frame.writeUInt32BE(id >>> 0, 1);
  body.copy(frame, 5);
  return frame;
}

/** @param {Buffer | ArrayBuffer | Uint8Array} data */
export function decodeFrame(data) {
  const buf = Buffer.isBuffer(data) ? data : data instanceof ArrayBuffer ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf.length < 5) throw new RelayError('protocol', 'frame too short');
  return { type: buf[0], id: buf.readUInt32BE(1), payload: buf.subarray(5) };
}

/** A frame's payload as JSON, or {} when it is not. */
export function frameJson(payload) {
  try { const value = JSON.parse(payload.toString('utf8')); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}

/** An ACK's payload: the bytes the receiver has consumed. */
export function ackPayload(bytes) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(bytes >>> 0, 0); return b; }

// ── a stream over the tunnel ──

class TunnelStream extends Duplex {
  constructor(mux, id, window) {
    super({ allowHalfOpen: true });
    this.mux = mux;
    this.id = id;
    this.credit = window;
    this.unacked = 0;
    this.ackAt = Math.max(1, Math.floor(window / 4));
    /** @type {{chunk: Buffer, cb: (error?: Error | null) => void}[]} */
    this.pending = [];
    this.sentEnd = false;
    this.gotEnd = false;
    this.shut = false;
    this.bytesIn = 0;
    this.bytesOut = 0;
    // An error is also a close: whoever cares listens too, nobody else crashes.
    this.on('error', () => {});
  }

  _write(chunk, _encoding, cb) { this.pending.push({ chunk, cb }); this.pump(); }

  pump() {
    while (this.pending.length && this.credit > 0 && !this.shut) {
      const head = this.pending[0];
      const size = Math.min(head.chunk.length, this.credit, MAX_DATA);
      this.mux.send(FRAME.DATA, this.id, head.chunk.subarray(0, size));
      this.credit -= size;
      this.bytesOut += size;
      if (size === head.chunk.length) { this.pending.shift(); head.cb(); }
      else head.chunk = head.chunk.subarray(size);
    }
  }

  _final(cb) {
    if (!this.shut) { this.mux.send(FRAME.END, this.id); this.sentEnd = true; this.settle(); }
    cb();
  }

  _read() { this.ack(); }

  ack() {
    if (this.unacked > 0 && !this.shut) { this.mux.send(FRAME.ACK, this.id, ackPayload(this.unacked)); this.unacked = 0; }
  }

  /** Remote data arrived. */
  data(payload) {
    if (this.gotEnd || this.shut) return;
    this.bytesIn += payload.length;
    this.unacked += payload.length;
    // A copy: the frame's buffer belongs to the socket that read it.
    if (this.push(Buffer.from(payload)) && this.unacked >= this.ackAt) this.ack();
  }

  credited(bytes) { this.credit += bytes; this.pump(); }

  remoteEnd() { if (!this.gotEnd) { this.gotEnd = true; this.push(null); this.settle(); } }

  /** Both directions finished: the id is free. */
  settle() { if (this.sentEnd && this.gotEnd) this.mux.forget(this.id); }

  /** The other side closed it (CLOSE), with or without an error. */
  remoteClose(info) {
    if (this.shut) return;
    this.shut = true;
    this.mux.forget(this.id);
    for (const { cb } of this.pending.splice(0)) cb(new RelayError(info.code ?? 'reset', info.message ?? 'connection closed'));
    if (info.code) this.destroy(new RelayError(info.code, info.message ?? info.code));
    else { if (!this.gotEnd) this.push(null); this.destroy(); }
  }

  _destroy(error, cb) {
    if (!this.shut) {
      this.shut = true;
      this.mux.send(FRAME.CLOSE, this.id, error ? { code: error.code ?? 'reset', message: error.message } : {});
      this.mux.forget(this.id);
    }
    for (const { cb: waiting } of this.pending.splice(0)) waiting(error ?? new RelayError('reset', 'connection closed'));
    cb(error);
  }

  /** The receiving side: the connection is up. */
  accept(info = {}) { this.mux.send(FRAME.OPENED, this.id, info); }

  /** The receiving side: it will not be opened. */
  refuse(code, message) {
    if (this.shut) return;
    this.shut = true;
    this.mux.send(FRAME.CLOSE, this.id, { code, message });
    this.mux.forget(this.id);
    this.destroy();
  }
}

/**
 * Many streams over one message channel (a WebSocket). `send(buffer)` writes a
 * frame; feed received frames to `receive`. The side that opens streams uses
 * odd ids, the other even, so both could open.
 */
export class Mux {
  /**
   * @param {{ send: (frame: Buffer) => void, odd?: boolean, window?: number,
   *   onOpen?: (stream: TunnelStream, meta: Record<string, any>) => void,
   *   onControl?: (message: Record<string, any>) => void }} options
   */
  constructor({ send, odd = true, window = WINDOW, onOpen, onControl }) {
    this.raw = send;
    this.window = window;
    this.nextId = odd ? 1 : 2;
    this.onOpen = onOpen;
    this.onControl = onControl;
    /** @type {Map<number, TunnelStream>} */
    this.streams = new Map();
    this.dead = false;
  }

  send(type, id, payload) { if (!this.dead) this.raw(encodeFrame(type, id, payload)); }

  forget(id) { this.streams.delete(id); }

  control(message) { this.send(FRAME.CONTROL, 0, message); }

  /** Open a stream; it emits 'opened' (info) once the far end connected, or errors. */
  open(meta) {
    const id = this.nextId;
    this.nextId += 2;
    const stream = new TunnelStream(this, id, this.window);
    this.streams.set(id, stream);
    this.send(FRAME.OPEN, id, meta);
    return stream;
  }

  receive(data) {
    let frame;
    try { frame = decodeFrame(data); } catch { return; }
    const { type, id, payload } = frame;
    if (type === FRAME.CONTROL) { this.onControl?.(frameJson(payload)); return; }
    if (type === FRAME.OPEN) {
      if (this.streams.has(id)) return;
      const stream = new TunnelStream(this, id, this.window);
      this.streams.set(id, stream);
      if (this.onOpen) this.onOpen(stream, frameJson(payload));
      else stream.refuse('unsupported', 'this side opens no streams');
      return;
    }
    const stream = this.streams.get(id);
    if (!stream) {
      // Data for a stream we no longer have: tell the sender, once per frame kind that needs it.
      if (type === FRAME.DATA || type === FRAME.OPENED) this.send(FRAME.CLOSE, id, { code: 'reset', message: 'no such stream' });
      return;
    }
    if (type === FRAME.DATA) stream.data(payload);
    else if (type === FRAME.ACK) { if (payload.length >= 4) stream.credited(payload.readUInt32BE(0)); }
    else if (type === FRAME.END) stream.remoteEnd();
    else if (type === FRAME.OPENED) stream.emit('opened', frameJson(payload));
    else if (type === FRAME.CLOSE) stream.remoteClose(frameJson(payload));
  }

  /** The channel is gone: every stream ends with `code`. */
  destroy(code = 'relay-offline', message = 'the tunnel closed') {
    this.dead = true;
    for (const stream of this.streams.values()) stream.remoteClose({ code, message });
    this.streams.clear();
  }
}

// ── which destinations a relay may reach ──

const BLOCKED = new BlockList();
// IPv4: "this" network, private, CGNAT, loopback, link-local, IETF protocol
// assignments, documentation, benchmarking, multicast, reserved, broadcast.
for (const [prefix, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) BLOCKED.addSubnet(prefix, bits, 'ipv4');
// IPv6: unspecified, loopback, discard, documentation, ORCHID, unique local,
// link-local, site-local, multicast; Teredo (an IPv4 tunnel we cannot see into).
for (const [prefix, bits] of [['::', 128], ['::1', 128], ['100::', 64], ['2001:db8::', 32], ['2001:10::', 28], ['2001:20::', 28],
  ['2001::', 32], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) BLOCKED.addSubnet(prefix, bits, 'ipv6');

/** The IPv4 address an IPv6 address carries, when it is one that does
 * (mapped ::ffff:a.b.c.d, compatible ::a.b.c.d, NAT64 64:ff9b::/96 and
 * 64:ff9b:1::/48, 6to4 2002:AABB:CCDD::/16). */
function embeddedIpv4(address) {
  const words = expandIpv6(address);
  if (!words) return undefined;
  const v4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeros = (from, to) => words.slice(from, to).every((w) => w === 0);
  if (zeros(0, 5) && words[5] === 0xffff) return v4(words[6], words[7]);
  if (zeros(0, 6) && (words[6] !== 0 || words[7] > 1)) return v4(words[6], words[7]);
  if (words[0] === 0x64 && words[1] === 0xff9b && (zeros(2, 6) || words[2] === 1)) return v4(words[6], words[7]);
  if (words[0] === 0x2002) return v4(words[1], words[2]);
  return undefined;
}

/** Eight 16-bit words of an IPv6 address (with an IPv4 tail too), or undefined. */
function expandIpv6(address) {
  let text = address.toLowerCase().split('%')[0];
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const parts = tail[1].split('.').map(Number);
    if (parts.some((p) => p > 255)) return undefined;
    text = `${text.slice(0, -tail[1].length)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return undefined;
  const words = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest].map((w) => parseInt(w, 16));
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : undefined;
}

/**
 * Whether an IP address is on the public internet: not the person's own
 * machine, home network, router, ISP's carrier-grade NAT, a link-local or
 * multicast address, in IPv4 or IPv6 (including IPv4 inside IPv6).
 */
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !BLOCKED.check(address, 'ipv4');
  if (family !== 6) return false;
  const bare = address.split('%')[0];
  if (BLOCKED.check(bare, 'ipv6')) return false;
  const inner = embeddedIpv4(bare);
  if (inner !== undefined) return isPublicAddress(inner);
  // Only global unicast (2000::/3) is public today.
  const first = expandIpv6(bare)?.[0] ?? 0;
  return first >= 0x2000 && first <= 0x3fff;
}

/**
 * A person's explicit exceptions: LAN hosts the relay may reach, as
 * "printer.local", "192.168.1.20", "192.168.1.0/24" or with ":port". Only the
 * relay's own settings hold these (never tavya's), so no one with access to
 * tavya can open a person's home network.
 * @param {string[]} entries
 */
export function parseLanAllow(entries) {
  return (entries ?? []).map((raw) => String(raw).trim()).filter(Boolean).map((entry) => {
    let host = entry;
    let port;
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    if (bracketed) { host = bracketed[1]; port = bracketed[2] ? Number(bracketed[2]) : undefined; }
    else if (/^[^:]+:\d+$/.test(entry)) { const at = entry.lastIndexOf(':'); host = entry.slice(0, at); port = Number(entry.slice(at + 1)); }
    const cidr = /^(.+)\/(\d{1,3})$/.exec(host);
    if (cidr && isIP(cidr[1])) {
      const list = new BlockList();
      list.addSubnet(cidr[1], Number(cidr[2]), isIP(cidr[1]) === 6 ? 'ipv6' : 'ipv4');
      return { entry, port, matches: (_name, address) => !!address && isIP(address) !== 0 && list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4') };
    }
    const name = host.toLowerCase().replace(/\.$/, '');
    return { entry, port, matches: (requested, address) => requested === name || address === name };
  });
}

function lanAllowed(allow, host, address, port) {
  return allow.some((rule) => (rule.port === undefined || rule.port === port) && rule.matches(host, address));
}

/**
 * Resolve `host` the relay was asked for and pick the address to connect to.
 * The check runs on the resolved addresses (so a public name pointing at
 * 192.168.1.1 is refused), and the connection goes to exactly the address
 * checked, never to a second lookup (so DNS rebinding cannot swap it).
 * @param {string} host @param {number} port
 * @param {{ allow?: ReturnType<typeof parseLanAllow>, lookup?: (host: string) => Promise<{address: string, family: number}[]>, ports?: readonly number[] }} [options]
 * @returns {Promise<string[]>} addresses to try, in order
 */
export async function destinationAddresses(host, port, { allow = [], lookup = defaultLookup, ports = WEB_PORTS } = {}) {
  const name = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!name || name.length > 253 || /[\s/\\@]/.test(name)) throw new RelayError('bad-host', `“${host}” is not a host name`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RelayError('bad-port', `port ${port} is not a port`);
  const literal = isIP(name) !== 0;
  let records;
  if (literal) records = [{ address: name, family: isIP(name) }];
  else {
    try { records = await lookup(name); }
    catch (error) { throw new RelayError('dns', `${name} could not be found (${error?.code ?? error?.message ?? 'DNS error'})`); }
  }
  const usable = records.map((record) => record.address)
    .filter((address) => isPublicAddress(address) || lanAllowed(allow, name, address, port));
  if (!usable.length) throw new RelayError('refused-private',
    `${name} is on a private network (${records.map((r) => r.address).join(', ') || 'no address'}); the relay reaches only the public internet`);
  // Beyond the web ports, only a port the person named for that LAN host.
  if (!ports.includes(port) && !usable.some((address) => allow.some((rule) => rule.port === port && rule.matches(name, address))))
    throw new RelayError('refused-port', `port ${port} isn't a web port; the relay carries only ${ports.join(', ')}`);
  return [...new Set(usable)];
}

async function defaultLookup(host) {
  return dnsPromises.lookup(host, { all: true, verbatim: true });
}

// ── caps ──

/** A token bucket shared by every connection of a relay (both directions). */
export class Throttle {
  /** @param {number} bytesPerSecond @param {() => number} [now] */
  constructor(bytesPerSecond, now = Date.now) {
    this.rate = Math.max(1, bytesPerSecond);
    this.burst = Math.max(this.rate / 4, 250_000);
    this.tokens = this.burst;
    this.now = now;
    this.at = now();
  }
  /** Take `bytes`; how long to wait (ms) before sending them. */
  take(bytes) {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = now;
    this.tokens -= bytes;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.rate) * 1000);
  }
  /** A stream stage that holds data back to the rate. */
  stage(count) {
    return new Transform({
      transform: (chunk, _encoding, cb) => {
        count?.(chunk.length);
        const wait = this.take(chunk.length);
        if (wait) setTimeout(() => cb(null, chunk), wait); else cb(null, chunk);
      },
    });
  }
}

const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/** Caps as a person set them, completed with the defaults and kept in range. */
export function normalizeCaps(raw = {}) {
  const pick = (key, min, max) => {
    const value = Number(raw?.[key]);
    return Number.isFinite(value) && value >= min && value <= max ? value : DEFAULT_CAPS[key];
  };
  return { maxConnections: Math.round(pick('maxConnections', 1, 512)), mbps: pick('mbps', 0.5, 10_000), dailyGb: pick('dailyGb', 0.05, 10_000) };
}

// ── the relay: the person's computer ──

/**
 * What a computer allows across every account it relays for (wiki
 * features/cli-multi-account § Relay): one connection cap, one rate and one
 * daily data limit, because the accounts share the uplink and the IP's
 * reputation. A relay made without one has its own.
 * @param {Partial<typeof DEFAULT_CAPS>} [rawCaps] @param {() => number} [now]
 */
export function createBudget(rawCaps, now = Date.now) {
  const caps = normalizeCaps(rawCaps);
  const budget = {
    caps,
    throttle: new Throttle((caps.mbps * 1_000_000) / 8, now),
    /** Connections open now, across every relay sharing it. */
    open: 0,
    day: dayOf(now()),
    bytesToday: 0,
    /** @param {number} n */
    count(n) {
      const today = dayOf(now());
      if (today !== budget.day) { budget.day = today; budget.bytesToday = 0; }
      budget.bytesToday += n;
    },
    spent() { return dayOf(now()) === budget.day && budget.bytesToday >= caps.dailyGb * 1e9; },
  };
  return budget;
}

/** A connected relay pings tavya this often (WebSocket pings are invisible to it, so it sends its own). */
export const HEARTBEAT_MS = 10_000;
/** Hearing nothing from tavya for this long means the connection is dead (a VPN switched, Wi-Fi changed,
 * the laptop woke on another network): it is given up and made again, rather than waiting out TCP's minutes. */
export const DEAD_AFTER_MS = 20_000;
/** A connection tavya has not welcomed by then (a network that swallows the handshake) is given up and tried again. */
export const CONNECT_TIMEOUT_MS = 15_000;
/** After tavya restarts (1001), is updated (1012) or asks to try again (1013), the first try comes within 4 s (the ceiling of the third try). */
export const BUSY_RETRY = 2;

/** How long before reconnect try `n` (0-based): full jitter between 0.5 s and min(30 s, 2^n s). */
export function retryDelay(n, random = Math.random) {
  const ceiling = Math.min(30_000, 1000 * 2 ** Math.min(n, 5));
  return 500 + random() * (ceiling - 500);
}

/** What a relay says when tavya refuses its sign-in without saying why (an older tavya, or a sign-in it does not know). */
const REFUSED_TEXT = 'Stopped: tavya did not accept this computer’s sign-in.';

/**
 * The relay. Holds one WebSocket to tavya (`url` …/ws/relay), opens the TCP
 * connections tavya passes on for tasks it serves, and forwards their bytes.
 * Everything a person needs to see is an event: `status` (connecting, online,
 * offline, replaced, refused, stopped), `open` and `close` of each connection
 * (task, host — never paths or contents).
 *
 * Staying on: it pings tavya every HEARTBEAT_MS and gives a connection up after
 * DEAD_AFTER_MS of silence (only with a tavya that answers: `heartbeat` in its
 * welcome), then reconnects at once. Other drops reconnect after a fully
 * jittered backoff (retryDelay), started higher when tavya restarts (1001), is
 * updated (1012) or asks to try again (1013), which never spends the renewal. A refused sign-in is renewed once —
 * `headers({ renew: true })` — and tried again before the relay gives up; a
 * `headers` that throws an error marked `refused` ends it (the sign-in is gone).
 *
 * @param {{
 *   url: string,
 *   headers: (opts?: { renew?: boolean }) => Promise<Record<string, string>>,
 *   label: string,
 *   version?: string,
 *   caps?: Partial<typeof DEFAULT_CAPS>,
 *   lan?: string[],
 *   onEvent?: (event: Record<string, any>) => void,
 *   lookup?: (host: string) => Promise<{address: string, family: number}[]>,
 *   connect?: (address: string, port: number) => import('node:net').Socket,
 *   WebSocket?: typeof globalThis.WebSocket,
 *   now?: () => number,
 *   instance?: string,
 *   service?: boolean,
 *   heartbeatMs?: number,
 *   deadAfterMs?: number,
 *   connectTimeoutMs?: number,
 *   random?: () => number,
 *   budget?: ReturnType<typeof createBudget>,
 * }} options
 */
export function startRelay(options) {
  const { url, headers, label, version = '', onEvent = () => {}, lookup = defaultLookup, now = Date.now, service = false } = options;
  // This process's own id: tavya keeps a task's browsing on the same computer across its reconnects.
  const instance = options.instance ?? randomUUID();
  const WS = options.WebSocket ?? globalThis.WebSocket;
  const budget = options.budget ?? createBudget(options.caps, now);
  const caps = budget.caps;
  const allow = parseLanAllow(options.lan);
  const connect = options.connect ?? ((address, port) => net.connect({ host: address, port }));
  const throttle = budget.throttle;
  const random = options.random ?? Math.random;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const deadAfterMs = options.deadAfterMs ?? DEAD_AFTER_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const state = { status: 'connecting', detail: '', since: now(), owner: undefined, day: dayOf(now()), bytesToday: 0, active: new Map(), recent: [] };
  let ws;
  let mux;
  let stopped = false;
  let retry = 0;
  let timer;
  let nextConnection = 1;
  /** A refused sign-in is renewed once (until tavya welcomes the relay again): `renewing` while that renewal is still to be made. */
  let renewed = false;
  let renewing = false;
  /** Why tavya refused the sign-in being renewed: shown if the renewal is refused too. */
  let refusal;

  const emit = (event) => { try { onEvent(event); } catch { /* the listener's own problem */ } };
  /** `reason`: why a refused relay stopped, when known (revoked, signed-out, account-closed). */
  const setStatus = (status, detail = '', reason) => {
    if (state.status === status && state.detail === detail) return;
    Object.assign(state, { status, detail, since: now() });
    emit({ type: 'status', status, detail, ...(reason ? { reason } : {}) });
  };
  const countBytes = (n) => {
    const today = dayOf(now());
    if (today !== state.day) { state.day = today; state.bytesToday = 0; }
    state.bytesToday += n;
    budget.count(n);
  };

  const tasksOf = () => [...new Map([...state.active.values()].map((c) => [c.task?.id, c.task])).values()].filter(Boolean);

  async function serve(stream, meta) {
    const host = String(meta.host ?? '');
    const port = Number(meta.port);
    const task = meta.task && typeof meta.task === 'object' ? { id: String(meta.task.id ?? ''), num: meta.task.num ?? null,
      title: String(meta.task.title ?? '').slice(0, 120), person: String(meta.task.person ?? '').slice(0, 80) } : undefined;
    const entry = { id: nextConnection++, task, host, port, at: now(), bytesIn: 0, bytesOut: 0 };
    const finish = (outcome, message) => {
      if (entry.done) return;
      entry.done = true;
      if (state.active.delete(entry.id)) budget.open--;
      const closed = { type: 'close', id: entry.id, task, host, port, outcome, ...(message ? { message } : {}),
        bytes: entry.bytesIn + entry.bytesOut, ms: now() - entry.at };
      state.recent.unshift(closed);
      state.recent.length = Math.min(state.recent.length, 200);
      emit(closed);
    };
    if (budget.open >= caps.maxConnections) {
      stream.refuse('cap-connections', `the relay is carrying its limit of ${caps.maxConnections} connections`);
      return finish('refused', 'connection limit');
    }
    if (budget.spent()) {
      stream.refuse('cap-data', `the relay carried its limit of ${caps.dailyGb} GB today`);
      return finish('refused', 'daily data limit');
    }
    state.active.set(entry.id, entry);
    budget.open++;
    emit({ type: 'open', id: entry.id, task, host, port });
    let addresses;
    try { addresses = await destinationAddresses(host, port, { allow, lookup }); }
    catch (error) {
      stream.refuse(error.code ?? 'refused', error.message);
      return finish('refused', error.message);
    }
    let socket;
    let lastError;
    for (const address of addresses) {
      if (stream.destroyed) return finish('cancelled');
      try { socket = await dial(connect, address, port); break; } catch (error) { lastError = error; }
    }
    if (!socket) {
      stream.refuse(lastError?.code === 'ETIMEDOUT' ? 'timeout' : 'connect-failed', `${host}:${port} did not answer (${lastError?.code ?? lastError?.message ?? 'no route'})`);
      return finish('failed', lastError?.code ?? 'connect failed');
    }
    socket.setNoDelay(true);
    stream.accept({ address: socket.remoteAddress });
    const toSite = throttle.stage((n) => { entry.bytesOut += n; countBytes(n); });
    const toTask = throttle.stage((n) => { entry.bytesIn += n; countBytes(n); });
    stream.pipe(toSite).pipe(socket);
    socket.pipe(toTask).pipe(stream);
    // Ends travel through the pipes (a half-close each way); an error ends both at once.
    socket.on('error', (error) => { if (!stream.destroyed) stream.destroy(new RelayError('reset', `${host} reset the connection (${error.code ?? error.message})`)); });
    stream.on('error', () => { if (!socket.destroyed) socket.destroy(); });
    stream.on('close', () => {
      const reset = stream.errored ? 'reset' : 'done';
      if (!socket.destroyed) { socket.end(); setTimeout(() => socket.destroy(), 5000).unref?.(); }
      finish(reset, stream.errored?.message);
    });
  }

  async function connectOnce() {
    if (stopped) return;
    setStatus('connecting', renewing ? 'renewing the sign-in' : '');
    let auth;
    try { auth = await headers(renewing ? { renew: true } : {}); }
    catch (error) {
      if (stopped) return;
      // The sign-in itself is gone (its renewal was refused): say why tavya refused it, if it said.
      if (error?.refused) { renewing = false; return setStatus('refused', refusal?.reason ? refusal.message : error.message ?? String(error), refusal?.reason ?? error.reason); }
      setStatus('offline', error?.message ?? String(error));
      return schedule();
    }
    if (stopped) return;
    renewing = false;
    if (!auth) { setStatus('refused', 'Sign in to tavya first.'); return; }
    const socket = new WS(url, { headers: { ...auth, 'x-tavya-relay': String(PROTOCOL_VERSION) } });
    ws = socket;
    socket.binaryType = 'arraybuffer';
    let opened = false;
    let welcomed = false;
    let heartbeat = false;
    let ended = false;
    let finalStatus;
    /** When tavya was last heard from (any frame), and when this relay last asked. */
    let heard = Date.now();
    let pinged = Date.now();
    const channel = new Mux({
      odd: false,
      send: (frame) => { if (socket.readyState === 1) socket.send(frame); },
      onOpen: (stream, meta) => { void serve(stream, meta).catch((error) => { try { stream.refuse('relay-error', error?.message ?? String(error)); } catch { /* gone */ } }); },
      onControl: (message) => {
        if (message.type === 'welcome') {
          retry = 0;
          welcomed = true;
          renewed = false;
          refusal = undefined;
          heartbeat = message.heartbeat === true;
          state.owner = message.owner;
          setStatus('online', message.owner ? `for ${message.owner}` : '');
          // It took over from this machine's older relay of the same account (another process), which stops.
          if (typeof message.took === 'string') emit({ type: 'took', label: message.took });
        } else if (message.type === 'replaced') {
          finalStatus = ['replaced', `${message.by ? `“${message.by}”` : 'Another computer'} now carries your agents’ browsing.`];
        } else if (message.type === 'refused') {
          finalStatus = ['refused', String(message.message ?? REFUSED_TEXT), typeof message.reason === 'string' ? message.reason : undefined];
        }
      },
    });
    mux = channel;
    // Silence: before the welcome, a handshake that never completes; after it, a connection that died without a word.
    const watch = setInterval(() => {
      const quiet = Date.now() - heard;
      if (!welcomed) { if (quiet > connectTimeoutMs) end(undefined, '', 'Can’t reach tavya; retrying.'); return; }
      if (!heartbeat) return;
      if (quiet > deadAfterMs) return end(undefined, '', `Lost the connection to tavya (no answer for ${Math.round(quiet / 1000)} s); reconnecting.`);
      if (Date.now() - pinged >= heartbeatMs) { pinged = Date.now(); channel.control({ type: 'ping' }); }
    }, Math.max(50, Math.min(heartbeatMs, 5000) / 2));
    watch.unref?.();

    /** The connection is over: `code` as it closed, or undefined when this relay gave it up (`lost` says why). */
    function end(code, reason, lost) {
      if (ended) return;
      ended = true;
      clearInterval(watch);
      if (code === undefined) {
        // Given up: nothing more from it counts, and it is dropped without waiting for a close that may never come.
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        try { if (typeof socket.terminate === 'function') socket.terminate(); else socket.close(); } catch { /* gone */ }
      }
      channel.destroy('relay-offline', 'the relay disconnected');
      if (ws === socket) ws = undefined;
      if (stopped) return setStatus('stopped');
      if (finalStatus?.[0] === 'replaced') return setStatus(...finalStatus);
      // The sign-in was refused (4401; or told so, then cut off): renewed and tried once more before giving up.
      if (code === 4401 || (finalStatus?.[0] === 'refused' && code !== 4403)) {
        const [, message = REFUSED_TEXT, why] = finalStatus ?? [];
        if (renewed) return setStatus('refused', refusal?.reason ? refusal.message : message, refusal?.reason ?? why);
        renewed = true;
        renewing = true;
        refusal = { message, reason: why };
        setStatus('offline', 'tavya refused the sign-in; renewing it and reconnecting.');
        clearTimeout(timer);
        timer = setTimeout(() => { void connectOnce(); }, 0);
        timer.unref?.();
        return;
      }
      if (finalStatus) return setStatus(...finalStatus);
      if (code === 4403) return setStatus('refused', reason || 'tavya refused this relay.');
      // tavya restarting (1001), handing over to a new release (1012: a deploy) or asking to try again (1013: it could not
      // check the sign-in just now): every relay hears it at once, so they come back spread over a few seconds rather
      // than together; the renewal is not spent.
      const busy = code === 1001 || code === 1012 || code === 1013;
      setStatus('offline', lost ?? (code === 1001 ? 'tavya is restarting; reconnecting.' : code === 1012 ? 'tavya was updated; reconnecting.'
        : code === 1013 ? 'tavya asked to try again shortly; reconnecting.'
        : opened ? 'Lost the connection to tavya; reconnecting.' : 'Can’t reach tavya; retrying.'));
      schedule(busy ? BUSY_RETRY : 0);
    }

    socket.onopen = () => { opened = true; heard = Date.now(); channel.control({ type: 'hello', label, version, protocol: PROTOCOL_VERSION, caps, lan: allow.length, instance, service }); };
    socket.onmessage = (event) => { heard = Date.now(); if (typeof event.data !== 'string') channel.receive(event.data); };
    socket.onerror = () => { /* onclose follows */ };
    socket.onclose = (event) => end(event.code, event.reason);
  }

  /** The next try, with full jitter: anywhere from 0.5 s up to a ceiling that doubles per failed try (1 s … 30 s),
   * so relays dropped together (a deploy) do not reconnect together. `atLeast` starts the ceiling higher. */
  function schedule(atLeast = 0) {
    if (stopped) return;
    retry = Math.max(retry, atLeast);
    const wait = retryDelay(retry++, random);
    timer = setTimeout(() => { void connectOnce(); }, wait);
    timer.unref?.();
  }

  void connectOnce();

  return {
    /** Stop at once: the socket closes, every connection it carries ends. */
    stop() {
      stopped = true;
      clearTimeout(timer);
      mux?.destroy('relay-offline', 'the relay was turned off');
      try { ws?.close(1000, 'stopped'); } catch { /* closing */ }
      setStatus('stopped');
    },
    /** Reconnect now (after a sign-in, or when the network is back). */
    reconnect() { if (stopped) return; clearTimeout(timer); retry = 0; renewed = false; try { ws?.close(1000, 'reconnect'); } catch { /* closing */ } if (!ws) void connectOnce(); },
    status() {
      return { status: state.status, detail: state.detail, since: state.since, owner: state.owner, caps, lan: allow.map((r) => r.entry),
        active: state.active.size, tasks: tasksOf(), bytesToday: state.bytesToday, recent: state.recent.slice(0, 50) };
    },
  };
}

/** Connect to one address, within 8 s. */
function dial(connect, address, port) {
  return new Promise((resolve, reject) => {
    const socket = connect(address, port);
    const timer = setTimeout(() => { socket.destroy(); reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })); }, 8000);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}
