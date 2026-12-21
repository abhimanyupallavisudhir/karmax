#!/usr/bin/env node
/**
 * The proxy on a task's computer (wiki features/browsing-relay). The agents'
 * browser uses it as its SOCKS5 proxy; for each connection it decides:
 *   - straight out, from the task's own computer (the default for most sites), or
 *   - through tavya to the relay on the task's person's computer, so the site
 *     sees their home connection: every site (`always`), or the sites that
 *     turned the task's computer away (`blocked`, the default) and the ones the
 *     agent asked for.
 * When the relay is offline, refused or slow, a connection goes straight out
 * instead and the agent is told (a note on its next browser call): never a
 * silent hang. SOCKS5 keeps TLS end to end: the browser sends a host name and
 * then its own TLS bytes, which nobody on the way opens.
 *
 * The same port answers a small HTTP control API on loopback (the first byte
 * tells SOCKS from HTTP): the browser launcher and the agent's browser tool use
 * it to route a site, report a block, and read notes and status.
 *
 * Config (environment):
 *   KARMAX_RELAY_PORT     loopback port (default 18233)
 *   KARMAX_RELAY_SESSION  the turn's session file, written by tavya at every
 *                         turn: {gateway, token, mode, taskId}. Without a
 *                         current one, everything goes straight out.
 *   KARMAX_RELAY_STATE    where the routed sites are kept (default beside the session)
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { BUSY_RETRY, Mux, retryDelay } from './tunnel.mjs';

export const DEFAULT_PROXY_PORT = 18233;
/** How long a relayed connection may take to open before it goes straight out. */
const OPEN_TIMEOUT_MS = Number(process.env.KARMAX_RELAY_OPEN_TIMEOUT_MS) || 15_000;
/** A routed site's new connection waits up to this long for a relay that dropped moments ago to come back, before it goes
 * straight out (from the address the site turned away): a 10 s blip (a Wi-Fi switch, a deploy) keeps its route. */
export const HOLD_MS = 30_000;
/** …only for a relay gone at most this long: past it, it is away, and waiting would only slow every page. */
export const HOLD_RECENT_MS = 60_000;
/** The tunnel to tavya pings this often (a tavya that answers: `heartbeat` in its status) and is given up after DEAD_MS of silence. */
export const TUNNEL_PING_MS = 10_000;
export const TUNNEL_DEAD_MS = 25_000;

const log = (message) => process.stderr.write(`[relay-proxy] ${message}\n`);

/** Suffixes under which a site is three labels (example.co.uk), not two. */
const SECOND_LEVEL = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp',
  'or.jp', 'com.br', 'com.cn', 'com.hk', 'com.sg', 'com.tw', 'com.mx', 'com.ar', 'com.tr', 'co.in', 'co.kr', 'co.za', 'com.ua',
  'co.il', 'com.my', 'com.ph', 'com.pk', 'com.vn', 'com.eg', 'com.sa', 'co.id', 'co.th']);

/** The site a host belongs to: "www.shop.example.co.uk" → "example.co.uk"; an IP stays itself. */
export function siteOf(host) {
  const name = String(host ?? '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!name || net.isIP(name)) return name;
  const labels = name.split('.');
  if (labels.length <= 2) return name;
  const keep = SECOND_LEVEL.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/** A message as a clause inside a sentence: no trailing full stop. */
const clause = (text) => String(text ?? '').trim().replace(/[.\s]+$/, '');

const onSite = (host, site) => { const name = String(host).toLowerCase(); return name === site || name.endsWith(`.${site}`); };

/** Never through the relay: the task's own machine and network. */
function local(host) {
  const name = String(host).toLowerCase();
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.internal')) return true;
  if (!net.isIP(name)) return false;
  return /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(name) || /^172\.(1[6-9]|2\d|3[01])\./.test(name) || name === '::1' || /^f[cde]/i.test(name);
}

export function createProxy({ port = Number(process.env.KARMAX_RELAY_PORT) || DEFAULT_PROXY_PORT,
  sessionFile = process.env.KARMAX_RELAY_SESSION ? path.resolve(process.env.KARMAX_RELAY_SESSION) : '', stateFile = process.env.KARMAX_RELAY_STATE || '',
  WebSocket: WS = globalThis.WebSocket, connect = (host, p) => net.connect({ host, port: p }), random = Math.random,
  holdMs = Number(process.env.KARMAX_RELAY_HOLD_MS) || HOLD_MS, pingMs = TUNNEL_PING_MS, deadMs = TUNNEL_DEAD_MS } = {}) {
  const statePath = stateFile || (sessionFile ? path.join(path.dirname(sessionFile), 'sites.json') : '');
  /** Sites routed through the relay: site → {why, at}. */
  const sites = new Map();
  try { for (const [site, info] of Object.entries(JSON.parse(fs.readFileSync(statePath, 'utf8')))) sites.set(site, info); } catch { /* none yet */ }
  const saveSites = () => { if (!statePath) return; try { fs.mkdirSync(path.dirname(statePath), { recursive: true }); fs.writeFileSync(statePath, JSON.stringify(Object.fromEntries(sites))); } catch { /* best effort */ } };

  /** What tavya last said about this task's relay. */
  let relay = { state: 'none', message: 'No relay session for this turn yet.' };
  const notes = [];
  let noteId = 0;
  const note = (text, key = text) => {
    // One note per thing that happened, not one per connection.
    const recent = notes.find((n) => n.key === key && Date.now() - n.at < 120_000);
    if (recent) return;
    notes.push({ id: ++noteId, key, text, at: Date.now() });
    if (notes.length > 50) notes.shift();
  };
  const counts = { relayed: 0, direct: 0, fellBack: 0 };

  // ── the session tavya writes at every turn, and the tunnel it opens ──
  let session;
  let sessionStamp = '';
  const readSession = () => {
    if (!sessionFile) return undefined;
    let stamp = '';
    try { const st = fs.statSync(sessionFile); stamp = `${st.mtimeMs}:${st.size}`; } catch { session = undefined; sessionStamp = ''; return undefined; }
    if (stamp !== sessionStamp) {
      sessionStamp = stamp;
      try { session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch { session = undefined; }
      if (session && !['off', 'blocked', 'always'].includes(session.mode)) session.mode = 'blocked';
      reconnectTunnel();
    }
    return session?.token && session?.gateway ? session : undefined;
  };
  const mode = () => readSession()?.mode ?? 'off';

  let ws;
  let mux;
  let retry = 0;
  let retryTimer;
  let wanted = false;
  /** When the relay dropped without being turned off (tavya says `blip`, or the tunnel to tavya itself was lost while it was
   * online); 0 while online or after a deliberate stop. A routed open waits for it shortly after. */
  let lostAt = 0;
  /** When the person's relay was last asked to wake this task when it is back (once a minute at most). */
  let waitingSent = 0;
  /** Tell tavya this task waits for its person's computer: it is woken when it is back (wiki features/person-devices). */
  const waiting = () => {
    if (!mux || Date.now() - waitingSent < 60_000) return false;
    waitingSent = Date.now();
    mux.control({ type: 'waiting' });
    return true;
  };
  function reconnectTunnel() {
    clearTimeout(retryTimer);
    retry = 0;
    try { ws?.close(1000, 'new session'); } catch { /* closing */ }
    ws = undefined;
    mux?.destroy('relay-offline', 'new session');
    mux = undefined;
    relay = { state: 'connecting', message: 'Connecting to tavya.' };
    wanted = true;
  }
  function ensureTunnel() {
    const current = readSession();
    if (!current || current.mode === 'off') { if (current?.mode === 'off') relay = { state: 'off', message: 'Browsing through the person’s computer is off for this task.' }; return; }
    if (ws || !wanted) return;
    wanted = false;
    if (typeof WS !== 'function') { relay = { state: 'unavailable', message: 'This computer’s Node has no WebSocket (Node 22 or later is needed)' }; return; }
    const url = new URL('/ws/relay/task', current.gateway);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WS(url.href, { headers: { authorization: `Bearer ${current.token}` } });
    socket.binaryType = 'arraybuffer';
    ws = socket;
    const channel = new Mux({
      odd: true,
      send: (frame) => { if (socket.readyState === 1) socket.send(frame); },
      onControl: (message) => {
        if (message.type !== 'status') return;
        if (message.heartbeat === true) heartbeat = true;
        const before = relay.state;
        relay = { state: String(message.relay ?? 'offline'), message: String(message.message ?? ''), ...(message.label ? { label: String(message.label) } : {}),
          ...(message.owner ? { owner: String(message.owner) } : {}), ...(Array.isArray(message.others) ? { others: message.others.slice(0, 10) } : {}) };
        lostAt = relay.state === 'online' ? 0 : message.blip === true ? (lostAt || Date.now()) : 0;
        if (before === 'online' && relay.state !== 'online' && counts.relayed) note(`${relay.message || 'The relay went offline.'} Pages now load through the task’s own connection.`, 'went-offline');
        retry = 0;
      },
    });
    mux = channel;
    // Silence detection: a tunnel whose network vanished (the computer slept, a NAT forgot it) says nothing; with a tavya
    // that answers pings it is given up after deadMs, not TCP's minutes.
    let heartbeat = false;
    let heard = Date.now();
    const pinger = setInterval(() => {
      if (!heartbeat || socket.readyState !== 1) return;
      if (Date.now() - heard > deadMs) { ended(4000, 'silent'); try { socket.close(4000, 'silent'); } catch { /* closing */ } return; }
      channel.control({ type: 'ping' });
    }, pingMs);
    pinger.unref?.();
    const ended = (code, reason) => {
      clearInterval(pinger);
      channel.destroy('relay-offline', 'the tunnel to tavya closed');
      if (ws !== socket) return;
      ws = undefined;
      mux = undefined;
      if (relay.state === 'online' || lostAt) lostAt = lostAt || Date.now();
      if (code === 4401 || code === 4403) { relay = { state: 'unavailable', message: reason || 'tavya did not accept this turn’s session.' }; return; }
      relay = { state: 'offline', message: 'Lost the connection to tavya.' };
      // Full jitter, started higher when tavya restarts or is updated (every task's tunnel hears it at once).
      if (code === 1001 || code === 1012 || code === 1013) retry = Math.max(retry, BUSY_RETRY);
      retryTimer = setTimeout(() => { wanted = true; ensureTunnel(); }, retryDelay(retry++, random));
      retryTimer.unref?.();
    };
    socket.onopen = () => { heard = Date.now(); channel.control({ type: 'hello', mode: current.mode }); };
    socket.onmessage = (event) => { heard = Date.now(); if (typeof event.data !== 'string') channel.receive(event.data); };
    socket.onerror = () => {};
    socket.onclose = (event) => ended(event.code, event.reason);
  }

  // ── routing ──
  function throughRelay(host) {
    if (local(host)) return false;
    const m = mode();
    if (m === 'always') return true;
    if (m === 'off') return false;
    const site = siteOf(host);
    return [...sites.keys()].some((routed) => onSite(host, routed) || routed === site);
  }

  function direct(host, port) {
    return new Promise((resolve, reject) => {
      const socket = connect(host, port);
      const timer = setTimeout(() => { socket.destroy(); reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })); }, 20_000);
      socket.once('connect', () => { clearTimeout(timer); socket.setNoDelay(true); resolve(socket); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
  }

  /** A tunnel still connecting gets a moment: a page's first connection should not miss the relay. */
  async function settled(ms = 5000) {
    ensureTunnel();
    for (const end = Date.now() + ms; relay.state === 'connecting' && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  }

  /** A relay that dropped moments ago (a blip): wait up to holdMs for it before giving up the route. */
  async function held() {
    ensureTunnel();
    if (relay.state === 'online' || !lostAt || Date.now() - lostAt > HOLD_RECENT_MS) return;
    for (const end = Date.now() + holdMs; relay.state !== 'online' && Date.now() < end;) { ensureTunnel(); await new Promise((r) => setTimeout(r, 100)); }
  }

  async function relayed(host, port) {
    await settled();
    await held();
    return new Promise((resolve, reject) => {
      if (!mux || relay.state !== 'online') { reject(Object.assign(new Error(relay.message || 'the relay is offline'), { code: relay.state === 'online' ? 'relay-offline' : relay.state })); return; }
      const stream = mux.open({ host, port });
      const timer = setTimeout(() => { stream.destroy(); reject(Object.assign(new Error('the relay did not answer in time'), { code: 'timeout' })); }, OPEN_TIMEOUT_MS);
      stream.once('opened', () => { clearTimeout(timer); resolve(stream); });
      stream.once('close', () => { clearTimeout(timer); reject(stream.errored ?? Object.assign(new Error('closed'), { code: 'reset' })); });
    });
  }

  /** A connection for the browser: through the relay when routed and possible, else straight out. */
  async function open(host, port) {
    if (throughRelay(host)) {
      try {
        const stream = await relayed(host, port);
        counts.relayed++;
        stream.viaRelay = true;
        return stream;
      } catch (error) {
        counts.fellBack++;
        const site = siteOf(host);
        const why = {
          offline: relay.message || 'the relay is offline',
          none: 'no relay is set up for this turn',
          unavailable: relay.message, disabled: relay.message, 'not-allowed': relay.message, connecting: 'the relay is still connecting',
          'relay-offline': relay.message || 'the relay is offline',
          'cap-connections': error.message, 'cap-data': error.message, 'refused-private': error.message, 'refused-port': error.message,
          timeout: 'the relay did not answer in time',
        }[error.code] ?? error.message;
        // A refusal of this one connection (its port, a private address) is about it, not the whole site: name it, or the
        // agent reads "google.com went direct" when only Chrome's push channel (mtalk.google.com:5228) did (personal-website#9).
        const one = error.code === 'refused-port' ? `${host}:${port}` : error.code === 'refused-private' ? host : undefined;
        // A fall-back is not a wait: the page loaded (through the task's own connection), so nothing is blocked and no
        // 'computer' waiter is written here. Only a site that then turns the task away does (`/blocked` below).
        note(one ? `${one} went through the task’s own connection, not the person’s computer${one === site ? '' : ` (the rest of ${site} still goes through it)`}: ${clause(why)}.`
          : `${site} loaded through the task’s own connection, not the person’s computer: ${clause(why)}.`, `fallback:${one ?? site}:${error.code}`);
      }
    }
    counts.direct++;
    return direct(host, port);
  }

  /** Open browser connections: host and which way each goes. Switching a site
   * closes the ones going the other way, or the browser would keep reusing a
   * pooled connection (HTTP keep-alive, HTTP/2) and the switch would not take. */
  const open_ = new Set();
  function rerouted(site) {
    for (const connection of open_) {
      if (!onSite(connection.host, site) && siteOf(connection.host) !== site) continue;
      if (connection.relayed === throughRelay(connection.host)) continue;
      connection.socket.destroy();
      connection.upstream.destroy();
    }
  }

  // ── SOCKS5 ──
  const REPLY = { ok: 0, fail: 1, notAllowed: 2, netUnreachable: 3, hostUnreachable: 4, refused: 5, ttl: 6, command: 7, address: 8 };
  const reply = (socket, code) => socket.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
  const errorReply = (error) => ['ENOTFOUND', 'EAI_AGAIN', 'dns'].includes(error?.code) ? REPLY.hostUnreachable
    : error?.code === 'ECONNREFUSED' ? REPLY.refused : ['ETIMEDOUT', 'timeout'].includes(error?.code) ? REPLY.ttl
    : error?.code === 'ENETUNREACH' ? REPLY.netUnreachable : REPLY.fail;

  async function socks(socket, first) {
    let buffer = first;
    const need = async (bytes) => {
      while (buffer.length < bytes) {
        const chunk = await new Promise((resolve, reject) => {
          const onData = (data) => { cleanup(); resolve(data); };
          const onEnd = () => { cleanup(); reject(new Error('closed')); };
          const cleanup = () => { socket.off('data', onData); socket.off('end', onEnd); socket.off('error', onEnd); };
          socket.on('data', onData); socket.once('end', onEnd); socket.once('error', onEnd);
        });
        buffer = Buffer.concat([buffer, chunk]);
      }
    };
    await need(2);
    if (buffer[0] !== 5) throw new Error('not SOCKS5');
    await need(2 + buffer[1]);
    const methods = buffer.subarray(2, 2 + buffer[1]);
    buffer = buffer.subarray(2 + methods.length);
    if (!methods.includes(0)) { socket.end(Buffer.from([5, 0xff])); return; }
    socket.write(Buffer.from([5, 0]));
    await need(4);
    const [, command, , type] = buffer;
    let host;
    let offset;
    if (type === 1) { await need(10); host = [...buffer.subarray(4, 8)].join('.'); offset = 8; }
    else if (type === 3) { await need(5); const length = buffer[4]; await need(7 + length); host = buffer.subarray(5, 5 + length).toString('utf8'); offset = 5 + length; }
    else if (type === 4) { await need(22); const words = []; for (let i = 0; i < 8; i++) words.push(buffer.readUInt16BE(4 + i * 2).toString(16)); host = words.join(':'); offset = 20; }
    else { reply(socket, REPLY.address); socket.end(); return; }
    const port = buffer.readUInt16BE(offset);
    const rest = buffer.subarray(offset + 2);
    if (command !== 1) { reply(socket, REPLY.command); socket.end(); return; }
    let upstream;
    try { upstream = await open(host, port); }
    catch (error) { if (!socket.destroyed) { reply(socket, errorReply(error)); socket.end(); } return; }
    if (socket.destroyed) { upstream.destroy(); return; }
    reply(socket, REPLY.ok);
    const connection = { host, socket, upstream, relayed: upstream.viaRelay === true };
    open_.add(connection);
    socket.once('close', () => open_.delete(connection));
    if (rest.length) upstream.write(rest);
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => { if (!socket.destroyed) socket.end(); });
  }

  // ── control (loopback HTTP on the same port) ──
  const body = (req) => new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { if (text.length < 64 * 1024) text += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(text || '{}')); } catch { resolve({}); } });
  });
  const status = () => ({ mode: mode(), relay, sites: [...sites.entries()].map(([site, info]) => ({ site, ...info })), counts, lastNote: noteId });

  /** Route a site through the relay (or back straight out); what to tell the agent. */
  function route(siteOrUrl, through, why) {
    let host = String(siteOrUrl ?? '').trim();
    try { if (/^[a-z]+:\/\//i.test(host)) host = new URL(host).hostname; } catch { /* a bare name */ }
    const site = siteOf(host);
    if (!site || local(site)) return { ok: false, message: `“${siteOrUrl}” is not a public site.` };
    const current = mode();
    if (through === 'direct') {
      sites.delete(site);
      saveSites();
      rerouted(site);
      return { ok: true, site, message: `${site} now loads through the task’s own connection${current === 'always' ? ' — except that this task sends every site through the person’s computer (Computer → Browsing: Always)' : ''}.` };
    }
    ensureTunnel();
    if (current === 'off') return { ok: false, site, message: 'Browsing through the person’s computer is off for this task (Computer → Browsing). Ask them to turn it on if this site needs it.' };
    sites.set(site, { why: why || 'asked', at: Date.now() });
    saveSites();
    rerouted(site);
    const where = relay.state === 'online' ? `${relay.label ? `“${relay.label}”` : 'the person’s computer'}${relay.owner ? ` (${relay.owner})` : ''}` : undefined;
    // Only a relay not online yet comes by itself; a refusal (the tunnel, the organization, the person's setting) does not.
    const comes = ['none', 'connecting', 'offline'].includes(relay.state);
    return { ok: true, site, relay: relay.state, message: where
      ? `${site} now loads through ${where}: the site sees their home connection. Reload the page to use it.`
      : comes ? `${site} will load through the person’s computer once their relay is online; until then it loads through the task’s own connection. ${relay.message || ''}`.trim()
      : `${site} cannot load through the person’s computer: ${relay.message || 'tavya did not accept this turn’s tunnel.'} Until that changes it loads through the task’s own connection.` };
  }

  const control = http.createServer(async (req, res) => {
    const send = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url ?? '/', 'http://relay.local');
    try {
      if (req.method === 'GET' && url.pathname === '/status') { ensureTunnel(); return send(200, status()); }
      if (req.method === 'GET' && url.pathname === '/notes') {
        const after = Number(url.searchParams.get('after') ?? 0);
        return send(200, { notes: notes.filter((n) => n.id > after).map(({ id, text }) => ({ id, text })), last: noteId });
      }
      if (req.method === 'POST' && url.pathname === '/route') {
        const input = await body(req);
        return send(200, route(input.site, input.through === 'direct' ? 'direct' : 'relay', 'asked'));
      }
      if (req.method === 'POST' && url.pathname === '/blocked') {
        // The launcher saw the site turn the browser away (403/429/a challenge page).
        const input = await body(req);
        const host = String(input.host ?? '');
        const site = siteOf(host);
        const routed = throughRelay(host);
        if (mode() !== 'blocked' || routed || local(host)) return send(200, { retry: false, routed, site, relay: relay.state });
        ensureTunnel();
        if (relay.state !== 'online') {
          // Their computer may come back by itself: this task is woken when it does (and then reloads the site through it).
          const told = relay.state === 'offline' && waiting();
          note(`${site} turned the task’s computer away (${input.status ?? 'blocked'}). Loading it through the person’s computer could help, but their relay is not online: ${clause(relay.message) || 'use_person_computer with ask: "person" gives them a step to turn it on'}.${told || relay.state === 'offline' ? ' This task is woken when it is back.' : ''}`, `blocked-offline:${site}`);
          return send(200, { retry: false, site, relay: relay.state });
        }
        sites.set(site, { why: `blocked (${input.status ?? 'challenge'})`, at: Date.now() });
        saveSites();
        rerouted(site);
        note(`${site} turned the task’s computer away (${input.status ?? 'blocked'}), so it now loads through ${relay.label ? `“${relay.label}”` : 'the person’s computer'}${relay.owner ? ` (${relay.owner})` : ''}; the page was reloaded.`, `fallback-on:${site}`);
        return send(200, { retry: true, site, relay: relay.state });
      }
      if (req.method === 'POST' && url.pathname === '/ask') {
        // Ask another person to let this task use their relay (wiki features/browsing-relay § Who it serves).
        const input = await body(req);
        const current = readSession();
        if (!current) return send(200, { ok: false, message: 'No tavya session in this turn.' });
        const response = await fetch(new URL(`/api/tasks/${encodeURIComponent(current.taskId)}/relay/requests`, current.gateway), {
          method: 'POST', headers: { authorization: `Bearer ${current.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ owner: input.owner, why: input.why }), signal: AbortSignal.timeout(20_000) });
        const answer = await response.json().catch(() => ({}));
        return send(response.ok ? 200 : response.status, answer);
      }
      send(404, { error: 'not found' });
    } catch (error) { send(500, { error: error?.message ?? String(error) }); }
  });

  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (first) => {
      if (first[0] === 5) { socks(socket, first).catch(() => socket.destroy()); return; }
      socket.unshift(first);
      control.emit('connection', socket);
    });
  });

  // Pick up a new turn's session (and open its tunnel) without waiting for a page.
  const tick = setInterval(() => { readSession(); ensureTunnel(); }, 5000);
  tick.unref?.();
  readSession();
  ensureTunnel();

  return {
    server,
    status,
    route,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
    }),
    close: () => { clearInterval(tick); try { ws?.close(1000, 'closing'); } catch { /* closing */ } mux?.destroy(); server.close(); },
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('world-proxy.mjs')) {
  const proxy = createProxy();
  proxy.listen().then((port) => log(`listening on 127.0.0.1:${port}`), (error) => {
    // Another proxy already serves this port: nothing to do.
    if (error?.code === 'EADDRINUSE') { log(`port in use; another proxy runs`); process.exit(0); }
    log(`could not listen: ${error?.message ?? error}`); process.exit(1);
  });
}
