/**
 * Route browsing through a person's computer (wiki features/browsing-relay),
 * end to end on loopback: a real relay (startRelay), the gateway's hub over
 * real WebSockets, and the real proxy a task's computer runs (SOCKS5), reaching
 * a test site (site.test, on 127.0.0.1) that answers with the address it was
 * reached from. The relay dials from 127.0.0.2 and the task's computer from
 * 127.0.0.1, so the site tells which way each request came. The relay may
 * reach site.test here only because the test allows exactly that LAN host —
 * the same explicit opt-in a person uses — and every other private address
 * stays refused.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { decodeFrame, encodeFrame, FRAME, frameJson, retryDelay, startRelay } from '../src/relay/tunnel.mjs';
import { createProxy } from '../src/relay/world-proxy.mjs';
import { RelayHub, relayCloseLine } from '../src/gateway/relay-hub.js';
import { PersonDevices } from '../src/platform/person-devices.js';
// @ts-expect-error a plain .mjs module shipped into the task's computer beside the sign-in handover helper
import { routeThroughRelay } from '../src/autonomy/relay-route.mjs';
import { DEFAULT_SHARING } from '../src/domain/personal-items.js';
import { addRelayEvents, relayCannotReconnect, relayKind, relayStatusText, relayStoppedWhy } from '../src/domain/browsing-relay.js';
import { appendRelayEvents, deleteRelayData, relayEvents, saveRelayBinding } from '../src/platform/relays.js';

const DAY_MS = 86_400_000;

let cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; ports.length = 0; });

function fakeStore(opts: { people?: Record<string, string>; members?: string[]; tasks?: Record<string, { person?: string; num: number }> } = {}) {
  const kv = new Map<string, string>();
  const people = opts.people ?? { ada: 'Ada', bob: 'Bob' };
  const members = new Set(opts.members ?? Object.keys(people));
  const tasks = opts.tasks ?? { t1: { person: 'ada', num: 1 }, t2: { person: 'bob', num: 2 } };
  return {
    kv,
    kvGet: async (k: string) => kv.get(k),
    kvSet: async (k: string, v: string) => { kv.set(k, v); },
    kvDelete: async (k: string) => { kv.delete(k); },
    kvEntries: async (prefix: string) => [...kv.entries()].filter(([k]) => k.startsWith(prefix)).sort().map(([key, value]) => ({ key, value })),
    kvCompareAndSet: async (k: string, expected: string | undefined, next: string | undefined) => {
      if (kv.get(k) !== expected) return false;
      if (next === undefined) kv.delete(k); else kv.set(k, next);
      return true;
    },
    getTask: async (id: string) => tasks[id] ? { id, num: tasks[id]!.num, title: `Task ${id}`, projectId: 'p1' } as any : undefined,
    getProject: async () => ({ id: 'p1', organizationId: 'o1' }) as any,
    getOrganization: async () => ({ id: 'o1', name: 'Acme' }) as any,
    taskPersonUserId: async (id: string) => tasks[id]?.person,
    userDisplayName: async (id: string) => people[id],
    hasOrganizationMembershipAsync: async (_org: string, userId: string) => members.has(userId),
  };
}

/** The hub behind a WebSocket server, admitting `/ws/relay?user=<id>` and `/ws/relay/task` with a bearer `task:<id>`. */
async function hubServer(store: ReturnType<typeof fakeStore>, opts: { dropGraceMs?: number; signInCheckMs?: number; now?: () => number; pingMs?: number;
  besideAnotherApp?: () => boolean;
  /** Where each person's relay is seen from now (their network), over the URL's `ip`. */
  network?: Record<string, string>;
  /** Each relay's sign-in re-check (default: none, as for a relay without one). */
  signIn?: (user: string) => () => Promise<import('../src/domain/browsing-relay.js').RelaySignInState>;
  /** What the hub tells the one mechanism of waiters on a person's devices (wiki features/person-devices). */
  devices?: { online(device: any): Promise<number>; offline(device: any, at?: number): Promise<void>; waitingTasks(user: string, kind: string): Promise<string[]>;
    openAsk(user: string, kind: string): Promise<any> } } = {}) {
  /** What the hub told agents. */
  const told: Array<{ taskId: string; text: string; wake: boolean }> = [];
  const hub = new RelayHub({ store: store as any, tokens: { verify: async (token: string) => token.startsWith('task:') && !revoked.has(token)
    ? { taskId: token.slice(5), kind: 'agent' } as any : undefined }, recheckMs: 200, dropGraceMs: opts.dropGraceMs ?? 300,
    ...(opts.signInCheckMs ? { signInCheckMs: opts.signInCheckMs } : {}), ...(opts.pingMs ? { pingMs: opts.pingMs } : {}),
    ...(opts.besideAnotherApp ? { besideAnotherApp: opts.besideAnotherApp } : {}), ...(opts.now ? { now: opts.now } : {}), ...(opts.devices ? { devices: opts.devices } : {}),
    presence: { tell: async (taskId, text, { wake }) => { told.push({ taskId, text, wake }); } } });
  const revoked = new Set<string>();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const relaySockets: Array<{ user: string; ws: import('ws').WebSocket }> = [];
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, 'http://x');
    wss.handleUpgrade(req, socket, head, (ws) => {
      // `ip`: the public address the relay is seen from (the gateway's clientAddress).
      if (url.pathname === '/ws/relay') {
        const user = url.searchParams.get('user')!;
        relaySockets.push({ user, ws });
        hub.acceptRelay(ws, user, opts.signIn?.(user), opts.network?.[user] ?? url.searchParams.get('ip') ?? '198.51.100.1');
      }
      else void hub.acceptTask(ws, String(req.headers.authorization).slice(7), String(req.headers.authorization).slice(12));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  cleanup.push(async () => { await hub.close(); for (const ws of wss.clients) ws.terminate(); await new Promise((r) => server.close(r)); });
  /** A relay's computer going to sleep: its socket dies without a word (the hub sees it as a drop it cannot explain). */
  const sleep = (user: string, which = -1) => relaySockets.filter((r) => r.user === user && r.ws.readyState === 1).at(which)!.ws.terminate();
  /** tavya restarting (a deploy): every relay socket closed with 1001, as RelayHub.close does. */
  const restart = (code = 1001) => { for (const r of relaySockets) if (r.ws.readyState === 1) r.ws.close(code, code === 1012 ? 'tavya was updated; reconnect' : 'tavya is restarting'); };
  return { hub, url, revoked, told, sleep, restart };
}

/**
 * A network path between a relay and tavya that can die without a word, as a
 * VPN switching or a laptop changing Wi-Fi leaves it: `cut()` stops every
 * connection open now from carrying anything, both ways, but closes none of
 * them (no FIN, no RST: only a timeout can tell). New connections work.
 */
async function silentPath(target: string) {
  const { hostname, port } = new URL(target);
  const open = new Set<{ dead: boolean; a: net.Socket; b: net.Socket }>();
  const server = net.createServer((a) => {
    const b = net.connect(Number(port), hostname);
    const link = { dead: false, a, b };
    open.add(link);
    a.on('data', (chunk) => { if (!link.dead) b.write(chunk); });
    b.on('data', (chunk) => { if (!link.dead) a.write(chunk); });
    const end = () => { if (link.dead) return; open.delete(link); a.destroy(); b.destroy(); };
    for (const s of [a, b]) { s.on('error', () => {}); s.on('close', end); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { for (const { a, b } of open) { a.destroy(); b.destroy(); } open.clear(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, cut: () => { for (const link of open) link.dead = true; } };
}

/** A site that says which address it was reached from. */
async function site() {
  const server = http.createServer((req, res) => { res.end(JSON.stringify({ from: req.socket.remoteAddress, path: req.url })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((r) => server.close(r)));
  ports.push((server.address() as net.AddressInfo).port);
  return (server.address() as net.AddressInfo).port;
}

const SITE = 'site.test';
const lookup = async (host: string) => host === SITE ? [{ address: '127.0.0.1', family: 4 }] : Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }));

/** Ports of site.test the relay may reach (its person's LAN exception, one host and port each). */
const ports: number[] = [];

/** A person's relay; `from` is the address it dials sites from (so a site tells computers apart), `ip` where tavya sees it. */
function relay(url: string, user: string, extra: Partial<Parameters<typeof startRelay>[0]> & { from?: string; ip?: string } = {}) {
  const events: any[] = [];
  const { from: localAddress = '127.0.0.2', ip, ...rest } = extra;
  extra = rest;
  const handle = startRelay({ url: `${url.replace('http', 'ws')}/ws/relay?user=${user}${ip ? `&ip=${encodeURIComponent(ip)}` : ''}`, headers: async () => ({}), label: `${user}’s laptop`,
    lan: ports.map((port) => `${SITE}:${port}`), lookup, connect: (address, port) => net.connect({ host: address, port, localAddress }),
    onEvent: (event) => events.push({ ...event, at: Date.now() }), ...extra });
  cleanup.push(() => handle.stop());
  return { handle, events };
}

async function proxy(url: string, taskId: string, mode: 'off' | 'blocked' | 'always', extra: Partial<Parameters<typeof createProxy>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-proxy-'));
  const sessionFile = path.join(dir, 'session.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ gateway: url, token: `task:${taskId}`, mode, taskId }));
  const p = createProxy({ port: 0, sessionFile, connect: (host, port) => net.connect({ host: host === SITE ? '127.0.0.1' : host, port }), ...extra });
  const port = await p.listen();
  cleanup.push(() => { p.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const notes = async () => ((await (await fetch(`http://127.0.0.1:${port}/notes`)).json()) as { notes: Array<{ text: string }> }).notes.map((n) => n.text);
  return { p, port, sessionFile, notes };
}

/** A connection through a SOCKS5 proxy to a host name, once it is up. */
async function socksOpen(proxyPort: number, host: string, port: number): Promise<net.Socket> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  socket.on('error', () => {});
  cleanup.push(() => socket.destroy());
  await new Promise((r) => socket.once('connect', r));
  socket.write(Buffer.from([5, 1, 0]));
  await new Promise((r) => socket.once('data', r));
  const name = Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
  await new Promise((r) => socket.once('data', r));
  return socket;
}

/** GET http://host:port/path through a SOCKS5 proxy, as a browser would. */
function socksGet(proxyPort: number, host: string, port: number, pathname = '/'): Promise<{ status: number; body: string } | { socksError: number }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let stage = 0;
    let buffer = Buffer.alloc(0);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 2) {
        buffer = buffer.subarray(2);
        stage = 1;
        const name = Buffer.from(host);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
      }
      if (stage === 1 && buffer.length >= 10) {
        if (buffer[1] !== 0) { socket.destroy(); resolve({ socksError: buffer[1]! }); return; }
        buffer = buffer.subarray(10);
        stage = 2;
        socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('end', () => {
      const text = buffer.toString();
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0), body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n') });
    });
    socket.on('error', reject);
  });
}

const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out waiting');
};
const from = (answer: Awaited<ReturnType<typeof socksGet>>) => 'body' in answer ? JSON.parse(answer.body).from : `socks error ${answer.socksError}`;

describe('browsing through a person’s computer', () => {
  it('Always: the site sees the relay’s address, and the owner’s log names the task and host only', async () => {
    const store = fakeStore();
    const { url, hub } = await hubServer(store);
    const sitePort = await site();
    const { handle, events } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    const answer = await socksGet(port, SITE, sitePort, '/secret/path?q=1');
    expect(from(answer)).toBe('127.0.0.2');
    // The relay showed its person which task reached which host — no path.
    await until(() => events.some((e) => e.type === 'close'));
    const closed = events.find((e) => e.type === 'close');
    expect(closed).toMatchObject({ host: SITE, port: sitePort, task: { id: 't1', num: 1 }, outcome: 'done' });
    expect(JSON.stringify(events)).not.toContain('secret');
    await hub.flush();
    const rows = [...store.kv.entries()].filter(([k]) => k.startsWith('relay:log:ada:')).map(([, v]) => JSON.parse(v));
    expect(rows).toEqual([expect.objectContaining({ taskId: 't1', taskNum: 1, host: SITE, connections: 1 })]);
    expect(rows[0].bytes).toBeGreaterThan(100);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('Off and When blocked: straight out from the task’s own computer until a site is routed', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const off = await proxy(url, 't1', 'off');
    expect(from(await socksGet(off.port, SITE, sitePort))).toBe('127.0.0.1');
    const blocked = await proxy(url, 't1', 'blocked');
    await until(() => blocked.p.status().relay.state === 'online');
    expect(from(await socksGet(blocked.port, SITE, sitePort))).toBe('127.0.0.1');
    expect(from(await socksGet(blocked.port, 'localhost', sitePort))).toBe('127.0.0.1');
    // The task's own machine never goes through the relay, even routed.
    expect(blocked.p.route('localhost', 'relay').ok).toBe(false);
    // A site the launcher saw turn the browser away is routed; it then reaches the site from the relay.
    const report = await (await fetch(`http://127.0.0.1:${blocked.port}/blocked`, { method: 'POST', body: JSON.stringify({ host: 'relay-test.example', status: 403 }) })).json();
    expect(report).toMatchObject({ retry: true, site: 'relay-test.example' });
    expect(await blocked.notes()).toEqual([expect.stringContaining('relay-test.example turned the task’s computer away (403)')]);
    // The agent's own ask routes a site too.
    expect(blocked.p.route(`http://${SITE}:${sitePort}/x`, 'relay')).toMatchObject({ ok: true, site: SITE });
    expect(from(await socksGet(blocked.port, SITE, sitePort))).toBe('127.0.0.2');
    // Switching a site closes its open connections going the other way (a browser would keep reusing them).
    const pooled = await socksOpen(blocked.port, SITE, sitePort);
    const pooledClosed = new Promise((resolve) => pooled.once('close', resolve));
    expect(blocked.p.route(SITE, 'direct')).toMatchObject({ ok: true });
    await pooledClosed;
    expect(from(await socksGet(blocked.port, SITE, sitePort))).toBe('127.0.0.1');
  });

  it('a relay that drops for a moment keeps its route: a new connection waits for it instead of going out from the blocked address', async () => {
    const store = fakeStore();
    const { url, sleep } = await hubServer(store);
    const sitePort = await site();
    // Its reconnect waits a full second (the top of its first jittered try): long enough to open a page in the gap.
    const { handle, events } = relay(url, 'ada', { random: () => 1 });
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    sleep('ada');
    await until(() => p.status().relay.state === 'offline');
    const asked = Date.now();
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    expect(Date.now() - asked).toBeGreaterThan(300);
    expect(events.filter((e) => e.type === 'status' && e.status === 'online')).toHaveLength(2);
    expect((await notes()).join('\n')).not.toMatch(/own connection/);
  });

  it('a relay that is away is not waited for; a fall-back writes no waiter (nothing is blocked), a site turning the task away does', async () => {
    const store = fakeStore({ tasks: { t1: { person: 'ada', num: 1 }, t2: { person: 'ada', num: 2 } } });
    const woke: Array<{ taskId: string; text: string }> = [];
    const devices = new PersonDevices({ store: store as any, wake: async (taskId, text) => { woke.push({ taskId, text }); } });
    const { url, hub } = await hubServer(store, { devices });
    devices.setPresence('computer', (user) => hub.devices(user));
    const sitePort = await site();
    // Never online: the fall-back is at once, and the page loads through the task's own connection.
    const routed = await proxy(url, 't1', 'always', { holdMs: 5000 });
    await until(() => routed.p.status().relay.state === 'offline');
    const asked = Date.now();
    expect(from(await socksGet(routed.port, SITE, sitePort))).toBe('127.0.0.1');
    expect(from(await socksGet(routed.port, SITE, sitePort))).toBe('127.0.0.1');
    expect(Date.now() - asked).toBeLessThan(2000);
    expect((await routed.notes()).join('\n')).toMatch(/through the task’s own connection/);
    // …and that is not a wait: no 'waiting' reached tavya, so no waiter (its turn may end, Review is not disturbed).
    await new Promise((r) => setTimeout(r, 300));
    await hub.settle();
    expect(await devices.waitingTasks('ada', 'computer')).toEqual([]);
    // A site that turns t2's computer away while the relay is offline is blocked: that task waits for the computer.
    const blocked = await proxy(url, 't2', 'blocked');
    await until(() => blocked.p.status().relay.state === 'offline');
    const report = await (await fetch(`http://127.0.0.1:${blocked.port}/blocked`, { method: 'POST', body: JSON.stringify({ host: 'relay-test.example', status: 403 }) })).json();
    expect(report).toMatchObject({ retry: false, relay: 'offline' });
    expect((await blocked.notes()).join('\n')).toMatch(/This task is woken when it is back/);
    await until(async () => { await hub.settle(); return (await devices.waitingTasks('ada', 'computer')).length === 1; });
    expect(await devices.waitingTasks('ada', 'computer')).toEqual(['t2']);
    // The relay comes back: only the blocked task is woken; the one that merely fell back hears no wake.
    const laptop = relay(url, 'ada', { label: 'ThinkPad' });
    await until(() => laptop.handle.status().status === 'online');
    await until(async () => { await hub.settle(); return woke.length >= 1; }, 3000);
    await new Promise((r) => setTimeout(r, 200));
    await hub.settle();
    expect(woke.map((w) => w.taskId)).toEqual(['t2']);
  });

  it('the task’s tunnel to tavya that falls silent is given up and made again, with jitter', async () => {
    const store = fakeStore();
    const { url: hubUrl } = await hubServer(store);
    const path_ = await silentPath(hubUrl);
    const { handle } = relay(hubUrl, 'ada');
    await until(() => handle.status().status === 'online');
    const { p } = await proxy(path_.url, 't1', 'always', { pingMs: 50, deadMs: 300 });
    await until(() => p.status().relay.state === 'online');
    path_.cut();
    // Silent: no close ever comes. It is given up within deadMs (+ a ping) and reconnects through a fresh connection.
    await until(() => p.status().relay.state !== 'online', 2000);
    await until(() => p.status().relay.state === 'online', 4000);
  });

  it('pausing the relay stops routing at once: open connections end, new ones go straight out, and the agent is told', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    // A site that keeps a connection open.
    const holding = net.createServer((socket) => socket.on('data', () => socket.write('tick')));
    await new Promise<void>((r) => holding.listen(0, '127.0.0.1', r));
    cleanup.push(() => holding.close());
    ports.push((holding.address() as net.AddressInfo).port);
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    const held = await socksOpen(port, SITE, (holding.address() as net.AddressInfo).port);
    const closed = new Promise((resolve) => held.on('close', resolve));
    await until(() => handle.status().active === 1);
    const stoppedAt = Date.now();
    handle.stop();
    await closed;
    expect(Date.now() - stoppedAt).toBeLessThan(1000);
    await until(() => p.status().relay.state !== 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    expect((await notes()).join('\n')).toMatch(/through the task’s own connection/);
  });

  it('the relay refuses the person’s own network, and the task falls back to its own connection', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    // No LAN exception: site.test is on the person's own machine (127.0.0.1).
    const { handle, events } = relay(url, 'ada', { lan: [] });
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    expect(events.find((e) => e.type === 'close')).toMatchObject({ host: SITE, outcome: 'refused' });
    expect((await notes()).join('\n')).toMatch(/private network/);
  });

  it('serves only its owner’s tasks; another person’s task falls back until the owner allows it', async () => {
    const store = fakeStore();
    const { url, hub } = await hubServer(store);
    const sitePort = await site();
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const bobs = await proxy(url, 't2', 'always');
    // Bob has no relay of his own (offline); Ada's is one he may ask for.
    await until(() => bobs.p.status().relay.state === 'offline');
    expect(bobs.p.status().relay).toMatchObject({ state: 'offline', others: [{ userId: 'ada', name: 'Ada' }] });
    expect(from(await socksGet(bobs.port, SITE, sitePort))).toBe('127.0.0.1');
    // Ada allows Bob's task #2 (the request flow's grant).
    store.kv.set('relay:grant:t2', JSON.stringify({ owner: 'ada', by: 'user:ada', at: Date.now() }));
    await hub.recheckAll('t2');
    await until(() => bobs.p.status().relay.state === 'online');
    expect(bobs.p.status().relay).toMatchObject({ owner: 'Ada' });
    expect(from(await socksGet(bobs.port, SITE, sitePort))).toBe('127.0.0.2');
    // A private relay is not shown to others, and no grant reaches it.
    store.kv.set('relay:settings:ada', JSON.stringify({ sharing: { ...DEFAULT_SHARING, visibility: 'private' } }));
    await hub.recheckAll();
    await until(() => bobs.p.status().relay.state !== 'online');
    expect(bobs.p.status().relay.others ?? []).toEqual([]);
  });

  it('an organization that turned relays off gets none, and an ended turn’s session is refused', async () => {
    const store = fakeStore();
    const { url, hub, revoked } = await hubServer(store);
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const { p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    store.kv.set('relay:org-off:o1', '1');
    await hub.recheckAll();
    await until(() => p.status().relay.state === 'disabled');
    expect(p.status().relay.message).toBe('Acme turned off browsing through people’s computers.');
    revoked.add('task:t1');
    await until(() => p.status().relay.state === 'unavailable', 2000);
  });

  it('the same relay restarted replaces its older connection; another computer of the same person stays online beside it', async () => {
    const store = fakeStore();
    const { url, hub } = await hubServer(store);
    const first = relay(url, 'ada');
    await until(() => first.handle.status().status === 'online');
    const again = relay(url, 'ada');
    await until(() => again.handle.status().status === 'online');
    await until(() => first.handle.status().status === 'replaced');
    expect(first.handle.status().detail).toBe('“ada’s laptop” now carries your agents’ browsing.');
    const desktop = relay(url, 'ada', { label: 'Ada’s desktop', service: true, ip: '203.0.113.9' });
    await until(() => desktop.handle.status().status === 'online');
    await new Promise((r) => setTimeout(r, 200));
    expect(again.handle.status().status).toBe('online');
    expect(hub.relayStatus('ada').computers?.map((c) => c.label).sort()).toEqual(['Ada’s desktop', 'ada’s laptop']);
  });

  // ── several computers of one person (standby relays) ──

  it('a laptop that sleeps: the installed relay takes the session over at once, the agent hears the address changed, and the session stays there when the laptop returns', async () => {
    const store = fakeStore();
    const { url, told, sleep, hub } = await hubServer(store);
    const sitePort = await site();
    const laptop = relay(url, 'ada', { label: 'ThinkPad', ip: '198.51.100.7' });
    await until(() => laptop.handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    // The home server comes online afterwards: the session sticks to the laptop it began on.
    const server = relay(url, 'ada', { label: 'home-server', service: true, ip: '203.0.113.5', from: '127.0.0.3' });
    await until(() => server.handle.status().status === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    // The lid shuts: the laptop's socket dies without a word.
    sleep('ada', 0);
    await until(async () => from(await socksGet(port, SITE, sitePort)) === '127.0.0.3', 3000);
    await hub.settle();
    expect(told).toEqual([{ taskId: 't1', wake: false,
      text: 'Ada’s computer (“ThinkPad”) went offline; browsing now goes through “home-server”. Its public IP address changed, so sites may treat the session as moved: re-check sign-ins before acting.' }]);
    // The laptop reconnects (its backoff), and the session stays on the server.
    await until(() => hub.relayStatus('ada').computers?.length === 2, 5000);
    for (let i = 0; i < 3; i++) expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.3');
    // A new turn (its own connection to tavya) keeps it too: the binding is the task's, not the turn's.
    p.close();
    const second = await proxy(url, 't1', 'always');
    await until(() => second.p.status().relay.state === 'online');
    expect(from(await socksGet(second.port, SITE, sitePort))).toBe('127.0.0.3');
    await hub.settle();
    expect(told).toHaveLength(1);
  });

  it.each([
    ['the same IPv4 address', '198.51.100.7', '198.51.100.7'],
    ['one home network’s /64 (privacy addresses differ per machine)', '2001:db8:1:2:a1b2:c3ff:fe4d:5e6f', '2001:db8:1:2::5'],
    ['an IPv4-mapped address and its plain form', '::ffff:198.51.100.7', '198.51.100.7'],
  ])('a switch on the same network is silent: one log line, no notice — %s', async (_name, laptopIp, desktopIp) => {
    const store = fakeStore();
    const { url, told, sleep, hub } = await hubServer(store);
    const sitePort = await site();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    cleanup.push(() => info.mockRestore());
    const laptop = relay(url, 'ada', { label: 'ThinkPad', ip: laptopIp });
    await until(() => laptop.handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    const desktop = relay(url, 'ada', { label: 'desktop', ip: desktopIp, from: '127.0.0.3' });
    await until(() => desktop.handle.status().status === 'online');
    sleep('ada', 0);
    await until(async () => from(await socksGet(port, SITE, sitePort)) === '127.0.0.3', 3000);
    await hub.settle();
    expect(told).toEqual([]);
    expect(info.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/task t1: “ThinkPad” → “desktop” \(same network\)/));
  });

  it('a switch to another /64 is a move: the agent is told', async () => {
    const store = fakeStore();
    const { url, told, sleep, hub } = await hubServer(store);
    const sitePort = await site();
    const laptop = relay(url, 'ada', { label: 'ThinkPad', ip: '2001:db8:1:2::7' });
    await until(() => laptop.handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    const office = relay(url, 'ada', { label: 'office', ip: '2001:db8:1:3::7', from: '127.0.0.3' });
    await until(() => office.handle.status().status === 'online');
    sleep('ada', 0);
    await until(async () => from(await socksGet(port, SITE, sitePort)) === '127.0.0.3', 3000);
    await hub.settle();
    expect(told).toEqual([expect.objectContaining({ taskId: 't1', text: expect.stringContaining('sites may treat the session as moved') })]);
  });

  it('a new session prefers the installed relay on the same network, else the most recently online', async () => {
    const store = fakeStore({ tasks: { t1: { person: 'ada', num: 1 }, t3: { person: 'ada', num: 3 } } });
    const { url } = await hubServer(store);
    const sitePort = await site();
    const server = relay(url, 'ada', { label: 'home-server', service: true, ip: '198.51.100.7', from: '127.0.0.3' });
    await until(() => server.handle.status().status === 'online');
    const laptop = relay(url, 'ada', { label: 'ThinkPad', ip: '198.51.100.7' });
    await until(() => laptop.handle.status().status === 'online');
    const home = await proxy(url, 't1', 'always');
    await until(() => home.p.status().relay.state === 'online');
    expect(from(await socksGet(home.port, SITE, sitePort))).toBe('127.0.0.3');
    // Away from home (another address), the laptop came online last: it wins.
    laptop.handle.stop();
    const travelling = relay(url, 'ada', { label: 'ThinkPad', ip: '192.0.2.44', from: '127.0.0.4' });
    await until(() => travelling.handle.status().status === 'online');
    const away = await proxy(url, 't3', 'always');
    await until(() => away.p.status().relay.state === 'online');
    expect(from(await socksGet(away.port, SITE, sitePort))).toBe('127.0.0.4');
  });

  it('never fails over to another person’s computer, even one that serves this person always', async () => {
    const store = fakeStore();
    // Bob lets Ada's tasks use his computer without asking.
    store.kv.set('relay:settings:bob', JSON.stringify({ sharing: { ...DEFAULT_SHARING, visibility: 'organization', people: { ada: 'use' } } }));
    const { url, hub } = await hubServer(store);
    const sitePort = await site();
    const ada = relay(url, 'ada');
    await until(() => ada.handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    const bob = relay(url, 'bob', { from: '127.0.0.5', ip: '203.0.113.77' });
    await until(() => bob.handle.status().status === 'online');
    ada.handle.stop();
    await until(() => p.status().relay.state === 'offline');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    await new Promise((r) => setTimeout(r, 400));
    expect(p.status().relay.state).toBe('offline');
    expect(hub.relayStatus('bob').connections).toBe(0);
  });

  // ── telling agents ──

  it('a drop is told, after the grace, only to tasks that used the relay or wait on it; its return to the same ones', async () => {
    const store = fakeStore({ tasks: { t1: { person: 'ada', num: 1 }, t3: { person: 'ada', num: 3 }, t4: { person: 'ada', num: 4 } } });
    // A grace longer than the relay's first reconnect (~1 s), as RELAY_DROP_GRACE_MS is longer than its longest backoff.
    const { url, told, sleep, hub } = await hubServer(store, { dropGraceMs: 2500 });
    const sitePort = await site();
    const laptop = relay(url, 'ada', { label: 'ThinkPad' });
    await until(() => laptop.handle.status().status === 'online');
    const used = await proxy(url, 't1', 'always');
    await until(() => used.p.status().relay.state === 'online');
    expect(from(await socksGet(used.port, SITE, sitePort))).toBe('127.0.0.2');
    // t3 runs a turn too but never browsed through it; t4 waits on an approval for Ada's computer.
    const idle = await proxy(url, 't3', 'blocked');
    await until(() => idle.p.status().relay.state === 'online');
    store.kv.set('relay:request:rrq_t4', JSON.stringify({ id: 'rrq_t4', taskId: 't4', projectId: 'p1', organizationId: 'o1', owner: 'ada',
      requester: 'ada', status: 'pending', createdAt: 1, updatedAt: 1 }));
    await hub.settle();
    // A blip (the relay is back within the grace) tells nobody.
    sleep('ada');
    await until(() => laptop.handle.status().status !== 'online');
    await until(() => laptop.handle.status().status === 'online' && hub.relayStatus('ada').online, 5000);
    await new Promise((r) => setTimeout(r, 400));
    await hub.settle();
    expect(told).toEqual([]);
    // Asleep for good.
    sleep('ada');
    laptop.handle.stop();
    await until(async () => { await hub.settle(); return told.length >= 2; }, 6000);
    expect(told.map((t) => t.taskId).sort()).toEqual(['t1', 't4']);
    expect(told[0]!.wake).toBe(false);
    expect(told[0]!.text).toMatch(/^Ada’s computer \(“ThinkPad”\) went offline at \d\d:\d\d UTC: it stopped answering, so their computer may be asleep \(a closed laptop lid\) or off the network\. .*use_person_computer \{site, ask: "person"\}/);
    told.length = 0;
    const back = relay(url, 'ada', { label: 'ThinkPad' });
    await until(() => back.handle.status().status === 'online');
    await until(async () => { await hub.settle(); return told.length >= 2; }, 3000);
    expect(told.map((t) => t.taskId).sort()).toEqual(['t1', 't4']);
    expect(told.find((t) => t.taskId === 't1')).toEqual({ taskId: 't1', wake: false, text: 'Ada’s computer (“ThinkPad”) is online again: browsing through it works now.' });
  });

  it('one mechanism: a returning relay sends exactly one “back” per waiting task (through the person-device waiters), and the hub’s note only to the others', async () => {
    const store = fakeStore({ tasks: { t1: { person: 'ada', num: 1 }, t4: { person: 'ada', num: 4 } } });
    const woke: Array<{ taskId: string; text: string }> = [];
    const devices = new PersonDevices({ store: store as any, wake: async (taskId, text) => { woke.push({ taskId, text }); } });
    const { url, told, sleep, hub } = await hubServer(store, { devices });
    devices.setPresence('computer', (user) => hub.devices(user));
    const sitePort = await site();
    const laptop = relay(url, 'ada', { label: 'ThinkPad' });
    await until(() => laptop.handle.status().status === 'online');
    for (const taskId of ['t1', 't4']) {
      const used = await proxy(url, taskId, 'always');
      await until(() => used.p.status().relay.state === 'online');
      expect(from(await socksGet(used.port, SITE, sitePort))).toBe('127.0.0.2');
    }
    // Asleep: both used it, so both hear of the drop (a note); t1 then asks for it and waits on it.
    sleep('ada');
    laptop.handle.stop();
    await until(async () => { await hub.settle(); return told.length >= 2; }, 6000);
    expect(told.map((t) => t.taskId).sort()).toEqual(['t1', 't4']);
    told.length = 0;
    expect(await devices.ask({ user: 'ada', kind: 'computer' }, 't1', { explicit: true })).toMatchObject({ status: 'asked' });
    // A second ask of the same task is the same waiter (and the same step), never a second wake.
    await devices.ask({ user: 'ada', kind: 'computer' }, 't1', { explicit: true });
    const back = relay(url, 'ada', { label: 'ThinkPad' });
    await until(() => back.handle.status().status === 'online');
    await until(async () => { await hub.settle(); return woke.length >= 1 && told.length >= 1; }, 3000);
    await new Promise((r) => setTimeout(r, 200));
    await hub.settle();
    // t1, waiting: one message, the one mechanism's (a wake); the hub told it nothing.
    expect(woke).toEqual([{ taskId: 't1', text: expect.stringMatching(/^Ada’s computer \(ThinkPad\) is connected to tavya again/) }]);
    expect(told.filter((t) => t.taskId === 't1')).toEqual([]);
    // t4, told of the drop but not waiting: the hub's note, never a wake.
    expect(told).toEqual([{ taskId: 't4', wake: false, text: 'Ada’s computer (“ThinkPad”) is online again: browsing through it works now.' }]);
    // The step ticked itself; another hello wakes nobody again.
    expect(await devices.openAsk('ada', 'computer')).toBeUndefined();
    expect(await devices.online({ user: 'ada', kind: 'computer', version: '1.5.0' })).toBe(0);
    expect(woke).toHaveLength(1);
  });

  it('tells the waiters on a person’s devices when their computer connects (its version comparable) and when the last one goes', async () => {
    const store = fakeStore();
    const seen: Array<{ event: string; device: any }> = [];
    const devices = { online: async (device: any) => { seen.push({ event: 'online', device }); return 0; },
      offline: async (device: any) => { seen.push({ event: 'offline', device }); }, waitingTasks: async () => [], openAsk: async () => undefined };
    const { url, hub, sleep } = await hubServer(store, { devices });
    const laptop = relay(url, 'ada', { label: 'ThinkPad' });
    await until(() => laptop.handle.status().status === 'online');
    await until(async () => { await hub.settle(); return seen.length === 1; });
    expect(seen[0]).toMatchObject({ event: 'online', device: { user: 'ada', kind: 'computer', label: 'ThinkPad' } });
    // The relay's `cli 1.5.0` without its word, so a floor compares (none sent here).
    expect(seen[0]!.device.version).not.toMatch(/^[a-z]/i);
    expect(hub.devices('ada')).toEqual([expect.objectContaining({ user: 'ada', kind: 'computer', label: 'ThinkPad' })]);
    expect(hub.devices('jane')).toEqual([]);
    sleep('ada');
    await until(() => seen.some((s) => s.event === 'offline'));
    expect(seen.find((s) => s.event === 'offline')!.device).toMatchObject({ user: 'ada', kind: 'computer' });
  });

  it('caps: connections beyond the relay’s limit are refused and go straight out', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    const holding = net.createServer(() => {});
    await new Promise<void>((r) => holding.listen(0, '127.0.0.1', r));
    cleanup.push(() => holding.close());
    ports.push((holding.address() as net.AddressInfo).port);
    const { handle } = relay(url, 'ada', { caps: { maxConnections: 1 } });
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    await socksOpen(port, SITE, (holding.address() as net.AddressInfo).port);
    await until(() => handle.status().active === 1);
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    expect((await notes()).join('\n')).toMatch(/limit of 1 connections/);
  });
  // ── staying on (task #1500) ──

  it('a VPN switch: the socket dies without a word, the relay notices within seconds and reconnects, the task keeps its session and hears the address changed', async () => {
    const store = fakeStore();
    const network: Record<string, string> = { ada: '138.199.34.132' };
    const { url, hub, told } = await hubServer(store, { network, dropGraceMs: 30_000 });
    const path = await silentPath(url);
    const sitePort = await site();
    const laptop = relay(path.url, 'ada', { label: 'ThinkPad', heartbeatMs: 100, deadAfterMs: 400 });
    await until(() => laptop.handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    // Idle, it stays up: tavya answers its pings.
    await new Promise((r) => setTimeout(r, 1200));
    expect(laptop.events.filter((e) => e.type === 'status').map((e) => e.status)).toEqual(['online']);

    // The VPN goes off: the old path is dead (no FIN, no RST), and the laptop is now seen from its home line.
    network.ada = '203.0.113.20';
    const cutAt = Date.now();
    path.cut();
    await until(() => laptop.events.some((e) => e.type === 'status' && e.status === 'offline'), 3000);
    expect(laptop.events.find((e) => e.status === 'offline').detail).toMatch(/^Lost the connection to tavya \(no answer for \d+ s\); reconnecting\.$/);
    await until(() => laptop.events.filter((e) => e.type === 'status' && e.status === 'online').length === 2, 3000);
    // Noticed after its dead-after (0.4 s here; 20 s for real) and back within the next second or two.
    expect(Date.now() - cutAt).toBeLessThan(2500);
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    await until(async () => { await hub.settle(); return told.length === 1; });
    // Within the grace, no "went offline": one notice that what sites see changed.
    expect(told).toEqual([{ taskId: 't1', wake: false,
      text: 'Ada’s computer (“ThinkPad”) reconnected from another network. Its public IP address changed, so sites may treat the session as moved: re-check sign-ins before acting.' }]);
    expect(JSON.parse(store.kv.get('relay:bound:t1')!)).toMatchObject({ ip: '203.0.113.20' });
    expect(hub.relayStatus('ada').computers).toHaveLength(1);
  });

  it('a reconnect from the same network says nothing to the task', async () => {
    const store = fakeStore();
    const { url, told, hub } = await hubServer(store, { dropGraceMs: 30_000 });
    const path = await silentPath(url);
    const sitePort = await site();
    const laptop = relay(path.url, 'ada', { heartbeatMs: 100, deadAfterMs: 400 });
    await until(() => laptop.handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.2');
    path.cut();
    await until(() => laptop.events.filter((e) => e.type === 'status' && e.status === 'online').length === 2, 3000);
    await new Promise((r) => setTimeout(r, 200));
    await hub.settle();
    expect(told).toEqual([]);
  });

  it('its sign-in re-check: an error or no answer keeps the relay; a definite end closes it, saying why', async () => {
    const store = fakeStore();
    let answer: () => Promise<'live' | 'revoked'> = async () => { throw new Error('database unavailable'); };
    const { url, hub } = await hubServer(store, { signIn: () => () => answer(), signInCheckMs: 100 });
    let renewals = 0;
    // Told it is signed out, the relay renews its sign-in once; here the renewal is refused too (the grant is gone).
    const laptop = relay(url, 'ada', { headers: async ({ renew } = {}) => {
      if (renew) { renewals++; throw Object.assign(new Error('signed out of tavya: This sign-in was revoked'), { refused: true }); }
      return {};
    } });
    await until(() => laptop.handle.status().status === 'online');
    await hub.recheckRelays();
    answer = () => new Promise(() => {}); // a re-check that never answers
    await hub.recheckRelays();
    await new Promise((r) => setTimeout(r, 200));
    expect(laptop.handle.status().status).toBe('online');
    answer = async () => 'revoked';
    await hub.recheckRelays();
    await until(() => laptop.handle.status().status === 'refused');
    expect(laptop.handle.status().detail).toBe('Stopped: this computer’s sign-in to tavya was revoked or signed out elsewhere.');
    expect(laptop.events.find((e) => e.status === 'refused')).toMatchObject({ reason: 'revoked' });
    expect(renewals).toBe(1);
  });

  it('a sign-in handover routes its site before restoring and reports truly where it went (personal-website#9 was told "offline" while online)', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const laptop = relay(url, 'ada');
    await until(() => laptop.handle.status().status === 'online');
    // A new turn's session: its tunnel is still connecting when use_session asks; the route waits for it.
    const { port, p } = await proxy(url, 't1', 'blocked');
    expect(p.status().relay.state).toBe('connecting');
    expect(await routeThroughRelay('site.test', port)).toMatchObject({ routed: true, relay: 'online' });
    expect(p.status().sites.map((s: { site: string }) => s.site)).toEqual(['site.test']);
    // The relay off: said so, and the site still routed for when it returns.
    laptop.handle.stop();
    await until(() => p.status().relay.state === 'offline');
    expect(await routeThroughRelay('example.com', port)).toMatchObject({ routed: true, relay: 'offline' });
    // No proxy on the task's computer.
    expect(await routeThroughRelay('site.test', 1)).toEqual({ routed: false, relay: 'no proxy' });
  });

  it('a connection the relay refuses for its port names that connection, not its whole site', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    // push.example.com is public (the relay never dials it: the port is refused first).
    const laptop = relay(url, 'ada', { lookup: async (host: string) => host === 'push.example.com' ? [{ address: '93.184.215.14', family: 4 }] : lookup(host) });
    await until(() => laptop.handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    // Chrome's push channel (mtalk.google.com:5228 in #9): not a web port, so it goes out from the task's computer.
    await socksGet(port, 'push.example.com', 5228).catch(() => undefined);
    await until(async () => (await notes()).length > 0);
    expect(await notes()).toEqual(['push.example.com:5228 went through the task’s own connection, not the person’s computer (the rest of example.com still goes through it): '
      + 'port 5228 isn\'t a web port; the relay carries only 80, 443, 8080, 8443.']);
  });

  it('each relay close is one log line: code, who ended it, time since its last pong, ids only', async () => {
    const lines: string[] = [];
    const info = vi.spyOn(console, 'info').mockImplementation((line: unknown) => { lines.push(String(line)); });
    cleanup.push(() => info.mockRestore());
    const store = fakeStore();
    const { url, restart, sleep } = await hubServer(store);
    const laptop = relay(url, 'ada', { version: 'cli 1.4.19', instance: 'relay-instance-1' });
    await until(() => laptop.handle.status().status === 'online');
    restart();
    const closes = () => lines.filter((l) => l.startsWith('[relay] closed: user ada relay relay-instance-1 '));
    await until(() => closes().length === 1);
    expect(closes()[0])
      .toMatch(/^\[relay\] closed: user ada relay relay-instance-1 \(cli 1\.4\.19\) code 1001 by the relay \(going away\)|^\[relay\] closed: user ada relay relay-instance-1 \(cli 1\.4\.19\) code 1001 by tavya/);
    await until(() => laptop.handle.status().status === 'online', 8000);
    sleep('ada');
    await until(() => closes().length === 2);
    const line = closes()[1]!;
    expect(line).toMatch(/^\[relay\] closed: user ada relay relay-instance-1 \(cli 1\.4\.19\) code 1006 by the connection \(ended without a close: network, sleep or a proxy\); \d+ ms since its last pong, up \d+ s$/);
    // No addresses, no computer name, no sites.
    for (const l of closes()) expect(l).not.toMatch(/127\.0\.0\.|198\.51\.100|laptop|site\.test/);
    // As the hub writes it when it ends one itself.
    const conn = { id: 'r1', userId: 'u1', version: 'cli 1.4.19', since: 0, lastPong: 40_000, endedBy: 'heartbeat' };
    expect(relayCloseLine(conn, 1006, '', 90_000)).toBe('[relay] closed: user u1 relay r1 (cli 1.4.19) code 1006 by tavya (heartbeat); 50000 ms since its last pong, up 90 s');
    expect(relayCloseLine({ ...conn, endedBy: 'restarting' }, 1001, 'tavya is restarting', 90_000)).toContain('code 1001 by tavya (restarting)');
    expect(relayCloseLine({ ...conn, endedBy: undefined }, 1000, 'stopped', 90_000)).toContain('code 1000 by the relay (turned off)');
  });

  it('anything a relay sends counts as alive (its own pings too); one silent for two pings is dropped', async () => {
    const store = fakeStore({ people: { chatty: 'Chatty', mute: 'Mute' } });
    const { hub, url } = await hubServer(store, { pingMs: 100 });
    // Neither answers WebSocket pings (as a desktop app's socket may not): only what it sends tells the hub it is there.
    const open = (user: string) => new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`${url.replace('http', 'ws')}/ws/relay?user=${user}`, { autoPong: false });
      ws.on('open', () => { ws.send(encodeFrame(FRAME.CONTROL, 0, { type: 'hello', label: user, version: 'cli 1.5.0', protocol: 2, instance: `${user}-instance-1` })); resolve(ws); });
    });
    const chatty = await open('chatty');
    const mute = await open('mute');
    const pinging = setInterval(() => { if (chatty.readyState === 1) chatty.send(encodeFrame(FRAME.CONTROL, 0, { type: 'ping' })); }, 40);
    try {
      await until(() => hub.devices('chatty').length === 1 && hub.devices('mute').length === 1);
      await until(() => mute.readyState === WebSocket.CLOSED, 1000);
      await new Promise((r) => setTimeout(r, 500));
      expect(chatty.readyState).toBe(WebSocket.OPEN);
      expect(hub.devices('chatty')).toHaveLength(1);
      expect(hub.devices('mute')).toHaveLength(0);
    } finally { clearInterval(pinging); chatty.terminate(); }
  });

  it.each([[1001, 'tavya is restarting; reconnecting.'], [1012, 'tavya was updated; reconnecting.']])('after tavya restarts (%i), relays come back spread over seconds, not all at once', async (code, said) => {
    const people = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`p${i}`, `Person ${i}`]));
    const store = fakeStore({ people });
    const { url, restart } = await hubServer(store);
    const relays = Object.keys(people).map((user) => relay(url, user));
    await until(() => relays.every((r) => r.handle.status().status === 'online'));
    const at = Date.now();
    restart(code);
    await until(() => relays.every((r) => r.events.filter((e) => e.type === 'status' && e.status === 'online').length === 2), 8000);
    const back = relays.map((r) => r.events.filter((e) => e.type === 'status' && e.status === 'online')[1].at - at);
    for (const r of relays) expect(r.events.find((e) => e.status === 'offline').detail).toBe(said);
    // Full jitter from 0.5 s to 4 s (BUSY_RETRY): none rushes back, none waits past the ceiling, and they spread out.
    expect(Math.min(...back)).toBeGreaterThanOrEqual(450);
    expect(Math.max(...back)).toBeLessThan(4600);
    expect(Math.max(...back) - Math.min(...back)).toBeGreaterThan(500);
    // The delay itself: 0.5 s up to a ceiling doubling per try (1, 2, 4 … 30 s).
    expect([0, 1, 2, 5, 9].map((n) => retryDelay(n, () => 1))).toEqual([1000, 2000, 4000, 30_000, 30_000]);
    expect([0, 5].map((n) => retryDelay(n, () => 0))).toEqual([500, 500]);
  });
});

// ── #1590: relays that cannot reconnect, the persisted history, relays a restart left behind ──

/**
 * A relay speaking the wire protocol by hand, as an old CLI does: it says hello
 * and records every control message tavya sends it, and (like tavya 1.4.11,
 * whose timers were unref'd) never reconnects once its socket closes.
 */
async function rawRelay(url: string, user: string, hello: { version: string; instance: string; label?: string; ip?: string }) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/ws/relay?user=${user}${hello.ip ? `&ip=${encodeURIComponent(hello.ip)}` : ''}`);
  const controls: any[] = [];
  let closed: { code: number; reason: string } | undefined;
  ws.on('message', (data, binary) => {
    if (!binary) return;
    const frame = decodeFrame(data as Buffer);
    if (frame.type === FRAME.CONTROL) controls.push(frameJson(frame.payload));
  });
  ws.on('close', (code, reason) => { closed = { code, reason: String(reason) }; });
  ws.on('error', () => {});
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(encodeFrame(FRAME.CONTROL, 0, { type: 'hello', label: hello.label ?? `${user}’s laptop`, version: hello.version, protocol: 1,
    instance: hello.instance, caps: {}, lan: 0 }));
  await until(() => controls.some((c) => c.type === 'welcome'));
  cleanup.push(() => ws.terminate());
  return { ws, controls, closed: () => closed };
}

describe('a relay that cannot reconnect by itself (tavya CLI before 1.4.15)', () => {
  it('is named at hello (My computer, the task’s relay line), and only it is told why at tavya’s restart; a current relay is never refused', async () => {
    const store = fakeStore();
    const { hub, url } = await hubServer(store);
    const old = await rawRelay(url, 'ada', { version: 'cli 1.4.11', instance: 'ada-old-cli-1' });
    const current = await rawRelay(url, 'bob', { version: 'cli 1.4.22', instance: 'bob-new-cli-1' });
    const desktop = await rawRelay(url, 'bob', { version: 'desktop 0.9.0', instance: 'bob-desktop-1', label: 'Bob’s desktop' });

    // At hello: the owner's My computer says it will stop, and how to fix it; current relays and the desktop app (which retries) say nothing.
    expect(hub.relayStatus('ada').computers).toEqual([expect.objectContaining({ version: 'cli 1.4.11',
      update: 'tavya 1.4.11 stops whenever tavya restarts. Update it: npm install -g @tavya/cli@latest' })]);
    expect(hub.relayStatus('bob').computers!.every((c) => !c.update)).toBe(true);
    // The task's relay line (what its computer and agent are told) names it too.
    expect(relayStatusText({ state: 'online', label: 'ThinkPad', version: 'cli 1.4.11' }))
      .toBe('Browsing can go through the person’s computer (“ThinkPad”). It runs tavya 1.4.11, which stops whenever tavya restarts: '
        + 'if it goes offline, they must update it (`npm install -g @tavya/cli@latest`) before turning it on again.');
    expect(relayStatusText({ state: 'online', label: 'ThinkPad', version: 'cli 1.4.15' })).toBe('Browsing can go through the person’s computer (“ThinkPad”).');
    const sent: string[] = [];
    const ws = new WebSocket(`${url.replace('http', 'ws')}/ws/relay/task`, { headers: { authorization: 'Bearer task:t1' } });
    ws.on('message', (data, binary) => { if (binary) { const f = decodeFrame(data as Buffer); if (f.type === FRAME.CONTROL) sent.push(frameJson(f.payload).message); } });
    cleanup.push(() => ws.terminate());
    await until(() => sent.some((m) => /It runs tavya 1\.4\.11, which stops whenever tavya restarts/.test(m)));

    // tavya restarts: the old relay is sent the words it prints (1.4.11 prints a `refused` message verbatim, then exits as it would anyway).
    await hub.close();
    await until(() => !!old.closed() && !!current.closed() && !!desktop.closed());
    expect(old.controls.filter((c) => c.type === 'refused')).toEqual([{ type: 'refused', reason: 'outdated',
      message: 'tavya is restarting, and this relay (tavya 1.4.11) can’t reconnect by itself, so it stops here. '
        + 'Update it with npm install -g @tavya/cli@latest, then run tavya relay again.' }]);
    expect(old.closed()).toEqual({ code: 1001, reason: 'tavya is restarting' });
    // A refusal would stop a relay that can reconnect: never sent to them.
    for (const r of [current, desktop]) {
      expect(r.controls.filter((c) => c.type === 'refused')).toEqual([]);
      expect(r.closed()).toEqual({ code: 1001, reason: 'tavya is restarting' });
    }
  });

  it('reads versions: only a CLI older than 1.4.15 cannot reconnect', () => {
    expect(relayCannotReconnect('cli 1.4.11')).toBe('1.4.11');
    expect(relayCannotReconnect('cli 1.4.14')).toBe('1.4.14');
    expect(relayCannotReconnect('cli 1.4.15')).toBeUndefined();
    expect(relayCannotReconnect('cli 2.0.0')).toBeUndefined();
    expect(relayCannotReconnect('desktop 0.1.0')).toBeUndefined();
    expect(relayCannotReconnect('')).toBeUndefined();
    expect(relayCannotReconnect('cli next')).toBeUndefined();
    expect(relayKind('cli 1.4.22', false)).toBe('cli');
    expect(relayKind('cli 1.4.22', true)).toBe('service');
    expect(relayKind('desktop 0.9.0', false)).toBe('desktop');
    expect(relayKind('', false)).toBe('other');
  });
});

describe('a person’s relay history (kept in the store, so a drop is explained after a deploy)', () => {
  it('records each connect and close with who ended it, how long it was up and a network-change flag, and never an address', async () => {
    const store = fakeStore();
    const network: Record<string, string> = { ada: '198.51.100.7' };
    const { hub, url, sleep } = await hubServer(store, { network });
    const r = relay(url, 'ada', { version: 'cli 1.4.22', random: () => 0 });
    await until(() => r.handle.status().status === 'online');
    // Asleep (its socket dies without a close), then back from another network (a VPN switched on).
    network.ada = '203.0.113.9';
    sleep('ada');
    await until(() => r.events.filter((e) => e.type === 'status' && e.status === 'online').length === 2, 8000);
    // Then turned off on the computer.
    r.handle.stop();
    await until(async () => { await hub.settleHistory(); return (await relayEvents(store as any, 'ada')).length === 4; });
    const history = await relayEvents(store as any, 'ada');
    expect(history.map(({ event, closer, reason, code, networkChanged }) => ({ event, closer, reason, code, networkChanged }))).toEqual([
      { event: 'online', closer: undefined, reason: undefined, code: undefined, networkChanged: undefined },
      { event: 'closed', closer: 'network', reason: undefined, code: 1006, networkChanged: undefined },
      { event: 'online', closer: undefined, reason: undefined, code: undefined, networkChanged: true },
      { event: 'closed', closer: 'relay', reason: 'turned off', code: 1000, networkChanged: undefined },
    ]);
    for (const e of history) expect(e).toMatchObject({ version: 'cli 1.4.22', kind: 'cli', label: 'ada’s laptop', relay: expect.any(String) });
    expect(history[1]!.up).toBeGreaterThanOrEqual(0);
    expect(store.kv.get('relay:events:ada')).not.toMatch(/198\.51\.100|203\.0\.113|127\.0\.0/);
    expect(relayStoppedWhy(history)).toEqual({ at: history[3]!.at, why: 'Turned off on the computer.' });
  });

  it('keeps the newest 200 events within 30 days, one row per person, appends that race each other kept, and is erased with the account', async () => {
    const store = fakeStore();
    const now = Date.UTC(2026, 11, 18);
    const event = (at: number, n: number) => ({ at, event: 'online' as const, relay: `r${n}`, label: 'L', version: 'cli 1.4.22', kind: 'cli' as const });
    await appendRelayEvents(store as any, 'ada', [event(now - 31 * DAY_MS, 0), ...Array.from({ length: 250 }, (_, i) => event(now - 250 + i, i + 1))], now);
    const kept = await relayEvents(store as any, 'ada', now);
    expect(kept).toHaveLength(200);
    expect(kept[0]!.relay).toBe('r51');
    expect(kept.at(-1)!.relay).toBe('r250');
    // Two writers at once (an old process closing while the new one starts): both appends survive.
    await Promise.all([appendRelayEvents(store as any, 'bob', [event(now, 1)], now), appendRelayEvents(store as any, 'bob', [event(now + 1, 2)], now)]);
    expect((await relayEvents(store as any, 'bob', now)).map((e) => e.relay)).toEqual(['r1', 'r2']);
    await deleteRelayData(store as any, 'ada');
    expect(store.kv.has('relay:events:ada')).toBe(false);
    expect(store.kv.has('relay:events:bob')).toBe(true);
  });
});

describe('a flapping relay (a frozen network every 20 s, a crash loop)', () => {
  it('a 30-minute flap is one counted pair, written at most every 30 s, and the history before it is kept', async () => {
    const store = fakeStore();
    let clock = Date.UTC(2026, 11, 18, 20);
    // The history before the flap: 150 events of the day before, on 75 different computers (so none of it repeats).
    const earlier = Array.from({ length: 150 }, (_, i) => ({ at: clock - DAY_MS + i * 60_000, event: (i % 2 ? 'closed' : 'online') as 'online' | 'closed',
      relay: `before-${i >> 1}`, label: `computer ${i >> 1}`, version: 'cli 1.4.22', kind: 'cli' as const, ...(i % 2 ? { code: 1000, closer: 'relay' as const, reason: 'turned off' } : {}) }));
    await appendRelayEvents(store as any, 'ada', earlier, clock);
    let writes = 0;
    const cas = store.kvCompareAndSet;
    store.kvCompareAndSet = async (...args) => { if (args[0] === 'relay:events:ada') writes++; return cas(...args); };
    const { hub, url } = await hubServer(store, { now: () => clock });
    for (let i = 0; i < 90; i++) { // 90 × 20 s = 30 minutes
      const r = await rawRelay(url, 'ada', { version: 'cli 1.4.22', instance: 'ada-flapping-1' });
      clock += 10_000;
      r.ws.terminate(); // dies without a close, as a frozen network or a killed process
      await until(() => !hub.relayStatus('ada').online);
      clock += 10_000;
    }
    // 180 events; the cap allows a short burst, then one write per 30 s of the hub's clock.
    expect(writes).toBeLessThanOrEqual(4 + 30 * 60 / 30 + 1);
    await hub.settleHistory();
    const history = await relayEvents(store as any, 'ada', clock);
    expect(history.slice(0, 150)).toEqual(earlier);
    expect(history).toHaveLength(152);
    expect(history[150]).toMatchObject({ event: 'online', relay: 'ada-flapping-1' });
    expect(history[151]).toMatchObject({ event: 'closed', closer: 'network', code: 1006, count: 90,
      first: Date.UTC(2026, 11, 18, 20, 0, 10), at: Date.UTC(2026, 11, 18, 20, 29, 50), up: 10 });
    expect(store.kv.get('relay:events:ada')!.length).toBeLessThan(40_000);
  });

  it('collapses only identical connect-then-close repeats', () => {
    const at = Date.UTC(2026, 11, 18);
    const on = (t: number, extra = {}) => ({ at: at + t, event: 'online' as const, relay: 'r', label: 'L', version: 'cli 1.4.22', kind: 'cli' as const, ...extra });
    const off = (t: number, extra = {}) => ({ at: at + t, event: 'closed' as const, relay: 'r', label: 'L', version: 'cli 1.4.22', kind: 'cli' as const,
      code: 1006, closer: 'network' as const, ...extra });
    const flap = addRelayEvents([], [on(0), off(1), on(2), off(3), on(4), off(5)], at + 10);
    expect(flap).toEqual([on(0), { ...off(5), count: 3, first: at + 1 }]);
    // A different ending, another network, another version: kept as they are.
    expect(addRelayEvents(flap, [on(6), off(7, { closer: 'relay', code: 1000, reason: 'turned off' })], at + 10)).toHaveLength(4);
    expect(addRelayEvents(flap, [on(6, { networkChanged: true }), off(7)], at + 10)).toHaveLength(4);
    expect(addRelayEvents(flap, [on(6, { version: 'cli 1.4.23' }), off(7, { version: 'cli 1.4.23' })], at + 10)).toHaveLength(4);
    // Still online after the repeats: the history ends online.
    expect(addRelayEvents(flap, [on(6)], at + 10).at(-1)).toEqual(on(6));
  });
});

describe('a relay a restart left behind', () => {
  const lostText = /computer \(“ada’s laptop”\) went offline at \d\d:\d\d UTC: it did not come back after tavya restarted \(it runs tavya 1\.4\.11, which cannot reconnect by itself: they must update it with `npm install -g @tavya\/cli@latest`\)/;

  it('is reported to the tasks using it once, after the grace, with why; the next restart does not report it again', async () => {
    const store = fakeStore();
    const before = await hubServer(store);
    const old = await rawRelay(before.url, 'ada', { version: 'cli 1.4.11', instance: 'ada-old-cli-1' });
    await saveRelayBinding(store as any, 't1', { owner: 'ada', relay: 'ada-old-cli-1', ip: '198.51.100.1', label: 'ada’s laptop', at: Date.now(), used: Date.now() });
    await before.hub.close(); // the deploy: 1.4.11 exits and never comes back
    await until(() => !!old.closed());

    const after = await hubServer(store, { dropGraceMs: 300 });
    await new Promise((r) => setTimeout(r, 150));
    expect(after.told).toEqual([]); // within the grace: a relay that reconnects is never reported
    await until(() => after.told.length === 1);
    expect(after.told[0]).toMatchObject({ taskId: 't1', wake: false });
    expect(after.told[0]!.text).toMatch(lostText);
    await after.hub.settleHistory();
    expect((await relayEvents(store as any, 'ada')).at(-1)).toMatchObject({ event: 'lost', version: 'cli 1.4.11' });
    expect(relayStoppedWhy(await relayEvents(store as any, 'ada'))).toEqual(expect.objectContaining({
      why: 'It did not come back after tavya restarted.', update: 'tavya 1.4.11 can’t reconnect by itself. Update it: npm install -g @tavya/cli@latest' }));

    // Another restart while it is still off: nobody is told again.
    await after.hub.close();
    const again = await hubServer(store, { dropGraceMs: 100 });
    await new Promise((r) => setTimeout(r, 400));
    expect(again.told).toEqual([]);
    // And when the person starts it (updated), the task hears it is back.
    const back = relay(again.url, 'ada', { version: 'cli 1.4.22' });
    await until(() => back.handle.status().status === 'online');
    await until(() => again.told.some((t) => t.taskId === 't1' && /is online again/.test(t.text)));
  });

  it('mid-drain, a relay still on the other app is not reported: it is looked at again once the drain is over', async () => {
    const store = fakeStore();
    const now = Date.now();
    await appendRelayEvents(store as any, 'ada', [{ at: now - 60_000, event: 'online', relay: 'ada-cli', label: 'ada’s laptop', version: 'cli 1.4.11', kind: 'cli' }]);
    await saveRelayBinding(store as any, 't1', { owner: 'ada', relay: 'ada-cli', ip: '198.51.100.1', label: 'ada’s laptop', at: now, used: now });
    let draining = true;
    const { told } = await hubServer(store, { dropGraceMs: 150, besideAnotherApp: () => draining });
    await new Promise((r) => setTimeout(r, 600));
    expect(told).toEqual([]);
    // The old app handed off and its relays did not come here: now it is reported, once.
    draining = false;
    await until(() => told.length === 1);
    expect(told[0]!.text).toMatch(lostText);
  });

  it('a killed process (no close recorded) counts too; a relay that comes back within the grace is not reported', async () => {
    const store = fakeStore();
    const now = Date.now();
    // The history a SIGKILLed tavya leaves: the relays' last word is "online".
    await appendRelayEvents(store as any, 'ada', [{ at: now - 60_000, event: 'online', relay: 'ada-cli', label: 'ada’s laptop', version: 'cli 1.4.11', kind: 'cli' }]);
    await appendRelayEvents(store as any, 'bob', [{ at: now - 60_000, event: 'online', relay: 'bob-cli', label: 'bob’s laptop', version: 'cli 1.4.22', kind: 'cli' }]);
    await saveRelayBinding(store as any, 't1', { owner: 'ada', relay: 'ada-cli', ip: '198.51.100.1', label: 'ada’s laptop', at: now, used: now });
    await saveRelayBinding(store as any, 't2', { owner: 'bob', relay: 'bob-cli', ip: '198.51.100.2', label: 'bob’s laptop', at: now, used: now });
    const started = Date.now();
    const { url, told } = await hubServer(store, { dropGraceMs: 500 });
    const bob = relay(url, 'bob', { version: 'cli 1.4.22', instance: 'bob-cli' } as any);
    await until(() => bob.handle.status().status === 'online');
    await until(() => told.length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(told.map((t) => t.taskId)).toEqual(['t1']);
    expect(told[0]!.text).toMatch(lostText);
    // "went offline at" is when this process started, not when the relay last connected.
    const said = told[0]!.text.match(/went offline at (\d\d:\d\d) UTC/)![1];
    expect([new Date(started).toISOString().slice(11, 16), new Date(started + 60_000).toISOString().slice(11, 16)]).toContain(said);
  });
});
